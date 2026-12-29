import { createReadStream } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const debugMarker = "JUST_COMPARE_DEBUG_TEST_INSTANCE_V1_9F6A2C71";

export async function assertDebugExecutable(executable) {
  const marker = Buffer.from(debugMarker);
  let tail = Buffer.alloc(0);
  for await (const chunk of createReadStream(executable)) {
    const bytes = Buffer.concat([tail, chunk]);
    if (bytes.includes(marker)) return;
    tail = bytes.subarray(Math.max(0, bytes.length - marker.length + 1));
  }
  throw new Error(
    "Native tests require a current debug executable with isolated test configuration.",
  );
}

export async function assertTestInstance(page, nonce) {
  const observed = await page.evaluate(() =>
    window.__TAURI_INTERNALS__.invoke("test_instance_nonce"),
  );
  if (observed !== `${debugMarker}:${nonce}`)
    throw new Error("Native endpoint does not belong to this test instance.");
}

export async function closeNative({
  page,
  browser,
  exited,
  timeoutMs = 10000,
}) {
  let failure;
  try {
    if (page && !page.isClosed()) {
      try {
        await Promise.race([
          page.evaluate(() =>
            window.__TAURI_INTERNALS__.invoke("plugin:window|destroy", {
              label: "main",
            }),
          ),
          delay(timeoutMs, undefined, { ref: false }).then(() => {
            throw new Error("Native window did not close in time.");
          }),
        ]);
      } catch (error) {
        if (!page.isClosed()) throw error;
      }
    }
    await Promise.race([
      exited,
      delay(timeoutMs, undefined, { ref: false }).then(() => {
        throw new Error(
          "Native process did not exit; no process was forcibly terminated.",
        );
      }),
    ]);
  } catch (error) {
    failure = error;
  } finally {
    try {
      if (browser) await browser.close();
    } catch (error) {
      /* eslint-disable no-unsafe-finally, preserve-caught-error */
      if (failure)
        throw new AggregateError([failure, error], "Native cleanup failed.");
      throw error;
      /* eslint-enable no-unsafe-finally, preserve-caught-error */
    }
  }
  if (failure) throw failure;
}
