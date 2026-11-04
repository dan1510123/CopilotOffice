import { describe, expect, it } from 'vitest';
import { DispatchQueue, type DispatchItem } from '../../../electron/teams/dispatchQueue';

function item(prompt: string): DispatchItem {
  return { officeId: 'office-0', agentId: 'gene', sessionId: 's', threadRootId: 'r', prompt };
}

describe('DispatchQueue', () => {
  it('processes items in FIFO order, one at a time', async () => {
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const q = new DispatchQueue(async (it) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      order.push(it.prompt);
      active--;
    });

    q.enqueue(item('a'));
    q.enqueue(item('b'));
    q.enqueue(item('c'));

    await new Promise((r) => setTimeout(r, 60));
    expect(order).toEqual(['a', 'b', 'c']);
    expect(maxActive).toBe(1); // never concurrent for one agent
  });

  it('runs different agents concurrently', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    const q = new DispatchQueue(async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((r) => setTimeout(r, 10));
      concurrent--;
    });
    q.enqueue({ officeId: 'o', agentId: 'a', sessionId: 's', threadRootId: 'r', prompt: '1' });
    q.enqueue({ officeId: 'o', agentId: 'b', sessionId: 's', threadRootId: 'r', prompt: '1' });
    await new Promise((r) => setTimeout(r, 40));
    expect(maxConcurrent).toBe(2);
  });

  it('clear() drops pending work', async () => {
    const seen: string[] = [];
    const q = new DispatchQueue(async (it) => {
      await new Promise((r) => setTimeout(r, 5));
      seen.push(it.prompt);
    });
    q.enqueue(item('first'));
    q.enqueue(item('second'));
    q.clear('office-0', 'gene');
    await new Promise((r) => setTimeout(r, 40));
    // 'first' may already be in flight; 'second' must be dropped.
    expect(seen).not.toContain('second');
  });

  it('holds new arrivals, counts them and retargets/releases them in FIFO order', async () => {
    const seen: DispatchItem[] = [];
    const q = new DispatchQueue(async (it) => { seen.push(it); });
    q.hold('office-0', 'gene', 'op');
    q.hold('office-0', 'gene', 'op');
    expect(() => q.hold('office-0', 'gene', 'other')).toThrow('mismatch');
    q.enqueue(item('first'));
    q.enqueue(item('second'));
    expect(q.pending('office-0', 'gene')).toBe(2);
    expect(seen).toEqual([]);
    expect(() => q.retarget('office-0', 'gene', 'other', 'new')).toThrow('mismatch');
    expect(() => q.release('office-0', 'gene', 'other')).toThrow('mismatch');
    q.retarget('office-0', 'gene', 'op', 'new');
    q.release('office-0', 'gene', 'op');
    await Promise.resolve();
    expect(seen.map((it) => [it.prompt, it.sessionId])).toEqual([['first', 'new'], ['second', 'new']]);
    expect(q.pending('office-0', 'gene')).toBe(0);
  });

  it('refuses reservation during active processing or with queued work', async () => {
    let done!: () => void;
    const q = new DispatchQueue(() => new Promise<void>((resolve) => { done = resolve; }));
    q.enqueue(item('active'));
    expect(() => q.hold('office-0', 'gene', 'op')).toThrow('busy');
    done();
    await Promise.resolve();
    q.setPaused('office-0', 'gene', true);
    q.enqueue(item('queued'));
    expect(() => q.hold('office-0', 'gene', 'op')).toThrow('busy');
  });

  it('recovery holds an active queue without losing arrivals or bypassing pause', async () => {
    let done!: () => void;
    const seen: string[] = [];
    const q = new DispatchQueue(async (it) => {
      seen.push(it.prompt);
      if (it.prompt === 'active') await new Promise<void>((resolve) => { done = resolve; });
    });
    q.enqueue(item('active'));
    q.hold('office-0', 'gene', 'op', true);
    q.enqueue(item('next'));
    done();
    await Promise.resolve();
    await Promise.resolve();
    expect(seen).toEqual(['active']);
    q.setPaused('office-0', 'gene', true);
    q.release('office-0', 'gene', 'op');
    expect(q.pending('office-0', 'gene')).toBe(1);
    q.setPaused('office-0', 'gene', false);
    await Promise.resolve();
    expect(seen).toEqual(['active', 'next']);
  });

  it('keeps office-qualified holds independent even with delimiter-containing ids', async () => {
    const seen: string[] = [];
    const q = new DispatchQueue(async (it) => { seen.push(it.prompt); });
    q.hold('office:other', 'gene', 'op');
    q.enqueue({ ...item('independent'), officeId: 'office', agentId: 'other:gene' });
    expect(seen).toEqual(['independent']);
  });
});
