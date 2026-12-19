import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  GODBUS_DISABLED_SESSION_ADDRESS,
  godbusWouldAutolaunch,
  shouldDisableGodbusAutolaunch,
} from "@t3tools/shared/dbusSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";

/**
 * gh reads its keyring through godbus, which autolaunches a `dbus-launch` daemon that outlives gh
 * when no session bus is configured or discoverable. On WSL and headless hosts each lookup leaks one
 * until inotify runs out, so only then turn the bus off and let the keyring read fail.
 */
export const makeGhProcess = Effect.gen(function* () {
  const { process } = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const userId = yield* HostProcess.UserId;

  const noBusToDiscover = shouldDisableGodbusAutolaunch({ platform }).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(HostProcess.UserId, userId),
  );

  return {
    run: (input) => {
      // The spawn's own env extends the host's, so its address is the one gh will see.
      const address =
        input.env !== undefined && "DBUS_SESSION_BUS_ADDRESS" in input.env
          ? input.env.DBUS_SESSION_BUS_ADDRESS
          : environment.DBUS_SESSION_BUS_ADDRESS;
      if (!godbusWouldAutolaunch(address)) return process.run(input);
      return noBusToDiscover.pipe(
        Effect.flatMap((missing) =>
          process.run(
            missing
              ? {
                  ...input,
                  env: { ...input.env, DBUS_SESSION_BUS_ADDRESS: GODBUS_DISABLED_SESSION_ADDRESS },
                }
              : input,
          ),
        ),
      );
    },
  } satisfies SourceControlHost.SourceControlHost["Service"]["process"];
});
