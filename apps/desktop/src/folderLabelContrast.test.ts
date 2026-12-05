import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

const declaration = (block: string, name: string) => {
  const value = block.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1];
  if (!value) throw new Error(`Missing CSS declaration: ${name}`);
  return value.trim();
};

const color = (value: string) => {
  const match = value.match(/^#([0-9a-f]{6})$/i);
  const hex = match?.[1];
  if (!hex)
    throw new Error(`Expected a six-digit hex color, received ${value}`);
  const linearChannel = (offset: number) => {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return [linearChannel(0), linearChannel(2), linearChannel(4)] as const;
};

const luminance = (value: string) => {
  const [red, green, blue] = color(value);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};

const contrastRatio = (foreground: string, background: string) => {
  const foregroundLuminance = luminance(foreground);
  const backgroundLuminance = luminance(background);
  return (
    (Math.max(foregroundLuminance, backgroundLuminance) + 0.05) /
    (Math.min(foregroundLuminance, backgroundLuminance) + 0.05)
  );
};

const cssBlock = (pattern: RegExp, source = styles) => {
  const block = source.match(pattern)?.[1];
  if (!block) throw new Error(`Missing CSS block: ${pattern}`);
  return block;
};

describe("folder session label contrast", () => {
  it("meets the 4.5:1 contrast threshold in light and dark themes", () => {
    const light = cssBlock(/:root\s*\{([^}]*)\}/);
    const dark = cssBlock(/\[data-theme="dark"\]\s*\{([^}]*)\}/);
    const badge = cssBlock(
      /\.session-kind\[data-kind="folder"\]\s*\{([^}]*)\}/,
    );

    expect(badge).toContain("background: var(--changed)");
    expect(badge).toContain("color: var(--folder-label-text)");

    for (const theme of [light, dark]) {
      expect(
        contrastRatio(
          declaration(theme, "--folder-label-text"),
          declaration(theme, "--changed"),
        ),
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("uses system colors for the folder label in forced-colors mode", () => {
    const forcedColors = cssBlock(
      /@media \(forced-colors: active\)\s*\{([\s\S]*)/,
    );
    const forcedColorTokens = cssBlock(
      /:root,\s*\[data-theme="dark"\]\s*\{([^}]*)\}/,
      forcedColors,
    );

    expect(declaration(forcedColorTokens, "--changed")).toBe("Canvas");
    expect(declaration(forcedColorTokens, "--folder-label-text")).toBe(
      "CanvasText",
    );
  });
});
