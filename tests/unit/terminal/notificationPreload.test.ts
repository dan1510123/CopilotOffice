import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const mocks = vi.hoisted(() => ({ expose: vi.fn(), invoke: vi.fn().mockResolvedValue({ success: true }) }));
const renderer = new EventEmitter();

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: mocks.expose },
  ipcRenderer: {
    invoke: mocks.invoke,
    on: (...args: Parameters<EventEmitter['on']>) => renderer.on(...args),
    removeListener: (...args: Parameters<EventEmitter['removeListener']>) => renderer.removeListener(...args),
  },
}));

describe('notification preload bridge', () => {
  beforeEach(() => {
    vi.resetModules();
    renderer.removeAllListeners();
  });
  async function bridge(): Promise<Window['copilotBridge']> {
    await import('../../../electron/terminal/preload');
    return mocks.expose.mock.calls.find(([key]) => key === 'copilotBridge')![1];
  }

  it('passes native notification identity and only removes its own click listener', async () => {
    const api = await bridge();
    const target = { officeId: 'office-a', agentId: 'generalist' };
    await api.showNativeNotification('Gene', 'Done', target);
    expect(mocks.invoke).toHaveBeenCalledWith('show-native-notification', 'Gene', 'Done', target);
    const first = vi.fn();
    const second = vi.fn();
    const removeFirst = api.onNativeNotificationClick(first);
    const removeSecond = api.onNativeNotificationClick(second);
    renderer.emit('native-notification-click', {}, target);
    expect(first).toHaveBeenCalledExactlyOnceWith(target);
    removeFirst();
    renderer.emit('native-notification-click', {}, target);
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledTimes(2);
    renderer.emit('native-notification-click', {}, { agentId: 'generalist' });
    expect(second).toHaveBeenCalledTimes(2);
    removeSecond();
    expect(renderer.listenerCount('native-notification-click')).toBe(0);
  });

  it('preserves appended office identity on activity subscriptions', async () => {
    const api = await bridge();
    const start = vi.fn();
    const complete = vi.fn();
    const turn = vi.fn();
    const question = vi.fn();
    const cleanups = [
      api.onCopilotToolStart(start),
      api.onCopilotToolComplete(complete),
      api.onCopilotTurnStart(turn),
      api.onCopilotAskUser(question),
    ];
    renderer.emit('copilot-tool-start', {}, 'generalist', 'edit', 't1', 'Editing', 'office-a');
    renderer.emit('copilot-tool-complete', {}, 'generalist', 't1', true, 'office-a');
    renderer.emit('copilot-turn-start', {}, 'generalist', 'office-a');
    renderer.emit('copilot-ask-user', {}, 'generalist', 't1', 'q1', 'Continue?', [], true, 'office-a');
    expect(start).toHaveBeenCalledExactlyOnceWith('generalist', 'edit', 't1', 'Editing', 'office-a');
    expect(complete).toHaveBeenCalledExactlyOnceWith('generalist', 't1', true, 'office-a');
    expect(turn).toHaveBeenCalledExactlyOnceWith('generalist', 'office-a');
    expect(question).toHaveBeenCalledExactlyOnceWith('generalist', 't1', 'q1', 'Continue?', [], true, 'office-a');
    cleanups.forEach(cleanup => cleanup());
  });
});
