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

test('Platform Super Admin E2E: /platform/login -> all 8 tabs & Tenant Details render with zero errors', async () => {
  const rootDir = path.resolve(__dirname, '../../..');
  const apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${apiServer.address().port}/api/v1`;

  const websiteProc = spawn('npx', ['vite', 'preview', '--port', '4177', '--host', '127.0.0.1'], {
    cwd: path.join(rootDir, 'website'),
    stdio: 'ignore',
    detached: true
  });

  let browser;
  try {
    await waitForUrl('http://127.0.0.1:4177/platform/login');
    const sysChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    browser = await chromium.launch({
      headless: true,
      ...(fs.existsSync(sysChrome) ? { executablePath: sysChrome } : {})
    });

    const pageErrors = [];
    const serverErrors = [];
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });

    await context.route('https://sakkjewelapi.sakkgroup.com/api/v1/**', async (route) => {
      const req = route.request();
      const targetUrl = req.url().replace('https://sakkjewelapi.sakkgroup.com/api/v1', apiBase);
      const headers = { ...req.headers() };
      const reqOrigin = headers.origin || 'http://127.0.0.1:4177';
      delete headers.host;
      delete headers.origin;
      delete headers.referer;
      delete headers['content-length'];
      const res = await fetch(targetUrl, {
        method: req.method(),
        headers,
        body: ['GET', 'HEAD'].includes(req.method()) ? undefined : req.postData()
      });
      if (res.status >= 500) serverErrors.push(`${req.method()} ${req.url()} -> ${res.status}`);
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

    await page.goto('http://127.0.0.1:4177/platform/login', { waitUntil: 'networkidle' });
    await page.fill('input[type="email"]', 'superadmin@sakkjewelerp.com');
    await page.fill('input[type="password"]', 'Platform@1234');
    await page.click('button[type="submit"]');

    await page.waitForURL(/\/platform\/dashboard/, { timeout: 15000 });
    await page.waitForFunction(() => (document.body.innerText || '').includes('Registered Jewellery Shops'), null, { timeout: 15000 });

    // Click through every Super Admin tab
    for (const tabName of ['tenants', 'plans', 'invoices', 'support', 'team', 'backups', 'logs', 'overview']) {
      await page.locator('header button', { hasText: new RegExp(`^${tabName}$`, 'i') }).click();
      await page.waitForTimeout(150);
    }

    // Open Details modal for first shop
    await page.locator('button', { hasText: 'Details' }).first().click();
    await page.waitForFunction(() => /branches \(/i.test(document.body.innerText || ''), null, { timeout: 10000 });

    assert.equal(pageErrors.length, 0, `Uncaught page errors: ${pageErrors.join('; ')}`);
    assert.equal(serverErrors.length, 0, `Server 500 errors: ${serverErrors.join('; ')}`);
  } finally {
    if (browser) await browser.close();
    try { process.kill(-websiteProc.pid, 'SIGKILL'); } catch { /* dead */ }
    await new Promise((resolve) => apiServer.close(resolve));
    await prisma.$disconnect();
  }
});
