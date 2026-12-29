import { execFileSync } from "node:child_process";
import {
  access,
  cp,
  mkdir,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { shellExtension } from "./shell-extension.mjs";

export async function copyWindowsRuntime({
  root,
  desktop,
  cli,
  destination,
  host,
  executableName,
  shellExtension: shellExtensionSource,
}) {
  if (!/^x86_64-pc-windows-(msvc|gnu)$/.test(host))
    throw new Error(`Unsupported Windows packaging host: ${host}`);
  await access(desktop);
  await access(cli);
  await mkdir(destination, { recursive: true });
  await cp(desktop, join(destination, executableName));
  await cp(cli, join(destination, "compare.exe"));
  // Only the packaged build registers the modern context-menu handler.
  if (shellExtensionSource) {
    await access(shellExtensionSource);
    await cp(shellExtensionSource, join(destination, shellExtension.dll));
  }
  const loader = join(dirname(desktop), "WebView2Loader.dll");
  try {
    await access(loader);
  } catch (error) {
    if (error.code !== "ENOENT" || host.endsWith("-gnu")) throw error;
    return false;
  }
  const version = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `(Get-Item -LiteralPath '${loader.replaceAll("'", "''")}').VersionInfo.FileVersion`,
    ],
    { encoding: "utf8" },
  ).trim();
  if (version !== "1.0.3800.47")
    throw new Error(
      `Review the WebView2 loader license for changed version ${version}.`,
    );
  await cp(loader, join(destination, "WebView2Loader.dll"));
  await cp(
    join(root, "licenses", "webview2-loader.txt"),
    join(destination, "WebView2Loader-LICENSE.txt"),
  );
  return true;
}

const LICENSE_NAME = /^(licen[sc]e|unlicense|copying|notice|copyright)/i;
const COPIED_NAME = /^(licen[sc]e|unlicense|copying|notice|copyright|readme)/i;
// Crates whose package carries no license file but whose upstream repository does.
const UPSTREAM_LICENSES = [
  [/^alloc-stdlib$/, "alloc-stdlib.txt"],
  [/^webview2-com(-sys|-macros)?$/, "webview2-rs.txt"],
];

function holders(authors, name) {
  const names = (authors ?? [])
    .map((author) =>
      typeof author === "string" ? author : (author?.name ?? ""),
    )
    .map((author) => author.replace(/\s*<[^>]*>/, "").trim())
    .filter(Boolean);
  return names.length > 0 ? names.join(", ") : `the authors of ${name}`;
}

// Writes the license text for a package that ships none, or throws so it cannot go unnoticed.
async function supplyLicense(
  root,
  folder,
  { name, version, license, repository, authors },
) {
  const upstream = UPSTREAM_LICENSES.find(([pattern]) => pattern.test(name));
  if (upstream) {
    await cp(
      join(root, "licenses", "crates", upstream[1]),
      join(folder, "LICENSE-NOTICE.txt"),
    );
    return;
  }
  const holder = holders(authors, name);
  const ids = [
    ...new Set(
      String(license)
        .split(/[\s()/]+/)
        .filter((id) => id && !["OR", "AND", "WITH"].includes(id)),
    ),
  ];
  const sections = [];
  for (const id of ids) {
    let text;
    try {
      text = await readFile(
        join(root, "licenses", "spdx", `${id}.txt`),
        "utf8",
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      throw new Error(
        `${name} ${version} ships no license file and licenses/spdx/${id}.txt is missing.`,
        { cause: error },
      );
    }
    sections.push(
      `----- ${id} -----\n\n${text.replace(/<year>[ ,]*<(?:owner|copyright holders)>\.?/g, holder).trim()}`,
    );
  }
  await writeFile(
    join(folder, "LICENSE-NOTICE.txt"),
    [
      `${name} ${version}`,
      `License: ${license}`,
      `Repository: ${repository ?? "not listed"}`,
      "",
      `This package does not include its own license file. The standard text of each license that applies to it follows, with the copyright holders named as: ${holder}.`,
      "",
      sections.join("\n\n"),
      "",
    ].join("\n"),
  );
}

export async function collectWindowsNotices(root, destination, host) {
  const packages = new Map();
  for (const manifest of [
    "Cargo.toml",
    join("apps", "desktop", "src-tauri", "Cargo.toml"),
  ]) {
    const metadata = JSON.parse(
      execFileSync(
        "cargo",
        [
          "metadata",
          "--locked",
          "--format-version",
          "1",
          "--filter-platform",
          host,
          "--manifest-path",
          manifest,
        ],
        { cwd: root, maxBuffer: 32 * 1024 * 1024, encoding: "utf8" },
      ),
    );
    for (const pkg of metadata.packages)
      if (pkg.source) packages.set(`${pkg.name}-${pkg.version}`, pkg);
  }
  for (const filename of [
    "LICENSE-MIT",
    "BRANDING.md",
    "LICENSE-APACHE",
    "Cargo.lock",
    "package-lock.json",
  ])
    await cp(join(root, filename), join(destination, filename));
  await cp(
    join(root, "apps", "desktop", "src-tauri", "Cargo.lock"),
    join(destination, "desktop-Cargo.lock"),
  );
  const notices = [];
  for (const [name, pkg] of [...packages].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (!pkg.license) throw new Error(`Missing Rust license: ${name}`);
    const source = dirname(pkg.manifest_path);
    const folder = join(destination, "third-party", "rust", name);
    await mkdir(folder, { recursive: true });
    let hasLicense = false;
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (entry.isFile() && COPIED_NAME.test(entry.name)) {
        await cp(join(source, entry.name), join(folder, entry.name));
        hasLicense ||= LICENSE_NAME.test(entry.name);
      }
      if (entry.isDirectory() && /^licen[sc]es?$/i.test(entry.name)) {
        await cp(join(source, entry.name), join(folder, entry.name), {
          recursive: true,
        });
        hasLicense = true;
      }
    }
    if (!hasLicense)
      await supplyLicense(root, folder, {
        name: pkg.name,
        version: pkg.version,
        license: pkg.license,
        repository: pkg.repository,
        authors: pkg.authors,
      });
    if (pkg.license.includes("MPL-2.0"))
      await cp(source, join(destination, "third-party", "mpl-source", name), {
        recursive: true,
      });
    notices.push({
      ecosystem: "rust",
      name: pkg.name,
      version: pkg.version,
      license: pkg.license,
      repository: pkg.repository,
    });
  }
  const lock = JSON.parse(
    await readFile(join(root, "package-lock.json"), "utf8"),
  );
  for (const [path, pkg] of Object.entries(lock.packages)) {
    if (!path.includes("node_modules") || pkg.link) continue;
    const source = resolve(root, path);
    let manifest;
    try {
      manifest = JSON.parse(
        await readFile(join(source, "package.json"), "utf8"),
      );
    } catch (error) {
      if (error.code !== "ENOENT" || !pkg.optional || !pkg.license) throw error;
      notices.push({
        ecosystem: "npm",
        name: path,
        version: pkg.version,
        license: pkg.license,
        notInstalled: true,
      });
      continue;
    }
    if (!manifest.license) throw new Error(`Missing npm license: ${path}`);
    const folder = join(
      destination,
      "third-party",
      "npm",
      path.replaceAll("/", "_"),
    );
    await mkdir(folder, { recursive: true });
    let hasLicense = false;
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (entry.isFile() && COPIED_NAME.test(entry.name)) {
        await cp(join(source, entry.name), join(folder, entry.name));
        hasLicense ||= LICENSE_NAME.test(entry.name);
      }
    }
    if (!hasLicense)
      await supplyLicense(root, folder, {
        name: manifest.name,
        version: manifest.version,
        license: manifest.license,
        repository: manifest.repository?.url ?? manifest.repository,
        authors: [manifest.author].filter(Boolean),
      });
    if (manifest.license.includes("MPL-2.0"))
      await cp(
        source,
        join(
          destination,
          "third-party",
          "mpl-source",
          path.replaceAll("/", "_"),
        ),
        { recursive: true },
      );
    notices.push({
      ecosystem: "npm",
      name: manifest.name,
      version: manifest.version,
      license: manifest.license,
      repository: manifest.repository,
    });
  }
  await writeFile(
    join(destination, "THIRD-PARTY.json"),
    JSON.stringify(notices, null, 2),
  );
  return notices;
}
