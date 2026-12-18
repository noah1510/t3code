import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  checkAvailability: vi.fn<() => Promise<boolean>>(),
  checkAvailabilityForLocale: vi.fn<(locale: string) => Promise<boolean>>(),
  prepare: vi.fn<(id: number) => Promise<{ locale: string; mode: number }>>(),
  prepareWithLocale:
    vi.fn<(id: number, locale: string) => Promise<{ locale: string; mode: number }>>(),
  transcribe: vi.fn<(id: number, uri: string, locale: string, mode: number) => Promise<string>>(),
  cancel: vi.fn<(id: number) => Promise<void>>(),
  LiveVoiceRecorder: class {
    readonly uri = "file:///live.pcm";
  },
}));

vi.mock("react-native", () => ({
  Platform: {
    get Version() {
      return 31;
    },
  },
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({ isAvailable: () => true, ...mocks }),
}));

import {
  VoiceInputController,
  resetVoiceInputGlobalsForTests,
} from "../../../../packages/client-runtime/src/voice-input/controller";

import { getLocalVoiceTranscriber } from "./voiceTranscription.android";

it.each([false, true])(
  "waits for device support before offering a transcriber (%s)",
  async (supported) => {
    vi.resetAllMocks();
    const probe = Promise.withResolvers<boolean>();
    mocks.checkAvailability.mockReturnValue(probe.promise);
    let settled = false;
    const result = Promise.resolve(getLocalVoiceTranscriber()).then((transcriber) => {
      settled = true;
      return transcriber;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    probe.resolve(supported);
    expect((await result) !== null).toBe(supported);
  },
);

it.each([
  ["preparation", "storage", /disk|storage|space/i],
  ["transcription", "storage", /disk|storage|space/i],
] as const)("preserves an actionable %s error: %s", async (phase, code, expected) => {
  vi.resetAllMocks();
  resetVoiceInputGlobalsForTests();
  mocks.checkAvailability.mockResolvedValue(true);
  mocks.prepare.mockResolvedValue({ locale: "en-US", mode: 0 });
  mocks.transcribe.mockResolvedValue("Complete transcript.");
  mocks.cancel.mockResolvedValue(undefined);
  const rejection = Object.assign(new Error("Native SDK failure"), { code });
  (phase === "preparation" ? mocks.prepare : mocks.transcribe).mockRejectedValue(rejection);
  const transcriber = await getLocalVoiceTranscriber();
  const commit = vi.fn();
  const draft = {
    ownerKey: "acceptance:dictation",
    text: "Preserved draft.",
    selection: { start: 16, end: 16 },
    revision: 1,
  };
  const prepareToRecordAsync = vi.fn(async () => {});
  const controller = new VoiceInputController({
    recorder: {
      uri: "file:///acceptance.m4a",
      prepareToRecordAsync,
      record: () => {},
      stop: async () => {},
    },
    getTranscriber: () => transcriber,
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: () => {},
    readDraft: () => draft,
    commitDraft: commit,
    onStateChange: () => {},
  });
  await controller.start();
  if (phase === "transcription") await controller.stop();

  expect(controller.currentState).toMatchObject({ phase: "error", errorAction: "retry" });
  expect(commit).not.toHaveBeenCalled();
  expect(draft.text).toBe("Preserved draft.");
  expect(controller.currentState.error).toMatch(expected);
  expect(prepareToRecordAsync).toHaveBeenCalledTimes(phase === "preparation" ? 0 : 1);
});

it("passes an explicit speech language to native Android availability and preparation", async () => {
  vi.resetAllMocks();
  mocks.checkAvailabilityForLocale.mockResolvedValue(true);
  mocks.prepareWithLocale.mockResolvedValue({ locale: "de-DE", mode: 1 });
  mocks.transcribe.mockResolvedValue("Hallo Welt");
  const transcriber = await getLocalVoiceTranscriber("de");
  expect(transcriber).not.toBeNull();
  expect(mocks.checkAvailabilityForLocale).toHaveBeenCalledWith("de");
  const prepared = await transcriber!.prepare({ signal: new AbortController().signal });
  expect(mocks.prepareWithLocale).toHaveBeenCalledWith(expect.any(Number), "de");
  expect(prepared.locale).toBe("de-DE");
  await expect(
    prepared.transcribe("file:///voice.m4a", { signal: new AbortController().signal }),
  ).resolves.toBe("Hallo Welt");
  expect(mocks.transcribe).toHaveBeenCalledWith(
    expect.any(Number),
    "file:///voice.m4a",
    "de-DE",
    1,
  );
});
