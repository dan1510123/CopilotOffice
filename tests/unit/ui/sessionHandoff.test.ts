import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionHandoffControl } from '../../../src/ui/sessionHandoff';
import { createMockCopilotBridge } from '../../setup/copilot-bridge-mock';
import type { HandoffRecord } from '../../../electron/terminal/session-handoff';

const controls: SessionHandoffControl[] = [];
afterEach(() => {
  controls.splice(0).forEach((control) => control.destroy());
});

describe('shared handoff control', () => {
  it('uses the captured office/agent/session and suppresses duplicate clicks', async () => {
    let target = { officeId: 'office-a', agentId: 'gene', sourceSessionId: 'source' };
    let finish!: (value: { success: boolean }) => void;
    const bridge = createMockCopilotBridge({
      handoffState: vi.fn().mockResolvedValue({ success: true, eligible: true }),
      handoffBegin: vi.fn().mockImplementation(() => new Promise((resolve) => { finish = resolve; })),
    });
    const control = new SessionHandoffControl(bridge, () => target, []);
    controls.push(control);
    await vi.waitFor(() => expect(control.button.disabled).toBe(false));
    control.button.click();
    control.button.click();
    expect(bridge.handoffBegin).toHaveBeenCalledTimes(1);
    expect(bridge.handoffBegin).toHaveBeenCalledWith(target);
    target = { ...target, officeId: 'office-b' };
    finish({ success: true });
    await Promise.resolve();
    expect(bridge.handoffBegin).not.toHaveBeenCalledWith(target);
  });

  it('disables conflicting controls during generation and restores only its own disables', async () => {
    const target = { officeId: 'office-a', agentId: 'gene', sourceSessionId: 'source' };
    let progress!: (record: HandoffRecord) => void;
    const bridge = createMockCopilotBridge({
      handoffState: vi.fn().mockResolvedValue({ success: true, eligible: true }),
      onHandoffProgress: vi.fn((callback) => { progress = callback; return () => {}; }),
    });
    const newSession = document.createElement('button');
    const disabled = document.createElement('button');
    disabled.disabled = true;
    const control = new SessionHandoffControl(bridge, () => target, [newSession, disabled]);
    controls.push(control);
    await vi.waitFor(() => expect(control.button.disabled).toBe(false));
    const record: HandoffRecord = { ...target, operationId: 'operation', stage: 'generating', startedAt: Date.now(),
      launch: { workingDir: '.', hostWorkingDir: '.', cols: 120, rows: 30, yolo: false, additionalParams: '' } };
    progress(record);
    expect(newSession.disabled).toBe(true);
    expect(control.button.disabled).toBe(true);
    progress({ ...record, stage: 'continued' });
    expect(newSession.disabled).toBe(false);
    expect(disabled.disabled).toBe(true);
  });

  it('does not request state for read-only, hidden, or unsupported targets and unsubscribes on teardown', async () => {
    const unsubscribe = vi.fn();
    const bridge = createMockCopilotBridge({ onHandoffProgress: vi.fn(() => unsubscribe) });
    const control = new SessionHandoffControl(bridge, () => null, []);
    await control.refresh();
    expect(bridge.handoffState).not.toHaveBeenCalled();
    expect(control.button.disabled).toBe(true);
    control.destroy();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
