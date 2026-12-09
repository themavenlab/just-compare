import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { executableName, tauriConfig } from "./app-config.mjs";

export const storeIdentity = Object.freeze({
  name: "TheMavenLab.JustCompare",
  publisher: "CN=A266218B-395C-4CD1-A1EF-AE4605D7113C",
  publisherDisplayName: "The Maven Lab",
  storeId: "9MXXWGZP2CR5",
});

export function msixVersion(version) {
  if (
    typeof version !== "string" ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.0)?$/.test(version)
  )
    throw new Error(
      "Store version must be major.minor.build, optionally followed by .0; prereleases and nonzero revisions are not supported.",
    );
  const parts = version.split(".").map(Number);
  if (parts.some((part) => part > 65535) || parts[0] === 0)
    throw new Error(
      "MSIX version components must fit 0..65535 and major must be greater than zero.",
    );
  return [...parts.slice(0, 3), 0].join(".");
}

export const windowsIdentity = Object.freeze({
  ...storeIdentity,
  version: msixVersion(tauriConfig.version),
  executableName,
});

export function packageChannel(args) {
  if (args.length === 0) return "Store";
  if (
    args.length === 2 &&
    args[0] === "--channel" &&
    ["Local", "Store"].includes(args[1])
  )
    return args[1];
  throw new Error("Usage: package-msix.mjs [--channel Local|Store]");
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  console.log(JSON.stringify(windowsIdentity));
