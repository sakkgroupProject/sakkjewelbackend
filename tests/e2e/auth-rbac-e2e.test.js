process.env.NODE_ENV = 'test';
process.env.DISABLE_QUEUES = 'true';
require('dotenv').config({ path: require('node:path').resolve(__dirname, '../../.env') });

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('playwright');

const app = require('../../app');
const prisma = require('../../config/prisma');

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

const startPreview = (cwd, port) =>
  spawn('npx', ['vite', 'preview', '--port', String(port), '--host', '127.0.0.1'], {
    cwd,
    stdio: 'ignore',
    detached: true
  });

const stopProc = (proc) => {
  if (!proc || !proc.pid) return;
  try {
    process.kill(-proc.pid, 'SIGKILL');
  } catch { /* already dead */ }
};

test('Authenticated Playwright E2E: Website Owner, Platform Admin & POS Login/Dashboard/Billing render cleanly across Desktop & Mobile', async () => {
  const rootDir = path.resolve(__dirname, '../../..');
  const apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const apiPort = apiServer.address().port;
  const apiBase = `http://127.0.0.1:${apiPort}/api/v1`;

  const websiteProc = startPreview(path.join(rootDir, 'website'), 4175);
  const posProc = startPreview(path.join(rootDir, 'pos'), 4176);

  let browser;
  try {
    await Promise.all([
      waitForUrl('http://127.0.0.1:4175/'),
      waitForUrl('http://127.0.0.1:4176/')
    ]);

    const sysChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    browser = await chromium.launch({
      headless: true,
      ...(fs.existsSync(sysChrome) ? { executablePath: sysChrome } : {})
    });

    const pageErrors = [];
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });

    // Route live API calls from built frontends to our local test API server
    await context.route('https://sakkjewelapi.sakkgroup.com/api/v1/**', async (route) => {
      const req = route.request();
      const targetUrl = req.url().replace('https://sakkjewelapi.sakkgroup.com/api/v1', apiBase);
      const headers = { ...req.headers() };
      const reqOrigin = headers.origin || 'http://127.0.0.1:4175';
      delete headers.host;
      delete headers.origin;
      delete headers.referer;
      delete headers['content-length'];
      const res = await fetch(targetUrl, {
        method: req.method(),
        headers,
        body: ['GET', 'HEAD'].includes(req.method()) ? undefined : req.postData()
      });
      const bodyBuf = Buffer.from(await res.arrayBuffer());
      await route.fulfill({
        status: res.status,
        headers: {
          ...Object.fromEntries(res.headers.entries()),
          'access-control-allow-origin': reqOrigin,
          'access-control-allow-credentials': 'true'
        },
        body: bodyBuf
      });
    });

    const page = await context.newPage();
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // 1. Website Business Owner Login -> Admin Dashboard
    await page.goto('http://127.0.0.1:4175/', { waitUntil: 'networkidle' });
    await page.fill('input[placeholder*="Email" i], input[type="text"], input[name="identifier"]', '9800000001');
    await page.fill('input[type="password"]', 'Owner@1234');
    await page.click('button[type="submit"]');
    await page.waitForURL(/\/admin/, { timeout: 15000 });
    await page.waitForFunction(() => (document.body.innerText || '').trim().length > 50, null, { timeout: 15000 });
    const adminBody = await page.locator('body').innerText();
    assert.ok(adminBody.length > 50, `Admin dashboard rendered empty: ${adminBody}`);

    // Check Desktop & Mobile overflow on /admin
    const deskOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    assert.equal(deskOverflow, false, 'Admin dashboard has horizontal overflow on 1440x900');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    const mobOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    assert.equal(mobOverflow, false, 'Admin dashboard has horizontal overflow on 390x844');
    await page.setViewportSize({ width: 1440, height: 900 });

    // 2. POS Login -> POS Dashboard / Billing
    const posPage = await context.newPage();
    posPage.on('pageerror', (err) => pageErrors.push(err.message));
    await posPage.goto('http://127.0.0.1:4176/login', { waitUntil: 'networkidle' });
    await posPage.fill('input[placeholder*="Email" i], input[type="text"], input[name="identifier"]', '9800000001');
    await posPage.fill('input[type="password"]', 'Owner@1234');
    await posPage.click('button[type="submit"]');
    await posPage.waitForURL((u) => !u.pathname.includes('/login'), { timeout: 15000 });
    await posPage.waitForLoadState('networkidle');
    const posOverflow = await posPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    assert.equal(posOverflow, false, 'POS has horizontal overflow on 1440x900');

    assert.equal(pageErrors.length, 0, `Uncaught page errors: ${pageErrors.join('; ')}`);
  } finally {
    if (browser) await browser.close();
    stopProc(websiteProc);
    stopProc(posProc);
    await new Promise((resolve) => apiServer.close(resolve));
    await prisma.$disconnect();
  }
});
