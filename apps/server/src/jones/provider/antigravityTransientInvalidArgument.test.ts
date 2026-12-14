import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { watchAntigravityPromptOutcome } from "../../provider/acp/AntigravityTurnOutcome.ts";
import {
  isTransientAntigravityInvalidArgument,
  normalizeAntigravityErrorStatus,
} from "./antigravityTransientInvalidArgument.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const TOOL = 8;
const ERROR_MESSAGE = 17;

const errorPayload = (error: string) =>
  Buffer.concat([
    Buffer.from([0x0a, 0x24]),
    Buffer.from(
      `Agent execution terminated due to error.\u0012agent executor error: ${error}: ${error}\n(1) attached stack trace\n  -- stack trace:`,
    ),
  ]);

const LEGACY_BARE_INVALID_ARGUMENT = errorPayload(
  "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
);

// Exact protobuf framing: `"INVALID_ARGUMENT (code 400): Request contains an invalid argument."`
// is 66 bytes long (`0x42` = ASCII `'B'`), so field 2 (`0x12`) encodes `\x12BINVALID_ARGUMENT...`.
const STATUS_BARE_INVALID_ARGUMENT = Buffer.concat([
  Buffer.from([0x12, 0x42]),
  Buffer.from(
    'INVALID_ARGUMENT (code 400): Request contains an invalid argument.\u001a\u0080\u0001HTTP 400 Bad Request\n\n{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT"}}',
  ),
]);

const STATUS_BARE_EMPTY_DETAILS = Buffer.concat([
  Buffer.from([0x12, 0x45]),
  Buffer.from(
    'INVALID_ARGUMENT (code 400): Request contains an invalid argument.\u001a\u0080\u0001HTTP 400 Bad Request\n\n{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT","details":[]}}',
  ),
]);

const PLAIN_STATUS_BARE_INVALID_ARGUMENT = Buffer.from(
  'INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n\n{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT"}}',
);

const DETAILED_GO_INVALID_ARGUMENT = errorPayload(
  "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: [map[@type:type.googleapis.com/google.rpc.BadRequest fieldViolations:[map[field:contents]]]]",
);

const DETAILED_JSON_INVALID_ARGUMENT = Buffer.concat([
  Buffer.from([0x12, 0x42]),
  Buffer.from(
    'INVALID_ARGUMENT (code 400): Request contains an invalid argument.\u001aHTTP 400 Bad Request\n\n{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT","details":[{"@type":"type.googleapis.com/google.rpc.BadRequest","fieldViolations":[{"field":"contents"}]}]}}',
  ),
]);

const SPECIFIC_MESSAGE_INVALID_ARGUMENT = Buffer.concat([
  Buffer.from([0x12, 0x42]),
  Buffer.from(
    'INVALID_ARGUMENT (code 400): Request payload size exceeds the limit.\u001aHTTP 400 Bad Request\n\n{"error":{"code":400,"message":"Request payload size exceeds the limit.","status":"INVALID_ARGUMENT"}}',
  ),
]);

const MISMATCHED_JSON_MESSAGE_INVALID_ARGUMENT = Buffer.concat([
  Buffer.from([0x12, 0x42]),
  Buffer.from(
    'INVALID_ARGUMENT (code 400): Request contains an invalid argument.\u001aHTTP 400 Bad Request\n\n{"error":{"code":400,"message":"Please ensure that function call turn comes immediately after a user turn.","status":"INVALID_ARGUMENT"}}',
  ),
]);

const TRUNCATED_JSON_INVALID_ARGUMENT = Buffer.concat([
  Buffer.from([0x12, 0x42]),
  Buffer.from(
    'INVALID_ARGUMENT (code 400): Request contains an invalid argument.\u001aHTTP 400 Bad Request\n\n{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT","details":[',
  ),
]);

describe("antigravityTransientInvalidArgument", () => {
  it("strips a protobuf length-varint byte before a known gRPC status only after a control tag", () => {
    assert.equal(
      normalizeAntigravityErrorStatus(
        "BINVALID_ARGUMENT",
        new TextDecoder().decode(STATUS_BARE_INVALID_ARGUMENT),
      ),
      "INVALID_ARGUMENT",
    );
    assert.equal(
      normalizeAntigravityErrorStatus(
        "XINVALID_ARGUMENT",
        "XINVALID_ARGUMENT (code 400): Request contains an invalid argument.",
      ),
      "XINVALID_ARGUMENT",
    );
    assert.equal(
      normalizeAntigravityErrorStatus(
        "INVALID_ARGUMENT",
        new TextDecoder().decode(PLAIN_STATUS_BARE_INVALID_ARGUMENT),
      ),
      "INVALID_ARGUMENT",
    );
  });

  it("classifies only bare mid-turn 400 INVALID_ARGUMENT payloads without details", () => {
    assert.isTrue(
      isTransientAntigravityInvalidArgument({
        httpStatus: "400",
        status: "BINVALID_ARGUMENT",
        message: "Request contains an invalid argument.",
        text: new TextDecoder().decode(STATUS_BARE_INVALID_ARGUMENT),
        reachedModel: true,
      }),
    );
    assert.isTrue(
      isTransientAntigravityInvalidArgument({
        httpStatus: "400",
        status: "INVALID_ARGUMENT",
        message: "Request contains an invalid argument.",
        text: new TextDecoder().decode(LEGACY_BARE_INVALID_ARGUMENT),
        reachedModel: true,
      }),
    );
    assert.isFalse(
      isTransientAntigravityInvalidArgument({
        httpStatus: "400",
        status: "BINVALID_ARGUMENT",
        message: "Request contains an invalid argument.",
        text: new TextDecoder().decode(STATUS_BARE_INVALID_ARGUMENT),
        reachedModel: false,
      }),
    );
    assert.isFalse(
      isTransientAntigravityInvalidArgument({
        httpStatus: "400",
        status: "INVALID_ARGUMENT",
        message: "Request contains an invalid argument.",
        text: new TextDecoder().decode(DETAILED_GO_INVALID_ARGUMENT),
        reachedModel: true,
      }),
    );
    assert.isFalse(
      isTransientAntigravityInvalidArgument({
        httpStatus: "400",
        status: "BINVALID_ARGUMENT",
        message: "Request contains an invalid argument.",
        text: new TextDecoder().decode(DETAILED_JSON_INVALID_ARGUMENT),
        reachedModel: true,
      }),
    );
    assert.isFalse(
      isTransientAntigravityInvalidArgument({
        httpStatus: "400",
        status: "BINVALID_ARGUMENT",
        message: "Request payload size exceeds the limit.",
        text: new TextDecoder().decode(SPECIFIC_MESSAGE_INVALID_ARGUMENT),
        reachedModel: true,
      }),
    );
    assert.isFalse(
      isTransientAntigravityInvalidArgument({
        httpStatus: "400",
        status: "BINVALID_ARGUMENT",
        message: "Request contains an invalid argument.",
        text: new TextDecoder().decode(MISMATCHED_JSON_MESSAGE_INVALID_ARGUMENT),
        reachedModel: true,
      }),
    );
    assert.isFalse(
      isTransientAntigravityInvalidArgument({
        httpStatus: "400",
        status: "BINVALID_ARGUMENT",
        message: "Request contains an invalid argument.",
        text: new TextDecoder().decode(TRUNCATED_JSON_INVALID_ARGUMENT),
        reachedModel: true,
      }),
    );
  });

  it.effect(
    "auto-resumes mid-turn bare 400 INVALID_ARGUMENT errors through watchAntigravityPromptOutcome",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "2b19914b-9c2f-412f-bf23-da097e6008a1";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, `${sessionId}.db`);

        let nextIndex = 0;
        const appendSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
          const database = new NodeSqlite.DatabaseSync(databasePath);
          try {
            database.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
            );
            const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
            for (const [type, payload] of steps) {
              insert.run(nextIndex++, type, payload);
            }
          } finally {
            database.close();
          }
        };

        const runTurn = (steps: ReadonlyArray<readonly [number, Uint8Array]>) =>
          Effect.gen(function* () {
            const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
            appendSteps(steps);
            const outcome = yield* check({ stopReason: "end_turn" });
            return outcome === "completed" ? undefined : outcome;
          });

        const input = Buffer.from("Coordinate the remaining checks");
        const reply = Buffer.from("Checking environment state...");

        // Mid-turn bare 400 INVALID_ARGUMENT after the model answered auto-resumes.
        for (const payload of [
          LEGACY_BARE_INVALID_ARGUMENT,
          STATUS_BARE_INVALID_ARGUMENT,
          STATUS_BARE_EMPTY_DETAILS,
          PLAIN_STATUS_BARE_INVALID_ARGUMENT,
        ]) {
          assert.deepEqual(
            yield* runTurn([
              [USER_INPUT, input],
              [PLANNER_RESPONSE, reply],
              [TOOL, reply],
              [PLANNER_RESPONSE, reply],
              [ERROR_MESSAGE, payload],
            ]),
            {
              failure: {
                class: "provider_error",
                message: "Request contains an invalid argument.",
                code: "INVALID_ARGUMENT",
                retryable: true,
              },
              threadDisposition: "reusable",
              resumeWith: "continue",
            },
          );
        }

        // Mid-turn steer (such as a delegated task completion notification) keeps the turn baseline.
        const turnStart = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
        appendSteps([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [TOOL, reply],
        ]);
        const steerCheck = yield* watchAntigravityPromptOutcome(
          profileDirectory,
          sessionId,
          turnStart,
        );
        appendSteps([
          [USER_INPUT, Buffer.from("Delegated task finished")],
          [ERROR_MESSAGE, STATUS_BARE_INVALID_ARGUMENT],
        ]);
        assert.deepEqual(yield* steerCheck({ stopReason: "end_turn" }), {
          failure: {
            class: "provider_error",
            message: "Request contains an invalid argument.",
            code: "INVALID_ARGUMENT",
            retryable: true,
          },
          threadDisposition: "reusable",
          resumeWith: "continue",
        });

        // Before the model answered, bare 400 INVALID_ARGUMENT stays non-retryable and does not auto-resume.
        assert.deepEqual(
          yield* runTurn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, STATUS_BARE_INVALID_ARGUMENT],
          ]),
          {
            failure: {
              class: "provider_error",
              message: "Request contains an invalid argument.",
              code: "INVALID_ARGUMENT",
              retryable: false,
            },
            threadDisposition: "reusable",
          },
        );

        // Structured details or specific messages stay non-retryable even mid-turn.
        for (const payload of [
          DETAILED_GO_INVALID_ARGUMENT,
          DETAILED_JSON_INVALID_ARGUMENT,
          SPECIFIC_MESSAGE_INVALID_ARGUMENT,
          MISMATCHED_JSON_MESSAGE_INVALID_ARGUMENT,
          TRUNCATED_JSON_INVALID_ARGUMENT,
        ]) {
          const outcome = yield* runTurn([
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [ERROR_MESSAGE, payload],
          ]);
          assert.equal(outcome?.failure.retryable, false);
          assert.isUndefined(outcome?.resumeWith);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
