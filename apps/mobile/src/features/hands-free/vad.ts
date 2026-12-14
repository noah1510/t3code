import { normalizeVoiceInputDecibels } from "../voice-input/voiceInputMetering";

export type HandsFreeVadDecision =
  | "continue"
  | "end_of_speech"
  | "no_speech_timeout"
  | "max_duration";

export interface HandsFreeVadOptions {
  /** Number of initial ~80 ms samples used to estimate ambient noise floor. */
  readonly calibrationSamples?: number;
  /** Minimum normalized level (0..1) considered speech even in a quiet room. */
  readonly minSpeechLevel?: number;
  /** Margin added above the calibrated ambient noise floor. */
  readonly speechMarginOverNoise?: number;
  /** Continuous silence required after speech before auto-stopping. */
  readonly endOfSpeechSilenceMs?: number;
  /** Minimum active speech duration so transient clicks do not trigger sends. */
  readonly minSpeechDurationMs?: number;
  /** Max time to wait for speech during Auto-Listen before returning to Ready. */
  readonly autoListenNoSpeechTimeoutMs?: number;
  /** Max time to wait for speech during manual Listening before returning to Ready. */
  readonly manualNoSpeechTimeoutMs?: number;
  /** Hard cap on a single utterance recording. */
  readonly maxDurationMs?: number;
}

export const DEFAULT_HANDS_FREE_VAD_OPTIONS: Required<HandsFreeVadOptions> = {
  calibrationSamples: 4,
  minSpeechLevel: 0.14,
  speechMarginOverNoise: 0.09,
  endOfSpeechSilenceMs: 1_600,
  minSpeechDurationMs: 240,
  autoListenNoSpeechTimeoutMs: 8_000,
  manualNoSpeechTimeoutMs: 12_000,
  maxDurationMs: 45_000,
};

export interface HandsFreeVadSample {
  readonly durationMillis: number;
  readonly metering: number | undefined;
  readonly mode: "listening" | "auto_listen";
}

/**
 * Deterministic adaptive noise-floor VAD operating on ~80 ms recorder metering ticks.
 * Uses sample `durationMillis` rather than wall-clock timers so behavior is reproducible in tests.
 */
export class HandsFreeVad {
  private readonly options: Required<HandsFreeVadOptions>;
  private calibrationLevels: number[] = [];
  private calibratedNoiseFloor = 0;
  private speechStartedAtMs: number | null = null;
  private lastSpeechAtMs: number | null = null;
  private activeSpeechMs = 0;
  private lastSampleAtMs = 0;
  private speechConfirmed = false;

  constructor(options: HandsFreeVadOptions = {}) {
    this.options = { ...DEFAULT_HANDS_FREE_VAD_OPTIONS, ...options };
  }

  get hasDetectedSpeech(): boolean {
    return this.speechConfirmed;
  }

  get noiseFloor(): number {
    return this.calibratedNoiseFloor;
  }

  get speechThreshold(): number {
    return Math.min(
      0.85,
      Math.max(
        this.options.minSpeechLevel,
        this.calibratedNoiseFloor + this.options.speechMarginOverNoise,
      ),
    );
  }

  reset(): void {
    this.calibrationLevels = [];
    this.calibratedNoiseFloor = 0;
    this.speechStartedAtMs = null;
    this.lastSpeechAtMs = null;
    this.activeSpeechMs = 0;
    this.lastSampleAtMs = 0;
    this.speechConfirmed = false;
  }

  pushSample(sample: HandsFreeVadSample): {
    readonly decision: HandsFreeVadDecision;
    readonly normalizedLevel: number;
  } {
    const durationMs = Math.max(0, sample.durationMillis);
    const deltaMs = Math.max(0, durationMs - this.lastSampleAtMs);
    this.lastSampleAtMs = durationMs;

    const level = normalizeVoiceInputDecibels(sample.metering);

    if (durationMs >= this.options.maxDurationMs) {
      return {
        decision: this.speechConfirmed ? "max_duration" : "no_speech_timeout",
        normalizedLevel: level,
      };
    }

    // Calibrate ambient noise floor on the opening ticks (if metering is available).
    if (
      sample.metering !== undefined &&
      this.calibrationLevels.length < this.options.calibrationSamples
    ) {
      this.calibrationLevels.push(level);
      const sorted = [...this.calibrationLevels].sort((a, b) => a - b);
      // Use median so a sudden speech onset on sample 1 doesn't poison the noise floor.
      this.calibratedNoiseFloor = sorted[Math.floor(sorted.length / 2)] ?? 0;
    }

    const threshold = this.speechThreshold;
    const isAboveThreshold = level >= threshold;

    if (isAboveThreshold) {
      if (this.speechStartedAtMs === null) {
        this.speechStartedAtMs = durationMs;
      }
      this.activeSpeechMs += deltaMs > 0 ? deltaMs : 80;
      this.lastSpeechAtMs = durationMs;
      if (this.activeSpeechMs >= this.options.minSpeechDurationMs) {
        this.speechConfirmed = true;
      }
      return { decision: "continue", normalizedLevel: level };
    }

    // Slowly adapt noise floor downward or slightly upward while idle (no speech yet).
    if (!this.speechConfirmed && sample.metering !== undefined) {
      this.calibratedNoiseFloor = this.calibratedNoiseFloor * 0.9 + level * 0.1;
    }

    if (this.speechConfirmed && this.lastSpeechAtMs !== null) {
      const silenceMs = durationMs - this.lastSpeechAtMs;
      if (silenceMs >= this.options.endOfSpeechSilenceMs) {
        return { decision: "end_of_speech", normalizedLevel: level };
      }
      return { decision: "continue", normalizedLevel: level };
    }

    const noSpeechTimeout =
      sample.mode === "auto_listen"
        ? this.options.autoListenNoSpeechTimeoutMs
        : this.options.manualNoSpeechTimeoutMs;

    // Only apply silence-based no-speech timeout when metering is actually present or timeout reached.
    if (durationMs >= noSpeechTimeout) {
      return { decision: "no_speech_timeout", normalizedLevel: level };
    }

    return { decision: "continue", normalizedLevel: level };
  }
}
