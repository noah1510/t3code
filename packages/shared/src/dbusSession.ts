import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as HostProcess from "./HostProcess.ts";

const SESSION_ADDRESS_PREFIX = "DBUS_SESSION_BUS_ADDRESS=";

export const GODBUS_DISABLED_SESSION_ADDRESS = "disabled:";

export function godbusWouldAutolaunch(address: string | undefined): boolean {
  return !address || address === "autolaunch:";
}

/**
 * godbus autolaunches a `dbus-launch` daemon that outlives its caller when no session bus is
 * configured or discoverable. On WSL, Termux/Android, and headless hosts each lookup leaks an
 * orphaned daemon, so disable the bus only when godbus has nothing to discover.
 */
export const shouldDisableGodbusAutolaunch = Effect.fn("dbusSession.shouldDisableGodbusAutolaunch")(
  function* (options?: { readonly platform?: NodeJS.Platform }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const platform = options?.platform ?? (yield* HostProcess.Platform);
    const userId = yield* HostProcess.UserId;
    if (platform === "darwin" || platform === "win32" || userId === undefined) return false;
    const runtimeDir = `/run/user/${userId}`;
    // godbus takes the bus socket if stat finds anything there, but uses `dbus-session` only
    // when it reads as `DBUS_SESSION_BUS_ADDRESS=<address>`; otherwise it still autolaunches.
    if (yield* fileSystem.exists(`${runtimeDir}/bus`).pipe(Effect.orElseSucceed(() => true))) {
      return false;
    }
    const session = yield* fileSystem
      .readFileString(`${runtimeDir}/dbus-session`)
      .pipe(Effect.orElseSucceed(() => ""));
    if (!session.startsWith(SESSION_ADDRESS_PREFIX)) return true;
    // Trailing line breaks are not an address; a loop keeps this linear on a malformed file.
    let end = session.length;
    while (
      end > SESSION_ADDRESS_PREFIX.length &&
      (session[end - 1] === "\n" || session[end - 1] === "\r")
    ) {
      end--;
    }
    return end === SESSION_ADDRESS_PREFIX.length;
  },
);
