import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PathInput } from "./PathInput";

describe("path input display", () => {
  it.each([
    [
      "file",
      String.raw`\\?\C:\folder\file.txt`,
      String.raw`C:\folder\file.txt`,
    ],
    [
      "file",
      String.raw`\\?\UNC\server\share\file.txt`,
      String.raw`\\server\share\file.txt`,
    ],
    ["file", String.raw`C:\folder\file.txt`, String.raw`C:\folder\file.txt`],
    [
      "file",
      String.raw`\\?\Volume{abc}\file.txt`,
      String.raw`\\?\Volume{abc}\file.txt`,
    ],
    ["folder", String.raw`\\?\C:\folder`, String.raw`C:\folder`],
  ] as const)("shows %s path %s as %s", (kind, value, display) => {
    const markup = renderToStaticMarkup(
      <PathInput
        kind={kind}
        side="left"
        value={value}
        recent={[]}
        disabled={false}
        onPathChange={() => {}}
        onChoose={() => {}}
      />,
    );
    expect(markup).toContain(`value="${display}"`);
  });
});
