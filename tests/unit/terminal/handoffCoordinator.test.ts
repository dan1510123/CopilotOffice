import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
import { HandoffCoordinator } from '../../../electron/sessionHandoffIpc';
import type { HandoffRecord, HandoffResult } from '../../../electron/terminal/session-handoff';

function fixture() {
  const record: HandoffRecord = { officeId: 'office', agentId: 'gene', sourceSessionId: 'source', operationId: 'operation',
    stage: 'reserved', startedAt: Date.now(),
    launch: { workingDir: '.', hostWorkingDir: '.', cols: 120, rows: 30, yolo: false, additionalParams: '' } };
  const mainHandoff = vi.fn(async (args): Promise<HandoffResult> =>
    args.action === 'reserve' ? { success: true, record } : { success: true, records: [record] });
  const relay = { mainHandoff, mainEvents: new EventEmitter() };
  const teams = {
    reserveHandoff: vi.fn(async () => {}),
    bindHandoff: vi.fn(async () => {}),
    finishHandoff: vi.fn(async () => {}),
    recoverHandoff: vi.fn(),
  };
  const coordinator = new HandoffCoordinator({ relay, teams: () => teams, validateTarget: vi.fn(async () => {}) });
  return { coordinator, relay, teams, record };
}

describe('HandoffCoordinator', () => {
  it('posts the Teams initiation notice before generation, persists binding before seed, and releases only after acceptance', async () => {
    const f = fixture();
    await f.coordinator.begin(f.record);
    expect(f.teams.reserveHandoff.mock.invocationCallOrder[0])
      .toBeLessThan(f.relay.mainHandoff.mock.invocationCallOrder[1]);
    f.relay.mainEvents.emit('handoff-progress', { ...f.record, stage: 'binding', destinationSessionId: 'destination' });
    await vi.waitFor(() => expect(f.relay.mainHandoff).toHaveBeenCalledWith({ action: 'seed', operationId: 'operation' }));
    expect(f.teams.bindHandoff).toHaveBeenCalledWith('office', 'gene', 'operation', 'destination');
    expect(f.teams.finishHandoff).not.toHaveBeenCalled();
    f.relay.mainEvents.emit('handoff-progress', { ...f.record, stage: 'continued', destinationSessionId: 'destination' });
    await vi.waitFor(() => expect(f.teams.finishHandoff).toHaveBeenCalled());
  });

  it('does not start generation if warning delivery fails', async () => {
    const f = fixture();
    f.teams.reserveHandoff.mockRejectedValueOnce(new Error('Graph unavailable'));
    expect((await f.coordinator.begin(f.record)).success).toBe(false);
    expect(f.relay.mainHandoff).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'run' }));
    expect(f.relay.mainHandoff).toHaveBeenCalledWith(expect.objectContaining({ action: 'fail', error: 'Graph unavailable' }));
  });

  it('restores holds after reconnect and does not auto-replay generation or seeding', async () => {
    const f = fixture();
    f.record.stage = 'recovery-required';
    await f.coordinator.recover();
    expect(f.teams.recoverHandoff).toHaveBeenCalledWith('office', 'gene', 'operation');
    expect(f.relay.mainHandoff).toHaveBeenCalledTimes(1);
    expect(f.relay.mainHandoff).toHaveBeenCalledWith({ action: 'query' });
  });

  it('makes a rejected pre-rotation failure notice retryable without restarting generation', async () => {
    const f = fixture();
    f.teams.finishHandoff.mockRejectedValueOnce(new Error('Graph unavailable'));
    f.relay.mainEvents.emit('handoff-progress', { ...f.record, stage: 'failed', error: 'Generation failed' });
    await vi.waitFor(() => expect(f.relay.mainHandoff).toHaveBeenCalledWith({
      action: 'fail', operationId: 'operation', error: 'Graph unavailable', finalizationOnly: true,
    }));
    expect(f.relay.mainHandoff).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'run' }));
  });
});
