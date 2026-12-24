import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, msg } from "gt-react-native";
import { Platform } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";
import { savedConnectionsByIdAtom } from "../../state/use-remote-environment-registry";
import { getTermuxBridgeStatus } from "../termux/nativeTermuxBridge";
import {
  ensureAndPairLocalTermuxServer,
  hydrateTermuxAutoManageServer,
} from "../termux/termuxLocalServer";
import {
  buildAndroidAutoSnapshot,
  dispatchHandsFreeCarCommand,
  shouldRunHandsFreeForegroundService,
  type HandsFreeRuntimeCommandHandlers,
} from "./handsFreeAndroidAutoSnapshot";
import { normalizeShellThreadStatus, type HandsFreeActiveThreadRef } from "./handsFreeContext";
import { HandsFreeSession } from "./handsFreeSession";
import { normalizeHandsFreePreferences } from "./handsFreeSettings";
import {
  isAndroidAutoConnected,
  publishAndroidAutoState,
  setAndroidAutoJsBridgeReady,
  startHandsFreeForegroundService,
  stopHandsFreeForegroundService,
  subscribeAndroidAutoCarCommands,
  subscribeAndroidAutoConnection,
} from "./nativeAndroidAuto";

let sharedSession: HandsFreeSession | null = null;
let phoneSurfaceCount = 0;
let phoneExitCallback: (() => void) | undefined;
let carConnected = false;
let foregroundServiceActive = false;
let foregroundServiceIncludesMic = false;
let lastPublishedSnapshotJson: string | null = null;
let bridgeInstalled = false;
let republishRunning = false;
let republishPending = false;
let republishPendingForce = false;
let republishWaiters: Array<() => void> = [];

export function getSharedHandsFreeSession(): HandsFreeSession {
  if (sharedSession === null) {
    sharedSession = new HandsFreeSession({
      onExit: () => {
        void endHandsFreeSession();
      },
    });
    sharedSession.activate({ keepAwake: false });
  }
  return sharedSession;
}

export function isAndroidAutoCarConnected(): boolean {
  return carConnected || isAndroidAutoConnected();
}

function isHandsFreeLabsEnabled(): boolean {
  const preferencesResult = appAtomRegistry.get(mobilePreferencesAtom);
  return (
    AsyncResult.isSuccess(preferencesResult) && preferencesResult.value.handsFreeEnabled === true
  );
}

function resolveThreadRef(
  rawEnvironmentId: string,
  rawThreadId: string,
): HandsFreeActiveThreadRef | null {
  const envId = EnvironmentId.make(rawEnvironmentId);
  const tid = ThreadId.make(rawThreadId);
  const shells = appAtomRegistry.get(environmentThreadShells.liveNavigationThreadShellsAtom);
  const shell = shells.find((entry) => entry.environmentId === envId && entry.id === tid);
  if (!shell) return null;
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const project = projects.find(
    (entry) => entry.environmentId === envId && entry.id === shell.projectId,
  );
  const { status } = normalizeShellThreadStatus(shell);
  return {
    environmentId: envId,
    threadId: tid,
    projectId: shell.projectId,
    project: project?.title ?? String(shell.projectId),
    title: shell.title,
    status,
  };
}

function syncForegroundService(enabled: boolean): void {
  if (Platform.OS !== "android") return;
  const session = sharedSession;
  const phase = session?.getSnapshot().phase ?? "ready";
  const shouldRun = shouldRunHandsFreeForegroundService({
    handsFreeEnabled: enabled,
    phoneSurfaceAttached: phoneSurfaceCount > 0,
    carConnected,
    phase,
  });

  if (!shouldRun) {
    if (foregroundServiceActive) {
      foregroundServiceActive = false;
      foregroundServiceIncludesMic = false;
      stopHandsFreeForegroundService();
    }
    return;
  }

  const wantsMic = phase === "listening" || phase === "auto_listen";
  if (!foregroundServiceActive || (wantsMic && !foregroundServiceIncludesMic)) {
    const started = startHandsFreeForegroundService(wantsMic);
    if (started) {
      foregroundServiceActive = true;
      foregroundServiceIncludesMic = wantsMic;
    }
  }
}

async function publishHandsFreeAndroidAutoStateOnce(force: boolean): Promise<void> {
  const resolve = await getMessages();
  if (Platform.OS !== "android") return;
  const enabled = isHandsFreeLabsEnabled();
  const preferencesResult = appAtomRegistry.get(mobilePreferencesAtom);
  const prefs = normalizeHandsFreePreferences(
    AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value.handsFree : undefined,
  );
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const targetEnv =
    (prefs.environmentId ? presentations.get(prefs.environmentId) : undefined) ??
    Array.from(presentations.values()).find((entry) => entry.connection.phase === "connected") ??
    null;
  const connected = targetEnv?.connection.phase === "connected";

  const shells = appAtomRegistry.get(environmentThreadShells.liveNavigationThreadShellsAtom);
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const session = getSharedHandsFreeSession();

  const snapshot = buildAndroidAutoSnapshot({
    enabled,
    connected,
    state: session.getSnapshot(),
    threads: shells,
    projects,
    handsFreeProjectMatcher: {
      environmentId: prefs.environmentId,
      projectId: prefs.projectId,
    },
    resolve,
  });

  const serialized = JSON.stringify(snapshot);
  if (force || serialized !== lastPublishedSnapshotJson) {
    lastPublishedSnapshotJson = serialized;
    publishAndroidAutoState(snapshot);
  }
  syncForegroundService(enabled);
}

async function runRepublishHandsFreeAndroidAutoState(): Promise<void> {
  try {
    while (republishPending) {
      const force = republishPendingForce;
      const waiters = republishWaiters;
      republishPending = false;
      republishPendingForce = false;
      republishWaiters = [];
      try {
        await publishHandsFreeAndroidAutoStateOnce(force);
      } catch (error) {
        console.warn("Could not publish Hands-Free Android Auto state", error);
      }
      for (const resolve of waiters) {
        resolve();
      }
    }
  } finally {
    republishRunning = false;
  }
}

export function republishHandsFreeAndroidAutoState(force = false): Promise<void> {
  if (Platform.OS !== "android") return Promise.resolve();
  republishPending = true;
  republishPendingForce ||= force;
  const published = new Promise<void>((resolve) => {
    republishWaiters.push(resolve);
  });
  if (!republishRunning) {
    republishRunning = true;
    void runRepublishHandsFreeAndroidAutoState();
  }
  return published;
}

export function attachHandsFreePhoneSurface(options: {
  readonly initialEnvironmentId?: string;
  readonly initialThreadId?: string;
  readonly onExit?: () => void;
}): () => void {
  const session = getSharedHandsFreeSession();
  phoneSurfaceCount += 1;
  phoneExitCallback = options.onExit;
  session.setKeepAwakeEnabled(true);
  if (options.initialEnvironmentId && options.initialThreadId) {
    const initialThread = resolveThreadRef(options.initialEnvironmentId, options.initialThreadId);
    if (initialThread) {
      session.setActiveThread(initialThread);
    }
  }
  void republishHandsFreeAndroidAutoState(true);

  let detached = false;
  return () => {
    if (detached) return;
    detached = true;
    phoneSurfaceCount = Math.max(0, phoneSurfaceCount - 1);
    if (phoneExitCallback === options.onExit) {
      phoneExitCallback = undefined;
    }
    if (phoneSurfaceCount === 0) {
      session.setKeepAwakeEnabled(false);
      // Keep the shared session running if Android Auto is connected; stop active work otherwise.
      if (!isAndroidAutoCarConnected()) {
        void session.stopAndResetToReady().finally(() => {
          void republishHandsFreeAndroidAutoState(true);
        });
        return;
      }
    }
    void republishHandsFreeAndroidAutoState(true);
  };
}

export async function endHandsFreeSession(): Promise<void> {
  const session = getSharedHandsFreeSession();
  await session.stopAndResetToReady({ clearSubtitle: true });
  const exit = phoneExitCallback;
  phoneExitCallback = undefined;
  if (phoneSurfaceCount === 0 && !isAndroidAutoCarConnected() && foregroundServiceActive) {
    foregroundServiceActive = false;
    foregroundServiceIncludesMic = false;
    stopHandsFreeForegroundService();
  }
  await republishHandsFreeAndroidAutoState(true);
  exit?.();
}

const BRIDGE_READY_PREFS_FALLBACK_MS = 2_000;

function scheduleHeadlessTermuxLocalServer(): () => void {
  if (Platform.OS !== "android") return () => {};
  let cancelled = false;
  let started = false;
  let unsubscribeCatalog: (() => void) | null = null;

  const tryStart = () => {
    if (cancelled || started) return;
    const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return;
    started = true;
    unsubscribeCatalog?.();
    unsubscribeCatalog = null;
    void hydrateTermuxAutoManageServer().then((enabled) => {
      if (cancelled || !enabled) return;
      const status = getTermuxBridgeStatus();
      if (!status.supported || !status.installed || !status.hasRunCommandPermission) {
        return;
      }
      void ensureAndPairLocalTermuxServer({
        startIfNotRunning: true,
        autoStopOnClose: true,
        savedConnectionsById: appAtomRegistry.get(savedConnectionsByIdAtom),
      });
    });
  };

  unsubscribeCatalog = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, tryStart);
  tryStart();

  return () => {
    cancelled = true;
    unsubscribeCatalog?.();
    unsubscribeCatalog = null;
  };
}

/**
 * Keeps the Android HeadlessJsTask alive while Android Auto is connected so React Native's
 * JavaTimerManager stays active without MainActivity (cold start or locked phone screen).
 */
export function runHandsFreeAndroidAutoHeadlessSession(onFinished: () => void): () => void {
  if (Platform.OS !== "android") {
    onFinished();
    return () => {};
  }

  installHandsFreeAndroidAutoBridge();
  carConnected = isAndroidAutoConnected();

  let done = false;
  let unsubscribeConnection: (() => void) | null = null;
  let stopTermuxBootstrap: (() => void) | null = null;

  const cleanup = () => {
    if (done) return;
    done = true;
    unsubscribeConnection?.();
    unsubscribeConnection = null;
    stopTermuxBootstrap?.();
    stopTermuxBootstrap = null;
  };

  if (!carConnected) {
    cleanup();
    onFinished();
    return () => {};
  }

  stopTermuxBootstrap = scheduleHeadlessTermuxLocalServer();
  void republishHandsFreeAndroidAutoState(true);

  unsubscribeConnection = subscribeAndroidAutoConnection((event) => {
    if (!event.connected) {
      cleanup();
      onFinished();
    }
  });

  return cleanup;
}

/**
 * Installs the root Android Auto & MediaSession bridge at app startup (including headless
 * cold-starts launched from the Android Auto display without MainActivity).
 */
export function installHandsFreeAndroidAutoBridge(): () => void {
  if (Platform.OS !== "android" || bridgeInstalled) {
    return () => {};
  }
  bridgeInstalled = true;
  const session = getSharedHandsFreeSession();
  carConnected = isAndroidAutoConnected();
  let bridgeSignalledReady = false;
  let disposed = false;
  let readyFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let selectThreadRequest = 0;

  const signalJsBridgeReady = () => {
    if (bridgeSignalledReady) return;
    bridgeSignalledReady = true;
    if (readyFallbackTimer !== null) {
      clearTimeout(readyFallbackTimer);
      readyFallbackTimer = null;
    }
    // Push initial snapshot before signalling JS bridge readiness so CarScreen renders live data immediately.
    void republishHandsFreeAndroidAutoState(true).then(() => {
      if (!disposed) setAndroidAutoJsBridgeReady(true);
    });
  };

  const maybeSignalJsBridgeReady = () => {
    if (bridgeSignalledReady) return;
    const preferencesResult = appAtomRegistry.get(mobilePreferencesAtom);
    if (AsyncResult.isInitial(preferencesResult)) return;
    signalJsBridgeReady();
  };

  const commandHandlers: HandsFreeRuntimeCommandHandlers = {
    isEnabled: isHandsFreeLabsEnabled,
    onPrimaryTap: () => {
      session.handlePrimaryTap();
    },
    onToggleMute: () => {
      session.toggleMute();
    },
    onResetTopic: () => {
      void session.resetTopic();
    },
    onSelectThread: (environmentId, threadId) => {
      const ref = resolveThreadRef(environmentId, threadId);
      if (!ref) return;
      const request = ++selectThreadRequest;
      void getMessages().then((resolve) => {
        if (disposed || request !== selectThreadRequest) return;
        session.setActiveThread(ref, resolve(msg`Focused ${{ title: ref.title }}`));
      });
    },
    onCancel: () => {
      void session.stopAndResetToReady();
    },
    onEndSession: () => {
      void endHandsFreeSession();
    },
    onRepublish: () => {
      void republishHandsFreeAndroidAutoState(true);
    },
  };

  const unsubscribers = [
    session.subscribe(() => {
      void republishHandsFreeAndroidAutoState();
    }),
    appAtomRegistry.subscribe(mobilePreferencesAtom, () => {
      const enabled = isHandsFreeLabsEnabled();
      if (!enabled && session.getSnapshot().phase !== "ready") {
        void session.stopAndResetToReady({ clearSubtitle: true });
      }
      if (!bridgeSignalledReady) {
        maybeSignalJsBridgeReady();
      } else {
        void republishHandsFreeAndroidAutoState();
      }
    }),
    appAtomRegistry.subscribe(environmentPresentations.presentationsAtom, () => {
      void republishHandsFreeAndroidAutoState();
    }),
    appAtomRegistry.subscribe(environmentProjects.projectsAtom, () => {
      void republishHandsFreeAndroidAutoState();
    }),
    appAtomRegistry.subscribe(environmentThreadShells.liveNavigationThreadShellsAtom, () => {
      void republishHandsFreeAndroidAutoState();
    }),
    subscribeAndroidAutoCarCommands((event) => {
      dispatchHandsFreeCarCommand(event, commandHandlers);
    }),
    subscribeAndroidAutoConnection((event) => {
      carConnected = event.connected;
      if (!carConnected && phoneSurfaceCount === 0 && session.getSnapshot().phase !== "ready") {
        void session.stopAndResetToReady();
      }
      void republishHandsFreeAndroidAutoState(true);
    }),
  ];

  maybeSignalJsBridgeReady();
  if (!bridgeSignalledReady) {
    readyFallbackTimer = setTimeout(signalJsBridgeReady, BRIDGE_READY_PREFS_FALLBACK_MS);
  }

  return () => {
    disposed = true;
    bridgeInstalled = false;
    if (readyFallbackTimer !== null) {
      clearTimeout(readyFallbackTimer);
      readyFallbackTimer = null;
    }
    setAndroidAutoJsBridgeReady(false);
    for (const unsubscribe of unsubscribers) {
      unsubscribe();
    }
    lastPublishedSnapshotJson = null;
    if (foregroundServiceActive) {
      foregroundServiceActive = false;
      foregroundServiceIncludesMic = false;
      stopHandsFreeForegroundService();
    }
  };
}
