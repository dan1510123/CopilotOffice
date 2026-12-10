import { describe, expect, it, vi } from 'vitest';
import { SessionMetaRefresh } from '../../../src/office/sessionMetaRefresh';

type Meta = Record<string, { title: string; sessionId?: string }>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

describe('session metadata refresh', () => {
  it('never applies a deleted office response to the current office', async () => {
    const refresh = new SessionMetaRefresh<Meta>();
    let current = 'office-1';
    let visible: Meta = {};
    const old = deferred<Meta>();
    const cache = vi.fn();
    const pending = refresh.load('office-1', () => current, () => old.promise, meta => { visible = meta; }, cache);
    current = 'office-2';
    visible = { b: { title: 'Current' } };
    old.resolve({ a: { title: 'Deleted' } });
    await pending;
    expect(visible).toEqual({ b: { title: 'Current' } });
    expect(cache).not.toHaveBeenCalled();
  });

  it('discards older fetches and fetches invalidated by a newer metadata event', async () => {
    const refresh = new SessionMetaRefresh<Meta>();
    const first = deferred<Meta>();
    const second = deferred<Meta>();
    const show = vi.fn();
    const cache = vi.fn();
    const one = refresh.load('office-1', () => 'office-1', () => first.promise, show, cache);
    const two = refresh.load('office-1', () => 'office-1', () => second.promise, show, cache);
    second.resolve({ a: { title: 'New' } });
    await two;
    first.resolve({ a: { title: 'Old' } });
    await one;
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith({ a: { title: 'New' } });
    const third = deferred<Meta>();
    const three = refresh.load('office-1', () => 'office-1', () => third.promise, show, cache);
    refresh.invalidate();
    third.resolve({ a: { title: 'Outdated' } });
    await three;
    expect(show).toHaveBeenCalledTimes(1);
  });

  it('propagates read failures rather than pretending a refresh succeeded', async () => {
    const refresh = new SessionMetaRefresh<Meta>();
    const show = vi.fn();
    const cache = vi.fn();
    await expect(refresh.load('office-1', () => 'office-1', async () => { throw new Error('read failed'); }, show, cache))
      .rejects.toThrow('read failed');
    expect(show).not.toHaveBeenCalled();
    expect(cache).not.toHaveBeenCalled();
  });
});
