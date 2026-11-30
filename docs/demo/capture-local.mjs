import { chromium } from "file:///private/tmp/make-demo-video-review/skills/make-demo-video/node_modules/playwright-core/index.mjs";

const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({
  bypassCSP: true,
  viewport: { width: 1280, height: 720 },
  deviceScaleFactor: 1
});
const page = await context.newPage();

await page.goto("http://127.0.0.1:8791", { waitUntil: "networkidle" });
await page.screenshot({ path: "docs/demo/maverick-top.png" });

const hostile = page.locator("button").filter({ hasText: "Hostile email" }).first();
if (await hostile.count()) {
  await hostile.click();
  await page.screenshot({ path: "docs/demo/maverick-hostile.png" });
}

const unattended = page.locator("button").filter({ hasText: "Unattended safe run" }).first();
if (await unattended.count()) {
  await unattended.click();
  await page.screenshot({ path: "docs/demo/maverick-unattended.png" });
}

await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
await page.screenshot({ path: "docs/demo/maverick-controls.png" });
await browser.close();
