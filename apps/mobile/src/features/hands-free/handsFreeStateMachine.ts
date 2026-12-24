import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HandsFreeActiveThreadRef } from "./handsFreeContext";

export type HandsFreePhase =
  | "ready"
  | "listening"
  | "processing_input"
  | "thinking"
  | "speaking"
  | "auto_listen";

export interface HandsFreeState {
  readonly phase: HandsFreePhase;
  readonly muted: boolean;
  readonly autoListenEnabled: boolean;
  readonly subtitle: string;
  readonly error: string | null;
  readonly lastSpokenReply: string | null;
  readonly currentThreadId: ThreadId | null;
  readonly turnsInCurrentThread: number;
  readonly usedTokens: number;
  readonly lastInteractionAtMs: number | null;
  readonly activeProject: string | null;
  readonly activeThread: HandsFreeActiveThreadRef | null;
  readonly pendingProjectSwitch: boolean;
}

export function createInitialHandsFreeState(
  initial: {
    readonly autoListenEnabled?: boolean;
    readonly activeProject?: string | null;
    readonly activeThread?: HandsFreeActiveThreadRef | null;
  } = {},
): HandsFreeState {
  return {
    phase: "ready",
    muted: false,
    autoListenEnabled: initial.autoListenEnabled ?? true,
    subtitle: "",
    error: null,
    lastSpokenReply: null,
    currentThreadId: null,
    turnsInCurrentThread: 0,
    usedTokens: 0,
    lastInteractionAtMs: null,
    activeProject: initial.activeProject ?? initial.activeThread?.project ?? null,
    activeThread: initial.activeThread ?? null,
    pendingProjectSwitch: false,
  };
}

export type HandsFreeEvent =
  | { readonly type: "START_LISTENING" }
  | { readonly type: "INPUT_CAPTURED"; readonly subtitle?: string }
  | { readonly type: "SUBMIT_TO_ASSISTANT"; readonly subtitle?: string }
  | {
      readonly type: "REPLY_READY";
      readonly spokenText: string;
      readonly threadId: ThreadId;
      readonly usedTokens: number;
      readonly nowMs: number;
      readonly touchedThread?: HandsFreeActiveThreadRef | null;
    }
  | { readonly type: "SPEECH_FINISHED" }
  | { readonly type: "BARGE_IN" }
  | { readonly type: "CANCEL"; readonly subtitle?: string }
  | { readonly type: "NO_SPEECH"; readonly subtitle?: string }
  | { readonly type: "FAIL"; readonly error: string }
  | { readonly type: "TOGGLE_MUTE" }
  | { readonly type: "SET_AUTO_LISTEN"; readonly enabled: boolean }
  | {
      readonly type: "SET_ACTIVE_THREAD";
      readonly thread: HandsFreeActiveThreadRef | null;
      readonly subtitle?: string;
    }
  | { readonly type: "RESET_THREAD"; readonly clearFocus?: boolean; readonly subtitle?: string };

export function reduceHandsFreeState(state: HandsFreeState, event: HandsFreeEvent): HandsFreeState {
  switch (event.type) {
    case "START_LISTENING": {
      if (state.phase !== "ready" && state.phase !== "speaking" && state.phase !== "thinking") {
        return state;
      }
      return {
        ...state,
        phase: "listening",
        error: null,
      };
    }

    case "INPUT_CAPTURED": {
      if (state.phase !== "listening" && state.phase !== "auto_listen") {
        return state;
      }
      return {
        ...state,
        phase: "processing_input",
        error: null,
        ...(event.subtitle !== undefined ? { subtitle: event.subtitle } : {}),
      };
    }

    case "SUBMIT_TO_ASSISTANT": {
      if (state.phase !== "processing_input") {
        return state;
      }
      return {
        ...state,
        phase: "thinking",
        error: null,
        ...(event.subtitle !== undefined ? { subtitle: event.subtitle } : {}),
      };
    }

    case "REPLY_READY": {
      if (state.phase !== "thinking") {
        return state;
      }
      const nextThread = event.touchedThread ?? state.activeThread;
      const nextProject = nextThread?.project ?? state.activeProject;
      const projectSwitched =
        state.activeProject !== null && nextProject !== null && state.activeProject !== nextProject;
      const sameAssistantThread = state.currentThreadId === event.threadId;
      return {
        ...state,
        phase: "speaking",
        error: null,
        subtitle: event.spokenText,
        lastSpokenReply: event.spokenText,
        currentThreadId: event.threadId,
        turnsInCurrentThread: sameAssistantThread ? state.turnsInCurrentThread + 1 : 1,
        usedTokens: event.usedTokens,
        lastInteractionAtMs: event.nowMs,
        activeThread: nextThread,
        activeProject: nextProject,
        pendingProjectSwitch: sameAssistantThread
          ? state.pendingProjectSwitch || projectSwitched
          : false,
      };
    }

    case "SPEECH_FINISHED": {
      if (state.phase !== "speaking") {
        return state;
      }
      if (!state.muted && state.autoListenEnabled) {
        return {
          ...state,
          phase: "auto_listen",
          error: null,
        };
      }
      return {
        ...state,
        phase: "ready",
        error: null,
      };
    }

    case "BARGE_IN": {
      if (state.phase !== "speaking" && state.phase !== "thinking") {
        return state;
      }
      return {
        ...state,
        phase: "listening",
        error: null,
      };
    }

    case "CANCEL": {
      return {
        ...state,
        phase: "ready",
        error: null,
        ...(event.subtitle !== undefined ? { subtitle: event.subtitle } : {}),
      };
    }

    case "NO_SPEECH": {
      if (
        state.phase !== "listening" &&
        state.phase !== "auto_listen" &&
        state.phase !== "processing_input"
      ) {
        return state;
      }
      return {
        ...state,
        phase: "ready",
        error: null,
        ...(event.subtitle !== undefined ? { subtitle: event.subtitle } : {}),
      };
    }

    case "FAIL": {
      return {
        ...state,
        phase: "ready",
        error: event.error,
      };
    }

    case "TOGGLE_MUTE": {
      const nextMuted = !state.muted;
      return {
        ...state,
        muted: nextMuted,
        // Muting during Auto-Listen returns cleanly to Ready.
        phase: nextMuted && state.phase === "auto_listen" ? "ready" : state.phase,
      };
    }

    case "SET_AUTO_LISTEN": {
      return {
        ...state,
        autoListenEnabled: event.enabled,
      };
    }

    case "SET_ACTIVE_THREAD": {
      const nextProject = event.thread?.project ?? null;
      const projectSwitched =
        state.currentThreadId !== null &&
        state.activeProject !== null &&
        nextProject !== null &&
        state.activeProject !== nextProject;
      return {
        ...state,
        activeThread: event.thread,
        activeProject: nextProject,
        pendingProjectSwitch: state.pendingProjectSwitch || projectSwitched,
        ...(event.subtitle !== undefined ? { subtitle: event.subtitle } : {}),
      };
    }

    case "RESET_THREAD": {
      return {
        ...state,
        currentThreadId: null,
        turnsInCurrentThread: 0,
        usedTokens: 0,
        lastInteractionAtMs: null,
        pendingProjectSwitch: false,
        ...(event.clearFocus ? { activeProject: null, activeThread: null } : {}),
        ...(event.subtitle !== undefined ? { subtitle: event.subtitle } : {}),
      };
    }
  }
}
