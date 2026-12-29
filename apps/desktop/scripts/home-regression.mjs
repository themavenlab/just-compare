import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchNative } from "./native-harness.mjs";

const root = await mkdtemp(join(tmpdir(), "compare-home-"));
let session;
try {
  const left = join(root, "left.txt");
  const right = join(root, "right.txt");
  await writeFile(left, "left\n");
  await writeFile(right, "right\n");
  await mkdir(join(root, "config"));
  session = await launchNative(join(root, "config"));
  const { page } = session;
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const home = page.locator(".home-screen");
  await home.locator(".workflow-launcher:enabled").first().waitFor();

  async function reachable(locator) {
    await locator.scrollIntoViewIfNeeded();
    assert.ok(
      await locator.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const x = bounds.left + bounds.width / 2;
        const y = bounds.top + bounds.height / 2;
        return element.contains(document.elementFromPoint(x, y));
      }),
      `Home control is clipped or covered: ${await locator.textContent()}`,
    );
  }
  async function geometry(width, height) {
    await page.setViewportSize({ width, height });
    const measurements = await home.evaluate((element) => {
      const main = element.querySelector(".home-main");
      const sidebar = element.querySelector(".home-sidebar");
      const grid = element.querySelector(".launcher-grid");
      const boxes = [element, main, sidebar, grid].map((node) => ({
        width: node.clientWidth,
        content: node.scrollWidth,
      }));
      const a = main.getBoundingClientRect(),
        b = sidebar.getBoundingClientRect();
      return {
        boxes,
        overlap:
          a.left < b.right &&
          a.right > b.left &&
          a.top < b.bottom &&
          a.bottom > b.top,
        cardHeights: [...grid.children].map(
          (card) => card.getBoundingClientRect().height,
        ),
      };
    });
    assert.equal(
      measurements.overlap,
      false,
      `Overlapping Home columns at ${width}x${height}`,
    );
    for (const box of measurements.boxes)
      assert.ok(
        box.content <= box.width + 1,
        `Horizontal Home overflow at ${width}x${height}: ${JSON.stringify(box)}`,
      );
    assert.ok(
      Math.max(...measurements.cardHeights) <= 150,
      `Oversized Home cards at ${width}x${height}`,
    );
    for (const card of await home.locator(".workflow-launcher").all())
      await reachable(card);
    await reachable(
      home.getByRole("heading", { name: "Recent comparisons", exact: true }),
    );
    await reachable(
      home.getByRole("button", { name: "Save preferences", exact: true }),
    );
    console.log(
      `PASS: Home geometry and reachable controls at ${width}x${height}`,
    );
  }
  for (const size of [
    [1440, 900],
    [1280, 800],
    [1024, 768],
    [900, 600],
    [700, 600],
    [640, 480],
  ])
    await geometry(...size);

  const settings = await session.call("read_settings");
  const rawDrivePath = String.raw`\\?\C:\Temp\left.txt`;
  const rawUncPath = String.raw`\\?\UNC\server\share\right.txt`;
  const expectedDrivePath = String.raw`C:\Temp\left.txt`;
  const expectedUncPath = String.raw`\\server\share\right.txt`;
  await session.call("write_settings", {
    settings: {
      ...settings,
      recent: [rawDrivePath, rawUncPath],
      sessions: Array.from({ length: 12 }, (_, index) => ({
        name: `Saved comparison ${index + 1} ${"long-name-".repeat(12)}`,
        mode: "text",
        left,
        right,
        base: "",
      })).concat({
        name: "Synthetic path session",
        mode: "text",
        left: rawDrivePath,
        right: rawUncPath,
        base: "",
      }),
      recentComparisons: [
        { mode: "text", left: rawDrivePath, right: rawUncPath, base: "" },
      ],
    },
  });
  assert.deepEqual(
    (await session.call("read_settings")).recent,
    [rawDrivePath, rawUncPath],
    "Home path presentation must not rewrite persisted recent paths",
  );
  await page.reload();
  await home.locator(".workflow-launcher:enabled").first().waitFor();
  assert.equal(
    await home
      .locator(".home-sidebar .session-open")
      .filter({ hasText: "Synthetic path session" })
      .getAttribute("title"),
    `Synthetic path session: ${expectedDrivePath} / ${expectedUncPath}`,
  );
  assert.equal(
    await home
      .locator(".home-comparison-list .session-open")
      .first()
      .getAttribute("title"),
    `text: ${expectedDrivePath} / ${expectedUncPath}`,
  );
  for (const size of [
    [1280, 800],
    [640, 480],
  ])
    await geometry(...size);
  const search = home.getByRole("searchbox", {
    name: "Search sessions and recent paths",
  });
  await search.fill("Saved comparison 12");
  assert.equal(await home.locator(".home-sidebar .session-open").count(), 1);
  await reachable(home.locator(".home-sidebar .session-open"));
  await search.fill("");
  await home
    .getByRole("button", { name: "Add saved session", exact: true })
    .click();
  await reachable(
    home.getByRole("button", { name: "Add session", exact: true }),
  );
  await home.getByRole("button", { name: "Cancel", exact: true }).click();

  const screenshots = process.env.COMPARE_HOME_SCREENSHOTS;
  for (const theme of ["light", "dark"]) {
    if (theme === "dark")
      await home
        .getByRole("button", { name: "Toggle theme", exact: true })
        .click();
    for (const [width, height] of [
      [1280, 800],
      [640, 480],
    ]) {
      await page.setViewportSize({ width, height });
      await home.evaluate((element) => {
        for (const node of [
          element,
          ...element.querySelectorAll(".home-main, .home-sidebar"),
        ])
          node.scrollTop = 0;
      });
      if (screenshots) {
        await mkdir(screenshots, { recursive: true });
        await page.screenshot({
          path: join(screenshots, `home-after-${theme}-${width}.png`),
        });
      }
    }
    await geometry(1024, 768);
  }
  await home
    .getByRole("button", { name: "Clear comparison history", exact: true })
    .click();
  await home
    .getByText("Comparison history cleared.", { exact: true })
    .last()
    .waitFor();
  await home.getByRole("button", { name: "Undo", exact: true }).click();
  await home.locator(".home-comparison-list .session-open").waitFor();

  for (const mode of ["folder", "text", "merge"]) {
    const card = home.locator(`[data-workflow="${mode}"]`);
    await card.focus();
    await card.press("Enter");
    await page.locator('.workspace-slot[aria-hidden="false"]').waitFor();
    assert.equal(await home.count(), 0, `Launcher did not open ${mode}`);
    assert.equal(
      await page
        .getByRole("tab", { selected: true })
        .locator(".tab-kind")
        .getAttribute("data-kind"),
      mode,
    );
    await page.locator(".tab-home").click();
    await home.waitFor();
  }
  assert.deepEqual(errors, []);
  console.log(
    "PASS: Home long-content layout, light/dark themes, session search, form reachability, history undo, and keyboard launch of core workflows.",
  );
} finally {
  try {
    if (session) await session.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
