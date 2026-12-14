import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Notification } from 'electron';
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';

for (const mode of ['game', 'serious'] as const) {
  test(`notification navigation: toast and native activation in ${mode} mode`, async ({}, testInfo) => {
    test.setTimeout(90_000);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-notification-'));
    const dataDir = path.join(root, '.data');
    fs.mkdirSync(dataDir);
    fs.writeFileSync(path.join(dataDir, 'copilot-offices.json'), JSON.stringify({
      currentOfficeId: 'office-0',
      offices: ['office-0', 'office-1'].map((id, index) => ({
        id, name: index ? 'Other office' : 'Main Office', workingDirectory: root,
        createdAt: index + 1, layout: 'default', seatedAgents: [],
      })),
    }));
    const env = Object.fromEntries(Object.entries(process.env)
      .filter((entry): entry is [string, string] => entry[0] !== 'ELECTRON_RUN_AS_NODE' && entry[1] !== undefined));
    let launchedApp: ElectronApplication | undefined;
    try {
      const app = await electron.launch({
        args: [path.resolve('.'), `--user-data-dir=${path.join(root, 'profile')}`],
        cwd: root,
        env: { ...env, COPILOT_E2E: '1', COPILOT_TERMINAL_BACKEND: 'node-pty' },
        timeout: 60_000,
      });
      launchedApp = app;
      await expect.poll(() => app.windows().some(page => page.url().startsWith('file:')), { timeout: 60_000 }).toBe(true);
      const page = app.windows().find(page => page.url().startsWith('file:'))!;
      await page.waitForSelector('#game-container');
      await page.waitForFunction(() => !!window.__copilotOfficeDebug);
      await page.evaluate(mode => {
        localStorage.setItem('copilot-office-agent-auto-start', JSON.stringify({ autoStartKnownAgents: false }));
        window.__copilotOfficeDebug!.setMode(mode);
      }, mode);
      await expect(page.locator('.office-tab')).toHaveCount(2);
      await page.locator('.office-tab', { hasText: 'Other office' }).click();
      await expect.poll(() => page.evaluate(() => window.__copilotOfficeDebug!.getCurrentOfficeId())).toBe('office-1');

      // Capture the real Notification instance without displaying an OS popup.
      await app.evaluate(({ Notification }) => {
        Notification.prototype.show = function () {
          (globalThis as typeof globalThis & { notificationUnderTest?: Notification }).notificationUnderTest = this;
        };
      });
      await app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find(win => !win.webContents.getURL().startsWith('devtools:'))!;
        win.webContents.send('copilot-tool-start', 'generalist', 'ask_user', 'notification-test-tool', 'Waiting for an answer', 'office-0');
      });
      const toast = page.locator('#toast-container > div').filter({ hasText: 'Gene' });
      await expect(toast).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('before-notification-click.png') });
      await toast.click();
      await expect.poll(() => page.evaluate(() => window.__copilotOfficeDebug!.getCurrentOfficeId())).toBe('office-0');
      await expect.poll(() => page.evaluate(() => window.__copilotOfficeDebug!.getActiveTerminalAgentId())).toBe('generalist');

      await page.locator('.office-tab', { hasText: 'Other office' }).click();
      await expect.poll(() => page.evaluate(() => window.__copilotOfficeDebug!.getCurrentOfficeId())).toBe('office-1');
      await app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find(win => !win.webContents.getURL().startsWith('devtools:'))!;
        win.minimize();
      });
      await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
        .some(win => win.isMinimized()))).toBe(true);
      await app.evaluate(() => {
        const notification = (globalThis as typeof globalThis & { notificationUnderTest?: Notification }).notificationUnderTest;
        if (!notification) throw new Error('Native notification was not created');
        notification.emit('click');
      });
      await expect.poll(() => page.evaluate(() => window.__copilotOfficeDebug!.getCurrentOfficeId())).toBe('office-0');
      await expect.poll(() => page.evaluate(() => window.__copilotOfficeDebug!.getActiveTerminalAgentId())).toBe('generalist');
      await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
        .filter(win => !win.webContents.getURL().startsWith('devtools:')).every(win => !win.isMinimized() && win.isVisible()))).toBe(true);
      await page.screenshot({ path: testInfo.outputPath('after-native-activation.png') });
    } finally {
      try {
        await launchedApp?.close();
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });
}
