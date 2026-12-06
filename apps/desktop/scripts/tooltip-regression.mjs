import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchNative, selectWorkspace } from "./native-harness.mjs";

const root = await mkdtemp(join(tmpdir(), "compare-tooltips-"));
let session;
try {
  const config = join(root, "config");
  await mkdir(config);
  session = await launchNative(config);
  const { page } = session;
  const workspace = page.locator('.workspace-slot[aria-hidden="false"]');
  let tested = 0;
  let disabledTested = 0;
  async function checkHint(control) {
    const hint = control.locator(".tool-tooltip");
    await hint.waitFor({ state: "visible" });
    const rect = await hint.boundingBox();
    const source = await control.boundingBox();
    const viewport = page.viewportSize();
    assert.ok(
      rect && source && viewport,
      "tooltip, control, and viewport have bounds",
    );
    assert.ok(
      rect.x >= 0 &&
        rect.y >= 0 &&
        rect.x + rect.width <= viewport.width + 1 &&
        rect.y + rect.height <= viewport.height + 1,
      `tooltip is clipped: ${JSON.stringify({ rect, viewport })}`,
    );
    const expectedX = Math.max(
      4,
      Math.min(
        source.x + (source.width - rect.width) / 2,
        viewport.width - rect.width - 4,
      ),
    );
    const expectedY = Math.max(
      4,
      source.y + source.height + rect.height + 6 <= viewport.height - 4
        ? source.y + source.height + 6
        : source.y - rect.height - 6,
    );
    assert.ok(
      Math.abs(rect.x - expectedX) < 1 && Math.abs(rect.y - expectedY) < 1,
      `tooltip is not positioned against its control: ${JSON.stringify({ rect, source, expectedX, expectedY })}`,
    );
    tested++;
  }
  for (const mode of ["text", "folder", "merge"]) {
    await selectWorkspace(page, mode);
    for (const [width, height] of [
      [1024, 768],
      [640, 480],
    ]) {
      await page.setViewportSize({ width, height });
      const controls = workspace.locator(".tool-control");
      for (const control of await controls.all()) {
        if (!(await control.isVisible())) continue;
        await control.hover();
        await checkHint(control);
      }
      const disabled = controls
        .filter({ has: page.locator("button:disabled") })
        .first();
      if (await disabled.count()) {
        await page.mouse.move(0, 0);
        await page.keyboard.press("Tab");
        await disabled.focus();
        await checkHint(disabled);
        await page.setViewportSize({ width: width + 40, height });
        await checkHint(disabled);
        await disabled.evaluate((element) => {
          element.style.top = "25px";
          element.dispatchEvent(new Event("scroll", { bubbles: true }));
        });
        await checkHint(disabled);
        await disabled.evaluate((element) => {
          element.style.top = "";
        });
        disabledTested++;
      }
    }
  }
  assert.ok(tested > 0, "at least one tooltip was tested");
  assert.ok(disabledTested > 0, "disabled keyboard tooltip was tested");
  console.log(
    `PASS: ${tested} tooltip bounds checked; ${disabledTested} disabled keyboard cases.`,
  );
} finally {
  if (session) await session.close();
  await rm(root, { recursive: true, force: true });
}
