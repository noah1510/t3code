// Exercises early pre-serving HTTP listener resolution, handoff to NodeHttpServer, and cleanup.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  claimOrCloseEarlyHttpServer,
  closeUnclaimedEarlyHttpServer,
  resolveEarlyHttpBindTarget,
  startEarlyHttpServer,
  type EarlyHttpServerHandle,
} from "./earlyHttpServer.ts";

const handles: EarlyHttpServerHandle[] = [];
const extraServers: NodeHttp.Server[] = [];

function fetchResponse(
  port: number,
  path: string,
  accept?: string,
): Promise<{
  statusCode: number | undefined;
  headers: NodeHttp.IncomingHttpHeaders;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const request = NodeHttp.get(
      {
        host: "127.0.0.1",
        port,
        path,
        agent: false,
        headers: accept ? { accept } : {},
      },
      (response) => {
        response.on("error", reject);
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () =>
          resolve({ statusCode: response.statusCode, headers: response.headers, body }),
        );
      },
    );
    request.on("error", reject);
  });
}

afterEach(async () => {
  await closeUnclaimedEarlyHttpServer();
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  await Promise.all(
    extraServers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe("resolveEarlyHttpBindTarget", () => {
  const baseInput = {
    env: {} as Readonly<Record<string, string | undefined>>,
    platform: "linux" as NodeJS.Platform,
    ipcConnected: false,
    fileExists: () => false,
    isWsl: () => false,
  };

  it("resolves explicit serve flags and env precedence", () => {
    expect(
      resolveEarlyHttpBindTarget({
        ...baseInput,
        argv: ["serve", "--host", "127.0.0.1", "--port", "3773"],
      }),
    ).toEqual({ host: "127.0.0.1", port: 3773, privateNetworkOnly: false });

    expect(
      resolveEarlyHttpBindTarget({
        ...baseInput,
        argv: ["serve", "--host=localhost", "--port=4100"],
        env: { T3CODE_HOST: "0.0.0.0", T3CODE_PORT: "3773" },
      }),
    ).toEqual({ host: "127.0.0.1", port: 4100, privateNetworkOnly: false });

    expect(
      resolveEarlyHttpBindTarget({
        ...baseInput,
        argv: ["serve"],
        env: { T3CODE_HOST: "127.0.0.2", T3CODE_PORT: "3888" },
      }),
    ).toEqual({ host: "127.0.0.2", port: 3888, privateNetworkOnly: false });
  });

  it("defaults serve port on non-WSL and skips automatic port on WSL", () => {
    expect(
      resolveEarlyHttpBindTarget({
        ...baseInput,
        argv: ["serve"],
      }),
    ).toEqual({ host: "127.0.0.1", port: 3773, privateNetworkOnly: false });

    expect(
      resolveEarlyHttpBindTarget({
        ...baseInput,
        argv: ["serve"],
        isWsl: () => true,
      }),
    ).toBeNull();
  });

  it("honors privateNetworkOnly for --lan, T3CODE_LAN, and service-launcher IPC", () => {
    expect(
      resolveEarlyHttpBindTarget({
        ...baseInput,
        argv: ["serve", "--lan"],
      }),
    ).toEqual({ host: "0.0.0.0", port: 3773, privateNetworkOnly: true });

    expect(
      resolveEarlyHttpBindTarget({
        ...baseInput,
        argv: ["serve", "--host", "127.0.0.1", "--lan"],
      }),
    ).toEqual({ host: "127.0.0.1", port: 3773, privateNetworkOnly: false });

    expect(
      resolveEarlyHttpBindTarget({
        ...baseInput,
        argv: ["serve"],
        ipcConnected: true,
        env: {
          T3_SERVICE_LAUNCHER_CONTEXT: JSON.stringify({
            protocol: 4,
            childVersion: "1.0.0",
          }),
        },
      }),
    ).toEqual({ host: "0.0.0.0", port: 3773, privateNetworkOnly: true });

    expect(
      resolveEarlyHttpBindTarget({
        ...baseInput,
        argv: ["serve"],
        ipcConnected: true,
        env: {
          T3CODE_LAN: "false",
          T3_SERVICE_LAUNCHER_CONTEXT: JSON.stringify({
            protocol: 4,
            childVersion: "1.0.0",
          }),
        },
      }),
    ).toEqual({ host: "127.0.0.1", port: 3773, privateNetworkOnly: false });
  });

  it("skips early binding when a managed policy may apply or for non-server invocations", () => {
    expect(
      resolveEarlyHttpBindTarget({
        ...baseInput,
        argv: ["serve", "--port", "3773"],
        fileExists: (path) => path === "/etc/t3code/policy.json",
      }),
    ).toBeNull();

    expect(
      resolveEarlyHttpBindTarget({
        ...baseInput,
        platform: "win32",
        argv: ["serve", "--port", "3773"],
      }),
    ).toBeNull();

    expect(
      resolveEarlyHttpBindTarget({
        ...baseInput,
        argv: ["serve", "--port", "3773"],
        env: { T3CODE_DEV_MANAGED_POLICY_PATH: "/tmp/policy.json" },
      }),
    ).toBeNull();

    for (const argv of [
      ["pair"],
      ["auth", "pairing", "create"],
      ["serve", "--help"],
      ["serve", "--port", "0"],
      ["serve", "--bootstrap-fd", "3"],
      ["serve", "--unknown-flag"],
      ["start"],
    ]) {
      expect(resolveEarlyHttpBindTarget({ ...baseInput, argv })).toBeNull();
    }
  });
});

describe("startEarlyHttpServer", () => {
  it.effect(
    "serves 503 starting before and during NodeHttpServer adoption, then hands off on serve()",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const early = yield* Effect.promise(() =>
            startEarlyHttpServer({ host: "127.0.0.1", port: 0, privateNetworkOnly: false }),
          );
          expect(early).toBeDefined();
          if (early === undefined) return;
          handles.push(early);

          const beforeAdoption = yield* Effect.promise(() =>
            fetchResponse(early.port, "/.well-known/t3/environment"),
          );
          expect(beforeAdoption.statusCode).toBe(503);
          expect(beforeAdoption.headers["retry-after"]).toBe("1");
          expect(JSON.parse(beforeAdoption.body)).toEqual({ status: "starting", migration: null });

          let migration: { current: number; total: number } | null = { current: 2, total: 5 };
          early.setMigrationProgress(() => migration);
          early.prepareForNodeHttpServer();

          const server = yield* NodeHttpServer.make(() => early.server, {
            host: "127.0.0.1",
            port: early.port,
          });
          expect((server.address as { readonly port: number }).port).toBe(early.port);

          const duringMigration = yield* Effect.promise(() =>
            fetchResponse(early.port, "/.well-known/t3/environment"),
          );
          expect(duringMigration.statusCode).toBe(503);
          expect(duringMigration.headers["retry-after"]).toBe("1");
          expect(JSON.parse(duringMigration.body)).toEqual({
            status: "starting",
            migration: { current: 2, total: 5 },
          });

          migration = null;
          yield* server.serve(Effect.succeed(HttpServerResponse.empty({ status: 204 })));

          const afterServe = yield* Effect.promise(() => fetchResponse(early.port, "/"));
          expect(afterServe.statusCode).toBe(204);
          expect(afterServe.headers["retry-after"]).toBeUndefined();
        }),
      ),
  );

  it("handles EADDRINUSE gracefully without throwing or leaking", async () => {
    const blocker = NodeHttp.createServer();
    extraServers.push(blocker);
    const port = await new Promise<number>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", () => {
        resolve((blocker.address() as NodeNet.AddressInfo).port);
      });
    });

    const early = await startEarlyHttpServer({
      host: "127.0.0.1",
      port,
      privateNetworkOnly: false,
    });
    expect(early).toBeUndefined();
  });

  it("closes cleanly when closed before handoff so the port can be reused immediately", async () => {
    const early = await startEarlyHttpServer({
      host: "127.0.0.1",
      port: 0,
      privateNetworkOnly: false,
    });
    expect(early).toBeDefined();
    if (early === undefined) return;
    const port = early.port;
    await early.close();

    const rebound = await startEarlyHttpServer({
      host: "127.0.0.1",
      port,
      privateNetworkOnly: false,
    });
    expect(rebound).toBeDefined();
    if (rebound !== undefined) {
      handles.push(rebound);
      expect(rebound.port).toBe(port);
    }

    expect(
      await claimOrCloseEarlyHttpServer({ host: "127.0.0.1", port, privateNetworkOnly: false }),
    ).toBeUndefined();
  });
});
