// Runs before the Effect CLI graph imports so clients see 503 "starting" instead of ECONNREFUSED.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type { DatabaseMigrationProgress } from "@t3tools/contracts/server";
import { isWildcardHost, normalizeHostname } from "@t3tools/shared/hostClassification";

import {
  decodeServiceLauncherContext,
  SERVICE_LAUNCHER_CONTEXT_ENV,
} from "./cloud/serviceProtocol.ts";
import {
  acceptsPrivateNetworkConnection,
  exemptLongUploadsFromRequestTimeout,
  guardHttpResponseWriteErrors,
  keepIdleConnections,
  rejectRequestsUntilServing,
} from "./httpResponseErrorGuard.ts";

const DEFAULT_PORT = 3773;
const LINUX_POLICY_PATH = "/etc/t3code/policy.json";
const DARWIN_POLICY_PATH = "/Library/Application Support/T3Code/policy.json";
const DARWIN_MANAGED_PREFERENCES_PATH = "/Library/Managed Preferences/com.t3tools.t3code.plist";
const KERNEL_RELEASE_PATH = "/proc/sys/kernel/osrelease";

const ABORT_FLAGS = new Set(["-h", "--help", "-v", "--version", "--completions", "--wizard"]);

const VALUE_FLAGS = new Set([
  "--mode",
  "--port",
  "--host",
  "--base-dir",
  "--dev-url",
  "--bootstrap-fd",
  "--tailscale-serve-port",
  "--log-level",
]);

const BOOLEAN_FLAGS = new Set([
  "--lan",
  "--no-browser",
  "--auto-bootstrap-project-from-cwd",
  "--log-websocket-events",
  "--log-ws-events",
  "--tailscale-serve",
]);

export interface EarlyHttpBindTarget {
  readonly host: string;
  readonly port: number;
  readonly privateNetworkOnly: boolean;
}

export interface EarlyHttpServerHandle {
  readonly host: string;
  readonly port: number;
  readonly privateNetworkOnly: boolean;
  readonly server: NodeHttp.Server;
  readonly setMigrationProgress: (getter: () => DatabaseMigrationProgress | null) => void;
  readonly detachEarlyPrivateNetworkGuard: () => void;
  readonly prepareForNodeHttpServer: () => void;
  readonly close: () => Promise<void>;
}

function parseBooleanValue(raw: string): boolean | undefined {
  switch (raw.trim().toLowerCase()) {
    case "true":
    case "1":
    case "yes":
    case "on":
      return true;
    case "false":
    case "0":
    case "no":
    case "off":
      return false;
    default:
      return undefined;
  }
}

function parsePortValue(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : undefined;
}

function normalizeExplicitHost(raw: string): string | undefined {
  if (raw.length === 0) return undefined;
  if (isWildcardHost(raw)) return normalizeHostname(raw);
  return normalizeHostname(raw) === "localhost" ? "127.0.0.1" : raw;
}

function defaultIsWsl(platform: NodeJS.Platform): boolean {
  if (platform !== "linux") return false;
  try {
    return NodeFS.readFileSync(KERNEL_RELEASE_PATH, "utf8").toLowerCase().includes("microsoft");
  } catch {
    return false;
  }
}

function hasPossibleManagedPolicy(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  fileExists: (path: string) => boolean,
): boolean {
  if (env["T3CODE_DEV_MANAGED_POLICY_PATH"]?.trim()) return true;
  // Windows Group Policy lives in HKLM and needs ffi-rs; skip early bind so a refused host never listens.
  if (platform === "win32") return true;
  if (platform === "darwin") {
    return fileExists(DARWIN_POLICY_PATH) || fileExists(DARWIN_MANAGED_PREFERENCES_PATH);
  }
  return fileExists(LINUX_POLICY_PATH);
}

export function resolveEarlyHttpBindTarget(input: {
  readonly argv: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  readonly ipcConnected: boolean;
  readonly fileExists?: (path: string) => boolean;
  readonly isWsl?: () => boolean;
}): EarlyHttpBindTarget | null {
  const fileExists = input.fileExists ?? NodeFS.existsSync;
  if (hasPossibleManagedPolicy(input.env, input.platform, fileExists)) {
    return null;
  }

  let subcommand: "serve" | "start" | undefined;
  let positionalCount = 0;
  let flagMode: string | undefined;
  let flagPort: string | undefined;
  let flagHost: string | undefined;
  let flagLan: boolean | undefined;
  let hasBootstrapFd = Boolean(input.env["T3CODE_BOOTSTRAP_FD"]?.trim());

  const { argv } = input;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--") {
      if (index + 1 < argv.length) {
        positionalCount += argv.length - index - 1;
      }
      break;
    }
    if (ABORT_FLAGS.has(token)) {
      return null;
    }
    if (token.startsWith("--")) {
      const equalsIndex = token.indexOf("=");
      const name = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
      const inlineValue = equalsIndex === -1 ? undefined : token.slice(equalsIndex + 1);

      if (VALUE_FLAGS.has(name)) {
        let value = inlineValue;
        if (value === undefined) {
          if (index + 1 >= argv.length) return null;
          value = argv[++index]!;
        }
        if (name === "--mode") flagMode = value;
        else if (name === "--port") flagPort = value;
        else if (name === "--host") flagHost = value;
        else if (name === "--bootstrap-fd") hasBootstrapFd = true;
        continue;
      }

      if (name === "--no-lan" && inlineValue === undefined) {
        flagLan = false;
        continue;
      }

      if (BOOLEAN_FLAGS.has(name)) {
        const parsed = inlineValue === undefined ? true : parseBooleanValue(inlineValue);
        if (parsed === undefined) return null;
        if (name === "--lan") flagLan = parsed;
        continue;
      }

      if (
        name.startsWith("--no-") &&
        BOOLEAN_FLAGS.has(`--${name.slice(5)}`) &&
        inlineValue === undefined
      ) {
        continue;
      }

      return null;
    }
    if (token.startsWith("-")) {
      return null;
    }

    if (subcommand === undefined && positionalCount === 0) {
      if (token === "serve" || token === "start") {
        subcommand = token;
        continue;
      }
      // Another subcommand (pair, auth, doctor, ...) or an unverified cwd path.
      return null;
    }
    positionalCount += 1;
  }

  if (hasBootstrapFd) return null;
  if (subcommand === "serve" && positionalCount > 0) return null;
  if (subcommand !== "serve" && positionalCount > 0) return null;

  const rawMode = flagMode ?? input.env["T3CODE_MODE"] ?? "web";
  if (rawMode !== "web" && rawMode !== "desktop") return null;
  const mode = rawMode;

  const rawHost = flagHost ?? input.env["T3CODE_HOST"];
  if (rawHost !== undefined && rawHost.length === 0) return null;
  const explicitHost = rawHost === undefined ? undefined : normalizeExplicitHost(rawHost);

  const rawEnvLan = input.env["T3CODE_LAN"];
  let envLan: boolean | undefined;
  if (rawEnvLan !== undefined) {
    envLan = parseBooleanValue(rawEnvLan);
    if (envLan === undefined) return null;
  }
  const lan = flagLan ?? envLan;

  const rawLauncherContext = input.ipcConnected
    ? input.env[SERVICE_LAUNCHER_CONTEXT_ENV]
    : undefined;
  const serviceManaged =
    rawLauncherContext !== undefined &&
    decodeServiceLauncherContext(rawLauncherContext) !== undefined;

  const privateNetworkOnly =
    explicitHost === undefined && mode === "web" && (lan !== undefined ? lan : serviceManaged);

  const bindHost = explicitHost ?? (privateNetworkOnly ? "0.0.0.0" : "127.0.0.1");

  const rawPort = flagPort ?? input.env["T3CODE_PORT"];
  let port: number;
  if (rawPort !== undefined) {
    const parsedPort = parsePortValue(rawPort);
    if (parsedPort === undefined) return null;
    port = parsedPort;
  } else if (subcommand === "serve") {
    const isWsl = input.isWsl ?? (() => defaultIsWsl(input.platform));
    if (isWsl()) return null;
    port = DEFAULT_PORT;
  } else if (mode === "desktop") {
    port = DEFAULT_PORT;
  } else {
    return null;
  }

  return { host: bindHost, port, privateNetworkOnly };
}

export async function startEarlyHttpServer(
  target: EarlyHttpBindTarget,
): Promise<EarlyHttpServerHandle | undefined> {
  let getMigrationProgress: () => DatabaseMigrationProgress | null = () => null;
  let handoffArmed = false;

  const server = rejectRequestsUntilServing(
    exemptLongUploadsFromRequestTimeout(
      keepIdleConnections(guardHttpResponseWriteErrors(NodeHttp.createServer())),
    ),
    {
      migrationProgress: () => getMigrationProgress(),
      canHandoff: () => handoffArmed,
    },
  );

  const earlyPrivateNetworkGuard = target.privateNetworkOnly
    ? (socket: NodeNet.Socket) => {
        if (!acceptsPrivateNetworkConnection(socket)) {
          socket.destroy();
        }
      }
    : undefined;
  if (earlyPrivateNetworkGuard !== undefined) {
    server.on("connection", earlyPrivateNetworkGuard);
  }

  const bound = await new Promise<boolean>((resolve) => {
    const onError = () => {
      server.off("listening", onListening);
      resolve(false);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve(true);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    try {
      server.listen({ host: target.host, port: target.port });
    } catch {
      server.off("error", onError);
      server.off("listening", onListening);
      resolve(false);
    }
  });

  if (!bound) {
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    return undefined;
  }

  // Never keep the event loop alive solely for an unclaimed early listener if the CLI exits early.
  server.unref();

  const actualAddress = server.address();
  const actualPort =
    typeof actualAddress === "object" && actualAddress !== null ? actualAddress.port : target.port;

  let closedPromise: Promise<void> | undefined;
  const close = () => {
    if (closedPromise !== undefined) return closedPromise;
    closedPromise = new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });
    return closedPromise;
  };

  return {
    host: target.host,
    port: actualPort,
    privateNetworkOnly: target.privateNetworkOnly,
    server,
    setMigrationProgress: (getter) => {
      getMigrationProgress = getter;
    },
    detachEarlyPrivateNetworkGuard: () => {
      if (earlyPrivateNetworkGuard !== undefined) {
        server.off("connection", earlyPrivateNetworkGuard);
      }
    },
    prepareForNodeHttpServer: () => {
      server.ref();
      // NodeHttpServer.make registers its fallback `request` listener and then calls `server.listen`.
      // Intercepting that single call lets NodeHttpServer adopt the already-bound socket and arms
      // the 503-to-handler handoff right as serving begins.
      const originalListen = server.listen.bind(server);
      server.listen = ((...args: ReadonlyArray<unknown>) => {
        delete (server as { listen?: unknown }).listen;
        if (!server.listening) {
          return (originalListen as (...listenArgs: ReadonlyArray<unknown>) => NodeHttp.Server)(
            ...args,
          );
        }
        handoffArmed = true;
        const callback = args.find((arg): arg is () => void => typeof arg === "function");
        if (callback !== undefined) {
          queueMicrotask(callback);
        }
        return server;
      }) as typeof server.listen;
    },
    close,
  };
}

let activeEarlyHttpServer: EarlyHttpServerHandle | undefined;

export async function startEarlyHttpServerForCli(
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs in binMain before Effect services exist.
  const platform = process.platform;
  const ipcConnected = process.connected && process.send !== undefined;
  const target = resolveEarlyHttpBindTarget({ argv, env, platform, ipcConnected });
  if (target === null) return false;
  await closeUnclaimedEarlyHttpServer();
  const handle = await startEarlyHttpServer(target);
  if (handle === undefined) return false;
  activeEarlyHttpServer = handle;
  return true;
}

export function hasEarlyHttpServerMatching(match: EarlyHttpBindTarget): boolean {
  const handle = activeEarlyHttpServer;
  return (
    handle !== undefined &&
    handle.server.listening &&
    handle.host === match.host &&
    handle.port === match.port &&
    handle.privateNetworkOnly === match.privateNetworkOnly
  );
}

export async function claimOrCloseEarlyHttpServer(
  match: EarlyHttpBindTarget,
): Promise<EarlyHttpServerHandle | undefined> {
  const handle = activeEarlyHttpServer;
  if (handle === undefined) return undefined;
  activeEarlyHttpServer = undefined;
  if (
    handle.server.listening &&
    handle.host === match.host &&
    handle.port === match.port &&
    handle.privateNetworkOnly === match.privateNetworkOnly
  ) {
    return handle;
  }
  await handle.close();
  return undefined;
}

export async function closeUnclaimedEarlyHttpServer(): Promise<void> {
  const handle = activeEarlyHttpServer;
  if (handle === undefined) return;
  activeEarlyHttpServer = undefined;
  await handle.close();
}
