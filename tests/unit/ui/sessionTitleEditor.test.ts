import { describe, expect, it, vi } from 'vitest';
import { beginOtherTitleEditOnPointerDown, replaceWithSessionTitleInput } from '../../../src/ui/sessionTitleEditor';

describe('session title editor', () => {
  it('removes the previous input immediately when another title is edited during a slow save', async () => {
    document.body.innerHTML = '<span id="one">First</span><span id="two">Second</span>';
    let finish!: () => void;
    const save = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const onEnd = vi.fn();
    const onError = vi.fn();
    const first = document.getElementById('one')!;
    const second = document.getElementById('two')!;

    replaceWithSessionTitleInput(first, 'First', save, onEnd, onError);
    first.querySelector('input')!.value = 'New first';
    replaceWithSessionTitleInput(second, 'Second', vi.fn(), vi.fn(), onError);
    expect(document.querySelectorAll('input')).toHaveLength(1);
    expect(onEnd).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledWith('New first');
    finish();
    await Promise.resolve();
    expect(document.querySelectorAll('input')).toHaveLength(1);
  });

  it('reports a rejected save and does not leave the editor stuck', async () => {
    document.body.innerHTML = '<span id="one">First</span>';
    const el = document.getElementById('one')!;
    const onError = vi.fn();
    const onEnd = vi.fn();
    replaceWithSessionTitleInput(el, 'First', async () => { throw new Error('save failed'); }, onEnd, onError);
    const input = el.querySelector('input')!;
    input.value = 'Changed';
    input.blur();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(onEnd).toHaveBeenCalledOnce();
    expect(el.querySelector('input')).toBeNull();
  });

  it('cancels on Escape without saving', () => {
    document.body.innerHTML = '<span id="one">First</span>';
    const el = document.getElementById('one')!;
    const save = vi.fn();
    const onEnd = vi.fn();
    replaceWithSessionTitleInput(el, 'First', save, onEnd, vi.fn());
    const input = el.querySelector('input')!;
    input.value = 'Changed';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(save).not.toHaveBeenCalled();
    expect(el.textContent).toBe('First');
    expect(onEnd).toHaveBeenCalledOnce();
  });

  it('begins another title edit on pointer down before the old editor can reflow', () => {
    document.body.innerHTML = '<div class="session-title-display" data-agent="b"><span>Beta</span></div>';
    const beginEdit = vi.fn();
    const target = document.querySelector('span')!;
    const event = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 });
    target.addEventListener('pointerdown', e => beginOtherTitleEditOnPointerDown(e as PointerEvent, 'a', beginEdit));
    target.dispatchEvent(event);
    expect(beginEdit).toHaveBeenCalledWith('b');
    expect(event.defaultPrevented).toBe(true);
  });
});
