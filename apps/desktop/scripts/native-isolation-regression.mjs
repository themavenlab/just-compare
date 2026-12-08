import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchNative } from "./native-harness.mjs";

const root = await mkdtemp(join(tmpdir(), "compare-native-isolation-"));
let first;
let second;
try {
  const one = join(root, "one");
  const two = join(root, "two");
  await mkdir(one);
  await mkdir(two);
  first = await launchNative(one);
  second = await launchNative(two);
  assert.notEqual(first.pid, second.pid);
  await first.close();
  first = undefined;
  assert.equal(second.page.isClosed(), false);
  assert.ok(await second.call("read_settings"));
  await second.close();
  second = undefined;
  console.log(
    "PASS: closing one verified instance leaves the other responsive.",
  );
} finally {
  if (first) await first.close();
  if (second) await second.close();
  await rm(root, { recursive: true, force: true });
}
