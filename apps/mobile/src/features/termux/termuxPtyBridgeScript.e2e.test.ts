import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";
import { describe, expect, it } from "vite-plus/test";

import { TERMUX_PTY_BRIDGE_PYTHON_SCRIPT } from "./termuxPtyBridgeScript";
import {
  buildTermuxBridgeHealthUrl,
  buildTermuxBridgeShutdownUrl,
  buildTermuxBridgeWsUrl,
  encodeTermuxInputMessage,
  encodeTermuxResizeMessage,
  parseTermuxServerMessage,
  type TermuxServerMessage,
} from "./termuxShellProtocol";

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") {
        const port = address.port;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error("Could not allocate local port.")));
      }
    });
    server.on("error", reject);
  });
}

async function waitForHealth(port: number, token: string): Promise<{ ok: boolean; pid: number }> {
  let health: { ok: boolean; pid: number } | null = null;
  await expect
    .poll(
      async () => {
        try {
          const response = await fetch(buildTermuxBridgeHealthUrl(port, token));
          if (!response.ok) return false;
          health = (await response.json()) as { ok: boolean; pid: number };
          return health.ok;
        } catch {
          return false;
        }
      },
      { timeout: 5000, interval: 50 },
    )
    .toBe(true);
  if (health === null) {
    throw new Error("Python Termux PTY bridge health endpoint did not return a payload.");
  }
  return health;
}

describe("TERMUX_PTY_BRIDGE_PYTHON_SCRIPT (live loopback PTY integration)", () => {
  it("authenticates health, streams interactive PTY I/O, resizes TIOCSWINSZ, and shuts down cleanly", async () => {
    const port = await getFreePort();
    const token = "test-secret-token-1234";
    const bashPath = process.env.PREFIX ? `${process.env.PREFIX}/bin/bash` : "/bin/bash";
    const child = NodeChildProcess.spawn(
      "python3",
      ["-u", "-c", TERMUX_PTY_BRIDGE_PYTHON_SCRIPT, String(port), token, "", "30"],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, SHELL: bashPath },
      },
    );

    try {
      const health = await waitForHealth(port, token);
      expect(health.ok).toBe(true);
      expect(typeof health.pid).toBe("number");

      const unauthorized = await fetch(buildTermuxBridgeHealthUrl(port, "wrong-token"));
      expect(unauthorized.status).toBe(403);

      const wsUrl = buildTermuxBridgeWsUrl({ port, token, cols: 90, rows: 30 });
      const ws = new WebSocket(wsUrl);

      let output = "";
      let readyMsg: Extract<TermuxServerMessage, { type: "ready" }> | null = null;
      let exitMsg: Extract<TermuxServerMessage, { type: "exit" }> | null = null;

      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("error", () => {
          reject(new Error("WebSocket error while talking to Termux PTY bridge."));
        });

        ws.addEventListener("close", () => {
          if (exitMsg === null) {
            reject(new Error(`WebSocket closed before PTY exit. Captured:\n${output}`));
          }
        });

        ws.addEventListener("message", (event) => {
          const parsed = parseTermuxServerMessage(event.data);
          if (parsed === null) return;
          if (parsed.type === "ready") {
            readyMsg = parsed;
            ws.send(encodeTermuxResizeMessage(104, 36));
            ws.send(encodeTermuxInputMessage("stty size && echo T3_TERMUX_PTY_OK && exit 0\r"));
          } else if (parsed.type === "output") {
            output += parsed.data;
          } else if (parsed.type === "exit") {
            exitMsg = parsed;
            resolve();
          }
        });
      });

      expect(readyMsg).toMatchObject({ type: "ready", cols: 90, rows: 30 });
      expect(output).toContain("36 104");
      expect(output).toContain("T3_TERMUX_PTY_OK");
      expect(exitMsg).toEqual({ type: "exit", code: 0 });
      ws.close();

      const shutdownRes = await fetch(buildTermuxBridgeShutdownUrl(port, token), {
        method: "POST",
      });
      expect(shutdownRes.status).toBe(200);

      const code = await new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) {
          resolve(child.exitCode);
          return;
        }
        child.once("exit", (exitCode) => resolve(exitCode));
      });
      expect(code).toBe(0);
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
      }
    }
  });
});
