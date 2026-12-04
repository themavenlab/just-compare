import { readFile } from "node:fs/promises";
import { join } from "node:path";

// The CLSIDs, DLL name and item types here must match crates/compare-shell-ext;
// packaging-regression.mjs verifies the Rust constants against this module.
export const shellExtension = {
  dll: "JustCompareShell.dll",
  displayName: "Just Compare context menu",
  verbs: [
    {
      id: "JustCompareSelect",
      clsid: "5CAF9411-BF39-4598-B0B7-32417250F45A",
    },
    {
      id: "JustCompareCompare",
      clsid: "484A93DE-4FB4-4BC9-91C5-2210B980BB3A",
    },
  ],
  itemTypes: ["*", "Directory"],
};

export const shellExtensionNamespaces = `  xmlns:com="http://schemas.microsoft.com/appx/manifest/com/windows10"
  xmlns:desktop4="http://schemas.microsoft.com/appx/manifest/desktop/windows10/4"
  xmlns:desktop5="http://schemas.microsoft.com/appx/manifest/desktop/windows10/5"`;

export const shellExtensionIgnorable = "com desktop4 desktop5";

export function shellExtensionManifestExtensions() {
  const verbs = shellExtension.verbs
    .map(
      ({ id, clsid }) =>
        `            <desktop5:Verb Id="${id}" Clsid="${clsid}" />`,
    )
    .join("\n");
  const itemTypes = shellExtension.itemTypes
    .map(
      (type) =>
        `          <desktop5:ItemType Type="${type}">\n${verbs}\n          </desktop5:ItemType>`,
    )
    .join("\n");
  const classes = shellExtension.verbs
    .map(
      ({ clsid }) =>
        `            <com:Class Id="${clsid}" Path="${shellExtension.dll}" ThreadingModel="STA" />`,
    )
    .join("\n");
  return `        <desktop4:Extension Category="windows.fileExplorerContextMenus">
          <desktop4:FileExplorerContextMenus>
${itemTypes}
          </desktop4:FileExplorerContextMenus>
        </desktop4:Extension>
        <com:Extension Category="windows.comServer">
          <com:ComServer>
            <com:SurrogateServer DisplayName="${shellExtension.displayName}">
${classes}
            </com:SurrogateServer>
          </com:ComServer>
        </com:Extension>`;
}

// Reads the identity constants from the Rust crate so packaging cannot drift from it.
export async function rustShellExtensionConstants(root) {
  const source = await readFile(
    join(root, "crates", "compare-shell-ext", "src", "logic.rs"),
    "utf8",
  );
  const read = (name) =>
    new RegExp(`pub const ${name}: &str = r?"([^"]+)";`).exec(source)?.[1];
  return {
    dll: read("HANDLER_DLL"),
    selectClsid: read("SELECT_CLSID"),
    compareClsid: read("COMPARE_CLSID"),
  };
}
