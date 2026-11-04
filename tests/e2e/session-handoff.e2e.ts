import { expect, test } from '@playwright/test';
import { bootColdOffice, skipIfEnvBlocked } from './_helpers/electron-cold-start';
import { openAgentTerminal, setMode, waitForDebugHook } from './_helpers/ui-smoke';

test.beforeEach(() => skipIfEnvBlocked());

test('Handoff is disabled for shell-only backends in both terminal surfaces', async () => {
  const { app, page, getMainProcessLog } = await bootColdOffice({ env: {
    COPILOT_E2E: '1', COPILOT_TERMINAL_BACKEND: 'node-pty', COPILOT_OFFICE_OPEN_DEVTOOLS: '0',
    COPILOT_OFFICE_ENABLE_WATCHER: '0',
  } });
  try {
    await waitForDebugHook(page);
    for (const mode of ['game', 'serious'] as const) {
      await setMode(page, mode);
      await openAgentTerminal(page, 'generalist');
      const handoff = page.getByRole('button', { name: 'Handoff', exact: true }).filter({ visible: true });
      await expect(handoff).toBeVisible();
      await expect(handoff).toBeDisabled();
      await expect(handoff).toHaveAttribute('title', /Copilot session|programmatic control/);
    }
  } finally {
    if (test.info().status !== test.info().expectedStatus) {
      console.error(getMainProcessLog());
      await test.info().attach('main-log', { body: getMainProcessLog(), contentType: 'text/plain' });
    }
    await app.close();
  }
});

for (const mode of ['game', 'serious'] as const) {
  test(`Handoff captures the selected ${mode} session over IPC (mocked generation)`, async () => {
    const { app, page, getMainProcessLog } = await bootColdOffice({ env: {
      COPILOT_E2E: '1', COPILOT_TERMINAL_BACKEND: 'node-pty', COPILOT_OFFICE_OPEN_DEVTOOLS: '0',
      COPILOT_OFFICE_ENABLE_WATCHER: '0',
    } });
    try {
      await waitForDebugHook(page);
      await app.evaluate(({ ipcMain }) => {
        const state = globalThis as typeof globalThis & { handoffRequests: unknown[] };
        state.handoffRequests = [];
        // Shell-mode E2E deliberately has no persisted Copilot identity.
        // Supply a synthetic identity for this UI/IPC-only scenario.
        const source = '17ad9c99-680d-4c8f-a691-51b2c4ac4770';
        ipcMain.removeHandler('get-session-id');
        ipcMain.handle('get-session-id', () => source);
        ipcMain.removeHandler('terminal-activate');
        ipcMain.handle('terminal-activate', () =>
          ({ success: true, existed: true, sessionId: source, title: null, scrollback: '' }));
        ipcMain.removeHandler('session-handoff-state');
        ipcMain.handle('session-handoff-state', () => ({ success: true, eligible: true }));
        ipcMain.removeHandler('session-handoff-begin');
        ipcMain.handle('session-handoff-begin', (_event, target: unknown) => {
          state.handoffRequests.push(target);
          return { success: true };
        });
      });
      await setMode(page, mode);
      await openAgentTerminal(page, 'debugger');
      const expected = await page.evaluate(async () => {
        const officeId = window.__copilotOfficeDebug!.getCurrentOfficeId()!;
        return { officeId, agentId: 'debugger', sourceSessionId: await window.copilotBridge.getSessionId(officeId, 'debugger') };
      });
      const handoff = page.getByRole('button', { name: 'Handoff', exact: true }).filter({ visible: true });
      await expect(handoff).toBeEnabled();
      await handoff.click();
      await expect.poll(() => app.evaluate(() =>
        (globalThis as typeof globalThis & { handoffRequests: unknown[] }).handoffRequests)).toEqual([expected]);
    } catch (error) {
      console.error(getMainProcessLog());
      throw error;
    } finally {
      if (test.info().status !== test.info().expectedStatus) {
        console.error(getMainProcessLog());
        await test.info().attach('main-log', { body: getMainProcessLog(), contentType: 'text/plain' });
      }
      await app.close();
    }
  });
}
