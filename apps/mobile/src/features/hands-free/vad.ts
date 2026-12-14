import { normalizeVoiceInputDecibels } from "../voice-input/voiceInputMetering";

export type HandsFreeVadDecision =
  | "continue"
  | "end_of_speech"
  | "no_speech_timeout"
  | "max_duration";

export interface HandsFreeVadOptions {
  /** Number of initial ~80 ms samples used to estimate ambient noise floor. */
  readonly calibrationSamples?: number;
  /** Minimum normalized level (0..1) considered speech onset even in a quiet room. */
  readonly minSpeechLevel?: number;
  /** Onset margin added above the calibrated ambient noise floor. */
  readonly speechMarginOverNoise?: number;
  /** Lower hysteresis margin to sustain an active speech segment across brief syllable dips. */
  readonly speechContinueMarginOverNoise?: number;
  /** Continuous silence required after speech before auto-stopping. */
  readonly endOfSpeechSilenceMs?: number;
  /** Minimum contiguous speech duration so transient bumps/clicks do not trigger sends. */
  readonly minSpeechDurationMs?: number;
  /** Max brief gap inside pre-confirmation speech before resetting the transient accumulator. */
  readonly preSpeechGapToleranceMs?: number;
  /** Max time to wait for speech during Auto-Listen before returning to Ready. */
  readonly autoListenNoSpeechTimeoutMs?: number;
  /** Max time to wait for speech during manual Listening before returning to Ready. */
  readonly manualNoSpeechTimeoutMs?: number;
  /** Hard cap on a single utterance recording. */
  readonly maxDurationMs?: number;
  /** Trailing sample count (~960 ms at 80 ms/tick) used to detect steady rising road/wind noise. */
  readonly steadyNoiseWindowSamples?: number;
  /** Max peak-to-valley spread in the trailing window to classify a signal as steady background roar. */
  readonly steadyNoiseMaxSpread?: number;
  /** Ceiling for adaptive road-noise floor so loud close-mic voice is never absorbed as noise. */
  readonly maxAdaptiveNoiseFloor?: number;
}

export const DEFAULT_HANDS_FREE_VAD_OPTIONS: Required<HandsFreeVadOptions> = {
  calibrationSamples: 4,
  minSpeechLevel: 0.14,
  speechMarginOverNoise: 0.1,
  speechContinueMarginOverNoise: 0.06,
  endOfSpeechSilenceMs: 1_600,
  minSpeechDurationMs: 240,
  preSpeechGapToleranceMs: 120,
  autoListenNoSpeechTimeoutMs: 8_000,
  manualNoSpeechTimeoutMs: 12_000,
  maxDurationMs: 45_000,
  steadyNoiseWindowSamples: 12,
  steadyNoiseMaxSpread: 0.075,
  maxAdaptiveNoiseFloor: 0.42,
};

export interface HandsFreeVadSample {
  readonly durationMillis: number;
  readonly metering: number | undefined;
  readonly mode: "listening" | "auto_listen";
}

/**
 * Deterministic adaptive noise-floor VAD with Schmitt-trigger hysteresis and driving-noise
 * rejection operating on ~80 ms recorder metering ticks.
 * Uses sample `durationMillis` rather than wall-clock timers so behavior is reproducible in tests.
 */
export class HandsFreeVad {
  private readonly options: Required<HandsFreeVadOptions>;
  private calibrationLevels: number[] = [];
  private recentLevels: number[] = [];
  private calibratedNoiseFloor = 0;
  private lastSpeechAtMs: number | null = null;
  private preSpeechActiveMs = 0;
  private preSpeechLastAboveAtMs: number | null = null;
  private lastSampleAtMs = 0;
  private inSpeechSegment = false;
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

  /** Speech onset threshold (higher edge of Schmitt trigger). */
  get speechThreshold(): number {
    return Math.min(
      0.88,
      Math.max(
        this.options.minSpeechLevel,
        this.calibratedNoiseFloor + this.options.speechMarginOverNoise,
      ),
    );
  }

  /** Speech hold/release threshold (lower edge of Schmitt trigger). */
  get speechContinueThreshold(): number {
    return Math.min(
      this.speechThreshold,
      Math.max(
        this.options.minSpeechLevel * 0.85,
        this.calibratedNoiseFloor + this.options.speechContinueMarginOverNoise,
      ),
    );
  }

  reset(): void {
    this.calibrationLevels = [];
    this.recentLevels = [];
    this.calibratedNoiseFloor = 0;
    this.lastSpeechAtMs = null;
    this.preSpeechActiveMs = 0;
    this.preSpeechLastAboveAtMs = null;
    this.lastSampleAtMs = 0;
    this.inSpeechSegment = false;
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

    if (sample.metering !== undefined) {
      this.recentLevels.push(level);
      if (this.recentLevels.length > this.options.steadyNoiseWindowSamples) {
        this.recentLevels.shift();
      }
    }

    // Calibrate ambient noise floor on the opening ticks (if metering is available).
    if (
      sample.metering !== undefined &&
      this.calibrationLevels.length < this.options.calibrationSamples
    ) {
      this.calibrationLevels.push(level);
      const sorted = [...this.calibrationLevels].sort((a, b) => a - b);
      // Median prevents a sudden speech onset or click on sample 1 from poisoning the floor.
      this.calibratedNoiseFloor = Math.min(
        this.options.maxAdaptiveNoiseFloor,
        sorted[Math.floor(sorted.length / 2)] ?? 0,
      );
    }

    // Adapt floor upward if steady, low-variance road/wind roar rises above the previous floor
    // (e.g. accelerating onto a highway mid-utterance).
    if (
      sample.metering !== undefined &&
      this.recentLevels.length >= this.options.steadyNoiseWindowSamples
    ) {
      let minLevel = this.recentLevels[0]!;
      let maxLevel = minLevel;
      for (let i = 1; i < this.recentLevels.length; i += 1) {
        const value = this.recentLevels[i]!;
        if (value < minLevel) minLevel = value;
        if (value > maxLevel) maxLevel = value;
      }
      const spread = maxLevel - minLevel;
      if (
        spread <= this.options.steadyNoiseMaxSpread &&
        minLevel <= this.options.maxAdaptiveNoiseFloor &&
        minLevel > this.calibratedNoiseFloor + 0.015
      ) {
        this.calibratedNoiseFloor = Math.min(
          this.options.maxAdaptiveNoiseFloor,
          this.calibratedNoiseFloor * 0.65 + minLevel * 0.35,
        );
      }
    }

    const activeThreshold = this.inSpeechSegment
      ? this.speechContinueThreshold
      : this.speechThreshold;
    const isSpeech = level >= activeThreshold;

    if (isSpeech) {
      this.inSpeechSegment = true;
      const stepMs = deltaMs > 0 ? deltaMs : 80;
      if (!this.speechConfirmed) {
        if (
          this.preSpeechLastAboveAtMs !== null &&
          durationMs - this.preSpeechLastAboveAtMs > this.options.preSpeechGapToleranceMs
        ) {
          this.preSpeechActiveMs = 0;
        }
        this.preSpeechActiveMs += stepMs;
        this.preSpeechLastAboveAtMs = durationMs;
        if (this.preSpeechActiveMs >= this.options.minSpeechDurationMs) {
          this.speechConfirmed = true;
          this.lastSpeechAtMs = durationMs;
        }
      } else {
        this.lastSpeechAtMs = durationMs;
      }
      return { decision: "continue", normalizedLevel: level };
    }

    this.inSpeechSegment = false;

    if (
      !this.speechConfirmed &&
      this.preSpeechLastAboveAtMs !== null &&
      durationMs - this.preSpeechLastAboveAtMs > this.options.preSpeechGapToleranceMs
    ) {
      this.preSpeechActiveMs = 0;
      this.preSpeechLastAboveAtMs = null;
    }

    // Asymmetric idle/silence noise-floor tracking: drops quickly, rises gently below onset.
    if (sample.metering !== undefined && level < this.speechThreshold) {
      const clampedLevel = Math.min(this.options.maxAdaptiveNoiseFloor, level);
      const alpha = clampedLevel < this.calibratedNoiseFloor ? 0.18 : 0.08;
      this.calibratedNoiseFloor = this.calibratedNoiseFloor * (1 - alpha) + clampedLevel * alpha;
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

    if (durationMs >= noSpeechTimeout) {
      return { decision: "no_speech_timeout", normalizedLevel: level };
    }

    return { decision: "continue", normalizedLevel: level };
  }
}
