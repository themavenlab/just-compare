import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  access,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { msixManifest } from "./package-msix.mjs";

test(
  "MSIX icon generation preserves transparency and supplies every taskbar variant",
  {
    skip: process.platform !== "win32",
  },
  async (t) => {
    const destination = await mkdtemp(join(tmpdir(), "windows-icons-test-"));
    const script = fileURLToPath(
      new URL("./windows-icons.ps1", import.meta.url),
    );

    await t.test(
      "MSIX resource index registers taskbar size and alternate-form qualifiers",
      {
        skip: process.platform !== "win32",
      },
      async (t) => {
        const sdk = join(
          process.env["ProgramFiles(x86)"],
          "Windows Kits",
          "10",
          "bin",
        );
        let versions;
        try {
          versions = (await readdir(sdk))
            .filter((name) => /^\d+\.\d+\.\d+\.\d+$/.test(name))
            .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          return t.skip("Windows SDK is not installed");
        }
        let makepri;
        for (const version of versions) {
          const candidate = join(sdk, version, "x64", "makepri.exe");
          try {
            await access(candidate);
            makepri = candidate;
            break;
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }
        if (!makepri) return t.skip("Windows SDK makepri.exe is not installed");
        const staging = await mkdtemp(
          join(tmpdir(), "windows-resources-test-"),
        );
        const run = (script, args) =>
          spawnSync(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-File",
              fileURLToPath(new URL(script, import.meta.url)),
              ...args,
            ],
            { encoding: "utf8" },
          );
        try {
          const icons = run("./windows-icons.ps1", [
            "-SourcePath",
            fileURLToPath(
              new URL("../src-tauri/icons/128x128@2x.png", import.meta.url),
            ),
            "-DestinationPath",
            join(staging, "Assets"),
          ]);
          assert.ifError(icons.error);
          assert.equal(icons.status, 0, icons.stderr);
          await writeFile(
            join(staging, "AppxManifest.xml"),
            msixManifest("1.0.0"),
          );
          const index = run("./windows-resources.ps1", [
            "-StagingPath",
            staging,
            "-MakePriPath",
            makepri,
          ]);
          assert.ifError(index.error);
          assert.equal(index.status, 0, index.stderr);
          const dump = join(staging, "dump.xml");
          const result = spawnSync(makepri, [
            "dump",
            "/if",
            join(staging, "resources.pri"),
            "/of",
            dump,
            "/dt",
            "detailed",
            "/o",
          ]);
          assert.ifError(result.error);
          assert.equal(result.status, 0, result.stderr?.toString("utf16le"));
          const xml = await readFile(dump, "utf8");
          for (const size of [
            16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 256,
          ]) {
            assert.ok(
              xml.includes(`name="TargetSize" value="${size}"`),
              `Missing size ${size}`,
            );
          }
          assert.match(xml, /name="AlternateForm" value="UNPLATED"/);
          assert.match(xml, /name="AlternateForm" value="LIGHTUNPLATED"/);
          assert.match(
            xml,
            /Square44x44Logo\.targetsize-32_altform-unplated\.png/,
          );
          const failure = run("./windows-resources.ps1", [
            "-StagingPath",
            join(staging, "missing"),
            "-MakePriPath",
            makepri,
          ]);
          assert.notEqual(failure.status, 0);
        } finally {
          await rm(staging, { recursive: true, force: true });
        }
      },
    );
    const source = fileURLToPath(
      new URL("../src-tauri/icons/128x128@2x.png", import.meta.url),
    );
    const generate = (input, output) =>
      spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-File",
          script,
          "-SourcePath",
          input,
          "-DestinationPath",
          output,
        ],
        { encoding: "utf8" },
      );
    try {
      const result = generate(source, destination);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      const expected = new Map([
        ["StoreLogo.png", 50],
        ["Square44x44Logo.png", 44],
        ["Square150x150Logo.png", 150],
      ]);
      for (const size of [
        16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 256,
      ]) {
        for (const form of [
          "",
          "_altform-unplated",
          "_altform-lightunplated",
        ]) {
          expected.set(`Square44x44Logo.targetsize-${size}${form}.png`, size);
        }
      }
      assert.deepEqual(
        (await readdir(destination)).sort(),
        [...expected.keys()].sort(),
      );
      for (const [name, size] of expected) {
        const png = await readFile(join(destination, name));
        assert.equal(
          png.subarray(0, 8).toString("hex"),
          "89504e470d0a1a0a",
          name,
        );
        assert.equal(png.readUInt32BE(16), size, name);
        assert.equal(png.readUInt32BE(20), size, name);
        assert.equal(png[25], 6, `${name} must have an alpha channel`);
      }
      const quote = (value) => `'${value.replaceAll("'", "''")}'`;
      const pixels = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
Get-ChildItem -LiteralPath ${quote(destination)} -Filter *.png | ForEach-Object {
    $image = [Drawing.Bitmap]::FromFile($_.FullName)
    try {
        if ($image.GetPixel(0, 0).A -ne 0) { throw "Opaque corner: $($_.Name)" }
        $visible = $false
        for ($y = 0; $y -lt $image.Height; $y++) {
            for ($x = 0; $x -lt $image.Width; $x++) {
                if ($image.GetPixel($x, $y).A -gt 0) { $visible = $true; break }
            }
            if ($visible) { break }
        }
        if (-not $visible) { throw "Empty icon: $($_.Name)" }
    } finally { $image.Dispose() }
}`,
        ],
        { encoding: "utf8" },
      );
      assert.ifError(pixels.error);
      assert.equal(pixels.status, 0, pixels.stderr);
      const missing = generate(join(destination, "missing.png"), destination);
      assert.notEqual(missing.status, 0);
      assert.match(missing.stderr, /FromFile/);
      const blocked = join(destination, "StoreLogo.png");
      const unwritable = generate(source, blocked);
      assert.notEqual(unwritable.status, 0);
    } finally {
      await rm(destination, { recursive: true, force: true });
    }
  },
);
