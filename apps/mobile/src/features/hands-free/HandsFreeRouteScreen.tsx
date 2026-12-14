import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { part, plural, useGT } from "gt-react-native";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { BackHandler, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentThreadShells } from "../../state/threads";
import {
  computeHandsFreeHeaderCounts,
  normalizeShellThreadStatus,
  type HandsFreeActiveThreadRef,
} from "./handsFreeContext";
import { HANDS_FREE_PROJECT_NAME } from "./handsFreeProject";
import { HandsFreeSession } from "./handsFreeSession";
import { normalizeHandsFreePreferences } from "./handsFreeSettings";
import type { HandsFreePhase } from "./handsFreeStateMachine";

export type HandsFreeRouteParams = {
  readonly environmentId?: string;
  readonly threadId?: string;
};

interface PhaseVisual {
  readonly ringClassName: string;
  readonly iconClassName: string;
  readonly labelClassName: string;
  readonly icon: AppSymbolName;
}

function getPhaseVisual(phase: HandsFreePhase): PhaseVisual {
  switch (phase) {
    case "listening":
    case "auto_listen":
      return {
        ringClassName:
          "bg-adaptive-blue-500-a20-blue-400-a15 border-adaptive-blue-300-a50-blue-400-a28",
        iconClassName: "accent-adaptive-blue-600-400",
        labelClassName: "text-adaptive-blue-600-400",
        icon: phase === "auto_listen" ? "waveform" : "mic",
      };
    case "processing_input":
    case "thinking":
      return {
        ringClassName: "bg-adaptive-amber-500-a12-a16 border-adaptive-amber-500-a25-400-a25",
        iconClassName: "accent-adaptive-amber-700-300",
        labelClassName: "text-adaptive-amber-700-300",
        icon: "brain",
      };
    case "speaking":
      return {
        ringClassName: "bg-adaptive-emerald-500-a12-a16 border-adaptive-emerald-600-400",
        iconClassName: "accent-adaptive-emerald-600-400",
        labelClassName: "text-adaptive-emerald-700-300",
        icon: "speaker.wave.2",
      };
    case "ready":
      return {
        ringClassName: "bg-grouped-card border-border",
        iconClassName: "accent-foreground-muted",
        labelClassName: "text-foreground-muted",
        icon: "mic",
      };
  }
}

export function HandsFreeRouteScreen({
  route,
}: StaticScreenProps<HandsFreeRouteParams | undefined>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const projects = useProjects();
  const { environments } = useEnvironments();
  const shells = useAtomValue(environmentThreadShells.liveNavigationThreadShellsAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const prefs = normalizeHandsFreePreferences(
    AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value.handsFree : undefined,
  );

  const [session] = useState(() => {
    const rawEnvId = route.params?.environmentId;
    const rawThreadId = route.params?.threadId;
    let initialActiveThread: HandsFreeActiveThreadRef | null = null;
    if (rawEnvId && rawThreadId) {
      const envId = EnvironmentId.make(rawEnvId);
      const tid = ThreadId.make(rawThreadId);
      const shell = shells.find((entry) => entry.environmentId === envId && entry.id === tid);
      if (shell) {
        const project = projects.find(
          (entry) => entry.environmentId === envId && entry.id === shell.projectId,
        );
        const { status } = normalizeShellThreadStatus(shell);
        initialActiveThread = {
          environmentId: envId,
          threadId: tid,
          projectId: shell.projectId,
          project: project?.title ?? String(shell.projectId),
          title: shell.title,
          status,
        };
      }
    }
    return new HandsFreeSession({
      initialActiveThread,
      onExit: () => {
        if (navigation.canGoBack()) navigation.goBack();
      },
    });
  });

  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const audioLevel = useSyncExternalStore(session.subscribeAudioLevel, session.getAudioLevel);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- activates keep-awake and cleans up native audio/recording ownership on unmount
  useEffect(() => {
    session.activate();
    return () => {
      void session.dispose();
    };
  }, [session]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes audio session cleanly on Android hardware back
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      void session.dispose();
      if (navigation.canGoBack()) navigation.goBack();
      return true;
    });
    return () => subscription.remove();
  }, [navigation, session]);

  const targetEnv =
    environments.find((env) => env.environmentId === prefs.environmentId) ??
    environments.find((env) => env.connection.phase === "connected") ??
    environments[0] ??
    null;
  const connected = targetEnv?.connection.phase === "connected";

  const counts = useMemo(
    () =>
      computeHandsFreeHeaderCounts({
        threads: shells,
        projects,
        handsFreeProjectMatcher: {
          environmentId: prefs.environmentId,
          projectId: prefs.projectId,
        },
      }),
    [shells, projects, prefs.environmentId, prefs.projectId],
  );

  const visual = getPhaseVisual(state.phase);
  const isActivelyRecording = state.phase === "listening" || state.phase === "auto_listen";
  // Static level-driven ring scale only while recording; zero continuous GPU animation when idle.
  const orbScale = isActivelyRecording ? 1 + Math.min(0.18, audioLevel * 0.22) : 1;

  const phaseLabel =
    state.phase === "listening"
      ? gt`Listening`
      : state.phase === "auto_listen"
        ? gt`Listening`
        : state.phase === "processing_input"
          ? gt`Processing`
          : state.phase === "thinking"
            ? gt`Working`
            : state.phase === "speaking"
              ? gt`Speaking`
              : gt`Ready`;

  const tapHint =
    state.phase === "ready"
      ? gt`Tap anywhere to speak`
      : state.phase === "listening" || state.phase === "auto_listen"
        ? gt`Tap anywhere to send`
        : state.phase === "speaking" || state.phase === "thinking"
          ? gt`Tap anywhere to interrupt`
          : gt`Tap anywhere to cancel`;

  const focusLabel = state.activeThread
    ? `${state.activeThread.project} · ${state.activeThread.title}`
    : (state.activeProject ?? HANDS_FREE_PROJECT_NAME);

  const counterText =
    counts.needsInputCount > 0
      ? gt`${plural({ active: counts.activeCount }, { one: part`${{ active: counts.activeCount }} active`, other: part`${{ active: counts.activeCount }} active` })} · ${plural({ waiting: counts.needsInputCount }, { one: part`${{ waiting: counts.needsInputCount }} waiting`, other: part`${{ waiting: counts.needsInputCount }} waiting` })}`
      : gt`${plural({ active: counts.activeCount }, { one: part`${{ active: counts.activeCount }} active`, other: part`${{ active: counts.activeCount }} active` })} · ${plural({ ready: counts.completedCount }, { one: part`${{ ready: counts.completedCount }} ready`, other: part`${{ ready: counts.completedCount }} ready` })}`;

  const handleEnd = () => {
    void session.dispose();
    if (navigation.canGoBack()) navigation.goBack();
  };

  return (
    <View
      className="flex-1 bg-screen"
      style={{
        paddingTop: Math.max(insets.top, 16),
        paddingBottom: Math.max(insets.bottom, 20),
        paddingLeft: Math.max(insets.left, 20),
        paddingRight: Math.max(insets.right, 20),
      }}
    >
      {/* Zone 1: Subtle header */}
      <View className="flex-row items-center justify-between gap-3 py-2">
        <View className="min-w-0 flex-1 gap-0.5">
          <View className="flex-row items-center gap-2">
            <View
              className={cn(
                "h-2.5 w-2.5 rounded-full",
                connected ? "bg-adaptive-emerald-600-400" : "bg-danger-foreground",
              )}
            />
            <Text className="text-xs font-t3-medium text-foreground-muted" numberOfLines={1}>
              {connected ? counterText : gt`Offline`}
            </Text>
          </View>
          <Text className="text-sm font-t3-semibold text-foreground" numberOfLines={1}>
            {focusLabel}
          </Text>
        </View>

        {state.phase === "ready" ? (
          <View className="flex-row items-center gap-2">
            {state.currentThreadId !== null ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`New topic`}
                onPress={() => void session.resetTopic()}
                className="h-11 w-11 items-center justify-center rounded-full border border-border bg-grouped-card active:opacity-75"
              >
                <SymbolView
                  name="arrow.uturn.backward"
                  size={18}
                  tintColorClassName="accent-foreground"
                />
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Hands-Free settings`}
              onPress={() => navigation.navigate("SettingsVoiceHandsFree")}
              className="h-11 w-11 items-center justify-center rounded-full border border-border bg-grouped-card active:opacity-75"
            >
              <SymbolView name="gearshape" size={20} tintColorClassName="accent-foreground" />
            </Pressable>
          </View>
        ) : null}
      </View>

      {/* Zone 2: Full central blind-tap zone */}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${phaseLabel}. ${tapHint}`}
        onPress={() => session.handlePrimaryTap()}
        className="flex-1 items-center justify-center gap-6 px-4"
      >
        <View
          style={{ transform: [{ scale: orbScale }] }}
          className={cn(
            "h-44 w-44 items-center justify-center rounded-full border-2",
            visual.ringClassName,
          )}
        >
          <SymbolView name={visual.icon} size={56} tintColorClassName={visual.iconClassName} />
        </View>

        <Text className={cn("text-xl font-t3-bold tracking-tight", visual.labelClassName)}>
          {phaseLabel}
        </Text>

        <View className="min-h-16 w-full max-w-md items-center justify-center px-2">
          {state.error ? (
            <Text
              numberOfLines={2}
              className="text-center text-lg font-t3-medium text-danger-foreground"
            >
              {state.error}
            </Text>
          ) : state.subtitle ? (
            <Text numberOfLines={2} className="text-center text-2xl font-t3-medium text-foreground">
              {state.subtitle}
            </Text>
          ) : (
            <Text
              numberOfLines={2}
              className="text-center text-lg font-t3-regular text-foreground-muted"
            >
              {state.muted ? gt`Auto-listen paused` : gt`Ready for your voice`}
            </Text>
          )}
        </View>

        <Text className="text-sm font-t3-medium text-foreground-muted" numberOfLines={1}>
          {tapHint}
        </Text>
      </Pressable>

      {/* Zone 3: Two large blind-hittable footer buttons */}
      <View className="flex-row items-center gap-3 pt-2">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: state.muted }}
          accessibilityLabel={state.muted ? gt`Resume auto-listen` : gt`Mute auto-listen`}
          onPress={() => session.toggleMute()}
          className={cn(
            "min-h-16 flex-1 flex-row items-center justify-center gap-2.5 rounded-2xl border px-4 active:opacity-80",
            state.muted ? "border-warning-border bg-warning" : "border-border bg-grouped-card",
          )}
        >
          <SymbolView
            name={state.muted ? "play.fill" : "pause.fill"}
            size={20}
            tintColorClassName={state.muted ? "accent-warning-foreground" : "accent-foreground"}
          />
          <Text
            className={cn(
              "text-base font-t3-semibold",
              state.muted ? "text-warning-foreground" : "text-foreground",
            )}
          >
            {state.muted
              ? gt({ context: "verb, resume hands-free auto-listen" })`Resume`
              : gt({ context: "verb, pause hands-free auto-listen" })`Mute`}
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt({ context: "verb, exit hands-free session" })`End`}
          onPress={handleEnd}
          className="min-h-16 flex-1 flex-row items-center justify-center gap-2.5 rounded-2xl border border-danger-border bg-danger px-4 active:opacity-80"
        >
          <SymbolView name="xmark" size={20} tintColorClassName="accent-danger-foreground" />
          <Text className="text-base font-t3-semibold text-danger-foreground">
            {gt({ context: "verb, exit hands-free session" })`End`}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
