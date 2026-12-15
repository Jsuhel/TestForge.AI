// One-shot check that REMOTE_BROWSER_WS-style endpoints actually accept a
// Playwright CDP connection with the given token. Tries the known browserless
// regions (and the /chrome path used by v2) and reports the first that works.
import { chromium } from "playwright";

const TOKEN = process.argv[2];
if (!TOKEN) {
  console.error("usage: node scripts/test-remote-browser.mjs <browserless-token>");
  process.exit(1);
}

const CANDIDATES = [
  `wss://production-sfo.browserless.io?token=${TOKEN}`,
  `wss://production-sfo.browserless.io/chrome?token=${TOKEN}`,
  `wss://production.london.browserless.io?token=${TOKEN}`,
  `wss://production.london.browserless.io/chrome?token=${TOKEN}`,
  `wss://chrome.browserless.io?token=${TOKEN}`,
];

for (const url of CANDIDATES) {
  const label = url.replace(TOKEN, "<token>");
  process.stdout.write(`trying ${label} … `);
  try {
    const browser = await Promise.race([
      chromium.connectOverCDP(url, { timeout: 15_000 }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 17_000)),
    ]);
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto("https://example.com", { timeout: 20_000 });
    const title = await page.title();
    await context.close();
    await browser.close();
    console.log(`OK — loaded "${title}"`);
    console.log(`\nWORKING_ENDPOINT=${url}`);
    process.exit(0);
  } catch (err) {
    console.log(`failed (${String(err.message).split("\n")[0].slice(0, 120)})`);
  }
}
console.log("\nNO_ENDPOINT_WORKED");
process.exit(1);
