const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { chromium } = require('playwright');

const waitForUrl = async (url, timeoutMs = 15000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${url}`);
};

const startPreview = (cwd, port) => {
  const proc = spawn('npx', ['vite', 'preview', '--port', String(port), '--host', '127.0.0.1'], {
    cwd,
    stdio: 'ignore',
    detached: true
  });
  return proc;
};

const stopPreview = (proc) => {
  if (!proc || !proc.pid) return;
  try {
    process.kill(-proc.pid, 'SIGKILL');
  } catch { /* already dead */ }
};

test('Playwright E2E: Website (/, /register-shop, /platform/login) & POS (/login) render with zero page errors', async () => {
  const rootDir = path.resolve(__dirname, '../../..');
  const websiteProc = startPreview(path.join(rootDir, 'website'), 4173);
  const posProc = startPreview(path.join(rootDir, 'pos'), 4174);

  let browser;
  try {
    await Promise.all([
      waitForUrl('http://127.0.0.1:4173/'),
      waitForUrl('http://127.0.0.1:4174/')
    ]);

    const fs = require('node:fs');
    const sysChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    browser = await chromium.launch({
      headless: true,
      ...(fs.existsSync(sysChrome) ? { executablePath: sysChrome } : {})
    });
    const pageErrors = [];

    const context = await browser.newContext();
    const page = await context.newPage();
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // 1. Website Landing & Login
    await page.goto('http://127.0.0.1:4173/', { waitUntil: 'networkidle' });
    const landingText = await page.locator('body').innerText();
    assert.match(landingText, /SAKK JEWEL ERP/i);
    assert.ok(!/Platform Super Admin/i.test(landingText), 'Public landing must not advertise Platform Super Admin');

    // 2. Simplified Shop Registration (/register-shop)
    await page.goto('http://127.0.0.1:4173/register-shop', { waitUntil: 'networkidle' });
    const regText = await page.locator('body').innerText();
    assert.match(regText, /Register Your Jewellery Shop/i);

    // 3. Private Platform Login (/platform/login)
    await page.goto('http://127.0.0.1:4173/platform/login', { waitUntil: 'networkidle' });
    const platText = await page.locator('body').innerText();
    assert.match(platText, /Platform/i);

    // 4. POS Login (/login)
    await page.goto('http://127.0.0.1:4174/login', { waitUntil: 'networkidle' });
    const posText = await page.locator('body').innerText();
    assert.match(posText, /SAKK|Sign In|Login/i);

    assert.equal(pageErrors.length, 0, `Uncaught page errors: ${pageErrors.join('; ')}`);
  } finally {
    if (browser) await browser.close();
    stopPreview(websiteProc);
    stopPreview(posProc);
  }
});
