import { encodeSpeechWav } from "@t3tools/shared/speech";
import { createAudioPlayer } from "expo-audio";
import { File, Paths } from "expo-file-system";
import * as Haptics from "expo-haptics";

export type HandsFreeCueKind = "listen_start" | "input_sent" | "error";

const SAMPLE_RATE = 16_000;

interface ToneSegment {
  readonly frequencyHz: number;
  readonly durationMs: number;
  readonly gain: number;
}

const CUE_SEGMENTS: Record<HandsFreeCueKind, ReadonlyArray<ToneSegment>> = {
  // Short ascending double-tick: "ready to speak".
  listen_start: [
    { frequencyHz: 660, durationMs: 42, gain: 0.22 },
    { frequencyHz: 0, durationMs: 18, gain: 0 },
    { frequencyHz: 880, durationMs: 52, gain: 0.24 },
  ],
  // Soft single confirmation tone: "understood, processing".
  input_sent: [{ frequencyHz: 520, durationMs: 65, gain: 0.2 }],
  // Short low tone: "error / retry".
  error: [{ frequencyHz: 260, durationMs: 110, gain: 0.24 }],
};

const cachedCueUris = new Map<HandsFreeCueKind, string>();

function synthesizeCuePcm(segments: ReadonlyArray<ToneSegment>): Uint8Array {
  const totalSamples = segments.reduce(
    (sum, segment) => sum + Math.round((segment.durationMs / 1_000) * SAMPLE_RATE),
    0,
  );
  const buffer = new ArrayBuffer(totalSamples * 2);
  const view = new DataView(buffer);
  let offset = 0;

  for (const segment of segments) {
    const count = Math.round((segment.durationMs / 1_000) * SAMPLE_RATE);
    const fadeSamples = Math.max(
      1,
      Math.min(Math.floor(count / 4), Math.round(SAMPLE_RATE * 0.008)),
    );
    for (let i = 0; i < count; i += 1) {
      let value = 0;
      if (segment.frequencyHz > 0 && segment.gain > 0) {
        const envelope =
          i < fadeSamples
            ? i / fadeSamples
            : i >= count - fadeSamples
              ? (count - 1 - i) / fadeSamples
              : 1;
        value =
          Math.sin((2 * Math.PI * segment.frequencyHz * i) / SAMPLE_RATE) * segment.gain * envelope;
      }
      const clamped = Math.max(-1, Math.min(1, value));
      view.setInt16((offset + i) * 2, Math.round(clamped * 32_767), true);
    }
    offset += count;
  }

  return new Uint8Array(buffer);
}

function ensureCueFileUri(kind: HandsFreeCueKind): string | null {
  const cached = cachedCueUris.get(kind);
  if (cached) return cached;
  try {
    const file = new File(Paths.cache, `t3-hands-free-cue-${kind}.wav`);
    if (!file.exists) {
      const wav = encodeSpeechWav({ s16le: synthesizeCuePcm(CUE_SEGMENTS[kind]) });
      file.create({ intermediates: true, overwrite: true });
      file.write(wav);
    }
    cachedCueUris.set(kind, file.uri);
    return file.uri;
  } catch {
    return null;
  }
}

export function triggerHandsFreeHaptic(kind: HandsFreeCueKind): void {
  try {
    if (kind === "listen_start") {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    } else if (kind === "input_sent") {
      void Haptics.selectionAsync().catch(() => {});
    } else {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
    }
  } catch {}
}

/**
 * Plays a brief acoustic earcon + haptic cue.
 * Never throws or blocks if the audio system is busy (e.g. while recording owns audio focus).
 */
export async function playHandsFreeCue(
  kind: HandsFreeCueKind,
  options: { readonly playAudio?: boolean } = {},
): Promise<void> {
  triggerHandsFreeHaptic(kind);
  if (options.playAudio === false) return;
  const uri = ensureCueFileUri(kind);
  if (!uri) return;
  try {
    const player = createAudioPlayer(uri);
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        try {
          player.release();
        } catch {}
        resolve();
      };
      const timeout = setTimeout(finish, 350);
      player.addListener("playbackStatusUpdate", (status) => {
        if (status.didJustFinish || status.error) finish();
      });
      player.play();
    });
  } catch {}
}
