import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  executableName,
  productName,
  productSlug,
  tauriConfig,
} from "./app-config.mjs";
import {
  collectWindowsNotices,
  copyWindowsRuntime,
} from "./windows-distribution.mjs";

if (process.platform !== "win32")
  throw new Error("This portable packaging target requires Windows.");
const root = fileURLToPath(new URL("../../../", import.meta.url));
const version = tauriConfig.version ?? "0.1.0";
const label = `${productSlug}-${version}-windows-x64-portable`;
const destination = join(root, "artifacts", label);
const host = /^host: (.+)$/m.exec(
  execFileSync("rustc", ["-vV"], { encoding: "utf8" }),
)?.[1];
if (!host?.startsWith("x86_64-pc-windows-"))
  throw new Error("Packaging requires a Windows x64 Rust host.");
const desktop = join(
  root,
  "apps",
  "desktop",
  "src-tauri",
  "target",
  "release",
  "just-compare.exe",
);
const cli = join(root, "target", "release", "compare.exe");
// The name is stable for package managers, so clear any earlier output first.
for (const stale of [
  destination,
  `${destination}.zip`,
  `${destination}-launch-check`,
])
  await rm(stale, { recursive: true, force: true });
await mkdir(destination, { recursive: true });
const loaderAvailable = await copyWindowsRuntime({
  root,
  desktop,
  cli,
  destination,
  host,
  executableName,
});
const notices = await collectWindowsNotices(root, destination, host);
await writeFile(
  join(destination, "README.txt"),
  [
    `${productName} ${version} - portable Windows x64 build.`,
    `Run ${executableName}. Requires the installed Microsoft WebView2 Evergreen Runtime.`,
    "This build is not code-signed, so Windows SmartScreen may show a warning.",
    "Text: 1 MiB / 20,000 lines per input. Folder: 10,000 entries per side, 100 MiB per file.",
    `Set COMPARE_DESKTOP to the absolute ${executableName} path when using compare.exe.`,
    "Settings use the OS application-config directory, not this portable folder.",
    "Third-party license/attribution files and MPL package source are included.",
    "THIRD-PARTY.json includes the full resolved build graph, not only linked runtime dependencies.",
  ].join("\r\n"),
);
const hashes = {};
for (const name of [
  "compare.exe",
  executableName,
  ...(loaderAvailable ? ["WebView2Loader.dll"] : []),
])
  hashes[name] = createHash("sha256")
    .update(await readFile(join(destination, name)))
    .digest("hex");
await writeFile(
  join(destination, "SHA256.json"),
  JSON.stringify(hashes, null, 2),
);
const quote = (path) => `'${path.replaceAll("'", "''")}'`;
const archive = destination + ".zip";
async function normalizeArchiveTimes(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await normalizeArchiveTimes(path);
    await utimes(
      path,
      new Date("2000-01-01T00:00:00Z"),
      new Date("2000-01-01T00:00:00Z"),
    );
  }
}
await normalizeArchiveTimes(destination);
execFileSync(
  "powershell",
  [
    "-NoProfile",
    "-Command",
    `$ErrorActionPreference='Stop'; Compress-Archive -LiteralPath ${quote(destination)} -DestinationPath ${quote(archive)} -CompressionLevel Optimal`,
  ],
  { stdio: "inherit" },
);
const unpacked = destination + "-launch-check";
execFileSync(
  "powershell",
  [
    "-NoProfile",
    "-Command",
    `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory(${quote(archive)}, ${quote(unpacked)})`,
  ],
  { stdio: "inherit" },
);
const extracted = join(unpacked, label);
for (const [name, expected] of Object.entries(hashes)) {
  const actual = createHash("sha256")
    .update(await readFile(join(extracted, name)))
    .digest("hex");
  if (actual !== expected) throw new Error(`Extracted ${name} hash mismatch.`);
}
const fixtures = await mkdtemp(join(tmpdir(), "compare-portable-check-"));
try {
  const left = join(fixtures, "left.txt");
  const right = join(fixtures, "right.txt");
  await writeFile(left, "a\n");
  await writeFile(right, "b\n");
  const result = spawnSync(
    join(extracted, "compare.exe"),
    ["diff", left, right],
    {
      encoding: "utf8",
      timeout: 30000,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 1 || !result.stdout.includes("Replace"))
    throw new Error(`Extracted CLI comparison failed: ${result.stderr}`);
} finally {
  await rm(fixtures, { recursive: true, force: true });
}
console.log(
  JSON.stringify(
    {
      archive,
      extracted,
      hashes,
      thirdPartyPackages: notices.length,
      verified:
        "Extracted executable hashes and CLI comparison verified; desktop launch not tested.",
    },
    null,
    2,
  ),
);
