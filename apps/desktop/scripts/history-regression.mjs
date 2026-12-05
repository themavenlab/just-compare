import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchNative, selectWorkspace } from "./native-harness.mjs";

const root = await mkdtemp(join(tmpdir(), "compare-history-"));
const config = join(root, "config");
let session;
try {
  const left = join(root, "left"),
    right = join(root, "right");
  for (const path of [config, left, right]) await mkdir(path);
  for (const path of [left, right]) {
    await mkdir(join(path, "nested"));
    await writeFile(
      join(path, "nested", "file.txt"),
      path === left ? "left\n" : "right\n",
    );
  }
  session = await launchNative(config);
  let page = session.page;
  const workspace = () => page.locator('.workspace-slot[aria-hidden="false"]');
  const idle = () =>
    page.waitForFunction(
      () => !document.querySelector(".new-tab-button")?.disabled,
    );
  await selectWorkspace(page, "folder");
  await workspace()
    .getByRole("button", { name: "Recent left folders", exact: true })
    .click();
  await workspace().getByText("No recent folders.", { exact: true }).waitFor();
  const input = (side) =>
    workspace().getByRole("combobox", { name: `${side} path`, exact: true });
  await input("left").press("Escape");
  assert.equal(await workspace().locator(".path-history").count(), 0);
  await input("left").fill(left);
  assert.equal(await workspace().locator(".folder-row").count(), 0);
  await input("left").press("Enter");
  await workspace().locator('.folder-row[data-relative="nested"]').waitFor();
  await idle();
  assert.equal((await session.call("read_settings")).recentFolders.length, 1);
  await input("right").fill(right);
  await input("right").press("Enter");
  await idle();
  let stored = await session.call("read_settings");
  assert.equal(stored.recentFolders.length, 2);
  assert.equal(stored.recentComparisons.length, 1);
  assert.equal(stored.recentComparisons[0].mode, "folder");
  assert.equal(
    await workspace()
      .locator('.folder-row[data-relative="nested/file.txt"]')
      .count(),
    0,
  );
  await input("left").fill(join(root, "missing"));
  await input("left").press("Enter");
  await workspace().getByRole("alert").waitFor();
  assert.ok(
    await workspace().locator('.folder-row[data-relative="nested"]').count(),
  );
  await idle();
  await workspace()
    .getByRole("button", { name: "Recent left folders", exact: true })
    .click();
  // The popup escapes the compact pane: every option must be hit-testable and
  // laid out below the full-width field, not squeezed into the path row.
  const geometry = await workspace().evaluate((ws) => {
    const field = ws
      .querySelector('[aria-label="left path"]')
      .closest(".path-input-field")
      .getBoundingClientRect();
    const options = [
      ...document.querySelectorAll(".path-history [role=option]"),
    ];
    return {
      field: [field.left, field.bottom, field.width],
      input: (() => {
        const box = ws
          .querySelector('[aria-label="left path"]')
          .getBoundingClientRect();
        return [box.left, box.right, box.top, box.bottom];
      })(),
      toggle: (() => {
        const button = ws.querySelector(".path-input-toggle");
        const box = button.getBoundingClientRect();
        const style = getComputedStyle(button);
        return {
          left: box.left,
          right: box.right,
          top: box.top,
          bottom: box.bottom,
          position: style.position,
          borderWidth: style.borderTopWidth,
        };
      })(),
      options: options.map((option) => {
        const box = option.getBoundingClientRect();
        const hit = document.elementFromPoint(
          box.left + 4,
          box.top + box.height / 2,
        );
        return {
          top: box.top,
          height: box.height,
          hit: hit === option || option.contains(hit),
          align: getComputedStyle(option).textAlign,
        };
      }),
    };
  });
  assert.equal(geometry.options.length, 2);
  assert.equal(geometry.toggle.position, "absolute");
  assert.equal(geometry.toggle.borderWidth, "0px");
  assert.ok(geometry.toggle.left > geometry.input[0]);
  assert.ok(geometry.toggle.right < geometry.input[1]);
  assert.ok(
    geometry.toggle.top >= geometry.input[2] &&
      geometry.toggle.bottom <= geometry.input[3],
    JSON.stringify(geometry),
  );
  for (const option of geometry.options) {
    assert.ok(
      option.hit,
      `Recent folder option is clipped: ${JSON.stringify(geometry)}`,
    );
    assert.ok(option.top >= geometry.field[1], JSON.stringify(geometry));
    assert.ok(option.height < 40, JSON.stringify(geometry));
    assert.ok(["left", "start"].includes(option.align));
  }
  await input("left").fill("left");
  assert.equal(await workspace().getByRole("option").count(), 1);
  await input("left").press("ArrowDown");
  await input("left").press("Enter");
  await idle();
  assert.ok((await input("left").inputValue()).endsWith("\\left"));
  stored = await session.call("read_settings");
  assert.equal(stored.recentFolders.length, 2);
  assert.equal(stored.recentComparisons.length, 1);
  // A failed history write retains published history and reports the failure.
  await rename(join(config, "settings.json"), join(config, "backup"));
  await mkdir(join(config, "settings.json"));
  await workspace()
    .getByRole("button", { name: "Recent right folders", exact: true })
    .click();
  await workspace()
    .getByRole("button", { name: "Clear folder history", exact: true })
    .click();
  await workspace().getByRole("alert").waitFor();
  await idle();
  await workspace()
    .getByRole("button", { name: "Recent right folders", exact: true })
    .click();
  assert.equal(await workspace().getByRole("option").count(), 2);
  await rm(join(config, "settings.json"), { recursive: true });
  await rename(join(config, "backup"), join(config, "settings.json"));
  await session.close();
  session = await launchNative(config);
  page = session.page;
  await page.getByRole("button", { name: /^folder: left \/ right$/ }).click();
  await workspace().locator('.folder-row[data-relative="nested"]').waitFor();
  await idle();
  assert.ok((await input("right").inputValue()).endsWith("\\right"));
  assert.equal(
    (await session.call("read_settings")).recentComparisons.length,
    1,
  );
  const persisted = await session.call("read_settings");
  await session.call("write_settings", {
    settings: { ...persisted, theme: "dark" },
  });
  await session.call("remember_history", { folders: [left], comparison: null });
  await session.call("write_history", {
    recentFolders: [],
    recentComparisons: null,
  });
  await session.call("write_line_detail", {
    lineDetail: { height: 220, collapsed: true },
  });
  assert.equal(
    (await session.call("read_settings")).theme,
    "dark",
    "Automatic history/layout writes must preserve other persisted preferences",
  );
  // File paths use the same dropdown of recently opened files, not a datalist.
  const fileA = join(root, "a.txt"),
    fileB = join(root, "b.txt");
  await writeFile(fileA, "alpha\n");
  await writeFile(fileB, "bravo\n");
  await selectWorkspace(page, "text");
  assert.equal(await page.locator("datalist").count(), 0);
  for (const file of [fileA, fileB]) {
    await input("left").fill(file);
    await input("left").press("Enter");
    await idle();
  }
  await workspace()
    .getByRole("textbox", { name: "Left text", exact: true })
    .getByText("bravo")
    .waitFor();
  await workspace()
    .getByRole("button", { name: "Recent left files", exact: true })
    .click();
  const fileOptions = workspace()
    .getByRole("listbox", { name: "Recent left files", exact: true })
    .getByRole("option");
  const recentFiles = (await fileOptions.allTextContents()).slice(0, 2);
  assert.ok(
    recentFiles[0].endsWith("\\b.txt") && recentFiles[1].endsWith("\\a.txt"),
    JSON.stringify(recentFiles),
  );
  assert.equal(
    await workspace()
      .getByRole("button", { name: /^Remove recent file/ })
      .count(),
    0,
  );
  await fileOptions.filter({ hasText: "a.txt" }).click();
  await idle();
  await workspace()
    .getByRole("textbox", { name: "Left text", exact: true })
    .getByText("alpha")
    .waitFor();
  assert.equal(await input("left").inputValue(), recentFiles[1]);

  await session.call("write_history", {
    recentFolders: null,
    recentComparisons: Array.from({ length: 20 }, (_, index) => ({
      mode: "text",
      left: `left-${index}.txt`,
      right: `right-${index}.txt`,
      base: "",
    })),
  });
  await page.reload();
  const recentHeading = page.getByRole("heading", {
    name: "Recent comparisons",
    exact: true,
  });
  await recentHeading.waitFor();
  await page.keyboard.press("Tab");
  assert.equal(
    await page.evaluate(() => document.activeElement?.className),
    "skip-link",
    "The first Home keyboard stop should bypass repeated navigation.",
  );
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.id === "home-main");
  const homeLayout = await page.evaluate(() => {
    const main = document.querySelector(".home-main");
    const launcher = document.querySelector(".launcher-grid");
    const history = document.querySelector(".home-panel");
    return {
      landmark: document.querySelectorAll("main").length,
      mainWidth: main?.getBoundingClientRect().width ?? 0,
      launcherWidth: launcher?.getBoundingClientRect().width ?? 0,
      historyWidth: history?.getBoundingClientRect().width ?? 0,
      homeWidth: document.querySelector(".home-screen")?.clientWidth ?? 0,
      homeHeight: document.querySelector(".home-screen")?.clientHeight ?? 0,
      historyBottom: history?.getBoundingClientRect().bottom ?? Infinity,
      historyTop: history?.getBoundingClientRect().top ?? -Infinity,
      homeBottom:
        document.querySelector(".home-screen")?.getBoundingClientRect()
          .bottom ?? 0,
    };
  });
  assert.equal(homeLayout.landmark, 1);
  assert.ok(
    homeLayout.historyWidth <= 900,
    "Recent comparisons should stay in a compact column near each row action.",
  );
  assert.ok(
    homeLayout.launcherWidth <= homeLayout.homeWidth,
    "Workflow cards should stay within the available Home column.",
  );
  assert.ok(homeLayout.historyTop < homeLayout.homeHeight);
  assert.ok(
    homeLayout.historyBottom <= homeLayout.homeBottom,
    "Recent comparisons should be visible without scrolling the Home screen.",
  );

  const beforeRemoval = await session.call("read_settings");
  await page
    .getByRole("button", {
      name: "Remove recent comparison 1",
      exact: true,
    })
    .click();
  await page.waitForFunction(
    () =>
      document
        .querySelector(".home-panel [role=status]")
        ?.textContent?.trim() === "Recent comparison removed.",
  );
  assert.equal(
    (await session.call("read_settings")).recentComparisons.length,
    19,
  );
  await page.getByRole("button", { name: "Undo", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".home-comparison-list .session-item")
        .length === 20,
  );
  assert.deepEqual(
    (await session.call("read_settings")).recentComparisons,
    beforeRemoval.recentComparisons,
    "Undo should restore the removed entry and original ordering.",
  );

  await page.getByRole("button", { name: "Clear comparison history" }).click();
  await page.waitForFunction(
    () =>
      document
        .querySelector(".home-panel [role=status]")
        ?.textContent?.trim() === "Comparison history cleared.",
  );
  assert.deepEqual((await session.call("read_settings")).recentComparisons, []);
  await page.getByRole("button", { name: "Undo", exact: true }).focus();
  await page.keyboard.press("Space");
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".home-comparison-list .session-item")
        .length === 20,
  );
  assert.deepEqual(
    (await session.call("read_settings")).recentComparisons,
    beforeRemoval.recentComparisons,
    "Undo should restore cleared history in its original ordering.",
  );

  const contrast = async (theme) => {
    const currentTheme = await page.evaluate(
      () => document.documentElement.dataset.theme,
    );
    if (currentTheme !== theme)
      await page
        .getByRole("button", { name: "Toggle theme", exact: true })
        .click();
    await page.waitForFunction(
      (expected) => document.documentElement.dataset.theme === expected,
      theme,
    );
    return page.evaluate(() => {
      const card = document.querySelector(".workflow-launcher");
      const description = document.querySelector(".launcher-description");
      if (
        !(card instanceof HTMLElement) ||
        !(description instanceof HTMLElement)
      )
        throw new Error("Comparison cards are missing.");
      const rgb = (color) =>
        color
          .match(/[\d.]+/g)
          ?.slice(0, 3)
          .map(Number);
      const luminance = (channels) =>
        channels
          .map((channel) => {
            const value = channel / 255;
            return value <= 0.04045
              ? value / 12.92
              : ((value + 0.055) / 1.055) ** 2.4;
          })
          .reduce(
            (total, channel, index) =>
              total + channel * [0.2126, 0.7152, 0.0722][index],
            0,
          );
      const foreground = rgb(getComputedStyle(description).color);
      const background = rgb(getComputedStyle(card).backgroundColor);
      if (!foreground || !background)
        throw new Error("Unable to read workflow-card colors.");
      const light = Math.max(luminance(foreground), luminance(background));
      const dark = Math.min(luminance(foreground), luminance(background));
      return {
        contrast: (light + 0.05) / (dark + 0.05),
        background: getComputedStyle(card).backgroundColor,
        color: getComputedStyle(description).color,
      };
    });
  };
  for (const theme of ["light", "dark"]) {
    const colors = await contrast(theme);
    assert.ok(
      colors.contrast >= 4.5,
      `${theme} workflow-card description contrast ${colors.contrast}:1 should be at least 4.5:1 (${colors.color} on ${colors.background}).`,
    );
  }

  await page.setViewportSize({ width: 1280, height: 800 });
  const compactLayout = await page.evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
    historyWidth: document.querySelector(".home-panel")?.getBoundingClientRect()
      .width,
    launcherWidth: document
      .querySelector(".launcher-grid")
      ?.getBoundingClientRect().width,
    horizontalOverflow:
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth,
    homeScrollHeight: document.querySelector(".home-screen")?.scrollHeight,
    homeClientHeight: document.querySelector(".home-screen")?.clientHeight,
    historyTop: document.querySelector(".home-panel")?.getBoundingClientRect()
      .top,
    historyBottom: document
      .querySelector(".home-panel")
      ?.getBoundingClientRect().bottom,
    homeTop: document.querySelector(".home-screen")?.getBoundingClientRect()
      .top,
    homeBottom: document.querySelector(".home-screen")?.getBoundingClientRect()
      .bottom,
    mainScrollHeight: document.querySelector(".home-main")?.scrollHeight,
    mainClientHeight: document.querySelector(".home-main")?.clientHeight,
    listScrollHeight: document.querySelector(".home-comparison-list")
      ?.scrollHeight,
    listClientHeight: document.querySelector(".home-comparison-list")
      ?.clientHeight,
    sidebarScrollHeight: document.querySelector(".home-sidebar")?.scrollHeight,
    sidebarClientHeight: document.querySelector(".home-sidebar")?.clientHeight,
  }));
  assert.deepEqual([compactLayout.width, compactLayout.height], [1280, 800]);
  assert.equal(compactLayout.horizontalOverflow, false);
  assert.ok(compactLayout.historyWidth <= 900);
  assert.ok(compactLayout.historyTop >= compactLayout.homeTop);
  assert.ok(compactLayout.listScrollHeight > compactLayout.listClientHeight);
  assert.ok(compactLayout.mainScrollHeight >= compactLayout.mainClientHeight);
  assert.equal(compactLayout.homeScrollHeight, compactLayout.homeClientHeight);
  assert.equal(
    compactLayout.sidebarScrollHeight,
    compactLayout.sidebarClientHeight,
  );

  const scrollState = await page.evaluate(() => {
    const list = document.querySelector(".home-comparison-list");
    const home = document.querySelector(".home-screen");
    const main = document.querySelector(".home-main");
    const heroHeading = document.querySelector(".home-hero h2");
    if (
      !(list instanceof HTMLElement) ||
      !(home instanceof HTMLElement) ||
      !(main instanceof HTMLElement) ||
      !(heroHeading instanceof HTMLElement)
    )
      throw new Error("The home history layout is missing required elements.");
    const heroTop = heroHeading.getBoundingClientRect().top;
    list.scrollTop = list.scrollHeight;
    return {
      clientHeight: list.clientHeight,
      scrollHeight: list.scrollHeight,
      listScrollTop: list.scrollTop,
      homeScrollTop: home.scrollTop,
      homeScrollHeight: home.scrollHeight,
      homeClientHeight: home.clientHeight,
      mainScrollTop: main.scrollTop,
      heroTop,
      heroTopAfter: heroHeading.getBoundingClientRect().top,
    };
  });
  assert.ok(scrollState.scrollHeight > scrollState.clientHeight);
  assert.ok(scrollState.listScrollTop > 0);
  assert.equal(scrollState.homeScrollHeight, scrollState.homeClientHeight);
  assert.equal(scrollState.homeScrollTop, 0);
  assert.equal(scrollState.mainScrollTop, 0);
  assert.equal(scrollState.heroTopAfter, scrollState.heroTop);
  const lastHistory = page
    .locator(".home-comparison-list .session-open")
    .last();
  await lastHistory.scrollIntoViewIfNeeded();
  assert.ok(
    await lastHistory.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return element.contains(
        document.elementFromPoint(
          bounds.left + bounds.width / 2,
          bounds.top + bounds.height / 2,
        ),
      );
    }),
    "The final recent comparison must be reachable by scrolling.",
  );
  console.log(
    "Native history regression passed: submission, one/two roots, keyboard picker, unclipped popup, recent-file dropdown, retained stale results, bounded persisted tuples, restart and failed persistence, Home skip navigation, compact visible history layout, contained recent-list scrolling, reversible history updates, and light/dark contrast.",
  );
} finally {
  if (session) await session.close();
  await rm(root, { recursive: true, force: true });
}
