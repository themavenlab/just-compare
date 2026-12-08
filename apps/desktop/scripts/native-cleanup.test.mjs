import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertDebugExecutable,
  assertTestInstance,
  closeNative,
} from "./native-cleanup.mjs";

test("requires a debug executable marker, including across read chunks", async () => {
  const root = await mkdtemp(join(tmpdir(), "compare-harness-test-"));
  try {
    const executable = join(root, "desktop.exe");
    await writeFile(executable, "production executable");
    await assert.rejects(assertDebugExecutable(executable), /debug executable/);
    await writeFile(
      executable,
      `${"x".repeat(65530)}JUST_COMPARE_DEBUG_TEST_INSTANCE_V1_9F6A2C71`,
    );
    await assertDebugExecutable(executable);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("requires the nonce from the expected test instance", async () => {
  const page = (value) => ({ evaluate: async () => value });
  await assertTestInstance(
    page("JUST_COMPARE_DEBUG_TEST_INSTANCE_V1_9F6A2C71:expected"),
    "expected",
  );
  await assert.rejects(
    assertTestInstance(
      page("JUST_COMPARE_DEBUG_TEST_INSTANCE_V1_9F6A2C71:other"),
      "expected",
    ),
    /does not belong/,
  );
});

test("closes a verified window before disconnecting", async () => {
  const events = [];
  await closeNative({
    page: {
      isClosed: () => false,
      evaluate: async () => events.push("destroy"),
    },
    browser: { close: async () => events.push("disconnect") },
    exited: Promise.resolve([0]),
  });
  assert.deepEqual(events, ["destroy", "disconnect"]);
});

test("does not control an unverified endpoint and reports a live process", async () => {
  let disconnected = false;
  const keepAlive = setTimeout(() => {}, 100);
  try {
    await assert.rejects(
      closeNative({
        browser: { close: async () => (disconnected = true) },
        exited: new Promise(() => {}),
        timeoutMs: 10,
      }),
      /no process was forcibly terminated/,
    );
    assert.equal(disconnected, true);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("reports shutdown and disconnect errors", async () => {
  await assert.rejects(
    closeNative({
      page: {
        isClosed: () => false,
        evaluate: async () => {
          throw new Error("shutdown failed");
        },
      },
      browser: {
        close: async () => {
          throw new Error("disconnect failed");
        },
      },
      exited: Promise.resolve(),
    }),
    (error) =>
      error instanceof AggregateError &&
      error.errors.map((item) => item.message).join(",") ===
        "shutdown failed,disconnect failed",
  );
});

test("waits for exit after the verified window has already closed", async () => {
  let invoked = false;
  await closeNative({
    page: {
      isClosed: () => true,
      evaluate: async () => (invoked = true),
    },
    exited: Promise.resolve([0]),
  });
  assert.equal(invoked, false);
});
