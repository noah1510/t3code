import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { SavedRemoteConnection } from "../../lib/connection";
import { buildPairingUrl } from "../connection/pairing";
import { DEFAULT_TERMUX_T3_SERVER_PORT } from "./termuxPtyBridgeScript";

export interface ParsedPairingCreateOutput {
  readonly pairUrl: string;
  readonly credential: string;
  readonly id: string | null;
}

export function buildLocalT3ServerOrigin(port = DEFAULT_TERMUX_T3_SERVER_PORT): string {
  return `http://127.0.0.1:${port}`;
}

export function isLoopbackOriginUrl(url: string, port = DEFAULT_TERMUX_T3_SERVER_PORT): boolean {
  try {
    const parsed = new URL(url.includes("://") ? url : `http://${url}`);
    const host = parsed.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
      return false;
    }
    const parsedPort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    return parsedPort === port;
  } catch {
    return false;
  }
}

export function findSavedLocalhostEnvironmentId(
  savedConnectionsById: Readonly<Record<string, SavedRemoteConnection>>,
  options?: {
    readonly environmentId?: EnvironmentId | null;
    readonly port?: number;
  },
): EnvironmentId | null {
  const port = options?.port ?? DEFAULT_TERMUX_T3_SERVER_PORT;
  if (options?.environmentId && options.environmentId in savedConnectionsById) {
    return options.environmentId;
  }
  const matched = Object.values(savedConnectionsById).find(
    (connection) =>
      isLoopbackOriginUrl(connection.httpBaseUrl, port) ||
      isLoopbackOriginUrl(connection.displayUrl, port),
  );
  return matched?.environmentId ?? null;
}

export function hasSavedLocalhostConnection(
  savedConnectionsById: Readonly<Record<string, SavedRemoteConnection>>,
  options?: {
    readonly environmentId?: EnvironmentId | null;
    readonly port?: number;
  },
): boolean {
  return findSavedLocalhostEnvironmentId(savedConnectionsById, options) !== null;
}

export function parsePairingCreateOutput(
  stdout: string,
  fallbackBaseUrl: string,
): ParsedPairingCreateOutput | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  const candidates = [trimmed];
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (typeof parsed !== "object" || parsed === null) continue;
      const record = parsed as Record<string, unknown>;
      const credential =
        typeof record.credential === "string" && record.credential.trim().length > 0
          ? record.credential.trim()
          : "";
      const rawPairUrl =
        typeof record.pairUrl === "string" && record.pairUrl.trim().length > 0
          ? record.pairUrl.trim()
          : credential
            ? buildPairingUrl(fallbackBaseUrl, credential)
            : "";
      if (!rawPairUrl) continue;
      return {
        pairUrl: rawPairUrl,
        credential,
        id: typeof record.id === "string" ? record.id : null,
      };
    } catch {
      // Try next slice candidate.
    }
  }
  return null;
}
