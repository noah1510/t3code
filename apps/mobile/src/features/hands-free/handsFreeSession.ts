import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  MessageId,
  ThreadId,
  type EnvironmentId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_READ_ALOUD_SETTINGS, type ReadAloudSettings } from "@t3tools/contracts/readAloud";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import {
  AudioModule,
  RecordingPresets,
  getRecordingPermissionsAsync,
  requestRecordingPermissionsAsync,
  type AudioRecorder,
} from "expo-audio";
import { File } from "expo-file-system";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { getLocale, getMessages, msg } from "gt-react-native";
import { Platform } from "react-native";

import {
  acquireAudioSession,
  activateAudioSession,
  releaseAudioSession,
} from "../../lib/audioSession";
import { uploadComposerAttachment } from "../../lib/attachmentUpload";
import type { DraftComposerFileAttachment } from "../../lib/composerImages";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { environmentThreads, environmentThreadShells } from "../../state/threads";
import { readAloudController } from "../read-aloud/playback";
import { localVoiceTranscriberAtom } from "../voice-input/VoiceInputProvider";
import { resolveConfiguredVoiceTranscriber } from "../voice-input/voiceDestination";
import { playHandsFreeCue, triggerHandsFreeHaptic } from "./earcons";
import {
  buildHandsFreeContextPayload,
  evaluateHandsFreeContextReset,
  extractAssistantReplyFromRun,
  extractLatestUsedTokens,
  extractTouchedThreadFromRun,
  formatHandsFreeTurnMessage,
  isSubagentChildShell,
  matchLocalVoiceCommand,
  normalizeShellThreadStatus,
  type HandsFreeActiveThreadRef,
} from "./handsFreeContext";
import { ensureHandsFreeProject, type HandsFreeProjectMatcher } from "./handsFreeProject";
import {
  modelSupportsAudioInput,
  normalizeHandsFreePreferences,
  resolveEffectiveHandsFreeInputMode,
  resolveHandsFreeLanguages,
  resolveHandsFreeModelSelection,
  type EffectiveHandsFreeInputMode,
} from "./handsFreeSettings";
import {
  createInitialHandsFreeState,
  reduceHandsFreeState,
  type HandsFreeEvent,
  type HandsFreeState,
} from "./handsFreeStateMachine";
import { sanitizeTextForSpeech } from "./ttsSanitizer";
import { HandsFreeVad } from "./vad";
import { prepareBluetoothRecording, releaseBluetoothRecording } from "./nativeAndroidAuto";

const KEEP_AWAKE_TAG = "t3-hands-free-session";
const METERING_INTERVAL_MS = 80;
const ASR_TIMEOUT_MS = 25_000;
const ASSISTANT_TURN_TIMEOUT_MS = 180_000;
const HANDS_FREE_READ_ALOUD_ID = "hands-free-reply";

const { ios: IOS_RECORDING_OPTIONS, android: ANDROID_RECORDING_OPTIONS } =
  RecordingPresets.HIGH_QUALITY;

const HANDS_FREE_RECORDING_OPTIONS = {
  extension: RecordingPresets.HIGH_QUALITY.extension,
  sampleRate: RecordingPresets.HIGH_QUALITY.sampleRate,
  numberOfChannels: RecordingPresets.HIGH_QUALITY.numberOfChannels,
  bitRate: RecordingPresets.HIGH_QUALITY.bitRate,
  isMeteringEnabled: true,
  ...(Platform.OS === "ios" ? IOS_RECORDING_OPTIONS : ANDROID_RECORDING_OPTIONS),
};

export interface HandsFreeSessionOptions {
  readonly initialActiveThread?: HandsFreeActiveThreadRef | null;
  readonly onExit?: () => void;
}

export class HandsFreeSession {
  private state: HandsFreeState;
  private readonly listeners = new Set<() => void>();
  private readonly levelListeners = new Set<(level: number) => void>();
  private onExit?: () => void;
  private readonly vad = new HandsFreeVad();

  private disposed = false;
  private generation = 0;
  private audioLevel = 0;
  private keepAwakeActive = false;

  private recorder: AudioRecorder | null = null;
  private recordingToken: ReturnType<typeof acquireAudioSession> | null = null;
  private meteringInterval: ReturnType<typeof setInterval> | null = null;
  private activeAbort: AbortController | null = null;
  private activeRun: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly runId: RunId | null;
  } | null = null;
  private currentEnvironmentId: EnvironmentId | null = null;
  private unsubscribePrefs: (() => void) | null = null;

  constructor(options: HandsFreeSessionOptions = {}) {
    const prefs = this.readHandsFreePrefs();
    this.state = createInitialHandsFreeState({
      autoListenEnabled: prefs.autoListen,
      activeThread: options.initialActiveThread ?? null,
    });
    this.onExit = options.onExit;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): HandsFreeState => this.state;

  readonly subscribeAudioLevel = (listener: (level: number) => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => {
      this.levelListeners.delete(listener);
    };
  };

  readonly getAudioLevel = (): number => this.audioLevel;

  activate(options: { readonly keepAwake?: boolean } = {}): void {
    if (this.disposed) return;
    if (options.keepAwake !== false) {
      this.setKeepAwakeEnabled(true);
    }
    this.unsubscribePrefs?.();
    this.unsubscribePrefs = appAtomRegistry.subscribe(mobilePreferencesAtom, () => {
      const prefs = this.readHandsFreePrefs();
      if (prefs.autoListen !== this.state.autoListenEnabled) {
        this.dispatch({ type: "SET_AUTO_LISTEN", enabled: prefs.autoListen });
      }
    });
  }

  setKeepAwakeEnabled(enabled: boolean): void {
    if (this.disposed) return;
    if (enabled && !this.keepAwakeActive) {
      this.keepAwakeActive = true;
      void activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => {});
    } else if (!enabled && this.keepAwakeActive) {
      this.keepAwakeActive = false;
      void deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => {});
    }
  }

  setActiveThread(thread: HandsFreeActiveThreadRef | null, subtitle?: string): void {
    if (this.disposed) return;
    this.dispatch({
      type: "SET_ACTIVE_THREAD",
      thread,
      ...(subtitle !== undefined ? { subtitle } : {}),
    });
  }

  async stopAndResetToReady(options: { readonly clearSubtitle?: boolean } = {}): Promise<void> {
    if (this.disposed) return;
    this.generation += 1;
    const run = this.activeRun;
    this.activeAbort?.abort();
    this.activeAbort = null;
    this.activeRun = null;
    if (run?.runId) {
      void runAtomCommand(
        appAtomRegistry,
        orchestrationEnvironment.v2.dispatchCommand,
        {
          environmentId: run.environmentId,
          input: {
            type: "run.interrupt",
            commandId: CommandId.make(uuidv4()),
            threadId: run.threadId,
            runId: run.runId,
            reason: "Hands-Free stopped",
          },
        },
        { reportFailure: false, reportDefect: false },
      );
    }
    await this.stopTtsCleanly();
    await this.abortAndReleaseRecording();
    this.dispatch({
      type: "CANCEL",
      ...(options.clearSubtitle ? { subtitle: "" } : {}),
    });
  }

  /** Blind-Tap handler for the entire central screen area. */
  handlePrimaryTap(): void {
    if (this.disposed) return;
    switch (this.state.phase) {
      case "ready":
        void this.startListening("listening");
        break;
      case "listening":
      case "auto_listen":
        void this.finishRecordingAndSubmit();
        break;
      case "speaking":
        void this.bargeInFromSpeaking();
        break;
      case "thinking":
        void this.bargeInFromThinking();
        break;
      case "processing_input":
        void this.cancelCurrentWork();
        break;
    }
  }

  toggleMute(): void {
    if (this.disposed) return;
    const wasAutoListening = this.state.phase === "auto_listen";
    this.dispatch({ type: "TOGGLE_MUTE" });
    if (wasAutoListening && this.state.muted) {
      this.generation += 1;
      void this.abortAndReleaseRecording();
    }
  }

  async resetTopic(options: { readonly clearFocus?: boolean } = {}): Promise<void> {
    if (this.disposed) return;
    const m = await getMessages();
    if (this.disposed) return;
    const oldThreadId = this.state.currentThreadId;
    const oldEnvId = this.currentEnvironmentId;
    this.dispatch({
      type: "RESET_THREAD",
      clearFocus: options.clearFocus ?? false,
      subtitle: m(msg("Started a fresh topic.")),
    });
    if (oldThreadId && oldEnvId) {
      void this.settleOldThreadQuietly(oldEnvId, oldThreadId);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    this.unsubscribePrefs?.();
    this.unsubscribePrefs = null;
    this.activeAbort?.abort();
    this.activeAbort = null;
    if (readAloudController.getSnapshot().id === HANDS_FREE_READ_ALOUD_ID) {
      readAloudController.stop();
    }
    await this.abortAndReleaseRecording();
    if (this.keepAwakeActive) {
      this.keepAwakeActive = false;
      void deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => {});
    }
    this.listeners.clear();
    this.levelListeners.clear();
  }

  private readHandsFreePrefs() {
    const result = appAtomRegistry.get(mobilePreferencesAtom);
    return normalizeHandsFreePreferences(
      AsyncResult.isSuccess(result) ? result.value.handsFree : undefined,
    );
  }

  private readReadAloudSettings(): ReadAloudSettings {
    const result = appAtomRegistry.get(mobilePreferencesAtom);
    return AsyncResult.isSuccess(result) && result.value.readAloud
      ? result.value.readAloud
      : DEFAULT_READ_ALOUD_SETTINGS;
  }

  private dispatch(event: HandsFreeEvent): void {
    const next = reduceHandsFreeState(this.state, event);
    if (next === this.state) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  private setAudioLevel(level: number): void {
    if (level === this.audioLevel) return;
    this.audioLevel = level;
    for (const listener of this.levelListeners) listener(level);
  }

  private resolveTargetEnvironmentId(): EnvironmentId | null {
    const prefs = this.readHandsFreePrefs();
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    const isUsable = (environmentId: EnvironmentId) => {
      const presentation = presentations.get(environmentId);
      return (
        presentation?.connection.phase === "connected" &&
        readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
      );
    };
    if (prefs.environmentId && isUsable(prefs.environmentId)) {
      return prefs.environmentId;
    }
    if (this.state.activeThread && isUsable(this.state.activeThread.environmentId)) {
      return this.state.activeThread.environmentId;
    }
    for (const [environmentId, entry] of presentations.entries()) {
      if (
        entry.connection.phase === "connected" &&
        readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
      ) {
        return environmentId;
      }
    }
    return null;
  }

  private async stopTtsCleanly(): Promise<void> {
    if (readAloudController.getSnapshot().status !== "idle") {
      readAloudController.stop();
    }
  }

  private async bargeInFromSpeaking(): Promise<void> {
    this.generation += 1;
    await this.stopTtsCleanly();
    this.dispatch({ type: "BARGE_IN" });
    await this.beginRecordingLoop("listening", this.generation);
  }

  private async bargeInFromThinking(): Promise<void> {
    this.generation += 1;
    const run = this.activeRun;
    this.activeAbort?.abort();
    this.activeAbort = null;
    this.activeRun = null;
    if (run?.runId) {
      void runAtomCommand(
        appAtomRegistry,
        orchestrationEnvironment.v2.dispatchCommand,
        {
          environmentId: run.environmentId,
          input: {
            type: "run.interrupt",
            commandId: CommandId.make(uuidv4()),
            threadId: run.threadId,
            runId: run.runId,
            reason: "Hands-Free barge-in",
          },
        },
        { reportFailure: false, reportDefect: false },
      );
    }
    this.dispatch({ type: "BARGE_IN" });
    await this.beginRecordingLoop("listening", this.generation);
  }

  private async cancelCurrentWork(): Promise<void> {
    this.generation += 1;
    this.activeAbort?.abort();
    this.activeAbort = null;
    await this.stopTtsCleanly();
    await this.abortAndReleaseRecording();
    this.dispatch({ type: "CANCEL" });
  }

  private async startListening(mode: "listening" | "auto_listen"): Promise<void> {
    const gen = ++this.generation;
    if (mode === "listening") {
      this.dispatch({ type: "START_LISTENING" });
    }
    await this.beginRecordingLoop(mode, gen);
  }

  // Strict sequential Android audio handover: stop TTS, play earcon before opening the mic
  // (avoids cue leakage and audio-focus clashes), activate recording session, then start VAD.
  private async beginRecordingLoop(mode: "listening" | "auto_listen", gen: number): Promise<void> {
    try {
      await this.stopTtsCleanly();
      if (this.disposed || gen !== this.generation) return;

      // Check existing permission first so headless Android Auto sessions never require an Activity
      // when RECORD_AUDIO is already granted.
      let permission = await getRecordingPermissionsAsync().catch(() => ({ granted: false }));
      if (!permission.granted) {
        permission = await requestRecordingPermissionsAsync().catch(() => ({ granted: false }));
      }
      if (this.disposed || gen !== this.generation) return;
      if (!permission.granted) {
        await playHandsFreeCue("error");
        this.dispatch({
          type: "FAIL",
          error: (await getMessages())(
            msg("Microphone permission is required for Hands-Free mode."),
          ),
        });
        return;
      }

      if (Platform.OS === "android") {
        // Negotiate Bluetooth HFP/SCO before the start chime so opening words aren't clipped.
        await prepareBluetoothRecording(900);
        if (this.disposed || gen !== this.generation) {
          releaseBluetoothRecording();
          return;
        }
      }

      // Play the start chime before acquiring recording ownership so it never conflicts on Android.
      await playHandsFreeCue("listen_start");
      if (this.disposed || gen !== this.generation) {
        if (Platform.OS === "android") releaseBluetoothRecording();
        return;
      }

      const token = acquireAudioSession("recording", () => {
        if (this.recordingToken === token) {
          void this.cancelCurrentWork();
        }
      });
      this.recordingToken = token;
      const activated = await activateAudioSession(token, { allowBluetoothRecording: true });
      if (!activated || this.disposed || gen !== this.generation) {
        await this.releaseRecordingSession();
        return;
      }

      const recorder = new AudioModule.AudioRecorder(HANDS_FREE_RECORDING_OPTIONS);
      this.recorder = recorder;
      await recorder.prepareToRecordAsync();
      if (this.disposed || gen !== this.generation) {
        await this.abortAndReleaseRecording();
        return;
      }

      this.vad.reset();
      recorder.record();
      this.setAudioLevel(0);

      this.meteringInterval = setInterval(() => {
        if (this.disposed || gen !== this.generation || this.recorder !== recorder) return;
        const status = recorder.getStatus();
        if (!status.isRecording) return;
        const { decision, normalizedLevel } = this.vad.pushSample({
          durationMillis: status.durationMillis,
          metering: status.metering,
          mode,
        });
        this.setAudioLevel(normalizedLevel);
        if (decision === "end_of_speech" || decision === "max_duration") {
          void this.finishRecordingAndSubmit(gen);
        } else if (decision === "no_speech_timeout") {
          void this.handleNoSpeechTimeout(gen, mode);
        }
      }, METERING_INTERVAL_MS);
    } catch (error) {
      await this.abortAndReleaseRecording();
      if (this.disposed || gen !== this.generation) return;
      await playHandsFreeCue("error");
      this.dispatch({
        type: "FAIL",
        error:
          error instanceof Error
            ? error.message
            : (await getMessages())(msg("Could not start microphone recording.")),
      });
    }
  }

  private async handleNoSpeechTimeout(
    gen: number,
    mode: "listening" | "auto_listen",
  ): Promise<void> {
    if (this.disposed || gen !== this.generation) return;
    this.generation += 1;
    await this.abortAndReleaseRecording();
    if (mode === "listening") {
      await playHandsFreeCue("error");
    }
    this.dispatch({ type: "NO_SPEECH" });
  }

  private clearMetering(): void {
    if (this.meteringInterval !== null) {
      clearInterval(this.meteringInterval);
      this.meteringInterval = null;
    }
    this.setAudioLevel(0);
  }

  private async releaseRecordingSession(): Promise<void> {
    const token = this.recordingToken;
    this.recordingToken = null;
    if (token) {
      await releaseAudioSession(token).catch(() => {});
    }
    if (Platform.OS === "android") {
      releaseBluetoothRecording();
    }
  }

  private async abortAndReleaseRecording(): Promise<void> {
    this.clearMetering();
    const recorder = this.recorder;
    this.recorder = null;
    let uri: string | null = null;
    if (recorder) {
      try {
        if (recorder.isRecording) await recorder.stop();
        uri = recorder.uri;
      } catch {}
    }
    await this.releaseRecordingSession();
    this.deleteFileQuietly(uri);
  }

  private deleteFileQuietly(uri: string | null | undefined): void {
    if (!uri) return;
    try {
      const file = new File(uri);
      if (file.exists) file.delete();
    } catch {}
  }

  private async finishRecordingAndSubmit(expectedGen?: number): Promise<void> {
    const gen = expectedGen ?? this.generation;
    if (this.disposed || gen !== this.generation) return;
    if (this.state.phase !== "listening" && this.state.phase !== "auto_listen") return;

    this.clearMetering();
    const recorder = this.recorder;
    this.recorder = null;

    let audioUri: string | null = null;
    try {
      if (recorder) {
        if (recorder.isRecording) await recorder.stop();
        audioUri = recorder.uri;
      }
    } catch {
      audioUri = recorder?.uri ?? null;
    } finally {
      await this.releaseRecordingSession();
    }

    if (this.disposed || gen !== this.generation) {
      this.deleteFileQuietly(audioUri);
      return;
    }

    if (!audioUri) {
      await playHandsFreeCue("error");
      this.dispatch({ type: "NO_SPEECH" });
      return;
    }

    const environmentId = this.resolveTargetEnvironmentId();
    if (!environmentId) {
      this.deleteFileQuietly(audioUri);
      await playHandsFreeCue("error");
      this.dispatch({
        type: "FAIL",
        error: (await getMessages())(msg("Connect to an environment before starting Hands-Free.")),
      });
      return;
    }

    const prefs = this.readHandsFreePrefs();
    const serverConfig = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    const modelSelection = resolveHandsFreeModelSelection(serverConfig, prefs.modelSelection);
    if (!modelSelection) {
      this.deleteFileQuietly(audioUri);
      await playHandsFreeCue("error");
      this.dispatch({
        type: "FAIL",
        error: (await getMessages())(
          msg("No ready provider model is available on this environment."),
        ),
      });
      return;
    }

    const supportsAudio = modelSupportsAudioInput(serverConfig, modelSelection);
    const inputMode = resolveEffectiveHandsFreeInputMode(prefs.inputMode, supportsAudio);
    const languages = resolveHandsFreeLanguages(prefs, getLocale());

    this.dispatch({
      type: "INPUT_CAPTURED",
      subtitle:
        inputMode === "acp-audio"
          ? (await getMessages())(msg("Sending voice message…"))
          : (await getMessages())(msg("Transcribing…")),
    });
    void playHandsFreeCue("input_sent");

    const abort = new AbortController();
    this.activeAbort = abort;

    try {
      if (inputMode === "acp-audio") {
        const attachment = await this.uploadDirectAudioAttachment(environmentId, audioUri);
        this.deleteFileQuietly(audioUri);
        audioUri = null;
        if (this.disposed || gen !== this.generation || abort.signal.aborted) return;

        this.dispatch({
          type: "SUBMIT_TO_ASSISTANT",
          subtitle: (await getMessages())(msg("Voice message sent…")),
        });
        await this.sendTurnAndSpeak({
          gen,
          environmentId,
          modelSelection,
          inputMode,
          responseLanguage: languages.responseLanguage,
          ttsLanguage: languages.ttsLanguage,
          transcript: null,
          attachments: [attachment],
          signal: abort.signal,
        });
      } else {
        const transcript = await this.transcribeRecording(
          audioUri,
          languages.asrSpeechLanguage,
          abort.signal,
        );
        this.deleteFileQuietly(audioUri);
        audioUri = null;
        if (this.disposed || gen !== this.generation || abort.signal.aborted) return;

        const trimmed = transcript.trim();
        if (!trimmed) {
          await playHandsFreeCue("error");
          this.dispatch({ type: "NO_SPEECH" });
          return;
        }

        const localCommand = matchLocalVoiceCommand(trimmed);
        if (localCommand) {
          await this.handleLocalVoiceCommand(localCommand, languages.ttsLanguage, gen);
          return;
        }

        this.dispatch({
          type: "SUBMIT_TO_ASSISTANT",
          subtitle: trimmed,
        });
        await this.sendTurnAndSpeak({
          gen,
          environmentId,
          modelSelection,
          inputMode,
          responseLanguage: languages.responseLanguage,
          ttsLanguage: languages.ttsLanguage,
          transcript: trimmed,
          attachments: [],
          signal: abort.signal,
        });
      }
    } catch (error) {
      this.deleteFileQuietly(audioUri);
      if (this.disposed || gen !== this.generation || abort.signal.aborted) return;
      await playHandsFreeCue("error");
      this.dispatch({
        type: "FAIL",
        error:
          error instanceof Error
            ? error.message
            : (await getMessages())(msg("Hands-Free request failed.")),
      });
    } finally {
      if (this.activeAbort === abort) {
        this.activeAbort = null;
      }
    }
  }

  private async uploadDirectAudioAttachment(
    environmentId: EnvironmentId,
    fileUri: string,
  ): Promise<ChatAttachment> {
    const file = new File(fileUri);
    const sizeBytes = file.exists ? file.size : 0;
    if (sizeBytes <= 0) {
      throw new Error(
        (await getMessages())(msg("The voice recording was empty. Try speaking again.")),
      );
    }
    const name = `hands-free-${Date.now()}.m4a`;
    const draftAttachment: DraftComposerFileAttachment = {
      type: "file",
      id: uuidv4(),
      name,
      mimeType: "audio/mp4",
      sizeBytes,
      fileUri,
    };
    const uploadedId = await Effect.runPromise(
      uploadComposerAttachment(environmentId, draftAttachment),
    );
    return {
      type: "file",
      id: uploadedId,
      name,
      mimeType: "audio/mp4",
      sizeBytes,
    };
  }

  private async transcribeRecording(
    fileUri: string,
    speechLanguage: string,
    signal: AbortSignal,
  ): Promise<string> {
    const configured = resolveConfiguredVoiceTranscriber(speechLanguage);
    const localTranscriber = appAtomRegistry.get(localVoiceTranscriberAtom);
    const transcriber =
      configured !== null
        ? configured.transcriber
        : localTranscriber !== "checking"
          ? localTranscriber
          : null;

    if (!transcriber) {
      throw new Error(
        (await getMessages())(
          msg("No speech-to-text provider is available. Check Settings → Voice."),
        ),
      );
    }

    const timeoutAbort = new AbortController();
    const onParentAbort = () => timeoutAbort.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    // Guard against Android on-device "Preparing" hangs.
    const timer = setTimeout(() => timeoutAbort.abort(), ASR_TIMEOUT_MS);
    try {
      const prepared = await transcriber.prepare({ signal: timeoutAbort.signal });
      return await prepared.transcribe(fileUri, { signal: timeoutAbort.signal });
    } catch (error) {
      if (timeoutAbort.signal.aborted && !signal.aborted) {
        throw new Error(
          (await getMessages())(msg("Speech transcription timed out. Try speaking again.")),
          {
            cause: error,
          },
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onParentAbort);
    }
  }

  private async handleLocalVoiceCommand(
    command: "stop" | "repeat" | "reset" | "exit",
    ttsLanguage: string,
    gen: number,
  ): Promise<void> {
    switch (command) {
      case "stop":
        this.dispatch({ type: "CANCEL" });
        return;
      case "exit":
        this.dispatch({ type: "CANCEL" });
        this.onExit?.();
        return;
      case "reset":
        await this.resetTopic();
        this.dispatch({
          type: "CANCEL",
          subtitle: (await getMessages())(msg("Started a fresh topic.")),
        });
        return;
      case "repeat": {
        const last = this.state.lastSpokenReply;
        if (!last) {
          this.dispatch({ type: "CANCEL" });
          return;
        }
        this.dispatch({ type: "SUBMIT_TO_ASSISTANT", subtitle: last });
        this.dispatch({
          type: "REPLY_READY",
          spokenText: last,
          threadId: this.state.currentThreadId ?? ThreadId.make(uuidv4()),
          usedTokens: this.state.usedTokens,
          nowMs: Date.now(),
        });
        await this.speakAndMaybeAutoListen(last, ttsLanguage, gen);
      }
    }
  }

  private async sendTurnAndSpeak(input: {
    readonly gen: number;
    readonly environmentId: EnvironmentId;
    readonly modelSelection: ModelSelection;
    readonly inputMode: EffectiveHandsFreeInputMode;
    readonly responseLanguage: string;
    readonly ttsLanguage: string;
    readonly transcript: string | null;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly signal: AbortSignal;
  }): Promise<void> {
    const prefs = this.readHandsFreePrefs();
    const ensuredProject = await ensureHandsFreeProject({
      environmentId: input.environmentId,
      configuredProjectId: prefs.projectId,
    });
    if (this.disposed || input.gen !== this.generation || input.signal.aborted) return;

    const nowMs = Date.now();
    const idleMs =
      this.state.lastInteractionAtMs === null
        ? 0
        : Math.max(0, nowMs - this.state.lastInteractionAtMs);
    const environmentChanged =
      this.currentEnvironmentId !== null && this.currentEnvironmentId !== input.environmentId;
    const resetDecision = evaluateHandsFreeContextReset({
      hasExistingThread: this.state.currentThreadId !== null,
      turnsInCurrentThread: this.state.turnsInCurrentThread,
      usedTokens: this.state.usedTokens,
      idleMs,
      projectSwitched: this.state.pendingProjectSwitch,
      explicitReset: environmentChanged,
    });

    let threadId = this.state.currentThreadId;
    if (resetDecision.shouldReset && threadId !== null) {
      const oldThreadId = threadId;
      const oldEnvId = this.currentEnvironmentId ?? input.environmentId;
      this.dispatch({ type: "RESET_THREAD" });
      threadId = null;
      void this.settleOldThreadQuietly(oldEnvId, oldThreadId);
    }

    const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
    const shells = appAtomRegistry.get(environmentThreadShells.liveNavigationThreadShellsAtom);
    const matcher: HandsFreeProjectMatcher = {
      environmentId: input.environmentId,
      projectId: ensuredProject.projectId,
    };

    const contextPayload = buildHandsFreeContextPayload({
      responseLanguage: input.responseLanguage,
      inputMode: input.inputMode,
      activeProject: this.state.activeProject,
      activeThread: this.state.activeThread,
      threads: shells.map((shell) => {
        const normalized = normalizeShellThreadStatus(shell);
        return {
          id: shell.id,
          environmentId: shell.environmentId,
          projectId: shell.projectId,
          title: shell.title,
          status: normalized.status,
          updatedAt: shell.updatedAt,
          archivedAt: shell.archivedAt,
          isSubagentChild: isSubagentChildShell(shell),
          pendingInputKind: normalized.pendingInputKind,
        };
      }),
      projects: projects.map((project) => ({
        id: project.id,
        environmentId: project.environmentId,
        title: project.title,
      })),
      handsFreeProjectMatcher: matcher,
      nowMs,
    });

    const turnText = formatHandsFreeTurnMessage({
      context: contextPayload,
      transcript: input.transcript,
    });

    if (threadId === null) {
      threadId = ThreadId.make(uuidv4());
      const created = await runAtomCommand(
        appAtomRegistry,
        orchestrationEnvironment.v2.dispatchCommand,
        {
          environmentId: input.environmentId,
          input: {
            type: "thread.create",
            commandId: CommandId.make(uuidv4()),
            createdBy: "user",
            creationSource: "mobile",
            threadId,
            projectId: ensuredProject.projectId,
            title: (await getMessages())(msg("Hands-Free")),
            modelSelection: input.modelSelection,
            // Phase 1 prototype assumes full-access (Approve All).
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          },
        },
        { reportFailure: false, reportDefect: false },
      );
      if (created._tag === "Failure") {
        const error = squashAtomCommandFailure(created);
        throw error instanceof Error ? error : new Error(String(error));
      }
    }

    this.currentEnvironmentId = input.environmentId;
    const messageId = MessageId.make(uuidv4());
    this.activeRun = { environmentId: input.environmentId, threadId, runId: null };

    // Mount the thread projection subscription before dispatching so no events are missed.
    const threadAtom = environmentThreads.stateAtom(input.environmentId, threadId);
    const unmount = appAtomRegistry.mount(threadAtom);

    try {
      const dispatched = await runAtomCommand(
        appAtomRegistry,
        orchestrationEnvironment.v2.dispatchCommand,
        {
          environmentId: input.environmentId,
          input: {
            type: "message.dispatch",
            commandId: CommandId.make(uuidv4()),
            createdBy: "user",
            creationSource: "mobile",
            threadId,
            messageId,
            text: turnText,
            attachments: [...input.attachments],
            modelSelection: input.modelSelection,
            dispatchMode: { type: "start_immediately" },
          },
        },
        { reportFailure: false, reportDefect: false },
      );
      if (dispatched._tag === "Failure") {
        const error = squashAtomCommandFailure(dispatched);
        throw error instanceof Error ? error : new Error(String(error));
      }

      const settled = await this.waitForRunSettlement(
        input.environmentId,
        threadId,
        messageId,
        input.signal,
      );
      if (this.disposed || input.gen !== this.generation || input.signal.aborted) return;

      const latestShells = appAtomRegistry.get(
        environmentThreadShells.liveNavigationThreadShellsAtom,
      );
      const latestProjects = appAtomRegistry.get(environmentProjects.projectsAtom);
      const touchedThread = extractTouchedThreadFromRun({
        projection: settled.projection,
        runId: settled.runId,
        threads: latestShells,
        projects: latestProjects,
        handsFreeProjectMatcher: matcher,
      });
      const usedTokens = extractLatestUsedTokens(settled.projection);
      const rawReply = extractAssistantReplyFromRun(settled.projection, settled.runId);
      const spokenText = sanitizeTextForSpeech(rawReply ?? "");

      if (!spokenText) {
        if (settled.status === "failed") {
          throw new Error((await getMessages())(msg("The assistant run failed without a reply.")));
        }
        this.dispatch({ type: "CANCEL", subtitle: (await getMessages())(msg("Done.")) });
        return;
      }

      this.dispatch({
        type: "REPLY_READY",
        spokenText,
        threadId,
        usedTokens,
        nowMs: Date.now(),
        touchedThread,
      });

      await this.speakAndMaybeAutoListen(spokenText, input.ttsLanguage, input.gen);
    } finally {
      this.activeRun = null;
      unmount();
    }
  }

  private waitForRunSettlement(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    messageId: MessageId,
    signal: AbortSignal,
  ): Promise<{
    readonly projection: OrchestrationV2ThreadProjection;
    readonly runId: RunId;
    readonly status: string;
  }> {
    const threadAtom = environmentThreads.stateAtom(environmentId, threadId);
    return new Promise((resolve, reject) => {
      let finished = false;
      let unsubscribe: (() => void) | null = null;
      let timeout: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (timeout !== null) clearTimeout(timeout);
        unsubscribe?.();
        signal.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        if (finished) return;
        finished = true;
        cleanup();
        reject(new Error("Aborted"));
      };

      const check = () => {
        if (finished) return;
        const result = appAtomRegistry.get(threadAtom);
        if (!AsyncResult.isSuccess(result)) return;
        const projection = Option.getOrNull(result.value.data);
        if (!projection) return;
        const run = projection.runs.find((candidate) => candidate.userMessageId === messageId);
        if (!run) return;
        if (
          this.activeRun &&
          this.activeRun.threadId === threadId &&
          this.activeRun.runId !== run.id
        ) {
          this.activeRun = { environmentId, threadId, runId: run.id };
        }
        if (
          run.status === "completed" ||
          run.status === "failed" ||
          run.status === "interrupted" ||
          run.status === "cancelled"
        ) {
          finished = true;
          cleanup();
          resolve({ projection, runId: run.id, status: run.status });
        }
      };

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      timeout = setTimeout(() => {
        if (finished) return;
        finished = true;
        cleanup();
        void getMessages().then(
          (m) => reject(new Error(m(msg("Timed out waiting for the assistant reply.")))),
          reject,
        );
      }, ASSISTANT_TURN_TIMEOUT_MS);

      unsubscribe = appAtomRegistry.subscribe(threadAtom, check);
      check();
    });
  }

  private async speakAndMaybeAutoListen(
    spokenText: string,
    ttsLanguage: string,
    gen: number,
  ): Promise<void> {
    if (this.disposed || gen !== this.generation) return;
    const baseReadAloud = this.readReadAloudSettings();
    const ttsSettings: ReadAloudSettings = {
      ...baseReadAloud,
      // Hands-Free always needs voice output; fall back to system TTS when Read Aloud is off.
      provider: baseReadAloud.provider === "off" ? "system" : baseReadAloud.provider,
      language: ttsLanguage,
      skipCodeBlocks: true,
    };

    try {
      await readAloudController.start(HANDS_FREE_READ_ALOUD_ID, spokenText, ttsSettings);
    } catch {
      // Handled via readAloudController snapshot check below.
    }

    if (this.disposed || gen !== this.generation || this.state.phase !== "speaking") return;

    const readState = readAloudController.getSnapshot();
    if (readState.id === HANDS_FREE_READ_ALOUD_ID && readState.status === "error") {
      triggerHandsFreeHaptic("error");
      this.dispatch({
        type: "FAIL",
        error: readState.error ?? (await getMessages())(msg("Could not play the assistant reply.")),
      });
      return;
    }

    this.dispatch({ type: "SPEECH_FINISHED" });
    if (this.getSnapshot().phase === "auto_listen") {
      await this.beginRecordingLoop("auto_listen", gen);
    }
  }

  private async settleOldThreadQuietly(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): Promise<void> {
    try {
      await runAtomCommand(
        appAtomRegistry,
        orchestrationEnvironment.v2.dispatchCommand,
        {
          environmentId,
          input: {
            type: "thread.settle",
            commandId: CommandId.make(uuidv4()),
            threadId,
          },
        },
        { reportFailure: false, reportDefect: false },
      );
    } catch {}
  }
}
