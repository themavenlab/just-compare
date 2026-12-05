import type { RecentComparison } from "../../lib/api";

type RemovedComparison = {
  comparison: RecentComparison;
  index: number;
};

function comparisonKey(comparison: RecentComparison) {
  return JSON.stringify([
    comparison.mode,
    comparison.left,
    comparison.right,
    comparison.base,
  ]);
}

function sameHistory(left: RecentComparison[], right: RecentComparison[]) {
  return (
    left.length === right.length &&
    left.every((comparison, index) => {
      const other = right[index];
      return other && comparisonKey(comparison) === comparisonKey(other);
    })
  );
}

function removedComparisons(
  before: RecentComparison[],
  after: RecentComparison[],
): RemovedComparison[] {
  const remaining = new Map<string, number>();
  for (const comparison of after) {
    const key = comparisonKey(comparison);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }

  const removed: RemovedComparison[] = [];
  before.forEach((comparison, index) => {
    const key = comparisonKey(comparison);
    const count = remaining.get(key) ?? 0;
    if (count) remaining.set(key, count - 1);
    else removed.push({ comparison, index });
  });
  return removed;
}

export function restoreRecentComparisons(
  current: RecentComparison[],
  before: RecentComparison[],
  after: RecentComparison[],
): RecentComparison[] {
  if (sameHistory(current, after)) return before;

  const additions = removedComparisons(current, after);
  const restored = [...current];
  for (const { comparison, index } of removedComparisons(before, after)) {
    const key = comparisonKey(comparison);
    const targetCount = before.filter(
      (item) => comparisonKey(item) === key,
    ).length;
    const restoredCount = restored.filter(
      (item) => comparisonKey(item) === key,
    ).length;
    if (restoredCount >= targetCount) continue;

    const next = before
      .slice(index + 1)
      .map(comparisonKey)
      .find((candidate) =>
        restored.some((item) => comparisonKey(item) === candidate),
      );
    if (next) {
      const nextIndex = restored.findIndex(
        (item) => comparisonKey(item) === next,
      );
      restored.splice(nextIndex, 0, comparison);
      continue;
    }

    const previous = before
      .slice(0, index)
      .reverse()
      .map(comparisonKey)
      .find((candidate) =>
        restored.some((item) => comparisonKey(item) === candidate),
      );
    if (previous) {
      const previousIndex = restored.findIndex(
        (item) => comparisonKey(item) === previous,
      );
      restored.splice(previousIndex + 1, 0, comparison);
      continue;
    }

    restored.splice(Math.min(additions.length, restored.length), 0, comparison);
  }

  return restored.slice(0, 20);
}
