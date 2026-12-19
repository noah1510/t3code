import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpApiGroupClient,
  makeEnvironmentHttpApiUrlBuilder,
  RemoteEnvironmentAuthUndeclaredStatusError,
  RemoteEnvironmentServerStartingError,
} from "./http.ts";

const recordingClient = (requested: Array<string>) =>
  HttpClient.make((request, url) => {
    requested.push(url.toString());
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })));
  });

const metadataClient = (httpClient: HttpClient.HttpClient, httpBaseUrl: string) =>
  makeEnvironmentHttpApiGroupClient(httpBaseUrl, "metadata").pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

describe("environment HTTP API clients", () => {
  it.effect("are reused per HTTP client and origin, and send through their own", () =>
    Effect.gen(function* () {
      const toFirst: Array<string> = [];
      const toSecond: Array<string> = [];
      const first = recordingClient(toFirst);
      const second = recordingClient(toSecond);

      const client = yield* metadataClient(first, "https://a.test/some/path");
      expect(yield* metadataClient(first, "https://a.test/")).toBe(client);

      yield* Effect.ignore((yield* metadataClient(first, "https://b.test/")).descriptor());
      yield* Effect.ignore((yield* metadataClient(second, "https://a.test/")).descriptor());
      expect(toFirst).toEqual(["https://b.test/.well-known/t3/environment"]);
      expect(toSecond).toEqual(["https://a.test/.well-known/t3/environment"]);

      expect(makeEnvironmentHttpApiUrlBuilder("https://a.test/x")).toBe(
        makeEnvironmentHttpApiUrlBuilder("https://a.test/"),
      );
      expect(makeEnvironmentHttpApiUrlBuilder("https://b.test/").metadata.descriptor()).toBe(
        "https://b.test/.well-known/t3/environment",
      );
    }),
  );

  it.effect(
    "parses 503 startup status and Retry-After into RemoteEnvironmentServerStartingError",
    () =>
      Effect.gen(function* () {
        const requestWithResponse = (response: Response) =>
          Effect.gen(function* () {
            const httpClient = HttpClient.make((request) =>
              Effect.succeed(HttpClientResponse.fromWeb(request, response)),
            );
            const client = yield* metadataClient(httpClient, "http://127.0.0.1:3773/");
            return yield* Effect.exit(
              executeEnvironmentHttpRequest(
                "http://127.0.0.1:3773/.well-known/t3/environment",
                5_000,
                client.descriptor(),
              ),
            );
          });

        const migrating = yield* requestWithResponse(
          new Response(
            JSON.stringify({ status: "starting", migration: { current: 2, total: 5 } }),
            {
              status: 503,
              headers: { "content-type": "application/json", "retry-after": "2" },
            },
          ),
        );
        expect(Exit.isFailure(migrating)).toBe(true);
        if (Exit.isFailure(migrating)) {
          const error =
            migrating.cause.reasons[0]?._tag === "Fail"
              ? migrating.cause.reasons[0].error
              : undefined;
          expect(error).toBeInstanceOf(RemoteEnvironmentServerStartingError);
          expect(error).toMatchObject({
            _tag: "RemoteEnvironmentServerStartingError",
            migration: { current: 2, total: 5 },
            retryAfterMs: 2_000,
            message: "Upgrading database (2 of 5)",
          });
        }

        const retryAfterOnly = yield* requestWithResponse(
          new Response("service unavailable", {
            status: 503,
            headers: { "retry-after": "1" },
          }),
        );
        expect(Exit.isFailure(retryAfterOnly)).toBe(true);
        if (Exit.isFailure(retryAfterOnly)) {
          const error =
            retryAfterOnly.cause.reasons[0]?._tag === "Fail"
              ? retryAfterOnly.cause.reasons[0].error
              : undefined;
          expect(error).toBeInstanceOf(RemoteEnvironmentServerStartingError);
          expect(error).toMatchObject({
            _tag: "RemoteEnvironmentServerStartingError",
            migration: null,
            retryAfterMs: 1_000,
            message: "Starting T3 Code…",
          });
        }

        const bare503 = yield* requestWithResponse(new Response(null, { status: 503 }));
        expect(Exit.isFailure(bare503)).toBe(true);
        if (Exit.isFailure(bare503)) {
          const error =
            bare503.cause.reasons[0]?._tag === "Fail" ? bare503.cause.reasons[0].error : undefined;
          expect(error).toBeInstanceOf(RemoteEnvironmentAuthUndeclaredStatusError);
          expect(error).toMatchObject({ status: 503 });
        }
      }),
  );
});
