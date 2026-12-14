import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react-native";
import { Platform } from "react-native";

import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";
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

export function republishHandsFreeAndroidAutoState(force = false): void {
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
  });

  const serialized = JSON.stringify(snapshot);
  if (force || serialized !== lastPublishedSnapshotJson) {
    lastPublishedSnapshotJson = serialized;
    publishAndroidAutoState(snapshot);
  }
  syncForegroundService(enabled);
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
  republishHandsFreeAndroidAutoState(true);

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
          republishHandsFreeAndroidAutoState(true);
        });
        return;
      }
    }
    republishHandsFreeAndroidAutoState(true);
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
  republishHandsFreeAndroidAutoState(true);
  exit?.();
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
      if (ref) {
        session.setActiveThread(ref, m(msg`Focused ${{ title: ref.title }}`));
      }
    },
    onCancel: () => {
      void session.stopAndResetToReady();
    },
    onEndSession: () => {
      void endHandsFreeSession();
    },
    onRepublish: () => {
      republishHandsFreeAndroidAutoState(true);
    },
  };

  const unsubscribers = [
    session.subscribe(() => {
      republishHandsFreeAndroidAutoState();
    }),
    appAtomRegistry.subscribe(mobilePreferencesAtom, () => {
      const enabled = isHandsFreeLabsEnabled();
      if (!enabled && session.getSnapshot().phase !== "ready") {
        void session.stopAndResetToReady({ clearSubtitle: true });
      }
      republishHandsFreeAndroidAutoState();
    }),
    appAtomRegistry.subscribe(environmentPresentations.presentationsAtom, () => {
      republishHandsFreeAndroidAutoState();
    }),
    appAtomRegistry.subscribe(environmentProjects.projectsAtom, () => {
      republishHandsFreeAndroidAutoState();
    }),
    appAtomRegistry.subscribe(environmentThreadShells.liveNavigationThreadShellsAtom, () => {
      republishHandsFreeAndroidAutoState();
    }),
    subscribeAndroidAutoCarCommands((event) => {
      dispatchHandsFreeCarCommand(event, commandHandlers);
    }),
    subscribeAndroidAutoConnection((event) => {
      carConnected = event.connected;
      if (!carConnected && phoneSurfaceCount === 0 && session.getSnapshot().phase !== "ready") {
        void session.stopAndResetToReady();
      }
      republishHandsFreeAndroidAutoState(true);
    }),
  ];

  // Push initial snapshot before signalling JS bridge readiness so CarScreen renders live data immediately.
  republishHandsFreeAndroidAutoState(true);
  setAndroidAutoJsBridgeReady(true);

  return () => {
    bridgeInstalled = false;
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
