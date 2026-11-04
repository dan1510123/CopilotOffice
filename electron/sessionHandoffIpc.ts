import { ipcMain } from 'electron';
import type { TerminalRelay } from './terminal/ipc-relay';
import type { TeamsService } from './teams/teamsService';
import { handoffActive, type HandoffRecord, type HandoffTarget, type HandoffResult } from './terminal/session-handoff';

export interface HandoffCoordinatorDeps {
  relay: Pick<TerminalRelay, 'mainHandoff' | 'mainEvents'>;
  teams(): Pick<TeamsService, 'reserveHandoff' | 'bindHandoff' | 'finishHandoff' | 'recoverHandoff'> | null;
  validateTarget(target: HandoffTarget): Promise<void>;
}

export class HandoffCoordinator {
  private readonly handling = new Set<string>();

  constructor(private readonly deps: HandoffCoordinatorDeps) {
    deps.relay.mainEvents.on('handoff-progress', (record: HandoffRecord) => {
      void this.progress(record).catch((error: unknown) => {
        if (record.stage === 'recovery-required') {
          console.error(`[handoff] recovery notification failed for ${record.operationId}:`, error);
          return;
        }
        return this.fail(record, error, record.stage === 'failed' || record.stage === 'aborted');
      });
    });
    deps.relay.mainEvents.on('server-ready', () => {
      void this.recover().catch((error: unknown) => console.error('[handoff] recovery query failed:', error));
    });
  }

  async recover(): Promise<void> {
    const result = await this.deps.relay.mainHandoff({ action: 'query' });
    if (!result.success) throw new Error(result.error);
    for (const record of result.records ?? []) {
      if (handoffActive(record)) this.deps.teams()?.recoverHandoff(record.officeId, record.agentId, record.operationId);
    }
  }

  async query(target: HandoffTarget): Promise<HandoffResult> {
    try {
      await this.deps.validateTarget(target);
      return await this.deps.relay.mainHandoff({ action: 'query', target });
    } catch (error) {
      return { success: false, eligible: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async begin(target: HandoffTarget): Promise<HandoffResult> {
    let record: HandoffRecord | undefined;
    try {
      await this.deps.validateTarget(target);
      const reserved = await this.deps.relay.mainHandoff({ action: 'reserve', target });
      if (!reserved.success || !reserved.record) return reserved;
      record = reserved.record;
      await this.deps.teams()?.reserveHandoff(record.officeId, record.agentId, record.operationId);
      const started = await this.deps.relay.mainHandoff({ action: 'run', operationId: record.operationId });
      if (!started.success) throw new Error(started.error);
      return { success: true, record };
    } catch (error) {
      if (record) await this.fail(record, error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async retry(target: HandoffTarget, operationId: string, confirmUncertainDelivery = false): Promise<HandoffResult> {
    const queried = await this.query(target);
    if (!queried.success || queried.record?.operationId !== operationId) {
      return { success: false, error: queried.error ?? 'Handoff target or operation changed.' };
    }
    this.deps.teams()?.recoverHandoff(target.officeId, target.agentId, operationId);
    return this.deps.relay.mainHandoff({ action: 'retry', operationId, confirmUncertainDelivery });
  }

  async abort(target: HandoffTarget, operationId: string): Promise<HandoffResult> {
    const queried = await this.query(target);
    if (!queried.success || queried.record?.operationId !== operationId) {
      return { success: false, error: queried.error ?? 'Handoff operation changed.' };
    }
    return this.deps.relay.mainHandoff({ action: 'abort', operationId });
  }

  private async fail(record: HandoffRecord, error: unknown, finalizationOnly = false): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[handoff] ${record.operationId}: ${message}`);
    const result = await this.deps.relay.mainHandoff({
      action: 'fail', operationId: record.operationId, error: message,
      ...(finalizationOnly ? { finalizationOnly: true } : {}),
    });
    if (!result.success) {
      this.deps.teams()?.recoverHandoff(record.officeId, record.agentId, record.operationId);
      console.error(`[handoff] could not persist coordination failure for ${record.operationId}: ${result.error}`);
    }
  }

  private async progress(record: HandoffRecord): Promise<void> {
    const key = `${record.operationId}:${record.stage}`;
    if (this.handling.has(key)) return;
    this.handling.add(key);
    try {
      const teams = this.deps.teams();
      if (record.stage === 'binding' && record.destinationSessionId) {
        await teams?.bindHandoff(record.officeId, record.agentId, record.operationId, record.destinationSessionId);
        const result = await this.deps.relay.mainHandoff({ action: 'seed', operationId: record.operationId });
        if (!result.success) throw new Error(result.error);
      } else if (record.stage === 'continued') {
        await teams?.finishHandoff(record.officeId, record.agentId, record.operationId);
      } else if (record.stage === 'failed' || record.stage === 'aborted') {
        await teams?.finishHandoff(record.officeId, record.agentId, record.operationId, record.error ?? 'Handoff cancelled before rotation.');
      } else if (record.stage === 'recovery-required') {
        teams?.recoverHandoff(record.officeId, record.agentId, record.operationId);
      }
    } finally {
      this.handling.delete(key);
    }
  }
}

export function registerHandoffIpc(deps: HandoffCoordinatorDeps): HandoffCoordinator {
  const coordinator = new HandoffCoordinator(deps);
  ipcMain.handle('session-handoff-state', (_event, target: HandoffTarget) => coordinator.query(target));
  ipcMain.handle('session-handoff-begin', (_event, target: HandoffTarget) => coordinator.begin(target));
  ipcMain.handle('session-handoff-retry', (_event, target: HandoffTarget, operationId: string, confirmUncertainDelivery?: boolean) =>
    coordinator.retry(target, operationId, confirmUncertainDelivery === true));
  ipcMain.handle('session-handoff-abort', (_event, target: HandoffTarget, operationId: string) => coordinator.abort(target, operationId));
  return coordinator;
}
