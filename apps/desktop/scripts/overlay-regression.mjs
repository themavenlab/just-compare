import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchNative, selectWorkspace } from "./native-harness.mjs";

const root = await mkdtemp(join(tmpdir(), "compare-overlays-"));
let session;
const failures = [];
function check(condition, message) {
  if (!condition) failures.push(message);
}
try {
  const config = join(root, "config");
  await mkdir(config);
  const left = join(root, "left");
  const right = join(root, "right");
  await mkdir(left);
  await mkdir(right);
  await writeFile(join(left, "context-menu.txt"), "left\n");
  await writeFile(join(right, "context-menu.txt"), "right\n");
  session = await launchNative(config);
  const settings = await session.call("read_settings");
  const recent = Array.from({ length: 20 }, (_, index) =>
    join(root, `long-synthetic-folder-${index}`, `source-${index}.txt`),
  );
  await session.call("write_settings", {
    settings: { ...settings, recent, recentFolders: recent },
  });
  await session.close();
  session = await launchNative(config);
  const { page } = session;
  page.setDefaultTimeout(10000);
  const workspace = page.locator('.workspace-slot[aria-hidden="false"]');
  const box = async (locator) => locator.boundingBox();
  async function fits(locator, label, width, height) {
    const bounds = await box(locator);
    check(
      bounds &&
        bounds.x >= 0 &&
        bounds.y >= 0 &&
        bounds.x + bounds.width <= width + 1 &&
        bounds.y + bounds.height <= height + 1,
      `${label}: clipped at ${width}x${height}: ${JSON.stringify(bounds)}`,
    );
  }
  for (const [width, height] of [
    [1440, 900],
    [960, 720],
    [640, 480],
    [1440, 480],
  ]) {
    await page.setViewportSize({ width, height });
    for (const trigger of await page
      .locator(".menubar .command-menu > button")
      .all()) {
      const label = await trigger.innerText();
      await trigger.click();
      const menu = page.getByRole("menu", { name: label, exact: true });
      await menu.waitFor();
      await fits(menu, `App ${label}`, width, height);
      await page.keyboard.press("Escape");
    }
    for (const mode of ["text", "folder", "merge"]) {
      await selectWorkspace(page, mode);
      const toolbar = workspace.locator(".command-bar").first();
      await toolbar.waitFor();
      if (mode === "text" || mode === "merge")
        await workspace
          .locator(".cm-scroller")
          .nth(mode === "merge" ? 2 : 1)
          .waitFor();
      for (const trigger of await workspace
        .locator(".command-menu > button")
        .all()) {
        const label = await trigger.innerText();
        const before = await box(toolbar);
        await trigger.click();
        const menu = workspace.getByRole("menu", { name: label, exact: true });
        await menu.waitFor();
        await fits(menu, `${mode} ${label}`, width, height);
        check(
          JSON.stringify(await box(toolbar)) === JSON.stringify(before),
          `${mode} ${label}: toolbar shift`,
        );
        await page.keyboard.press("End");
        await fits(
          page.locator(":focus"),
          `${mode} ${label} last action`,
          width,
          height,
        );
        await page.keyboard.press("Escape");
        check((await menu.count()) === 0, `${mode} ${label}: Escape dismissal`);
      }
      for (const options of await workspace.locator(".file-options").all()) {
        const summary = options.locator("summary");
        const before = await box(summary);
        await summary.click();
        await fits(
          options.locator(":scope > .toolbar"),
          `${mode} source options`,
          width,
          height,
        );
        check(
          JSON.stringify(await box(summary)) === JSON.stringify(before),
          `${mode}: source options trigger shifts`,
        );
        await summary.press("Escape");
        check(
          (await options.getAttribute("open")) === null,
          `${mode}: source options lack Escape dismissal`,
        );
        await options.evaluate((element) => {
          element.open = false;
        });
        await summary.click();
        await options
          .getByRole("button", { name: "UTF-8 copy", exact: true })
          .click();
        const confirmation = page.getByRole("dialog", {
          name: "Confirm action",
          exact: true,
        });
        await confirmation.waitFor();
        await fits(confirmation, `${mode} source confirmation`, width, height);
        await confirmation
          .getByRole("button", { name: "Cancel", exact: true })
          .click();
        await confirmation.waitFor({ state: "hidden" });
        check(
          await summary.evaluate(
            (element) => document.activeElement === element,
          ),
          `${mode}: cancelling source action loses trigger focus`,
        );
      }
      for (const trigger of await workspace
        .locator(".path-input-toggle")
        .all()) {
        const reachable = await trigger.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          return element.contains(
            document.elementFromPoint(
              bounds.x + bounds.width / 2,
              bounds.y + bounds.height / 2,
            ),
          );
        });
        check(
          reachable,
          `${mode} ${width}: recent-path trigger is clipped or covered`,
        );
        if (!reachable) continue;
        await trigger.click();
        const history = workspace.locator(".path-history");
        await history.waitFor();
        await fits(history, `${mode} recent paths`, width, height);
        const input = trigger.locator("..").getByRole("combobox");
        for (let index = 0; index < 20; index++) await input.press("ArrowDown");
        const activeId = await input.getAttribute("aria-activedescendant");
        if (activeId) {
          const active = page.locator(`[id="${activeId}"]`);
          const activeBox = await box(active);
          const historyBox = await box(history.getByRole("listbox"));
          check(
            activeBox.y >= historyBox.y &&
              activeBox.y + activeBox.height <=
                historyBox.y + historyBox.height,
            `${mode} ${width}: highlighted recent path is outside dropdown: ${JSON.stringify({ activeBox, historyBox })}`,
          );
        }
        await input.press("Escape");
        check(
          (await history.count()) === 0,
          `${mode}: recent paths Escape dismissal`,
        );
      }
      if (mode === "text" || mode === "folder" || mode === "merge") {
        for (const name of mode === "text"
          ? ["Preferences", "Comparison rules"]
          : ["Preferences"]) {
          await page.getByRole("button", { name: "View", exact: true }).click();
          await page.getByRole("menuitem", { name, exact: true }).click();
          const panel = workspace.locator(
            `details[data-panel="${name === "Preferences" ? "preferences" : "rules"}"]`,
          );
          await panel.locator(":scope > summary").waitFor();
          await fits(panel, `${mode} ${name}`, width, height);
          await panel.locator(":scope > summary").press("Escape");
          check(
            (await panel.getAttribute("open")) === null,
            `${mode}: ${name} lacks Escape dismissal`,
          );
          await panel.evaluate((element) => {
            element.open = false;
          });
        }
      }
      await page.getByRole("button", { name: "Session", exact: true }).click();
      await page
        .getByRole("menuitem", { name: "Saved Sessions...", exact: true })
        .click();
      const sessions = page.getByRole("dialog", {
        name: "Saved Sessions",
        exact: true,
      });
      await sessions.waitFor();
      await fits(sessions, `${mode} Saved Sessions dialog`, width, height);
      await page.keyboard.press("Escape");
      await sessions.waitFor({ state: "hidden" });
      if (mode === "folder") {
        await workspace
          .getByRole("combobox", { name: "left path", exact: true })
          .fill(left);
        await workspace
          .getByRole("combobox", { name: "right path", exact: true })
          .fill(right);
        await workspace
          .getByRole("button", { name: "Scan folders", exact: true })
          .click();
        const row = workspace.locator(
          '.folder-row[data-relative="context-menu.txt"]',
        );
        await row.waitFor();
        await row.locator(".folder-side").last().click({ button: "right" });
        const menu = page.getByRole("menu", {
          name: "Actions for context-menu.txt",
          exact: true,
        });
        await menu.waitFor();
        await fits(menu, "Folder context actions", width, height);
        await page.setViewportSize({ width: 640, height: 480 });
        await page.waitForFunction(() => {
          const menu = document.querySelector(
            '[role="menu"][aria-label="Actions for context-menu.txt"]',
          );
          if (!menu) return false;
          const bounds = menu.getBoundingClientRect();
          return (
            bounds.x >= 0 &&
            bounds.y >= 0 &&
            bounds.right <= innerWidth &&
            bounds.bottom <= innerHeight
          );
        });
        await fits(menu, "Folder context actions after resize", 640, 480);
        await page.keyboard.press("Escape");
        await page.setViewportSize({ width, height });
      }
    }
    await page.getByRole("button", { name: "Help", exact: true }).click();
    await page
      .getByRole("menuitem", { name: "Keyboard shortcuts", exact: true })
      .click();
    const help = page.getByRole("dialog", { name: "Help & About" });
    await help.waitFor();
    await fits(help, "Help dialog", width, height);
    await help
      .getByRole("button", { name: "Getting Started", exact: true })
      .click();
    await fits(help, "Help Getting Started", width, height);
    await page.keyboard.press("Escape");
    await help.waitFor({ state: "hidden" });
  }
  console.log(
    failures.length
      ? [...new Set(failures)].join("\n")
      : "PASS: core modes, command/context menu containment and resize, source options and cancellation focus, keyboard-visible recent paths, preferences/rules dismissal, session/Help dialogs, and compact folder/merge controls at four viewport sizes.",
  );
  assert.equal(failures.length, 0, "Overlay interaction defects");
} finally {
  await session?.close();
  await rm(root, { recursive: true, force: true });
}
