import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { launchNative, selectWorkspace } from "./native-harness.mjs";

async function replaceEditorText(page, editor, text) {
  await editor.click();
  await editor.press("Control+A");
  await page.keyboard.insertText(text);
}

const root = await mkdtemp(join(tmpdir(), "compare-acceptance-"));
const config = join(root, "config");
await mkdir(config);
let session;
try {
  session = await launchNative(config);
  const { page, call } = session;
  await selectWorkspace(page, "text");
  const options = {
    ignoreCase: false,
    ignoreWhitespace: false,
    ignoreLineEndings: false,
    patterns: [],
  };
  const timings = [];
  const left = Array.from(
    { length: 20000 },
    (_, i) => `${i} ${"a".repeat(42)}\n`,
  ).join("");
  const right = left.replace("100 a", "100 b");
  assert.ok(Buffer.byteLength(left) <= 1024 * 1024);
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    const spans = await call("compare_text", {
      left,
      right,
      options,
      jobId: `bench-${i}`,
    });
    assert.equal(spans.filter((span) => span.kind !== "equal").length, 1);
    timings.push(performance.now() - start);
  }
  const liveCandidate = Array.from(
    { length: 5000 },
    (_, i) => `${String(i).padStart(4, "0")} ${"a".repeat(44)}\n`,
  ).join("");
  const liveCandidateRight = liveCandidate.replace(
    `0100 ${"a".repeat(44)}`,
    `0100 ${"b".repeat(44)}`,
  );
  const liveCandidateTimings = [];
  assert.equal(Buffer.byteLength(liveCandidate), 250_000);
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    const spans = await call("compare_text", {
      left: liveCandidate,
      right: liveCandidateRight,
      options,
      jobId: `live-bench-${i}`,
    });
    assert.equal(spans.filter((span) => span.kind !== "equal").length, 1);
    liveCandidateTimings.push(performance.now() - start);
  }
  const compareCancellationId = "compare-cancel-bench";
  // Comparisons of near-identical text finish in microseconds, so cancel a
  // maximally different pair of documents near the 1 MiB limit instead.
  const cancelLeft = Array.from(
    { length: 20000 },
    (_, i) => `${(i * 7919) % 20000} left ${"a".repeat(30)}\n`,
  ).join("");
  const cancelRight = Array.from(
    { length: 20000 },
    (_, i) => `${(i * 104729) % 20001} right ${"b".repeat(30)}\n`,
  ).join("");
  assert.ok(Buffer.byteLength(cancelLeft) <= 1024 * 1024);
  const cancelledComparison = call("compare_text", {
    left: cancelLeft,
    right: cancelRight,
    options,
    jobId: compareCancellationId,
  });
  await new Promise((resolve) => setTimeout(resolve, 1));
  await call("cancel_job", { jobId: compareCancellationId });
  await assert.rejects(cancelledComparison, /cancelled/);
  const a = join(root, "a"),
    b = join(root, "b");
  await mkdir(a);
  await mkdir(b);
  for (let i = 0; i < 1000; i++) {
    await writeFile(join(a, `${i}.txt`), "a".repeat(4096));
    await writeFile(join(b, `${i}.txt`), "a".repeat(4096));
  }
  const start = performance.now();
  const rows = await call("scan_folders", {
    left: a,
    right: b,
    options: { exclude: [] },
    rules: {},
    jobId: "folder-bench",
  });
  const scanMs = performance.now() - start;
  assert.equal(rows.entries.length, 1000);
  assert.ok(rows.entries.every((row) => row.status === "same"));
  const cancelStart = performance.now();
  const pending = call("scan_folders", {
    left: a,
    right: b,
    options: { exclude: [] },
    rules: { content: "binary" },
    jobId: "cancel-bench",
  });
  const cancelled = assert.rejects(pending, /cancelled/);
  // Observe the registered job before expecting cancellation; a finished job is not cancelled.
  await new Promise((resolve) => setTimeout(resolve, 10));
  await call("cancel_job", { jobId: "cancel-bench" });
  await cancelled;
  const cancelMs = performance.now() - cancelStart;
  assert.ok(cancelMs < 2500, `Cancellation took ${cancelMs} ms`);
  await page
    .getByRole("textbox", { name: "Left text", exact: true })
    .fill("a\n");
  await page
    .getByRole("textbox", { name: "Right text", exact: true })
    .fill("extra\na\n");
  await page
    .getByRole("textbox", { name: "Right text", exact: true })
    .press("Control+Enter");
  await page
    .getByRole("heading", { name: "1 changed regions", exact: true })
    .waitFor();
  await page.locator(".alignment-gap").first().waitFor();
  const alignment = await page.evaluate(() => {
    const line = (label) =>
      [
        ...document
          .querySelector(`[aria-label="${label}"]`)
          .querySelectorAll(".cm-line"),
      ]
        .find((node) => node.textContent === "a")
        .getBoundingClientRect().top;
    return Math.abs(line("Left text") - line("Right text"));
  });
  assert.ok(alignment <= 2, `Editable rows differ by ${alignment}px`);
  const leftEditor = page.getByRole("textbox", {
    name: "Left text",
    exact: true,
  });
  const rightEditor = page.getByRole("textbox", {
    name: "Right text",
    exact: true,
  });
  await replaceEditorText(page, leftEditor, "a\nb\nc\nd\n");
  await replaceEditorText(page, rightEditor, "x\na\nb\ny\nc\nd\n");
  await page
    .getByRole("heading", { name: "2 changed regions", exact: true })
    .waitFor();
  await page
    .getByRole("button", { name: "Go to difference 1", exact: true })
    .focus();
  await page.keyboard.press("Alt+ArrowDown");
  assert.equal(
    await page
      .getByRole("button", { name: "Go to difference 2", exact: true })
      .getAttribute("aria-pressed"),
    "true",
  );
  const overLimit = Array.from(
    { length: 33 },
    (_, i) => `${String(i).padStart(2, "0")} ${"x".repeat(8000)}`,
  ).join("\n");
  assert.ok(Buffer.byteLength(overLimit) > 256 * 1024);
  await replaceEditorText(page, leftEditor, overLimit);
  await page
    .getByRole("heading", { name: "1 changed regions", exact: true })
    .waitFor();
  const alerts = await page.getByRole("alert").allTextContents();
  assert.deepEqual(alerts, [], `Unexpected error alerts: ${alerts.join("; ")}`);
  const memory = JSON.parse(
    execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `Get-Process -Id ${session.pid} | Select-Object PeakWorkingSet64,WorkingSet64 | ConvertTo-Json -Compress`,
      ],
      { encoding: "utf8" },
    ),
  );
  console.log(
    JSON.stringify(
      {
        os: `Windows ${release()}`,
        cpu: cpus()[0].model,
        ramGiB: totalmem() / 1024 ** 3,
        textBytes: Buffer.byteLength(left),
        textLines: 20000,
        compareMs: timings,
        liveCompareCandidateBytes: Buffer.byteLength(liveCandidate),
        liveCompareCandidateLines: 5000,
        liveCompareCandidateMs: liveCandidateTimings,
        folderFilesPerSide: 1000,
        folderBytesPerFile: 4096,
        scanMs,
        cancelMs,
        alignmentPixels: alignment,
        nativeProcessMemory: memory,
      },
      null,
      2,
    ),
  );
  await call("plugin:window|close", { label: "main" });
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(
    await page.evaluate(() => Boolean(document.querySelector("main"))),
    true,
    "Dirty editors must prevent unconfirmed close.",
  );
  await session.close();
  session = null;

  const repo = join(root, "git");
  await mkdir(repo);
  const git = (...args) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "--quiet");
  git("config", "core.autocrlf", "false");
  await writeFile(join(repo, "file.txt"), "a\nb\n");
  git("add", "file.txt"); // Use the index as baseline; no fixture commits or global Git changes.
  await writeFile(join(repo, "file.txt"), "A\nb\n");
  const cli = fileURLToPath(
    new URL("../../../target/debug/compare.exe", import.meta.url),
  ).replaceAll("\\", "/");
  const command = `"${cli}" git-diff "$LOCAL" "$REMOTE"`;
  session = await launchNative(
    config,
    [
      "-c",
      "diff.tool=workbench",
      "-c",
      `difftool.workbench.cmd=${command}`,
      "difftool",
      "--no-prompt",
    ],
    { launcher: "git", cwd: repo },
  );
  await session.page
    .getByText("UTF-8 draft", { exact: false })
    .last()
    .waitFor({ state: "hidden" });
  await session.destroy();
  assert.equal(await session.waitExit(), 0);
  await session.close();
  session = null;
  const directoryCommand = `"${cli}" gui "$LOCAL" "$REMOTE"`;
  session = await launchNative(
    config,
    [
      "-c",
      "diff.tool=workbench",
      "-c",
      `difftool.workbench.cmd=${directoryCommand}`,
      "difftool",
      "--dir-diff",
      "--no-symlinks",
      "--no-prompt",
    ],
    { launcher: "git", cwd: repo },
  );
  await session.page
    .getByRole("button", { name: "Scan folders", exact: true })
    .click();
  await session.page
    .getByRole("region", { name: "Folder comparison entries" })
    .getByLabel("Left: file.txt (file)", { exact: true })
    .getByText("file.txt", { exact: true })
    .waitFor();
  await session.destroy();
  assert.equal(await session.waitExit(), 0);
  await session.close();
  session = null;
  const blobs = ["a\nb\n", "A\nb\n", "a\nB\n"].map((text) =>
    execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo,
      input: text,
      encoding: "utf8",
    }).trim(),
  );
  execFileSync("git", ["update-index", "--index-info"], {
    cwd: repo,
    input:
      `0 ${"0".repeat(40)}\tfile.txt\n` +
      blobs.map((blob, i) => `100644 ${blob} ${i + 1}\tfile.txt\n`).join(""),
  });
  const mergeCommand = `"${cli}" git-merge "$BASE" "$LOCAL" "$REMOTE" "$MERGED"`;
  session = await launchNative(
    config,
    [
      "-c",
      "merge.tool=workbench",
      "-c",
      `mergetool.workbench.cmd=${mergeCommand}`,
      "-c",
      "mergetool.workbench.trustExitCode=true",
      "mergetool",
      "--no-prompt",
      "file.txt",
    ],
    { launcher: "git", cwd: repo },
  );
  await session.page
    .getByText("UTF-8 draft", { exact: false })
    .last()
    .waitFor({ state: "hidden" });
  await session.page
    .getByRole("button", { name: "Merge three inputs", exact: true })
    .click();
  await session.page
    .getByRole("heading", { name: "0 unresolved conflicts", exact: true })
    .waitFor();
  await session.page
    .getByRole("button", { name: "Save merge output", exact: true })
    .click();
  assert.equal(await session.waitExit(), 0);
  assert.equal(await readFile(join(repo, "file.txt"), "utf8"), "A\nB\n");
  assert.equal(git("ls-files", "--unmerged"), "");
  console.log(
    "PASS: editable alignment/shortcuts, bounded native performance/cancellation, real Git difftool/directory mode/mergetool.",
  );
} finally {
  if (session) await session.close();
  await rm(root, { recursive: true });
}
