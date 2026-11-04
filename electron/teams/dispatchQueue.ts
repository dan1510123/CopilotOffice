// T032 — Per-agent sequential dispatch queue.
//
// Each agent processes one prompt at a time (FIFO). A queued prompt is submitted via the
// SessionGateway; the next item is dequeued only after the current turn ends. Exactly one
// reply is produced per prompt.

import { twarn } from './log';

export interface DispatchItem {
  agentId: string;
  officeId: string;
  sessionId: string;
  threadRootId: string;
  prompt: string;
  /** Teams sender display name — used only for the terminal echo tag. */
  senderName?: string;
}

type ProcessFn = (item: DispatchItem) => Promise<void>;

/** FIFO queue keyed by `${officeId}:${agentId}`. */
export class DispatchQueue {
  private queues = new Map<string, DispatchItem[]>();
  private processing = new Set<string>();
  private holds = new Map<string, string>();
  private paused = new Set<string>();

  constructor(private readonly process: ProcessFn) {}

  private key(officeId: string, agentId: string): string {
    return JSON.stringify([officeId, agentId]);
  }

  enqueue(item: DispatchItem): void {
    const k = this.key(item.officeId, item.agentId);
    const q = this.queues.get(k) ?? [];
    q.push(item);
    this.queues.set(k, q);
    void this.drain(k);
  }

  /** Number of pending items for an agent (excludes the in-flight one). */
  pending(officeId: string, agentId: string): number {
    return this.queues.get(this.key(officeId, agentId))?.length ?? 0;
  }

  /** Reserve synchronously before any external work. Recovery may hold an already-busy queue. */
  hold(officeId: string, agentId: string, operationId: string, recover = false): void {
    const k = this.key(officeId, agentId);
    const owner = this.holds.get(k);
    if (owner !== undefined) {
      if (owner !== operationId) throw new Error('Teams queue handoff operation mismatch.');
      return;
    }
    if (!recover && (this.processing.has(k) || this.pending(officeId, agentId))) {
      throw new Error('Teams queue is busy.');
    }
    this.holds.set(k, operationId);
  }

  release(officeId: string, agentId: string, operationId: string): void {
    const k = this.requireHold(officeId, agentId, operationId);
    this.holds.delete(k);
    void this.drain(k);
  }

  retarget(officeId: string, agentId: string, operationId: string, sessionId: string): void {
    const k = this.requireHold(officeId, agentId, operationId);
    for (const item of this.queues.get(k) ?? []) item.sessionId = sessionId;
  }

  /** Pause is independent of handoff ownership; releasing either gate preserves the other. */
  setPaused(officeId: string, agentId: string, paused: boolean): void {
    const k = this.key(officeId, agentId);
    if (paused) this.paused.add(k);
    else {
      this.paused.delete(k);
      void this.drain(k);
    }
  }

  private requireHold(officeId: string, agentId: string, operationId: string): string {
    const k = this.key(officeId, agentId);
    if (this.holds.get(k) !== operationId) throw new Error('Teams queue handoff operation mismatch.');
    return k;
  }

  /** Drop all queued work for an agent (e.g. on going offline). */
  clear(officeId: string, agentId: string): void {
    this.queues.delete(this.key(officeId, agentId));
  }

  private async drain(k: string): Promise<void> {
    if (this.processing.has(k) || this.holds.has(k) || this.paused.has(k)) return;
    this.processing.add(k);
    try {
      for (;;) {
        if (this.holds.has(k) || this.paused.has(k)) break;
        const q = this.queues.get(k);
        const item = q?.shift();
        if (!item) break;
        try {
          await this.process(item);
        } catch (e) {
          twarn('dispatch item failed:', (e as Error).message);
        }
      }
    } finally {
      this.processing.delete(k);
    }
  }
}
