import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

const NATIVE_ANDROID_AUTO_MODULE_NAME = "T3AndroidAuto";

export interface AndroidAutoThreadSnapshot {
  readonly environmentId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly project: string;
  readonly title: string;
  readonly status: string;
  readonly statusLabel: string;
  readonly isFocused: boolean;
}

interface AndroidAutoLabelsSnapshot {
  readonly threadsAction: string;
  readonly threadsTitle: string;
  readonly noThreadsText: string;
  readonly newTopicAction: string;
  readonly muteAction: string;
  readonly resumeAction: string;
  readonly primaryAction: string;
  readonly disabledTitle: string;
  readonly disabledMessage: string;
  readonly connectingTitle: string;
  readonly connectingMessage: string;
  readonly retryAction: string;
  readonly notificationChannelName: string;
  readonly notificationActionEnd: string;
}

export interface AndroidAutoStateSnapshot {
  readonly enabled: boolean;
  readonly connected: boolean;
  readonly phase: string;
  readonly phaseLabel: string;
  readonly headerTitle: string;
  readonly focusLabel: string;
  readonly subtitle: string;
  readonly error: string | null;
  readonly statusSummary: string;
  readonly muted: boolean;
  readonly activeCount: number;
  readonly needsInputCount: number;
  readonly completedCount: number;
  readonly hasActiveTopic: boolean;
  readonly labels: AndroidAutoLabelsSnapshot;
  readonly threads: ReadonlyArray<AndroidAutoThreadSnapshot>;
}

type AndroidAutoCarCommandName =
  | "primary_tap"
  | "toggle_mute"
  | "reset_topic"
  | "select_thread"
  | "cancel"
  | "end_session"
  | "retry";

export interface AndroidAutoCarCommandEvent {
  readonly command: AndroidAutoCarCommandName | string;
  readonly source?: string;
  readonly environmentId?: string;
  readonly threadId?: string;
}

interface AndroidAutoCarConnectionEvent {
  readonly connected: boolean;
}

interface BluetoothRecordingPrepResult {
  readonly bluetoothScoUsed: boolean;
  readonly scoConnected: boolean;
  readonly waitedMs: number;
  readonly timedOut: boolean;
}

interface NativeEventSubscription {
  remove(): void;
}

interface NativeAndroidAutoModule {
  readonly bridgeRevision?: number;
  readonly isCarConnected: () => boolean;
  readonly setJsBridgeReady: (ready: boolean) => void;
  readonly publishState: (state: AndroidAutoStateSnapshot) => void;
  readonly startForegroundService: (includeMicrophone: boolean) => boolean;
  readonly stopForegroundService: () => void;
  readonly prepareBluetoothRecording: (timeoutMs: number) => Promise<BluetoothRecordingPrepResult>;
  readonly releaseBluetoothRecording: () => void;
  readonly addListener?: (
    eventName: string,
    listener: (payload: Record<string, unknown>) => void,
  ) => NativeEventSubscription;
}

const NOOP_BLUETOOTH_PREP: BluetoothRecordingPrepResult = Object.freeze({
  bluetoothScoUsed: false,
  scoConnected: false,
  waitedMs: 0,
  timedOut: false,
});

function resolveNativeAndroidAuto(): NativeAndroidAutoModule | null {
  if (Platform.OS !== "android") {
    return null;
  }
  try {
    if (typeof requireOptionalNativeModule !== "function") {
      return null;
    }
    return requireOptionalNativeModule<NativeAndroidAutoModule>(NATIVE_ANDROID_AUTO_MODULE_NAME);
  } catch {
    return null;
  }
}

export function isAndroidAutoConnected(): boolean {
  const native = resolveNativeAndroidAuto();
  if (native === null) return false;
  try {
    return native.isCarConnected();
  } catch {
    return false;
  }
}

export function setAndroidAutoJsBridgeReady(ready: boolean): void {
  const native = resolveNativeAndroidAuto();
  if (native === null) return;
  try {
    native.setJsBridgeReady(ready);
  } catch {}
}

export function publishAndroidAutoState(snapshot: AndroidAutoStateSnapshot): void {
  const native = resolveNativeAndroidAuto();
  if (native === null) return;
  try {
    native.publishState(snapshot);
  } catch {}
}

export function startHandsFreeForegroundService(includeMicrophone: boolean): boolean {
  const native = resolveNativeAndroidAuto();
  if (native === null) return false;
  try {
    return native.startForegroundService(includeMicrophone);
  } catch {
    return false;
  }
}

export function stopHandsFreeForegroundService(): void {
  const native = resolveNativeAndroidAuto();
  if (native === null) return;
  try {
    native.stopForegroundService();
  } catch {}
}

export async function prepareBluetoothRecording(
  timeoutMs = 900,
): Promise<BluetoothRecordingPrepResult> {
  const native = resolveNativeAndroidAuto();
  if (native === null) return NOOP_BLUETOOTH_PREP;
  try {
    return await native.prepareBluetoothRecording(timeoutMs);
  } catch {
    return NOOP_BLUETOOTH_PREP;
  }
}

export function releaseBluetoothRecording(): void {
  const native = resolveNativeAndroidAuto();
  if (native === null) return;
  try {
    native.releaseBluetoothRecording();
  } catch {}
}

export function subscribeAndroidAutoCarCommands(
  listener: (event: AndroidAutoCarCommandEvent) => void,
): () => void {
  const native = resolveNativeAndroidAuto();
  if (native === null || typeof native.addListener !== "function") {
    return () => {};
  }
  try {
    const subscription = native.addListener("onCarCommand", (payload) => {
      if (typeof payload.command !== "string") return;
      listener({
        command: payload.command,
        source: typeof payload.source === "string" ? payload.source : undefined,
        environmentId:
          typeof payload.environmentId === "string" ? payload.environmentId : undefined,
        threadId: typeof payload.threadId === "string" ? payload.threadId : undefined,
      });
    });
    return () => subscription.remove();
  } catch {
    return () => {};
  }
}

export function subscribeAndroidAutoConnection(
  listener: (event: AndroidAutoCarConnectionEvent) => void,
): () => void {
  const native = resolveNativeAndroidAuto();
  if (native === null || typeof native.addListener !== "function") {
    return () => {};
  }
  try {
    const subscription = native.addListener("onCarConnectionChanged", (payload) => {
      listener({ connected: payload.connected === true });
    });
    return () => subscription.remove();
  } catch {
    return () => {};
  }
}
