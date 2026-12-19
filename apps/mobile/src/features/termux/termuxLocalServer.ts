import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as SecureStore from "expo-secure-store";
import { getMessages, msg } from "gt-react-native";

import { environmentCatalog } from "../../connection/catalog";
import type { SavedRemoteConnection } from "../../lib/connection";
import { appAtomRegistry } from "../../state/atom-registry";
import { pairEnvironment } from "../../state/use-remote-environment-registry";
import {
  armTermuxServerLifecycle,
  disarmTermuxServerLifecycle,
  getTermuxBridgeStatus,
  runTermuxCommand,
  type TermuxRunCommandResult,
} from "./nativeTermuxBridge";
import {
  buildLocalT3ServerOrigin,
  findSavedLocalhostEnvironmentId,
  parsePairingCreateOutput,
} from "./termuxLocalServerLogic";
import {
  buildTermuxT3PairingCommand,
  buildTermuxT3ServerLaunchCommand,
  buildTermuxT3ServerStopCommand,
  buildTermuxT3WakeLockEnsureCommand,
  DEFAULT_TERMUX_T3_SERVER_PORT,
  TERMUX_HOME,
} from "./termuxPtyBridgeScript";

const WELL_KNOWN_ENVIRONMENT_PATH = "/.well-known/t3/environment";
const SERVER_START_POLL_ATTEMPTS = 30;
const SERVER_START_POLL_INTERVAL_MS = 400;
const AUTO_MANAGE_STORAGE_KEY = "t3code.termux.auto-manage-server";

let cachedAutoManageServer = true;
let autoManageHydrated = false;
const autoManageListeners = new Set<() => void>();

export function getTermuxAutoManageServerSnapshot(): boolean {
  return cachedAutoManageServer;
}

export function subscribeTermuxAutoManageServer(listener: () => void): () => void {
  autoManageListeners.add(listener);
  return () => {
    autoManageListeners.delete(listener);
  };
}

export async function hydrateTermuxAutoManageServer(): Promise<boolean> {
  if (autoManageHydrated) return cachedAutoManageServer;
  try {
    const stored = await SecureStore.getItemAsync(AUTO_MANAGE_STORAGE_KEY);
    if (stored === "0") {
      cachedAutoManageServer = false;
    } else if (stored === "1") {
      cachedAutoManageServer = true;
    }
  } catch {
    // Keep default enabled when secure store is unavailable in tests or unsupported environments.
  }
  autoManageHydrated = true;
  autoManageListeners.forEach((listener) => listener());
  return cachedAutoManageServer;
}

export async function setTermuxAutoManageServer(enabled: boolean): Promise<void> {
  cachedAutoManageServer = enabled;
  autoManageHydrated = true;
  if (!enabled) {
    ensuredWakeLockForRunningServer = false;
    disarmTermuxServerLifecycle();
  }
  autoManageListeners.forEach((listener) => listener());
  try {
    await SecureStore.setItemAsync(AUTO_MANAGE_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // Best-effort persistence.
  }
}

export interface LocalT3ServerDescriptor {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverVersion: string;
}

export type EnsureLocalTermuxServerResult =
  | {
      readonly status: "paired";
      readonly environmentId: EnvironmentId;
      readonly origin: string;
      readonly startedServer: boolean;
    }
  | {
      readonly status: "already_connected";
      readonly environmentId: EnvironmentId | null;
      readonly origin: string;
      readonly startedServer: boolean;
    }
  | {
      readonly status: "unavailable";
      readonly reason: "unsupported" | "not_installed" | "permission_denied";
    }
  | {
      readonly status: "not_running";
      readonly origin: string;
    }
  | {
      readonly status: "failed";
      readonly origin: string;
      readonly error: string;
    };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function probeLocalT3ServerDescriptor(
  port = DEFAULT_TERMUX_T3_SERVER_PORT,
  timeoutMs = 800,
): Promise<LocalT3ServerDescriptor | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(
      `${buildLocalT3ServerOrigin(port)}${WELL_KNOWN_ENVIRONMENT_PATH}`,
      {
        method: "GET",
        signal: controller.signal,
      },
    );
    if (!response.ok) return null;
    const parsed: unknown = await response.json();
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.environmentId !== "string" || record.environmentId.length === 0) {
      return null;
    }
    return {
      environmentId: record.environmentId as EnvironmentId,
      label:
        typeof record.label === "string" && record.label.length > 0 ? record.label : "localhost",
      serverVersion: typeof record.serverVersion === "string" ? record.serverVersion : "",
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function reconnectSavedEnvironment(environmentId: EnvironmentId): void {
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  if (catalog.entries.get(environmentId)?.enabled === false) {
    return;
  }
  void runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId, {
    reportFailure: false,
  });
}

let inFlightEnsure: Promise<EnsureLocalTermuxServerResult> | null = null;
let ensuredWakeLockForRunningServer = false;

async function runEnsureAndPairLocalTermuxServer(options: {
  readonly port?: number;
  readonly workdir?: string;
  readonly startIfNotRunning: boolean;
  readonly autoStopOnClose?: boolean;
  readonly savedConnectionsById: Readonly<Record<string, SavedRemoteConnection>>;
}): Promise<EnsureLocalTermuxServerResult> {
  const port = options.port ?? DEFAULT_TERMUX_T3_SERVER_PORT;
  const workdir = options.workdir ?? TERMUX_HOME;
  const origin = buildLocalT3ServerOrigin(port);
  const autoStopOnClose = options.autoStopOnClose ?? getTermuxAutoManageServerSnapshot();

  const status = getTermuxBridgeStatus();
  if (!status.supported) {
    return { status: "unavailable", reason: "unsupported" };
  }
  if (!status.installed) {
    return { status: "unavailable", reason: "not_installed" };
  }
  if (!status.hasRunCommandPermission) {
    return { status: "unavailable", reason: "permission_denied" };
  }

  let startedServer = false;
  let descriptor = await probeLocalT3ServerDescriptor(port);

  if (descriptor === null) {
    ensuredWakeLockForRunningServer = false;
    if (!options.startIfNotRunning) {
      return { status: "not_running", origin };
    }
    try {
      await runTermuxCommand(buildTermuxT3ServerLaunchCommand({ port, workdir }));
      startedServer = true;
      ensuredWakeLockForRunningServer = true;
    } catch (error) {
      return {
        status: "failed",
        origin,
        error:
          error instanceof Error
            ? error.message
            : (await getMessages())(msg("Could not start local T3 Code server in Termux.")),
      };
    }

    if (autoStopOnClose) {
      armTermuxServerLifecycle(buildTermuxT3ServerStopCommand({ workdir }));
    }

    for (let attempt = 0; attempt < SERVER_START_POLL_ATTEMPTS; attempt += 1) {
      descriptor = await probeLocalT3ServerDescriptor(port);
      if (descriptor !== null) break;
      await delay(SERVER_START_POLL_INTERVAL_MS);
    }

    if (descriptor === null) {
      return {
        status: "failed",
        origin,
        error: (await getMessages())(
          msg`Local T3 Code server did not respond on ${{ origin }}. Verify t3 is installed in Termux and allow-external-apps = true is enabled.`,
        ),
      };
    }
  } else if (autoStopOnClose) {
    // Re-arm so a managed server surviving a prior process kill still stops cleanly on close.
    armTermuxServerLifecycle(buildTermuxT3ServerStopCommand({ workdir }));
    if (!ensuredWakeLockForRunningServer) {
      ensuredWakeLockForRunningServer = true;
      void runTermuxCommand(buildTermuxT3WakeLockEnsureCommand({ workdir })).catch(() => {});
    }
  }

  const existingEnvironmentId = findSavedLocalhostEnvironmentId(options.savedConnectionsById, {
    environmentId: descriptor.environmentId,
    port,
  });
  if (existingEnvironmentId !== null) {
    if (startedServer) {
      reconnectSavedEnvironment(existingEnvironmentId);
    }
    return {
      status: "already_connected",
      environmentId: existingEnvironmentId,
      origin,
      startedServer,
    };
  }

  let pairingResult: TermuxRunCommandResult;
  try {
    pairingResult = await runTermuxCommand(buildTermuxT3PairingCommand({ origin, workdir }));
  } catch (error) {
    return {
      status: "failed",
      origin,
      error:
        error instanceof Error
          ? error.message
          : (await getMessages())(msg("Could not create a pairing token in Termux.")),
    };
  }

  if (pairingResult.timedOut) {
    return {
      status: "failed",
      origin,
      error: (await getMessages())(
        msg("Timed out waiting for Termux to create a localhost pairing token."),
      ),
    };
  }

  const parsedPairing = parsePairingCreateOutput(pairingResult.stdout, origin);
  if (parsedPairing === null) {
    const detail = pairingResult.stderr.trim() || pairingResult.errMsg?.trim();
    return {
      status: "failed",
      origin,
      error:
        detail ||
        (await getMessages())(msg`Termux did not return a pairing link for ${{ origin }}.`),
    };
  }

  const outcome = await pairEnvironment(parsedPairing.pairUrl, descriptor.environmentId);
  if (!outcome.ok) {
    return {
      status: "failed",
      origin,
      error:
        outcome.error ??
        (await getMessages())(msg`Failed to add localhost (${{ origin }}) to T3 Code.`),
    };
  }

  return {
    status: "paired",
    environmentId: descriptor.environmentId,
    origin,
    startedServer,
  };
}

export function ensureAndPairLocalTermuxServer(options: {
  readonly port?: number;
  readonly workdir?: string;
  readonly startIfNotRunning: boolean;
  readonly autoStopOnClose?: boolean;
  readonly savedConnectionsById: Readonly<Record<string, SavedRemoteConnection>>;
}): Promise<EnsureLocalTermuxServerResult> {
  if (inFlightEnsure !== null) {
    return inFlightEnsure;
  }
  const run = runEnsureAndPairLocalTermuxServer(options).finally(() => {
    if (inFlightEnsure === run) {
      inFlightEnsure = null;
    }
  });
  inFlightEnsure = run;
  return run;
}

export async function stopManagedLocalTermuxServer(options?: {
  readonly workdir?: string;
}): Promise<{ readonly ok: boolean; readonly error?: string }> {
  ensuredWakeLockForRunningServer = false;
  disarmTermuxServerLifecycle();
  const status = getTermuxBridgeStatus();
  if (!status.supported || !status.installed || !status.hasRunCommandPermission) {
    return {
      ok: false,
      error: (await getMessages())(
        msg("Termux and RUN_COMMAND permission are required to stop the local server."),
      ),
    };
  }
  try {
    await runTermuxCommand(buildTermuxT3ServerStopCommand({ workdir: options?.workdir }));
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : (await getMessages())(msg("Could not stop the local T3 Code server in Termux.")),
    };
  }
}
