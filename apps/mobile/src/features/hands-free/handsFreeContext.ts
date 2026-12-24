import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { EffectiveHandsFreeInputMode } from "./handsFreeSettings";
import { isHandsFreeProject, type HandsFreeProjectMatcher } from "./handsFreeProjectModel";

export const HANDS_FREE_CONTEXT_RESET_POLICY = {
  /** Reset on project switch only once enough turns or tokens exist to beat prompt-cache reuse. */
  projectSwitchMinTurns: 3,
  projectSwitchMinUsedTokens: 25_000,
  /** Hard turn ceiling for a single Hands-Free assistant thread. */
  maxTurns: 8,
  /** Hard context-token ceiling for a single Hands-Free assistant thread. */
  maxUsedTokens: 35_000,
  /** After 5 minutes idle the provider prompt cache has expired anyway -> 0 cache penalty. */
  idleTimeoutMs: 5 * 60_000,
} as const;

export type HandsFreeResetReason =
  | "explicit"
  | "idle"
  | "turn-limit"
  | "token-limit"
  | "project-switch";

export interface HandsFreeResetEvaluationInput {
  readonly hasExistingThread: boolean;
  readonly turnsInCurrentThread: number;
  readonly usedTokens: number;
  readonly idleMs: number;
  readonly projectSwitched: boolean;
  readonly explicitReset?: boolean;
}

export interface HandsFreeResetDecision {
  readonly shouldReset: boolean;
  readonly reason: HandsFreeResetReason | null;
}

/**
 * Prompt-cache-preserving Hybrid B+C context reset rule from Phase 0 (Eval E4).
 */
export function evaluateHandsFreeContextReset(
  input: HandsFreeResetEvaluationInput,
): HandsFreeResetDecision {
  if (input.explicitReset) {
    return { shouldReset: true, reason: "explicit" };
  }
  if (!input.hasExistingThread || input.turnsInCurrentThread <= 0) {
    return { shouldReset: false, reason: null };
  }
  if (input.idleMs >= HANDS_FREE_CONTEXT_RESET_POLICY.idleTimeoutMs) {
    return { shouldReset: true, reason: "idle" };
  }
  if (input.turnsInCurrentThread >= HANDS_FREE_CONTEXT_RESET_POLICY.maxTurns) {
    return { shouldReset: true, reason: "turn-limit" };
  }
  if (input.usedTokens > HANDS_FREE_CONTEXT_RESET_POLICY.maxUsedTokens) {
    return { shouldReset: true, reason: "token-limit" };
  }
  if (
    input.projectSwitched &&
    (input.turnsInCurrentThread >= HANDS_FREE_CONTEXT_RESET_POLICY.projectSwitchMinTurns ||
      input.usedTokens > HANDS_FREE_CONTEXT_RESET_POLICY.projectSwitchMinUsedTokens)
  ) {
    return { shouldReset: true, reason: "project-switch" };
  }
  return { shouldReset: false, reason: null };
}

export interface HandsFreeActiveThreadRef {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly project: string;
  readonly title: string;
  readonly status: string;
}

export interface HandsFreeSnapshotThreadInput {
  readonly id: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly status: string;
  readonly updatedAt: string | number | Date;
  readonly archivedAt?: unknown;
  readonly isSubagentChild?: boolean;
  readonly pendingInputKind?: "user_input" | "approval" | null;
}

export interface HandsFreeSnapshotProjectInput {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
}

export interface BuildHandsFreeContextInput {
  readonly responseLanguage: string;
  readonly inputMode: EffectiveHandsFreeInputMode;
  readonly activeProject: string | null;
  readonly activeThread: HandsFreeActiveThreadRef | null;
  readonly threads: ReadonlyArray<HandsFreeSnapshotThreadInput>;
  readonly projects: ReadonlyArray<HandsFreeSnapshotProjectInput>;
  readonly handsFreeProjectMatcher: HandsFreeProjectMatcher;
  readonly nowMs: number;
  readonly maxRecentThreads?: number;
}

export function formatUpdatedAgo(updatedAt: string | number | Date, nowMs: number): string {
  const timestamp =
    updatedAt instanceof Date
      ? updatedAt.getTime()
      : typeof updatedAt === "number"
        ? updatedAt
        : Date.parse(updatedAt);
  if (!Number.isFinite(timestamp)) return "now";
  const diffSeconds = Math.max(0, Math.floor((nowMs - timestamp) / 1_000));
  if (diffSeconds < 60) return `${diffSeconds}s`;
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes}m`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h`;
  return `${Math.floor(diffHours / 24)}d`;
}

export function isSubagentChildShell(thread: Pick<EnvironmentThreadShell, "lineage">): boolean {
  return thread.lineage.relationshipToParent === "subagent";
}

export function normalizeShellThreadStatus(
  thread: Pick<
    EnvironmentThreadShell,
    "runtime" | "latestRun" | "hasPendingApprovals" | "hasPendingUserInput" | "settledAt"
  >,
): {
  readonly status: string;
  readonly pendingInputKind: "user_input" | "approval" | null;
} {
  if (thread.hasPendingApprovals) {
    return { status: "needs_input", pendingInputKind: "approval" };
  }
  if (thread.hasPendingUserInput) {
    return { status: "needs_input", pendingInputKind: "user_input" };
  }
  const runtimeStatus = thread.runtime?.status;
  if (
    runtimeStatus === "running" ||
    runtimeStatus === "starting" ||
    runtimeStatus === "preparing" ||
    runtimeStatus === "queued" ||
    runtimeStatus === "waiting"
  ) {
    return { status: "running", pendingInputKind: null };
  }
  if (runtimeStatus === "failed" || thread.latestRun?.status === "failed") {
    return { status: "failed", pendingInputKind: null };
  }
  if (thread.settledAt !== null) {
    return { status: "settled", pendingInputKind: null };
  }
  return { status: "completed", pendingInputKind: null };
}

/**
 * Builds the compact JSON live snapshot (~250–450 tokens) prepended to every turn.
 * Always filters out Hands-Free project threads and subagent children.
 */
export function buildHandsFreeContextPayload(input: BuildHandsFreeContextInput) {
  const projectByKey = new Map<string, HandsFreeSnapshotProjectInput>();
  const hiddenProjectKeys = new Set<string>();
  for (const project of input.projects) {
    const key = `${project.environmentId}:${project.id}`;
    projectByKey.set(key, project);
    if (isHandsFreeProject(project, input.handsFreeProjectMatcher)) {
      hiddenProjectKeys.add(key);
    }
  }

  const maxRecent = input.maxRecentThreads ?? 12;
  const recentThreads = input.threads
    .filter((thread) => {
      if (thread.archivedAt != null) return false;
      if (thread.isSubagentChild) return false;
      if (hiddenProjectKeys.has(`${thread.environmentId}:${thread.projectId}`)) return false;
      return true;
    })
    .map((thread) => {
      const ts =
        thread.updatedAt instanceof Date
          ? thread.updatedAt.getTime()
          : typeof thread.updatedAt === "number"
            ? thread.updatedAt
            : Date.parse(thread.updatedAt);
      const project = projectByKey.get(`${thread.environmentId}:${thread.projectId}`);
      return {
        ts: Number.isFinite(ts) ? ts : 0,
        entry: {
          id: thread.id,
          project: project?.title ?? String(thread.projectId),
          title: thread.title,
          status: thread.status,
          ...(thread.pendingInputKind ? { inputKind: thread.pendingInputKind } : {}),
          updatedAgo: formatUpdatedAgo(thread.updatedAt, input.nowMs),
        },
      };
    })
    .sort((left, right) => right.ts - left.ts)
    .slice(0, maxRecent)
    .map((item) => item.entry);

  return {
    handsFree: {
      responseLanguage: input.responseLanguage,
      inputMode: input.inputMode,
      activeProject: input.activeProject,
      activeThread: input.activeThread
        ? {
            environmentId: input.activeThread.environmentId,
            threadId: input.activeThread.threadId,
            project: input.activeThread.project,
            title: input.activeThread.title,
            status: input.activeThread.status,
          }
        : null,
    },
    threads: recentThreads,
  };
}

export function formatHandsFreeTurnMessage(input: {
  readonly context: ReturnType<typeof buildHandsFreeContextPayload>;
  readonly transcript?: string | null;
}): string {
  const header = `[HANDS-FREE CONTEXT]\n${JSON.stringify(input.context)}`;
  const body = input.transcript?.trim();
  if (!body) {
    return `${header}\n\n[AUDIO INPUT ATTACHED: listen to the attached audio message and respond directly in ${input.context.handsFree.responseLanguage}.]`;
  }
  return `${header}\n\n${body}`;
}

export function extractLatestUsedTokens(projection: OrchestrationV2ThreadProjection): number {
  let latestTokens = 0;
  let latestOrdinal = -1;
  for (const turn of projection.providerTurns) {
    const used = turn.tokenUsage?.usedTokens;
    if (typeof used === "number" && Number.isFinite(used) && turn.ordinal >= latestOrdinal) {
      latestOrdinal = turn.ordinal;
      latestTokens = used;
    }
  }
  return latestTokens;
}

export function extractAssistantReplyFromRun(
  projection: OrchestrationV2ThreadProjection,
  runId: RunId,
): string | null {
  const runItems = projection.turnItems.filter((item) => item.runId === runId);
  const assistantMessages = runItems
    .filter(
      (item): item is Extract<(typeof runItems)[number], { readonly type: "assistant_message" }> =>
        item.type === "assistant_message" && item.delivery !== "async",
    )
    .sort((a, b) => a.ordinal - b.ordinal);
  const lastText = assistantMessages
    .map((item) => item.text.trim())
    .filter(Boolean)
    .at(-1);
  if (lastText) return lastText;

  const plan = runItems.findLast(
    (item): item is Extract<(typeof runItems)[number], { readonly type: "proposed_plan" }> =>
      item.type === "proposed_plan" && item.markdown.trim().length > 0,
  );
  if (plan) return plan.markdown.trim();

  return null;
}

function readStringField(record: unknown, key: string): string | null {
  if (typeof record !== "object" || record === null) return null;
  const value = (record as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function collectCandidateThreadIds(value: unknown): string[] {
  const found: string[] = [];
  if (typeof value !== "object" || value === null) return found;
  for (const key of ["threadId", "targetThreadId", "id"]) {
    const id = readStringField(value, key);
    if (id) found.push(id);
  }
  const args = (value as Record<string, unknown>).arguments;
  if (typeof args === "object" && args !== null) {
    for (const key of ["threadId", "targetThreadId"]) {
      const id = readStringField(args, key);
      if (id) found.push(id);
    }
  }
  const thread = (value as Record<string, unknown>).thread;
  if (typeof thread === "object" && thread !== null) {
    const id = readStringField(thread, "id") ?? readStringField(thread, "threadId");
    if (id) found.push(id);
  }
  return found;
}

/**
 * Inspects tool calls from the completed run to strictly sync `activeThread` and `activeProject`
 * (per Phase 0 E2 finding: stale `activeThread` makes models ask unnecessary clarifications).
 */
export function extractTouchedThreadFromRun(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly runId: RunId;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly handsFreeProjectMatcher: HandsFreeProjectMatcher;
}): HandsFreeActiveThreadRef | null {
  const projectByKey = new Map<string, EnvironmentProject>();
  const hiddenProjectKeys = new Set<string>();
  for (const project of input.projects) {
    const key = `${project.environmentId}:${project.id}`;
    projectByKey.set(key, project);
    if (isHandsFreeProject(project, input.handsFreeProjectMatcher)) {
      hiddenProjectKeys.add(key);
    }
  }

  const threadById = new Map<string, EnvironmentThreadShell>();
  for (const thread of input.threads) {
    if (hiddenProjectKeys.has(`${thread.environmentId}:${thread.projectId}`)) continue;
    threadById.set(String(thread.id), thread);
  }

  const runItems = input.projection.turnItems
    .filter((item) => item.runId === input.runId)
    .sort((a, b) => a.ordinal - b.ordinal);

  let latestTouched: EnvironmentThreadShell | null = null;
  for (const item of runItems) {
    if (item.type === "thread_created") {
      const match = threadById.get(String(item.targetThreadId));
      if (match) latestTouched = match;
      continue;
    }
    if (item.type === "dynamic_tool") {
      const toolName = (item.toolName ?? "").toLowerCase();
      // Skip broad list/search tools that return many threads; focus on targeted thread tools.
      const isTargetedTool =
        toolName.includes("thread_read") ||
        toolName.includes("thread_send") ||
        toolName.includes("thread_launch") ||
        toolName.includes("thread_interrupt") ||
        toolName.includes("thread_organize") ||
        toolName.includes("pending_request") ||
        toolName === "tool_call";
      if (!isTargetedTool) continue;

      const candidateIds = [
        ...collectCandidateThreadIds(item.input),
        ...collectCandidateThreadIds(item.output),
      ];
      for (const candidateId of candidateIds) {
        const match = threadById.get(candidateId);
        if (match) latestTouched = match;
      }
    }
  }

  if (!latestTouched) return null;
  const project = projectByKey.get(`${latestTouched.environmentId}:${latestTouched.projectId}`);
  const { status } = normalizeShellThreadStatus(latestTouched);
  return {
    environmentId: latestTouched.environmentId,
    threadId: latestTouched.id,
    projectId: latestTouched.projectId,
    project: project?.title ?? String(latestTouched.projectId),
    title: latestTouched.title,
    status,
  };
}

export type HandsFreeLocalCommand = "stop" | "repeat" | "reset" | "exit";

const LOCAL_COMMAND_PATTERNS: ReadonlyArray<{
  readonly command: HandsFreeLocalCommand;
  readonly pattern: RegExp;
}> = [
  { command: "stop", pattern: /^(?:stopp?|halt|abbrechen|cancel)$/i },
  { command: "repeat", pattern: /^(?:wiederholen|nochmal|noch\s+einmal|repeat|say\s+again)$/i },
  {
    command: "reset",
    pattern: /^(?:neues\s+thema|anderes\s+thema|reset|zurücksetzen|new\s+topic|reset\s+topic)$/i,
  },
  {
    command: "exit",
    pattern:
      /^(?:hands[\s-]*free\s+beenden|beenden|exit\s+hands[\s-]*free|stop\s+hands[\s-]*free|close\s+hands[\s-]*free)$/i,
  },
];

/**
 * Matches short local voice commands in the ASR path without an LLM roundtrip.
 */
export function matchLocalVoiceCommand(transcript: string): HandsFreeLocalCommand | null {
  const normalized = transcript
    .trim()
    .replace(/[.!?,;:]+$/g, "")
    .replace(/\s+/g, " ");
  if (normalized.length === 0 || normalized.length > 40) return null;
  for (const entry of LOCAL_COMMAND_PATTERNS) {
    if (entry.pattern.test(normalized)) return entry.command;
  }
  return null;
}

export interface HandsFreeHeaderCounts {
  readonly activeCount: number;
  readonly completedCount: number;
  readonly needsInputCount: number;
}

export function computeHandsFreeHeaderCounts(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly handsFreeProjectMatcher: HandsFreeProjectMatcher;
}): HandsFreeHeaderCounts {
  const hiddenKeys = new Set<string>();
  for (const project of input.projects) {
    if (isHandsFreeProject(project, input.handsFreeProjectMatcher)) {
      hiddenKeys.add(`${project.environmentId}:${project.id}`);
    }
  }
  let activeCount = 0;
  let completedCount = 0;
  let needsInputCount = 0;
  for (const thread of input.threads) {
    if (thread.archivedAt !== null || isSubagentChildShell(thread)) continue;
    if (hiddenKeys.has(`${thread.environmentId}:${thread.projectId}`)) continue;
    if (thread.hasPendingApprovals || thread.hasPendingUserInput) {
      needsInputCount += 1;
    } else if (
      thread.runtime?.status === "running" ||
      thread.runtime?.status === "starting" ||
      thread.runtime?.status === "preparing" ||
      thread.runtime?.status === "queued" ||
      thread.runtime?.status === "waiting"
    ) {
      activeCount += 1;
    } else if (thread.settledAt === null) {
      completedCount += 1;
    }
  }
  return { activeCount, completedCount, needsInputCount };
}
