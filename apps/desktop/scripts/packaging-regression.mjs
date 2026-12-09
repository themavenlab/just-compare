import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { executableName } from "./app-config.mjs";
import {
  msixManifest,
  msixVersion,
  packageMsix,
  storeIdentity,
} from "./package-msix.mjs";
import {
  rustShellExtensionConstants,
  shellExtension,
} from "./shell-extension.mjs";
import { copyWindowsRuntime } from "./windows-distribution.mjs";

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));

test("Store versions are strict, bounded and have a reserved zero revision", () => {
  assert.equal(msixVersion("1.2.3"), "1.2.3.0");
  assert.equal(msixVersion("65535.65535.65535.0"), "65535.65535.65535.0");
  for (const version of [
    undefined,
    "0.1.0",
    "1.2",
    "1.2.3.4",
    "1.2.3.0.0",
    "1.2.3-beta",
    "01.2.3",
    "65536.0.0",
    "-1.0.0",
    "1.2.3\n",
  ])
    assert.throws(() => msixVersion(version));
});

test("manifest preserves Store identity, architecture, language and executable resources", () => {
  const manifest = msixManifest("1.0.0");
  for (const value of [
    storeIdentity.name,
    storeIdentity.publisher,
    storeIdentity.publisherDisplayName,
    executableName,
    'Version="1.0.0.0"',
    'ProcessorArchitecture="x64"',
    'Language="en-us"',
    'MinVersion="10.0.19041.0"',
    "runFullTrust",
    "unvirtualizedResources",
    "<desktop6:RegistryWriteVirtualization>disabled</desktop6:RegistryWriteVirtualization>",
    'Category="windows.appExecutionAlias"',
    `Alias="${executableName}"`,
    "Assets\\Square44x44Logo.png",
    "Assets\\Square150x150Logo.png",
  ])
    assert.ok(manifest.includes(value), value);
  assert.throws(() => msixManifest("1.0.0.1"));
});

test("manifest registers the modern context-menu handler through a package COM surrogate", () => {
  const manifest = msixManifest("1.0.0");
  for (const value of [
    'xmlns:com="http://schemas.microsoft.com/appx/manifest/com/windows10"',
    'xmlns:desktop4="http://schemas.microsoft.com/appx/manifest/desktop/windows10/4"',
    'xmlns:desktop5="http://schemas.microsoft.com/appx/manifest/desktop/windows10/5"',
    "com desktop4 desktop5",
    'Category="windows.fileExplorerContextMenus"',
    'Category="windows.comServer"',
    "<com:SurrogateServer",
  ])
    assert.ok(manifest.includes(value), value);
  for (const type of shellExtension.itemTypes) {
    const block = manifest.split(`<desktop5:ItemType Type="${type}">`)[1];
    assert.ok(block, `item type ${type}`);
    for (const { id, clsid } of shellExtension.verbs)
      assert.ok(
        block
          .split("</desktop5:ItemType>")[0]
          .includes(`<desktop5:Verb Id="${id}" Clsid="${clsid}" />`),
        `${type} ${id}`,
      );
  }
  for (const { clsid } of shellExtension.verbs)
    assert.ok(
      manifest.includes(
        `<com:Class Id="${clsid}" Path="${shellExtension.dll}" ThreadingModel="STA" />`,
      ),
      clsid,
    );
});

test("handler identity in the manifest matches the Rust crate", async () => {
  const rust = await rustShellExtensionConstants(repositoryRoot);
  assert.equal(rust.dll, shellExtension.dll);
  assert.deepEqual(
    [rust.selectClsid, rust.compareClsid],
    shellExtension.verbs.map(({ clsid }) => clsid),
  );
});

test("MSIX builder stages its registered handler and rejects a missing DLL", async () => {
  const root = await mkdtemp(join(tmpdir(), "just-compare-msix-builder-test-"));
  const log = mock.method(console, "log", () => {});
  try {
    const desktop = join(root, "apps", "desktop", "src-tauri");
    const desktopRelease = join(desktop, "target", "release");
    const release = join(root, "target", "release");
    await mkdir(desktopRelease, { recursive: true });
    await mkdir(release, { recursive: true });
    await writeFile(join(desktopRelease, "just-compare.exe"), "desktop");
    await writeFile(join(release, "compare.exe"), "cli");
    const handler = join(release, "compare_shell_ext.dll");
    const calls = [];
    const run = (command, args) => {
      calls.push({ command, args });
      if (command === "rustc") return "host: x86_64-pc-windows-msvc\n";
      if (command === "makeappx")
        writeFileSync(args[args.indexOf("/p") + 1], "msix");
      if (command === "git") return args[0] === "rev-parse" ? "test\n" : "";
      return "";
    };
    const options = {
      root,
      platform: "win32",
      run,
      findTool: async (name) => name,
      collectNotices: async () => [],
    };
    await assert.rejects(packageMsix(options), { code: "ENOENT" });
    await writeFile(handler, "handler");
    calls.length = 0;
    await packageMsix(options);
    const evidence = JSON.parse(log.mock.calls[0].arguments[0]);
    assert.equal(
      await readFile(join(evidence.staging, shellExtension.dll), "utf8"),
      "handler",
    );
    assert.ok(
      (
        await readFile(join(evidence.staging, "AppxManifest.xml"), "utf8")
      ).includes(`Path="${shellExtension.dll}"`),
    );
    const iconCall = calls.findIndex(
      ({ command, args }) =>
        command === "powershell.exe" &&
        args.some((arg) => arg.endsWith("windows-icons.ps1")),
    );
    const resourceCall = calls.findIndex(
      ({ command, args }) =>
        command === "powershell.exe" &&
        args.some((arg) => arg.endsWith("windows-resources.ps1")),
    );
    const packCall = calls.findIndex(({ command }) => command === "makeappx");
    assert.ok(
      iconCall >= 0 && resourceCall > iconCall && packCall > resourceCall,
    );
    assert.equal(
      calls[resourceCall].args[
        calls[resourceCall].args.indexOf("-MakePriPath") + 1
      ],
      "makepri",
    );
    assert.deepEqual(
      calls.filter(({ command }) =>
        /signtool|add-appxpackage|import-certificate/i.test(command),
      ),
      [],
    );
    calls.length = 0;
    await assert.rejects(
      packageMsix({
        ...options,
        run(command, args) {
          if (
            command === "powershell.exe" &&
            args.some((arg) => arg.endsWith("windows-resources.ps1"))
          )
            throw new Error("resource generation failed");
          return run(command, args);
        },
      }),
      /resource generation failed/,
    );
    assert.equal(
      calls.some(({ command }) => command === "makeappx"),
      false,
    );
  } finally {
    log.mock.restore();
    await rm(root, { recursive: true });
  }
});

test("payload includes CLI, permits absent MSVC loader, and rejects missing inputs", async () => {
  const root = await mkdtemp(join(tmpdir(), "just-compare-package-test-"));
  try {
    const desktop = join(root, "app.exe");
    const cli = join(root, "cli.exe");
    await writeFile(desktop, "synthetic desktop");
    await writeFile(cli, "synthetic cli");
    const options = {
      root,
      desktop,
      cli,
      destination: join(root, "payload"),
      host: "x86_64-pc-windows-msvc",
      executableName,
    };
    assert.equal(await copyWindowsRuntime(options), false);
    assert.equal(
      await readFile(join(options.destination, "compare.exe"), "utf8"),
      "synthetic cli",
    );
    assert.equal(
      await readFile(join(options.destination, executableName), "utf8"),
      "synthetic desktop",
    );
    await assert.rejects(
      readFile(join(options.destination, shellExtension.dll)),
      { code: "ENOENT" },
    );
    const handler = join(root, "handler.dll");
    await writeFile(handler, "synthetic handler");
    await copyWindowsRuntime({
      ...options,
      destination: join(root, "packaged"),
      shellExtension: handler,
    });
    assert.equal(
      await readFile(join(root, "packaged", shellExtension.dll), "utf8"),
      "synthetic handler",
    );
    await assert.rejects(
      copyWindowsRuntime({
        ...options,
        destination: join(root, "no-handler"),
        shellExtension: join(root, "missing.dll"),
      }),
      { code: "ENOENT" },
    );
    await assert.rejects(
      copyWindowsRuntime({ ...options, cli: join(root, "missing.exe") }),
      { code: "ENOENT" },
    );
    await assert.rejects(
      copyWindowsRuntime({ ...options, host: "x86_64-pc-windows-gnu" }),
      { code: "ENOENT" },
    );
    await assert.rejects(
      copyWindowsRuntime({ ...options, host: "aarch64-pc-windows-msvc" }),
      /Unsupported/,
    );
    await mkdir(join(root, "not-a-file"));
    await assert.rejects(
      copyWindowsRuntime({ ...options, cli: join(root, "not-a-file") }),
    );
  } finally {
    await rm(root, { recursive: true });
  }
});

test("payload includes the WebView2 loader and its relocated license", async () => {
  const root = await mkdtemp(join(tmpdir(), "just-compare-loader-test-"));
  const source = fileURLToPath(
    new URL("../../../licenses/webview2-loader.txt", import.meta.url),
  );
  const version = mock.method(
    childProcess,
    "execFileSync",
    () => "1.0.3800.47",
  );
  syncBuiltinESMExports();
  try {
    const desktop = join(root, "app.exe");
    const cli = join(root, "cli.exe");
    const loader = join(root, "WebView2Loader.dll");
    const destination = join(root, "payload");
    await writeFile(desktop, "synthetic desktop");
    await writeFile(cli, "synthetic cli");
    await writeFile(loader, "synthetic loader");

    assert.equal(
      await copyWindowsRuntime({
        root: fileURLToPath(new URL("../../../", import.meta.url)),
        desktop,
        cli,
        destination,
        host: "x86_64-pc-windows-msvc",
        executableName,
      }),
      true,
    );
    assert.equal(version.mock.callCount(), 1);
    assert.equal(
      await readFile(join(destination, "WebView2Loader.dll"), "utf8"),
      "synthetic loader",
    );
    assert.deepEqual(
      await readFile(join(destination, "WebView2Loader-LICENSE.txt")),
      await readFile(source),
    );
    await assert.rejects(
      copyWindowsRuntime({
        root,
        desktop,
        cli,
        destination: join(root, "missing-license-payload"),
        host: "x86_64-pc-windows-msvc",
        executableName,
      }),
      { code: "ENOENT" },
    );
    version.mock.mockImplementation(() => "2.0.0.0");
    await assert.rejects(
      copyWindowsRuntime({
        root,
        desktop,
        cli,
        destination: join(root, "changed-version-payload"),
        host: "x86_64-pc-windows-msvc",
        executableName,
      }),
      /Review the WebView2 loader license/,
    );
  } finally {
    version.mock.restore();
    syncBuiltinESMExports();
    await rm(root, { recursive: true });
  }
});

test("marketing captures reject absent or public evidence destinations before launching", () => {
  const script = fileURLToPath(
    new URL("./capture-marketing.mjs", import.meta.url),
  );
  const output = join(
    tmpdir(),
    "compare-capture-guard",
    "website",
    "public",
    "screenshots",
  );
  for (const args of [[], [join(output, "manifest.json")]]) {
    const result = spawnSync(process.execPath, [script, output, ...args], {
      encoding: "utf8",
      env: { ...process.env, PUBLIC: process.env.PUBLIC ?? tmpdir() },
    });

    assert.equal(result.error, undefined);
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      process.platform === "win32"
        ? /evidence must not be public/
        : /Marketing captures require Windows/,
    );
  }
});

test("authored app and portable copy contain no competitor references", async () => {
  const source = fileURLToPath(new URL("../src/", import.meta.url));
  const forbidden = new RegExp(
    [
      ["beyond", "compare"].join("[\\s_-]*"),
      ["scooter", "software"].join("[\\s_-]*"),
    ].join("|"),
    "i",
  );
  for (const entry of await readdir(source, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !/\.(ts|tsx)$/.test(entry.name)) continue;
    assert.doesNotMatch(
      await readFile(join(entry.parentPath, entry.name), "utf8"),
      forbidden,
      entry.name,
    );
  }
  assert.doesNotMatch(
    await readFile(new URL("./package-windows.mjs", import.meta.url), "utf8"),
    forbidden,
  );
});
