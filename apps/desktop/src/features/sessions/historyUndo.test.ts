import { describe, expect, it } from "vitest";
import type { RecentComparison } from "../../lib/api";
import { restoreRecentComparisons } from "./historyUndo";

const comparison = (name: string): RecentComparison => ({
  mode: "text",
  left: `${name}-left.txt`,
  right: `${name}-right.txt`,
  base: "",
});

describe("restoreRecentComparisons", () => {
  it("restores the exact history and order when no newer change occurred", () => {
    const a = comparison("a");
    const b = comparison("b");
    const c = comparison("c");
    const before = [a, b, c];
    const after = [a, c];

    expect(restoreRecentComparisons(after, before, after)).toEqual(before);
  });

  it("preserves newer history entries while restoring a removed entry", () => {
    const a = comparison("a");
    const b = comparison("b");
    const c = comparison("c");
    const before = [a, b, c];
    const after = [b, c];
    const newer = comparison("new");

    expect(restoreRecentComparisons([newer, ...after], before, after)).toEqual([
      newer,
      ...before,
    ]);
  });

  it("does not restore entries removed by a later history change", () => {
    const a = comparison("a");
    const b = comparison("b");
    const c = comparison("c");
    const before = [a, b, c];
    const after = [b, c];
    const newer = comparison("new");
    const current = [newer, b];

    expect(restoreRecentComparisons(current, before, after)).toEqual([
      newer,
      a,
      b,
    ]);
  });

  it("restores cleared entries behind newer comparisons", () => {
    const before = [comparison("a"), comparison("b"), comparison("c")];
    const newer = comparison("new");

    expect(restoreRecentComparisons([newer], before, [])).toEqual([
      newer,
      ...before,
    ]);
  });

  it("keeps history within its persisted 20-entry limit", () => {
    const before = Array.from({ length: 20 }, (_, index) =>
      comparison(String(index)),
    );
    const after = before.slice(1);
    const newer = comparison("new");

    const restored = restoreRecentComparisons([newer, ...after], before, after);

    expect(restored).toHaveLength(20);
    expect(restored[0]).toEqual(newer);
    expect(restored[1]).toEqual(before[0]);
  });
});
