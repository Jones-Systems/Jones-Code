import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { typecheckEnvironment } from "./typecheck-task-cache.mjs";

const endpoint = "https://cache.example.test/projects/jones-code";
const token = "example-read-token";
const oidc = {
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/token",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "example-oidc-request-token",
};
const common = {
  PATH: "/example/bin",
  JONES_TASK_CACHE_URL: endpoint,
  T3_TASK_CACHE_READ_TOKEN: token,
  VP_REMOTE_CACHE: "read-write",
  VP_REMOTE_CACHE_HEADER_AUTHORIZATION: "Bearer unwanted",
  VP_REMOTE_CACHE_URL: "https://unwanted.example.test",
  ...oidc,
};
const active = {
  PATH: common.PATH,
  VP_REMOTE_CACHE_URL: endpoint,
  VP_REMOTE_CACHE_HEADER_X_JONES_TASK_CACHE_READ_TOKEN: token,
};
const off = { PATH: common.PATH, VP_REMOTE_CACHE: "off" };

NodeTest.test(
  "reader configures the dedicated header and removes any inherited OIDC credentials",
  () => {
    NodeAssert.deepEqual(typecheckEnvironment({ ...common, JONES_TASK_CACHE_MODE: "read" }), {
      ...active,
      VP_REMOTE_CACHE: "read",
    });
  },
);

NodeTest.test(
  "writer reads with the dedicated header and leaves store Authorization to GitHub OIDC",
  () => {
    NodeAssert.deepEqual(typecheckEnvironment({ ...common, JONES_TASK_CACHE_MODE: "read-write" }), {
      ...active,
      ...oidc,
      VP_REMOTE_CACHE: "read-write",
    });
  },
);

NodeTest.test("missing configuration or writer credentials keeps the cache off", () => {
  for (const mode of ["read", "read-write"]) {
    for (const key of ["JONES_TASK_CACHE_URL", "T3_TASK_CACHE_READ_TOKEN"]) {
      NodeAssert.deepEqual(
        typecheckEnvironment({ ...common, JONES_TASK_CACHE_MODE: mode, [key]: "" }),
        off,
      );
    }
  }
  for (const key of Object.keys(oidc)) {
    NodeAssert.deepEqual(
      typecheckEnvironment({ ...common, JONES_TASK_CACHE_MODE: "read-write", [key]: "" }),
      off,
    );
  }
  NodeAssert.deepEqual(typecheckEnvironment(common), off);
});

NodeTest.test("unsafe or invalid endpoint and header inputs keep the cache off", () => {
  for (const invalid of [
    "http://cache.example.test/projects/jones-code",
    "https://name:credential@cache.example.test/projects/jones-code",
    "https://@cache.example.test/projects/jones-code",
    `${endpoint}?token=example`,
    `${endpoint}#example`,
    `${endpoint}\n`,
    "https:///projects/jones-code",
    "invalid URL",
  ]) {
    NodeAssert.deepEqual(
      typecheckEnvironment({
        ...common,
        JONES_TASK_CACHE_MODE: "read",
        JONES_TASK_CACHE_URL: invalid,
      }),
      off,
    );
  }
  for (const invalid of [" ", "embedded space", "line\r\nbreak", "trailing-line\n"]) {
    NodeAssert.deepEqual(
      typecheckEnvironment({
        ...common,
        JONES_TASK_CACHE_MODE: "read",
        T3_TASK_CACHE_READ_TOKEN: invalid,
      }),
      off,
    );
  }
});
