import type { HandoffRecord, HandoffTarget } from '../../electron/terminal/session-handoff';
import { uiButtonClass } from './uiKit';

type Bridge = Pick<Window['copilotBridge'], 'handoffState' | 'handoffBegin' | 'handoffRetry' | 'handoffAbort' | 'onHandoffProgress'>;

const active = (record?: HandoffRecord) => !!record && !['continued', 'failed', 'aborted'].includes(record.stage);
const same = (a: HandoffTarget | null, b: Pick<HandoffTarget, 'officeId' | 'agentId'>) =>
  a?.officeId === b.officeId && a.agentId === b.agentId;

/** Both terminal surfaces use the same target-safe action and lifecycle display. */
export class SessionHandoffControl {
  readonly element = document.createElement('div');
  readonly button = document.createElement('button');
  private readonly cancel = document.createElement('button');
  private readonly status = document.createElement('span');
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly unsubscribe?: () => void;
  private record?: HandoffRecord;
  private eligible = false;
  private submitting = false;
  private querying = false;
  private disposed = false;
  private disabledByHandoff = new Set<HTMLButtonElement>();

  constructor(
    private readonly bridge: Bridge | undefined,
    private readonly target: () => HandoffTarget | null,
    private readonly conflictingButtons: HTMLButtonElement[],
  ) {
    this.element.style.cssText = 'display:flex;flex-direction:column;gap:4px;grid-column:1 / -1;';
    this.button.textContent = 'Handoff';
    this.button.className = uiButtonClass('primary');
    this.button.disabled = true;
    this.button.onclick = () => { void this.begin(); };
    this.cancel.textContent = 'Abandon handoff';
    this.cancel.className = uiButtonClass('default');
    this.cancel.hidden = true;
    this.cancel.onclick = () => { void this.abort(); };
    this.status.setAttribute('role', 'status');
    this.status.style.cssText = 'font-size:12px;white-space:normal;overflow-wrap:anywhere;';
    this.element.append(this.button, this.cancel, this.status);
    this.unsubscribe = bridge?.onHandoffProgress?.((record) => {
      if (!same(this.target(), record)) return;
      this.record = record;
      this.render();
    });
    this.timer = setInterval(() => { void this.refresh(); }, 1000);
    void this.refresh();
  }

  async refresh(): Promise<void> {
    const target = this.target();
    if (!target || !this.bridge?.handoffState) {
      this.record = undefined;
      this.eligible = false;
      this.button.title = 'Select a ready Copilot session. Shell and read-only views do not support handoff.';
      this.render();
      return;
    }

    if (this.querying || this.disposed) return;
    this.querying = true;
    try {
      const state = await this.bridge.handoffState(target);
      if (!same(this.target(), target) || this.target()?.sourceSessionId !== target.sourceSessionId || this.disposed) return;
      this.record = state.record;
      this.eligible = state.success && state.eligible === true;
      this.button.title = state.error ?? state.reason ?? 'Save a handoff and continue in a fresh session for this agent.';
      this.render();
    } catch (error) {
      if (same(this.target(), target)) {
        this.eligible = false;
        this.status.textContent = `Handoff unavailable: ${error instanceof Error ? error.message : String(error)}`;
        this.button.disabled = true;
      }
    } finally {
      this.querying = false;
    }
  }

  isBusy(): boolean {
    return this.submitting || (same(this.target(), this.record ?? { officeId: '', agentId: '' }) && active(this.record));
  }

  private render(): void {
    const record = this.record;
    const locked = active(record);
    const recovery = record?.stage === 'recovery-required';
    this.button.textContent = recovery
      ? record?.seedAccepted || record?.failureFinalizationPending ? 'Retry Teams finalization' : 'Retry handoff delivery'
      : locked ? `Handoff: ${record!.stage}` : 'Handoff';
    this.button.disabled = !this.target() || this.submitting || (locked && !recovery) || (!locked && !this.eligible);
    this.cancel.hidden = !recovery || !!record?.destinationSessionId;
    this.cancel.disabled = this.submitting;
    this.status.textContent = record
      ? record.error ?? (record.stage === 'continued' ? 'Handoff delivered; continuation started.' : `Handoff ${record.stage}.`)
      : '';
    this.status.title = record?.artifactPath ?? '';
    for (const button of this.conflictingButtons) {
      if (locked && !button.disabled) {
        button.disabled = true;
        this.disabledByHandoff.add(button);
      } else if (!locked && this.disabledByHandoff.delete(button)) button.disabled = false;
    }
  }

  private async begin(): Promise<void> {
    const target = this.target();
    if (!target || !this.bridge || this.button.disabled || this.submitting) return;
    const retry = this.record?.stage === 'recovery-required' ? this.record.operationId : undefined;
    if (retry && !window.confirm(this.record?.seedAccepted || this.record?.failureFinalizationPending
      ? 'Retry the Teams completion notice and release held messages? The continuation prompt will not be sent again.'
      : 'Retry this handoff in its existing destination? If delivery was interrupted, this may repeat the continuation prompt. No additional fresh session will be created.')) return;
    this.submitting = true;
    this.render();
    try {
      const result = retry
        ? await this.bridge.handoffRetry(target, retry, this.record?.seedUncertain === true)
        : await this.bridge.handoffBegin(target);
      if (!same(this.target(), target)) return;
      if (!result.success) throw new Error(result.error ?? 'Handoff could not start.');
      await this.refresh();
    } catch (error) {
      if (same(this.target(), target)) this.status.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      this.submitting = false;
      // Do not erase a surfaced submission error until the next status refresh.
      this.button.disabled = !this.target() || (active(this.record) && this.record?.stage !== 'recovery-required')
        || (!active(this.record) && !this.eligible);
    }
  }

  private async abort(): Promise<void> {
    const target = this.target();
    const record = this.record;
    if (!target || !record || !this.bridge || this.submitting
      || !window.confirm('Abandon this interrupted handoff without replacing the source session?')) return;
    this.submitting = true;
    try {
      const result = await this.bridge.handoffAbort(target, record.operationId);
      if (!result.success) throw new Error(result.error ?? 'Could not abandon handoff.');
      await this.refresh();
    } catch (error) {
      if (same(this.target(), target)) this.status.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      this.submitting = false;
    }
  }

  destroy(): void {
    this.disposed = true;
    clearInterval(this.timer);
    this.unsubscribe?.();
    for (const button of this.disabledByHandoff) button.disabled = false;
    this.disabledByHandoff.clear();
    this.element.remove();
  }
}
