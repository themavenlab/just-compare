import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchNative, selectWorkspace } from "./native-harness.mjs";

const root = await mkdtemp(join(tmpdir(), "compare-path-input-"));
let session;
try {
  const config = join(root, "config");
  const file = join(root, "example.txt");
  await mkdir(config);
  await writeFile(file, "sample\n");
  const extended = `\\\\?\\${file}`;
  session = await launchNative(config);
  const { page } = session;
  await selectWorkspace(page, "text");
  const workspace = page.locator('.workspace-slot[aria-hidden="false"]');
  const input = workspace.getByRole("combobox", {
    name: "left path",
    exact: true,
  });
  await input.fill(extended);
  assert.equal(await input.inputValue(), file);
  const request = page.waitForRequest((request) =>
    decodeURIComponent(request.url()).includes("open_document"),
  );
  await input.press("Enter");
  const opened = await request;
  assert.equal(opened.postDataJSON().path, extended);
  const response = await opened.response();
  assert.ok(response);
  assert.equal(response.headers()["tauri-response"], "ok");
  assert.equal((await response.json()).text, "sample\n");
  console.log(
    "PASS: file path displays without prefix and opens the original path.",
  );
} finally {
  if (session) await session.close();
  await rm(root, { recursive: true, force: true });
}
