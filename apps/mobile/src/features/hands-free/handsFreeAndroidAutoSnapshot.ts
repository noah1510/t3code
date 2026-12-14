import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { mSource, msg, part, plural } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import {
  computeHandsFreeHeaderCounts,
  isSubagentChildShell,
  normalizeShellThreadStatus,
} from "./handsFreeContext";
import {
  HANDS_FREE_PROJECT_NAME,
  isHandsFreeProject,
  type HandsFreeProjectMatcher,
} from "./handsFreeProjectModel";
import type { HandsFreePhase, HandsFreeState } from "./handsFreeStateMachine";
import type {
  AndroidAutoCarCommandEvent,
  AndroidAutoStateSnapshot,
  AndroidAutoThreadSnapshot,
} from "./nativeAndroidAuto";

const MAX_CAR_THREADS = 6;
const MAX_CAR_SUBTITLE_CHARS = 140;

function truncateForCar(text: string, maxChars = MAX_CAR_SUBTITLE_CHARS): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

function statusSortPriority(status: string): number {
  switch (status) {
    case "needs_input":
      return 0;
    case "running":
      return 1;
    case "failed":
      return 2;
    case "completed":
      return 3;
    default:
      return 4;
  }
}

function formatThreadStatusLabel(
  status: string,
  pendingInputKind: "user_input" | "approval" | null,
  resolve: MessageResolver,
): string {
  if (status === "needs_input") {
    return pendingInputKind === "approval"
      ? resolve(msg("Needs approval"))
      : resolve(msg("Waiting for input"));
  }
  switch (status) {
    case "running":
      return resolve(msg("Working"));
    case "failed":
      return resolve(msg("Failed"));
    case "settled":
      return resolve(msg("Done"));
    default:
      return resolve(msg("Ready"));
  }
}

function formatPhaseLabel(phase: HandsFreePhase, resolve: MessageResolver): string {
  switch (phase) {
    case "listening":
    case "auto_listen":
      return resolve(msg("Listening"));
    case "processing_input":
      return resolve(msg("Processing"));
    case "thinking":
      return resolve(msg("Working"));
    case "speaking":
      return resolve(msg("Speaking"));
    case "ready":
      return resolve(msg("Ready"));
  }
}

function formatPrimaryActionLabel(phase: HandsFreePhase, resolve: MessageResolver): string {
  switch (phase) {
    case "ready":
      return resolve(msg({ context: "verb, start voice input on Android Auto" })`Speak`);
    case "listening":
    case "auto_listen":
      return resolve(msg({ context: "verb, finish recording and send on Android Auto" })`Send`);
    case "speaking":
    case "thinking":
    case "processing_input":
      return resolve(msg({ context: "verb, stop or barge-in on Android Auto" })`Stop`);
  }
}

function collectAndroidAutoThreads(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly handsFreeProjectMatcher: HandsFreeProjectMatcher;
  readonly activeThreadId: string | null;
  readonly resolve?: MessageResolver;
}): ReadonlyArray<AndroidAutoThreadSnapshot> {
  const resolve = input.resolve ?? mSource;
  const projectByKey = new Map<string, EnvironmentProject>();
  const hiddenKeys = new Set<string>();
  for (const project of input.projects) {
    const key = `${project.environmentId}:${project.id}`;
    projectByKey.set(key, project);
    if (isHandsFreeProject(project, input.handsFreeProjectMatcher)) {
      hiddenKeys.add(key);
    }
  }

  return input.threads
    .filter((thread) => {
      if (thread.archivedAt !== null || isSubagentChildShell(thread)) return false;
      if (hiddenKeys.has(`${thread.environmentId}:${thread.projectId}`)) return false;
      return true;
    })
    .map((thread) => {
      const { status, pendingInputKind } = normalizeShellThreadStatus(thread);
      const project = projectByKey.get(`${thread.environmentId}:${thread.projectId}`);
      const updatedMs = Date.parse(thread.updatedAt);
      return {
        priority: statusSortPriority(status),
        updatedMs: Number.isFinite(updatedMs) ? updatedMs : 0,
        snapshot: {
          environmentId: String(thread.environmentId),
          threadId: String(thread.id),
          projectId: String(thread.projectId),
          project: project?.title ?? String(thread.projectId),
          title: truncateForCar(thread.title, 60),
          status,
          statusLabel: formatThreadStatusLabel(status, pendingInputKind, resolve),
          isFocused:
            input.activeThreadId !== null && String(thread.id) === String(input.activeThreadId),
        },
      };
    })
    .sort((left, right) => {
      if (left.priority !== right.priority) return left.priority - right.priority;
      return right.updatedMs - left.updatedMs;
    })
    .slice(0, MAX_CAR_THREADS)
    .map((entry) => entry.snapshot);
}

export function buildAndroidAutoSnapshot(input: {
  readonly enabled: boolean;
  readonly connected: boolean;
  readonly state: HandsFreeState;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly handsFreeProjectMatcher: HandsFreeProjectMatcher;
  readonly resolve?: MessageResolver;
}): AndroidAutoStateSnapshot {
  const resolve = input.resolve ?? mSource;
  const counts = computeHandsFreeHeaderCounts({
    threads: input.threads,
    projects: input.projects,
    handsFreeProjectMatcher: input.handsFreeProjectMatcher,
  });

  const counterText = !input.connected
    ? resolve(msg("Offline"))
    : counts.needsInputCount > 0
      ? resolve(
          msg`${plural({ active: counts.activeCount }, { one: part`${{ active: counts.activeCount }} active`, other: part`${{ active: counts.activeCount }} active` })} · ${plural({ waiting: counts.needsInputCount }, { one: part`${{ waiting: counts.needsInputCount }} waiting`, other: part`${{ waiting: counts.needsInputCount }} waiting` })}`,
        )
      : resolve(
          msg`${plural({ active: counts.activeCount }, { one: part`${{ active: counts.activeCount }} active`, other: part`${{ active: counts.activeCount }} active` })} · ${plural({ ready: counts.completedCount }, { one: part`${{ ready: counts.completedCount }} ready`, other: part`${{ ready: counts.completedCount }} ready` })}`,
        );

  const focusShort = input.state.activeProject ?? "T3 Code";
  const headerTitle = !input.connected
    ? `${focusShort} · ${resolve(msg("Offline"))}`
    : counts.needsInputCount > 0
      ? `${focusShort} · ${resolve(msg`${plural({ waiting: counts.needsInputCount }, { one: part`${{ waiting: counts.needsInputCount }} waiting`, other: part`${{ waiting: counts.needsInputCount }} waiting` })}`)}`
      : counts.activeCount > 0
        ? `${focusShort} · ${resolve(msg`${plural({ active: counts.activeCount }, { one: part`${{ active: counts.activeCount }} active`, other: part`${{ active: counts.activeCount }} active` })}`)}`
        : focusShort;

  const focusLabel = input.state.activeThread
    ? truncateForCar(`${input.state.activeThread.project} · ${input.state.activeThread.title}`, 70)
    : (input.state.activeProject ?? HANDS_FREE_PROJECT_NAME);

  const defaultSubtitle = input.state.muted
    ? resolve(msg("Auto-listen paused"))
    : resolve(msg("Ready for your voice"));

  const statusSummary = input.state.muted
    ? `${counterText} · ${resolve(msg("Auto-listen paused"))}`
    : counterText;

  return {
    enabled: input.enabled,
    connected: input.connected,
    phase: input.state.phase,
    phaseLabel: formatPhaseLabel(input.state.phase, resolve),
    headerTitle: truncateForCar(headerTitle, 48),
    focusLabel,
    subtitle: truncateForCar(input.state.subtitle || defaultSubtitle),
    error: input.state.error ? truncateForCar(input.state.error) : null,
    statusSummary: truncateForCar(statusSummary, 80),
    muted: input.state.muted,
    activeCount: counts.activeCount,
    needsInputCount: counts.needsInputCount,
    completedCount: counts.completedCount,
    hasActiveTopic: input.state.currentThreadId !== null,
    labels: {
      threadsAction: resolve(msg("Threads")),
      threadsTitle: resolve(msg("Threads")),
      noThreadsText: resolve(msg("No active threads")),
      newTopicAction: resolve(msg("New topic")),
      muteAction: resolve(msg({ context: "verb, pause hands-free auto-listen" })`Mute`),
      resumeAction: resolve(msg({ context: "verb, resume hands-free auto-listen" })`Resume`),
      primaryAction: formatPrimaryActionLabel(input.state.phase, resolve),
      disabledTitle: resolve(msg("Hands-Free is off")),
      disabledMessage: resolve(msg("Enable Hands-Free in Settings → Labs on your phone.")),
      connectingTitle: resolve(msg("Starting Hands-Free")),
      connectingMessage: resolve(msg("Connecting to T3 Code on your phone…")),
      retryAction: resolve(msg("Retry")),
      notificationChannelName: resolve(msg("Hands-Free session")),
      notificationActionEnd: resolve(msg({ context: "verb, exit hands-free session" })`End`),
    },
    threads: collectAndroidAutoThreads({
      threads: input.threads,
      projects: input.projects,
      handsFreeProjectMatcher: input.handsFreeProjectMatcher,
      activeThreadId: input.state.activeThread ? String(input.state.activeThread.threadId) : null,
      resolve,
    }),
  };
}

export function shouldRunHandsFreeForegroundService(input: {
  readonly handsFreeEnabled: boolean;
  readonly phoneSurfaceAttached: boolean;
  readonly carConnected: boolean;
  readonly phase: HandsFreePhase;
}): boolean {
  if (!input.handsFreeEnabled) return false;
  return input.phoneSurfaceAttached || input.carConnected || input.phase !== "ready";
}

export interface HandsFreeRuntimeCommandHandlers {
  readonly isEnabled: () => boolean;
  readonly onPrimaryTap: () => void;
  readonly onToggleMute: () => void;
  readonly onResetTopic: () => void;
  readonly onSelectThread: (environmentId: string, threadId: string) => void;
  readonly onCancel: () => void;
  readonly onEndSession: () => void;
  readonly onRepublish: () => void;
}

/**
 * Pure dispatcher for incoming Android Auto / MediaSession / notification commands.
 * Enforces the Labs `handsFreeEnabled` gate before mutating the session.
 */
export function dispatchHandsFreeCarCommand(
  event: AndroidAutoCarCommandEvent,
  handlers: HandsFreeRuntimeCommandHandlers,
): boolean {
  if (!handlers.isEnabled()) {
    handlers.onRepublish();
    return false;
  }
  switch (event.command) {
    case "primary_tap":
      handlers.onPrimaryTap();
      return true;
    case "toggle_mute":
      handlers.onToggleMute();
      return true;
    case "reset_topic":
      handlers.onResetTopic();
      return true;
    case "select_thread":
      if (event.environmentId && event.threadId) {
        handlers.onSelectThread(event.environmentId, event.threadId);
        return true;
      }
      return false;
    case "cancel":
      handlers.onCancel();
      return true;
    case "end_session":
      handlers.onEndSession();
      return true;
    case "retry":
      handlers.onRepublish();
      return true;
    default:
      return false;
  }
}
