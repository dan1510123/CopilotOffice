import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationNavigator } from '../../../src/ui/NotificationNavigator';
import type { NotificationTarget } from '../../../src/util/notificationTarget';

const target = { officeId: 'office-a', agentId: 'generalist' };

function setup() {
  let current = 'office-b';
  const deps = {
    validate: vi.fn((_target: NotificationTarget) => {}),
    canNavigate: vi.fn(() => true),
    currentOfficeId: () => current,
    switchOffice: vi.fn((officeId: string) => { current = officeId; }),
    openTerminal: vi.fn(async (_agentId: string) => {}),
    acknowledge: vi.fn(),
    onError: vi.fn(),
  };
  return { deps, navigator: new NotificationNavigator(deps) };
}

describe('NotificationNavigator', () => {
  beforeEach(() => { vi.useFakeTimers(); });

  it('switches to the captured office before opening and acknowledging its agent', async () => {
    const { deps, navigator } = setup();
    deps.openTerminal.mockImplementation(async () => {
      expect(deps.currentOfficeId()).toBe('office-a');
    });
    await navigator.activate(target);
    expect(deps.switchOffice).toHaveBeenCalledWith('office-a');
    expect(deps.openTerminal).toHaveBeenCalledWith('generalist');
    expect(deps.acknowledge).toHaveBeenCalledWith(target);
    expect(deps.onError).not.toHaveBeenCalled();
  });

  it('does not rebuild an already selected office', async () => {
    const { deps, navigator } = setup();
    await navigator.activate({ ...target, officeId: 'office-b' });
    expect(deps.switchOffice).not.toHaveBeenCalled();
    expect(deps.openTerminal).toHaveBeenCalledOnce();
  });

  it('does not open a same-ID agent when the office switch was blocked', async () => {
    const { deps, navigator } = setup();
    deps.switchOffice.mockImplementation(() => {});
    await navigator.activate(target);
    expect(deps.openTerminal).not.toHaveBeenCalled();
    expect(deps.acknowledge).not.toHaveBeenCalled();
    expect(deps.onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('switch') }));
  });

  it('reports a deleted office or agent without changing offices', async () => {
    const { deps, navigator } = setup();
    deps.validate.mockImplementation(() => { throw new Error('Agent no longer exists'); });
    await navigator.activate(target);
    expect(deps.onError).toHaveBeenCalledOnce();
    expect(deps.switchOffice).not.toHaveBeenCalled();
    expect(deps.openTerminal).not.toHaveBeenCalled();
  });

  it('waits for scene readiness and opens only the latest pending target', async () => {
    const { deps, navigator } = setup();
    deps.canNavigate.mockReturnValue(false);
    const first = navigator.activate(target);
    const last = navigator.activate({ officeId: 'office-c', agentId: 'debugger' });
    await vi.advanceTimersByTimeAsync(100);
    expect(deps.openTerminal).not.toHaveBeenCalled();
    deps.canNavigate.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all([first, last]);
    expect(deps.switchOffice).toHaveBeenCalledExactlyOnceWith('office-c');
    expect(deps.openTerminal).toHaveBeenCalledExactlyOnceWith('debugger');
  });

  it('waits for the new layout after switching offices', async () => {
    const { deps, navigator } = setup();
    deps.switchOffice.mockImplementation(officeId => {
      deps.canNavigate.mockReturnValue(false);
      deps.currentOfficeId = () => officeId;
    });
    const activation = navigator.activate(target);
    await vi.advanceTimersByTimeAsync(100);
    expect(deps.openTerminal).not.toHaveBeenCalled();
    deps.canNavigate.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(50);
    await activation;
    expect(deps.openTerminal).toHaveBeenCalledOnce();
  });

  it('bounds readiness waits and reports busy scenes', async () => {
    const { deps, navigator } = setup();
    deps.canNavigate.mockReturnValue(false);
    const activation = navigator.activate(target);
    await vi.advanceTimersByTimeAsync(10_000);
    await activation;
    expect(deps.onError).toHaveBeenCalledOnce();
    expect(deps.openTerminal).not.toHaveBeenCalled();
  });

  it('serializes in-flight opens and does not acknowledge a superseded target', async () => {
    const { deps, navigator } = setup();
    let finish!: () => void;
    deps.openTerminal.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const activation = navigator.activate(target);
    await vi.advanceTimersByTimeAsync(0);
    void navigator.activate({ officeId: 'office-c', agentId: 'debugger' });
    expect(deps.openTerminal).toHaveBeenCalledOnce();
    finish();
    await activation;
    expect(deps.openTerminal.mock.calls.map(([id]) => id)).toEqual(['generalist', 'debugger']);
    expect(deps.acknowledge).toHaveBeenCalledExactlyOnceWith({ officeId: 'office-c', agentId: 'debugger' });
  });

  it('reports terminal-open failures without clearing unread state', async () => {
    const { deps, navigator } = setup();
    deps.openTerminal.mockRejectedValue(new Error('Attach failed'));
    await navigator.activate(target);
    expect(deps.acknowledge).not.toHaveBeenCalled();
    expect(deps.onError).toHaveBeenCalledOnce();
  });
});
