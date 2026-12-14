import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';

const mocks = vi.hoisted(() => ({
  handle: vi.fn(),
  supported: vi.fn(() => true),
  notifications: [] as EventEmitter[],
  show: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: mocks.handle },
  clipboard: {},
  Notification: class extends EventEmitter {
    static isSupported = mocks.supported;
    show = mocks.show;
    constructor(_options: unknown) {
      super();
      mocks.notifications.push(this);
    }
  },
}));

import { registerNonTerminalIpc } from '../../../electron/nonTerminalIpc';

function setup() {
  const win = {
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => true),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    webContents: { isDestroyed: vi.fn(() => false), isLoadingMainFrame: vi.fn(() => false), send: vi.fn() },
  };
  registerNonTerminalIpc({
    getMainWindow: () => win as unknown as BrowserWindow,
    onHardReloadRequested: vi.fn(),
    officeStore: { filePath: 'unused', load: vi.fn(), save: vi.fn() },
  });
  const handler = mocks.handle.mock.calls.find(([channel]) => channel === 'show-native-notification')![1];
  return { win, handler };
}

describe('native notification activation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.notifications.length = 0;
    mocks.supported.mockReturnValue(true);
  });

  it('restores, shows and focuses the main window and forwards the captured target', () => {
    const { win, handler } = setup();
    const target = { officeId: 'office-a', agentId: 'generalist' };
    expect(handler({}, 'Gene', 'Done', target)).toEqual({ success: true });
    target.officeId = 'office-b';
    mocks.notifications[0].emit('click');
    expect(win.restore).toHaveBeenCalledOnce();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
    expect(win.webContents.send).toHaveBeenCalledWith('native-notification-click', {
      officeId: 'office-a', agentId: 'generalist',
    });
  });

  it('keeps individual notification targets independent', () => {
    const { win, handler } = setup();
    handler({}, 'A', 'Done', { officeId: 'office-a', agentId: 'generalist' });
    handler({}, 'B', 'Done', { officeId: 'office-b', agentId: 'generalist' });
    mocks.notifications[1].emit('click');
    mocks.notifications[0].emit('click');
    expect(win.webContents.send.mock.calls.map(([, target]) => target.officeId)).toEqual(['office-b', 'office-a']);
  });

  it('preserves targetless focus-only notifications', () => {
    const { win, handler } = setup();
    handler({}, 'Notice', 'Message');
    mocks.notifications[0].emit('click');
    expect(win.focus).toHaveBeenCalledOnce();
    expect(win.webContents.send).not.toHaveBeenCalled();
  });

  it.each([null, {}, { officeId: '', agentId: 'generalist' }, { officeId: 'office-a', agentId: 7 }])(
    'rejects malformed target %j', target => {
      const { handler } = setup();
      expect(handler({}, 'Gene', 'Done', target)).toEqual({ success: false });
      expect(mocks.show).not.toHaveBeenCalled();
    },
  );

  it('does not send activation to a destroyed window', () => {
    const { win, handler } = setup();
    handler({}, 'Gene', 'Done', { officeId: 'office-a', agentId: 'generalist' });
    win.isDestroyed.mockReturnValue(true);
    mocks.notifications[0].emit('click');
    expect(win.webContents.send).not.toHaveBeenCalled();
  });

  it('reports unsupported OS notifications without creating one', () => {
    const { handler } = setup();
    mocks.supported.mockReturnValue(false);
    expect(handler({}, 'Gene', 'Done')).toEqual({ success: false });
    expect(mocks.show).not.toHaveBeenCalled();
  });

  it('reports an unavailable reloading renderer instead of silently sending a lost activation', () => {
    const { win, handler } = setup();
    const warn = vi.spyOn(console, 'warn');
    handler({}, 'Gene', 'Done', { officeId: 'office-a', agentId: 'generalist' });
    win.webContents.isLoadingMainFrame.mockReturnValue(true);
    mocks.notifications[0].emit('click');
    expect(win.focus).toHaveBeenCalledOnce();
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('renderer is reloading'), expect.any(Object));
    warn.mockRestore();
  });
});
