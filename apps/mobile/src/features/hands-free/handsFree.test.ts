import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildAndroidAutoSnapshot,
  dispatchHandsFreeCarCommand,
  shouldRunHandsFreeForegroundService,
} from "./handsFreeAndroidAutoSnapshot";
import {
  buildHandsFreeContextPayload,
  evaluateHandsFreeContextReset,
  extractTouchedThreadFromRun,
  HANDS_FREE_CONTEXT_RESET_POLICY,
  matchLocalVoiceCommand,
} from "./handsFreeContext";
import {
  filterThreadsForHandsFreeVisibility,
  HANDS_FREE_PROJECT_NAME,
} from "./handsFreeProjectModel";
import {
  modelSupportsAudioInput,
  resolveDefaultHandsFreeModelSelection,
  resolveEffectiveHandsFreeInputMode,
  resolveHandsFreeLanguages,
  sanitizeHandsFreePreferences,
} from "./handsFreeSettings";
import { createInitialHandsFreeState, reduceHandsFreeState } from "./handsFreeStateMachine";
import { sanitizeTextForSpeech } from "./ttsSanitizer";
import { HandsFreeVad } from "./vad";

const envId = EnvironmentId.make("env_local");
const hfProjectId = ProjectId.make("proj_hf");
const projA = ProjectId.make("proj_a");
const projB = ProjectId.make("proj_b");
const thr1 = ThreadId.make("thr_1");
const thr2 = ThreadId.make("thr_2");
const thrHf = ThreadId.make("thr_hf");
const run1 = RunId.make("run_1");

describe("sanitizeTextForSpeech", () => {
  it("strips Markdown links, code fences, backticks, headings, and emphasis for natural TTS", () => {
    const raw = [
      "## Ergebnis",
      "",
      "Der Thread [Auth Token Refresh Fix](t3-thread://v2/env_local/thr_1) ist **fertig**.",
      "- Alle `60 Tests` in `AuthService.ts` sind *grün*.",
      "```ts",
      "const secret = 123;",
      "```",
      "Details unter https://example.com/pr/42",
    ].join("\n");

    expect(sanitizeTextForSpeech(raw)).toBe(
      "Ergebnis Der Thread Auth Token Refresh Fix ist fertig. Alle 60 Tests in AuthService.ts sind grün. Details unter",
    );
  });

  it("preserves identifiers with single underscores while stripping double-underscore bold", () => {
    expect(sanitizeTextForSpeech("Nutze __t3_thread_read__ im Modus full_access.")).toBe(
      "Nutze t3_thread_read im Modus full_access.",
    );
  });
});

describe("HandsFreeStateMachine", () => {
  it("walks the full Ready -> Listening -> ProcessingInput -> Thinking -> Speaking -> AutoListen -> Ready loop", () => {
    let state = createInitialHandsFreeState({ autoListenEnabled: true });
    expect(state.phase).toBe("ready");

    state = reduceHandsFreeState(state, { type: "START_LISTENING" });
    expect(state.phase).toBe("listening");

    state = reduceHandsFreeState(state, { type: "INPUT_CAPTURED", subtitle: "Transcribing…" });
    expect(state.phase).toBe("processing_input");

    state = reduceHandsFreeState(state, {
      type: "SUBMIT_TO_ASSISTANT",
      subtitle: "Was läuft gerade?",
    });
    expect(state.phase).toBe("thinking");

    state = reduceHandsFreeState(state, {
      type: "REPLY_READY",
      spokenText: "Zwei Threads laufen noch.",
      threadId: thrHf,
      usedTokens: 12_400,
      nowMs: 1_000,
      touchedThread: {
        environmentId: envId,
        threadId: thr1,
        projectId: projA,
        project: "t3code",
        title: "Auth Fix",
        status: "running",
      },
    });
    expect(state.phase).toBe("speaking");
    expect(state.turnsInCurrentThread).toBe(1);
    expect(state.usedTokens).toBe(12_400);
    expect(state.activeProject).toBe("t3code");
    expect(state.activeThread?.threadId).toBe(thr1);

    state = reduceHandsFreeState(state, { type: "SPEECH_FINISHED" });
    expect(state.phase).toBe("auto_listen");

    state = reduceHandsFreeState(state, { type: "NO_SPEECH" });
    expect(state.phase).toBe("ready");
  });

  it("supports barge-in from Speaking and Thinking and pauses AutoListen when muted", () => {
    let state = createInitialHandsFreeState({ autoListenEnabled: true });
    state = reduceHandsFreeState(state, { type: "START_LISTENING" });
    state = reduceHandsFreeState(state, { type: "INPUT_CAPTURED" });
    state = reduceHandsFreeState(state, { type: "SUBMIT_TO_ASSISTANT" });
    expect(state.phase).toBe("thinking");

    state = reduceHandsFreeState(state, { type: "BARGE_IN" });
    expect(state.phase).toBe("listening");

    state = reduceHandsFreeState(state, { type: "INPUT_CAPTURED" });
    state = reduceHandsFreeState(state, { type: "SUBMIT_TO_ASSISTANT" });
    state = reduceHandsFreeState(state, {
      type: "REPLY_READY",
      spokenText: "Fertig.",
      threadId: thrHf,
      usedTokens: 9_000,
      nowMs: 2_000,
    });
    expect(state.phase).toBe("speaking");

    // Barge-in during Speaking jumps straight back to Listening.
    state = reduceHandsFreeState(state, { type: "BARGE_IN" });
    expect(state.phase).toBe("listening");

    // Muting skips AutoListen after Speaking finishes.
    state = reduceHandsFreeState(state, { type: "TOGGLE_MUTE" });
    state = reduceHandsFreeState(state, { type: "INPUT_CAPTURED" });
    state = reduceHandsFreeState(state, { type: "SUBMIT_TO_ASSISTANT" });
    state = reduceHandsFreeState(state, {
      type: "REPLY_READY",
      spokenText: "Ok.",
      threadId: thrHf,
      usedTokens: 10_000,
      nowMs: 3_000,
    });
    state = reduceHandsFreeState(state, { type: "SPEECH_FINISHED" });
    expect(state.phase).toBe("ready");
  });

  it("marks pendingProjectSwitch when touched thread switches project and resets counters on RESET_THREAD", () => {
    let state = createInitialHandsFreeState();
    state = reduceHandsFreeState(state, { type: "START_LISTENING" });
    state = reduceHandsFreeState(state, { type: "INPUT_CAPTURED" });
    state = reduceHandsFreeState(state, { type: "SUBMIT_TO_ASSISTANT" });
    state = reduceHandsFreeState(state, {
      type: "REPLY_READY",
      spokenText: "Turn 1",
      threadId: thrHf,
      usedTokens: 10_000,
      nowMs: 1_000,
      touchedThread: {
        environmentId: envId,
        threadId: thr1,
        projectId: projA,
        project: "t3code",
        title: "A",
        status: "completed",
      },
    });
    expect(state.pendingProjectSwitch).toBe(false);

    state = reduceHandsFreeState(state, { type: "SPEECH_FINISHED" });
    state = reduceHandsFreeState(state, { type: "INPUT_CAPTURED" });
    state = reduceHandsFreeState(state, { type: "SUBMIT_TO_ASSISTANT" });
    state = reduceHandsFreeState(state, {
      type: "REPLY_READY",
      spokenText: "Turn 2",
      threadId: thrHf,
      usedTokens: 15_000,
      nowMs: 2_000,
      touchedThread: {
        environmentId: envId,
        threadId: thr2,
        projectId: projB,
        project: "EvenBetterArcheology",
        title: "Loot table",
        status: "needs_input",
      },
    });
    expect(state.pendingProjectSwitch).toBe(true);
    expect(state.activeProject).toBe("EvenBetterArcheology");
    expect(state.turnsInCurrentThread).toBe(2);

    state = reduceHandsFreeState(state, { type: "RESET_THREAD" });
    expect(state.currentThreadId).toBeNull();
    expect(state.turnsInCurrentThread).toBe(0);
    expect(state.usedTokens).toBe(0);
    expect(state.pendingProjectSwitch).toBe(false);
    // Focus stays preserved for the fresh thread unless clearFocus is requested.
    expect(state.activeProject).toBe("EvenBetterArcheology");
  });

  it("updates activeThread and marks project switch via SET_ACTIVE_THREAD", () => {
    let state = createInitialHandsFreeState();
    state = reduceHandsFreeState(state, { type: "START_LISTENING" });
    state = reduceHandsFreeState(state, { type: "INPUT_CAPTURED" });
    state = reduceHandsFreeState(state, { type: "SUBMIT_TO_ASSISTANT" });
    state = reduceHandsFreeState(state, {
      type: "REPLY_READY",
      spokenText: "Turn 1",
      threadId: thrHf,
      usedTokens: 5_000,
      nowMs: 1_000,
      touchedThread: {
        environmentId: envId,
        threadId: thr1,
        projectId: projA,
        project: "t3code",
        title: "Auth Fix",
        status: "running",
      },
    });
    expect(state.pendingProjectSwitch).toBe(false);

    state = reduceHandsFreeState(state, {
      type: "SET_ACTIVE_THREAD",
      thread: {
        environmentId: envId,
        threadId: thr2,
        projectId: projB,
        project: "EvenBetterArcheology",
        title: "Loot table",
        status: "needs_input",
      },
      subtitle: "Focused Loot table",
    });
    expect(state.activeThread?.threadId).toBe(thr2);
    expect(state.activeProject).toBe("EvenBetterArcheology");
    expect(state.pendingProjectSwitch).toBe(true);
    expect(state.subtitle).toBe("Focused Loot table");
  });
});

describe("evaluateHandsFreeContextReset", () => {
  it("preserves prompt cache on short cross-project glances (< 3 turns and <= 25k tokens)", () => {
    expect(
      evaluateHandsFreeContextReset({
        hasExistingThread: true,
        turnsInCurrentThread: 2,
        usedTokens: 20_000,
        idleMs: 30_000,
        projectSwitched: true,
      }),
    ).toEqual({ shouldReset: false, reason: null });
  });

  it("resets on sustained project switch (>= 3 turns or > 25k tokens)", () => {
    expect(
      evaluateHandsFreeContextReset({
        hasExistingThread: true,
        turnsInCurrentThread: HANDS_FREE_CONTEXT_RESET_POLICY.projectSwitchMinTurns,
        usedTokens: 12_000,
        idleMs: 10_000,
        projectSwitched: true,
      }),
    ).toEqual({ shouldReset: true, reason: "project-switch" });

    expect(
      evaluateHandsFreeContextReset({
        hasExistingThread: true,
        turnsInCurrentThread: 1,
        usedTokens: HANDS_FREE_CONTEXT_RESET_POLICY.projectSwitchMinUsedTokens + 1,
        idleMs: 10_000,
        projectSwitched: true,
      }),
    ).toEqual({ shouldReset: true, reason: "project-switch" });
  });

  it("resets on turn limit (>= 8), token limit (> 35k), idle (>= 5 min), or explicit reset", () => {
    expect(
      evaluateHandsFreeContextReset({
        hasExistingThread: true,
        turnsInCurrentThread: HANDS_FREE_CONTEXT_RESET_POLICY.maxTurns,
        usedTokens: 15_000,
        idleMs: 1_000,
        projectSwitched: false,
      }),
    ).toEqual({ shouldReset: true, reason: "turn-limit" });

    expect(
      evaluateHandsFreeContextReset({
        hasExistingThread: true,
        turnsInCurrentThread: 4,
        usedTokens: HANDS_FREE_CONTEXT_RESET_POLICY.maxUsedTokens + 500,
        idleMs: 1_000,
        projectSwitched: false,
      }),
    ).toEqual({ shouldReset: true, reason: "token-limit" });

    expect(
      evaluateHandsFreeContextReset({
        hasExistingThread: true,
        turnsInCurrentThread: 1,
        usedTokens: 8_000,
        idleMs: HANDS_FREE_CONTEXT_RESET_POLICY.idleTimeoutMs,
        projectSwitched: false,
      }),
    ).toEqual({ shouldReset: true, reason: "idle" });

    expect(
      evaluateHandsFreeContextReset({
        hasExistingThread: false,
        turnsInCurrentThread: 0,
        usedTokens: 0,
        idleMs: 0,
        projectSwitched: false,
        explicitReset: true,
      }),
    ).toEqual({ shouldReset: true, reason: "explicit" });
  });
});

describe("HandsFree context snapshot, tool tracking, local commands, and thread filtering", () => {
  it("excludes Hands-Free project threads and subagent children from snapshot and Home filter", () => {
    const projects = [
      { id: hfProjectId, environmentId: envId, title: HANDS_FREE_PROJECT_NAME },
      { id: projA, environmentId: envId, title: "t3code" },
    ];
    const threads = [
      {
        id: thrHf,
        environmentId: envId,
        projectId: hfProjectId,
        title: "Hands-Free",
        status: "completed",
        updatedAt: 9_900,
      },
      {
        id: thr1,
        environmentId: envId,
        projectId: projA,
        title: "Auth Fix",
        status: "running",
        updatedAt: 9_500,
      },
      {
        id: thr2,
        environmentId: envId,
        projectId: projA,
        title: "Child worker",
        status: "running",
        updatedAt: 9_800,
        isSubagentChild: true,
      },
    ];

    const payload = buildHandsFreeContextPayload({
      responseLanguage: "de-DE",
      inputMode: "acp-audio",
      activeProject: "t3code",
      activeThread: null,
      threads,
      projects,
      handsFreeProjectMatcher: { environmentId: envId, projectId: hfProjectId },
      nowMs: 10_000,
    });
    expect(payload.threads.map((thread) => thread.id)).toEqual([thr1]);
    expect(payload.handsFree.responseLanguage).toBe("de-DE");
    expect(payload.handsFree.inputMode).toBe("acp-audio");

    const filtered = filterThreadsForHandsFreeVisibility({
      threads,
      projects,
      matcher: { environmentId: envId, projectId: hfProjectId },
      hideHandsFreeProject: true,
      explicitlyScopedToProject: false,
    });
    expect(filtered.map((thread) => thread.id)).toEqual([thr1, thr2]);

    const revealed = filterThreadsForHandsFreeVisibility({
      threads,
      projects,
      matcher: { environmentId: envId, projectId: hfProjectId },
      hideHandsFreeProject: true,
      explicitlyScopedToProject: true,
    });
    expect(revealed.map((thread) => thread.id)).toEqual([thrHf, thr1, thr2]);
  });

  it("extracts the latest touched non-Hands-Free thread from targeted MCP tool calls", () => {
    const projection = {
      turnItems: [
        {
          id: "item_1",
          runId: run1,
          ordinal: 1,
          type: "dynamic_tool",
          toolName: "t3_thread_read",
          input: { threadId: thr1, limit: 2, maxCharsPerItem: 2500 },
        },
        {
          id: "item_2",
          runId: run1,
          ordinal: 2,
          type: "dynamic_tool",
          toolName: "t3_thread_send",
          input: { threadId: thr2, message: "Add unit test" },
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;

    const touched = extractTouchedThreadFromRun({
      projection,
      runId: run1,
      threads: [
        {
          id: thr1,
          environmentId: envId,
          projectId: projA,
          title: "Auth Fix",
          runtime: { status: "idle" },
          latestRun: { status: "completed" },
          hasPendingApprovals: false,
          hasPendingUserInput: false,
          settledAt: null,
        },
        {
          id: thr2,
          environmentId: envId,
          projectId: projB,
          title: "Loot table",
          runtime: { status: "running" },
          latestRun: { status: "running" },
          hasPendingApprovals: false,
          hasPendingUserInput: false,
          settledAt: null,
        },
      ] as unknown as Parameters<typeof extractTouchedThreadFromRun>[0]["threads"],
      projects: [
        { id: projA, environmentId: envId, title: "t3code" },
        { id: projB, environmentId: envId, title: "EvenBetterArcheology" },
      ] as unknown as Parameters<typeof extractTouchedThreadFromRun>[0]["projects"],
      handsFreeProjectMatcher: { environmentId: envId, projectId: hfProjectId },
    });

    expect(touched).toMatchObject({
      threadId: thr2,
      projectId: projB,
      project: "EvenBetterArcheology",
      title: "Loot table",
      status: "running",
    });
  });

  it("matches local DE/EN voice commands without false-matching normal prompts", () => {
    expect(matchLocalVoiceCommand("Stopp!")).toBe("stop");
    expect(matchLocalVoiceCommand("Wiederholen")).toBe("repeat");
    expect(matchLocalVoiceCommand("Neues Thema.")).toBe("reset");
    expect(matchLocalVoiceCommand("Hands-Free beenden")).toBe("exit");
    expect(matchLocalVoiceCommand("New topic")).toBe("reset");
    expect(
      matchLocalVoiceCommand("Sag dem Auth-Thread er soll ein neues Thema recherchieren"),
    ).toBeNull();
  });
});

describe("HandsFreeVad", () => {
  it("calibrates noise floor, detects speech, and fires end_of_speech after 1.6s silence", () => {
    const vad = new HandsFreeVad();
    // 4 ambient noise samples (~ -48 dB)
    for (let t = 80; t <= 320; t += 80) {
      expect(vad.pushSample({ durationMillis: t, metering: -48, mode: "listening" }).decision).toBe(
        "continue",
      );
    }
    expect(vad.hasDetectedSpeech).toBe(false);

    // 400 ms of speech (~ -12 dB)
    for (let t = 400; t <= 800; t += 80) {
      expect(vad.pushSample({ durationMillis: t, metering: -12, mode: "listening" }).decision).toBe(
        "continue",
      );
    }
    expect(vad.hasDetectedSpeech).toBe(true);

    // Silence up to 1520 ms after last speech (800 + 1520 = 2320) -> still continue
    expect(
      vad.pushSample({ durationMillis: 2_320, metering: -50, mode: "listening" }).decision,
    ).toBe("continue");
    // At 1600 ms silence (800 + 1600 = 2400) -> end_of_speech
    expect(
      vad.pushSample({ durationMillis: 2_400, metering: -50, mode: "listening" }).decision,
    ).toBe("end_of_speech");
  });

  it("times out AutoListen cleanly when no speech arrives within 8s", () => {
    const vad = new HandsFreeVad();
    expect(
      vad.pushSample({ durationMillis: 7_920, metering: -52, mode: "auto_listen" }).decision,
    ).toBe("continue");
    expect(
      vad.pushSample({ durationMillis: 8_000, metering: -52, mode: "auto_listen" }).decision,
    ).toBe("no_speech_timeout");
  });

  it("handles steady highway roar without false triggers and ends speech cleanly after speaking", () => {
    const vad = new HandsFreeVad();
    // 1.2s of steady highway road noise (~ -24 dB with slight jitter)
    for (let t = 80; t <= 1_200; t += 80) {
      const roadDb = -24 + ((t / 80) % 2 === 0 ? 0.8 : -0.8);
      expect(
        vad.pushSample({ durationMillis: t, metering: roadDb, mode: "listening" }).decision,
      ).toBe("continue");
    }
    expect(vad.hasDetectedSpeech).toBe(false);
    expect(vad.noiseFloor).toBeGreaterThan(0.2);

    // Driver speaks loudly over road noise (-8 dB) with a brief syllable dip (-16 dB) held by hysteresis
    const speechProfile = [-9, -8, -10, -16, -9, -8];
    let t = 1_280;
    for (const db of speechProfile) {
      expect(vad.pushSample({ durationMillis: t, metering: db, mode: "listening" }).decision).toBe(
        "continue",
      );
      t += 80;
    }
    expect(vad.hasDetectedSpeech).toBe(true);

    // Driver stops speaking while highway roar (-24 dB) continues -> end_of_speech after ~1.6s
    let ended = false;
    for (let i = 0; i < 25; i += 1) {
      const roadDb = -24 + (i % 2 === 0 ? 0.5 : -0.5);
      const res = vad.pushSample({ durationMillis: t, metering: roadDb, mode: "listening" });
      if (res.decision === "end_of_speech") {
        ended = true;
        break;
      }
      t += 80;
    }
    expect(ended).toBe(true);
  });

  it("rejects isolated road bumps and wind gusts instead of confirming speech", () => {
    const vad = new HandsFreeVad();
    let t = 80;
    // Calibrate on city driving (-32 dB)
    for (let i = 0; i < 4; i += 1) {
      vad.pushSample({ durationMillis: t, metering: -32, mode: "auto_listen" });
      t += 80;
    }
    // Five isolated 80ms road bumps separated by 1s of road noise
    for (let bump = 0; bump < 5; bump += 1) {
      vad.pushSample({ durationMillis: t, metering: -10, mode: "auto_listen" });
      t += 80;
      for (let quiet = 0; quiet < 12; quiet += 1) {
        vad.pushSample({ durationMillis: t, metering: -32, mode: "auto_listen" });
        t += 80;
      }
    }
    expect(vad.hasDetectedSpeech).toBe(false);
    const timeoutRes = vad.pushSample({
      durationMillis: 8_080,
      metering: -32,
      mode: "auto_listen",
    });
    expect(timeoutRes.decision).toBe("no_speech_timeout");
  });

  it("adapts to rising highway noise after speaking at a quiet stop so recording does not hang", () => {
    const vad = new HandsFreeVad();
    let t = 80;
    // Quiet stop at traffic light (-48 dB)
    for (let i = 0; i < 4; i += 1) {
      vad.pushSample({ durationMillis: t, metering: -48, mode: "listening" });
      t += 80;
    }
    // Driver speaks (-10 dB) for 400ms
    for (let i = 0; i < 5; i += 1) {
      vad.pushSample({ durationMillis: t, metering: -10, mode: "listening" });
      t += 80;
    }
    expect(vad.hasDetectedSpeech).toBe(true);

    // Car accelerates onto highway (-22 dB steady roar, higher than initial -48 dB threshold!)
    let decision: string = "continue";
    for (let i = 0; i < 50; i += 1) {
      const roadDb = -22 + (i % 2 === 0 ? 0.5 : -0.5);
      const res = vad.pushSample({ durationMillis: t, metering: roadDb, mode: "listening" });
      decision = res.decision;
      if (decision !== "continue") break;
      t += 80;
    }
    expect(decision).toBe("end_of_speech");
  });
});

describe("Android Auto snapshot, foreground service policy, and command bridge", () => {
  it("builds a prioritized, max-6 Android Auto snapshot excluding Hands-Free and subagent threads", () => {
    const projects = [
      { id: hfProjectId, environmentId: envId, title: HANDS_FREE_PROJECT_NAME },
      { id: projA, environmentId: envId, title: "t3code" },
      { id: projB, environmentId: envId, title: "EvenBetterArcheology" },
    ] as unknown as Parameters<typeof buildAndroidAutoSnapshot>[0]["projects"];

    const makeShell = (
      id: string,
      projectId: ProjectId,
      title: string,
      opts: {
        running?: boolean;
        needsInput?: boolean;
        failed?: boolean;
        updatedAt?: string;
        subagent?: boolean;
      } = {},
    ) => ({
      id: ThreadId.make(id),
      environmentId: envId,
      projectId,
      title,
      updatedAt: opts.updatedAt ?? "2026-12-14T20:00:00.000Z",
      archivedAt: null,
      settledAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: opts.needsInput ?? false,
      runtime: { status: opts.running ? "running" : opts.failed ? "failed" : "idle" },
      latestRun: { status: opts.failed ? "failed" : "completed" },
      lineage: { relationshipToParent: opts.subagent ? "subagent" : null },
    });

    const threads = [
      makeShell("thr_hf_1", hfProjectId, "Hands-Free", { running: true }),
      makeShell("thr_sub", projA, "Subagent worker", { running: true, subagent: true }),
      makeShell("thr_done_old", projA, "Old completed", {
        updatedAt: "2026-12-14T18:00:00.000Z",
      }),
      makeShell("thr_run_1", projA, "Running worker", {
        running: true,
        updatedAt: "2026-12-14T19:00:00.000Z",
      }),
      makeShell("thr_wait_1", projB, "Waiting worker", {
        needsInput: true,
        updatedAt: "2026-12-14T19:30:00.000Z",
      }),
      makeShell("thr_fail_1", projA, "Failed build", {
        failed: true,
        updatedAt: "2026-12-14T19:20:00.000Z",
      }),
      makeShell("thr_done_1", projA, "Recent 1", { updatedAt: "2026-12-14T20:10:00.000Z" }),
      makeShell("thr_done_2", projA, "Recent 2", { updatedAt: "2026-12-14T20:09:00.000Z" }),
      makeShell("thr_done_3", projA, "Recent 3", { updatedAt: "2026-12-14T20:08:00.000Z" }),
    ] as unknown as Parameters<typeof buildAndroidAutoSnapshot>[0]["threads"];

    const state = reduceHandsFreeState(createInitialHandsFreeState(), {
      type: "SET_ACTIVE_THREAD",
      thread: {
        environmentId: envId,
        threadId: ThreadId.make("thr_run_1"),
        projectId: projA,
        project: "t3code",
        title: "Running worker",
        status: "running",
      },
      subtitle: "All unit tests passed.",
    });

    const snapshot = buildAndroidAutoSnapshot({
      enabled: true,
      connected: true,
      state,
      threads,
      projects,
      handsFreeProjectMatcher: { environmentId: envId, projectId: hfProjectId },
    });

    expect(snapshot.enabled).toBe(true);
    expect(snapshot.connected).toBe(true);
    expect(snapshot.headerTitle).toBe("t3code · 1 waiting");
    expect(snapshot.phaseLabel).toBe("Ready");
    expect(snapshot.labels.primaryAction).toBe("Speak");
    expect(snapshot.threads).toHaveLength(6);
    expect(snapshot.threads.map((item) => item.threadId)).toEqual([
      "thr_wait_1",
      "thr_run_1",
      "thr_fail_1",
      "thr_done_1",
      "thr_done_2",
      "thr_done_3",
    ]);
    expect(snapshot.threads[1]?.isFocused).toBe(true);
  });

  it("gates foreground service and car commands behind the Labs handsFreeEnabled flag", () => {
    expect(
      shouldRunHandsFreeForegroundService({
        handsFreeEnabled: false,
        phoneSurfaceAttached: true,
        carConnected: true,
        phase: "listening",
      }),
    ).toBe(false);
    expect(
      shouldRunHandsFreeForegroundService({
        handsFreeEnabled: true,
        phoneSurfaceAttached: false,
        carConnected: true,
        phase: "ready",
      }),
    ).toBe(true);
    expect(
      shouldRunHandsFreeForegroundService({
        handsFreeEnabled: true,
        phoneSurfaceAttached: false,
        carConnected: false,
        phase: "ready",
      }),
    ).toBe(false);

    const handlers = {
      isEnabled: vi.fn(() => false),
      onPrimaryTap: vi.fn(),
      onToggleMute: vi.fn(),
      onResetTopic: vi.fn(),
      onSelectThread: vi.fn(),
      onCancel: vi.fn(),
      onEndSession: vi.fn(),
      onRepublish: vi.fn(),
    };

    expect(dispatchHandsFreeCarCommand({ command: "primary_tap" }, handlers)).toBe(false);
    expect(handlers.onPrimaryTap).not.toHaveBeenCalled();
    expect(handlers.onRepublish).toHaveBeenCalledTimes(1);

    handlers.isEnabled.mockReturnValue(true);
    expect(dispatchHandsFreeCarCommand({ command: "primary_tap" }, handlers)).toBe(true);
    expect(dispatchHandsFreeCarCommand({ command: "toggle_mute" }, handlers)).toBe(true);
    expect(dispatchHandsFreeCarCommand({ command: "reset_topic" }, handlers)).toBe(true);
    expect(
      dispatchHandsFreeCarCommand(
        { command: "select_thread", environmentId: "env_local", threadId: "thr_1" },
        handlers,
      ),
    ).toBe(true);
    expect(handlers.onPrimaryTap).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleMute).toHaveBeenCalledTimes(1);
    expect(handlers.onResetTopic).toHaveBeenCalledTimes(1);
    expect(handlers.onSelectThread).toHaveBeenCalledWith("env_local", "thr_1");
  });
});

describe("HandsFree settings resolution", () => {
  const mockServerConfig = {
    providers: [
      {
        instanceId: ProviderInstanceId.make("agy-1"),
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [
          {
            slug: "gemini-4-hydrogen",
            name: "Gemini 4 Hydrogen",
            isCustom: false,
            supportsAudioInput: true,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  label: "Thinking Level",
                  type: "select",
                  role: "reasoning",
                  currentValue: "high",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
          {
            slug: "claude-sonnet",
            name: "Claude Sonnet",
            isCustom: false,
            capabilities: null,
          },
        ],
      },
    ],
  } as unknown as ServerConfig;

  it("defaults Antigravity to gemini-4-hydrogen with thought_level medium and ACP audio", () => {
    const selection = resolveDefaultHandsFreeModelSelection(mockServerConfig);
    expect(selection).toEqual({
      instanceId: ProviderInstanceId.make("agy-1"),
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "medium" }],
    });
    expect(modelSupportsAudioInput(mockServerConfig, selection)).toBe(true);
    expect(resolveEffectiveHandsFreeInputMode("auto", true)).toBe("acp-audio");
    expect(resolveEffectiveHandsFreeInputMode("asr", true)).toBe("asr");
    expect(resolveEffectiveHandsFreeInputMode("acp-audio", false)).toBe("asr");
  });

  it("couples ASR and TTS languages to Hands-Free language by default and allows independent overrides", () => {
    expect(
      resolveHandsFreeLanguages(
        { responseLanguage: "de-DE", asrLanguage: null, ttsLanguage: null },
        "en",
      ),
    ).toEqual({
      responseLanguage: "de-DE",
      asrSpeechLanguage: "de",
      ttsLanguage: "de-DE",
    });

    expect(
      resolveHandsFreeLanguages(
        { responseLanguage: "de-DE", asrLanguage: "en-US", ttsLanguage: "fr-FR" },
        "de",
      ),
    ).toEqual({
      responseLanguage: "de-DE",
      asrSpeechLanguage: "en",
      ttsLanguage: "fr-FR",
    });
  });

  it("sanitizes stored Hands-Free preferences cleanly", () => {
    const sanitized = sanitizeHandsFreePreferences({
      environmentId: envId,
      projectId: hfProjectId,
      hideProjectInThreadList: false,
      responseLanguage: "de-DE",
      asrLanguage: null,
      ttsLanguage: "en-US",
      inputMode: "acp-audio",
      autoListen: true,
    });
    expect(sanitized).toEqual({
      environmentId: envId,
      projectId: hfProjectId,
      hideProjectInThreadList: false,
      responseLanguage: "de-DE",
      asrLanguage: null,
      ttsLanguage: "en-US",
      inputMode: "acp-audio",
      autoListen: true,
    });
  });
});
