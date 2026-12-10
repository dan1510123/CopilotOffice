import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionMetaRefresh } from '../../../src/office/sessionMetaRefresh';
import { replaceWithSessionTitleInput } from '../../../src/ui/sessionTitleEditor';
import type { SessionMetaSnapshot } from '../../../src/layouts/types';

type Meta = Record<string, SessionMetaSnapshot>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

function createHarness() {
  const source = readFileSync('src/main.ts', 'utf8');
  const ast = ts.createSourceFile('main.ts', source, ts.ScriptTarget.Latest, true);
  const selected = ast.statements
    .filter((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && (node.name?.text === 'fetchSessionMeta' || node.name?.text === 'startSessionMetaEdit'))
    .map(node => node.getText(ast)).join('\n');
  let eventHandler = '';
  const findEventHandler = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'onSessionMetaUpdated' && node.arguments[0]) {
      eventHandler = node.arguments[0].getText(ast);
    }
    ts.forEachChild(node, findEventHandler);
  };
  findEventHandler(ast);
  if (!eventHandler) throw new Error('Session metadata handler not found');
  const js = ts.transpileModule(`${selected}\nonMetaUpdated = ${eventHandler};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  document.body.innerHTML = '<div id="host"><span class="session-title-display" data-agent="a">Alpha</span><span class="session-title-display" data-agent="b">Beta</span></div>';
  const offices = new Map<string, object>([['office-1', {}], ['office-2', {}]]);
  const cache = new Map<string, Meta>();
  const context = {
    overviewHost: document.getElementById('host')!,
    officeManager: {
      currentOfficeId: 'office-1',
      getOffice: (id: string) => offices.get(id),
    },
    cachedSessionMeta: { a: { title: 'Alpha', sessionId: 'session-a' }, b: { title: 'Beta' } } as Meta,
    activeSessionTitleEditAgentId: null as string | null,
    sessionMetaRefresh: new SessionMetaRefresh<Meta>(),
    pendingTitleSaves: new Set<string>(),
    titleEditRevisions: new Map<string, number>(),
    voiceController: { state: { target: null }, cancel: vi.fn() },
    replaceWithSessionTitleInput,
    getSessionMetaCacheForOffice: (id: string) => cache.get(id) ?? {},
    setSessionMetaCacheForOffice: (id: string, value: Meta) => { cache.set(id, value); },
    updateTerminalContent: vi.fn(),
    showClipboardToast: vi.fn(),
    console,
    window: { copilotBridge: { getAllSessionMeta: vi.fn().mockImplementation(() => new Promise<Meta>(() => {})), setSessionMeta: vi.fn() } },
    fetchSessionMeta: undefined as unknown as () => void,
    startSessionMetaEdit: undefined as unknown as (agentId: string) => void,
    onMetaUpdated: undefined as unknown as (agentId: string, meta: SessionMetaSnapshot, officeId?: string) => void,
  };
  runInNewContext(js, context);
  return { context, cache, offices };
}

describe('dashboard session-title race integration', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('clears the first editor while its save is pending and preserves its session ID', async () => {
    const { context: c } = createHarness();
    const save = deferred<{ success: boolean }>();
    c.window.copilotBridge.setSessionMeta.mockReturnValue(save.promise);
    c.startSessionMetaEdit('a');
    document.querySelector<HTMLInputElement>('[data-agent="a"] input')!.value = 'New Alpha';
    c.startSessionMetaEdit('b');
    expect(document.querySelectorAll('.session-title-display input')).toHaveLength(1);
    expect(c.window.copilotBridge.setSessionMeta).toHaveBeenCalledWith('office-1', 'a', { title: 'New Alpha' });
    save.resolve({ success: true });
    await vi.waitFor(() => expect(c.cachedSessionMeta.a).toEqual({ title: 'New Alpha', sessionId: 'session-a' }));
    expect(document.querySelectorAll('.session-title-display input')).toHaveLength(1);
  });

  it('does not replace current-office titles with a deleted office response', async () => {
    const { context: c, offices } = createHarness();
    const old = deferred<Meta>();
    c.window.copilotBridge.getAllSessionMeta.mockReturnValue(old.promise);
    c.fetchSessionMeta();
    offices.delete('office-1');
    c.officeManager.currentOfficeId = 'office-2';
    c.cachedSessionMeta = { b: { title: 'Current office' } };
    old.resolve({ a: { title: 'Deleted office' } });
    await old.promise;
    await Promise.resolve();
    expect(c.cachedSessionMeta).toEqual({ b: { title: 'Current office' } });
  });

  it('ignores a deleted office response even if its ID was reused', async () => {
    const { context: c, offices } = createHarness();
    const old = deferred<Meta>();
    c.window.copilotBridge.getAllSessionMeta.mockReturnValue(old.promise);
    c.fetchSessionMeta();
    offices.set('office-1', {});
    c.cachedSessionMeta = { b: { title: 'Replacement office' } };
    old.resolve({ a: { title: 'Deleted office' } });
    await old.promise;
    await Promise.resolve();
    expect(c.cachedSessionMeta).toEqual({ b: { title: 'Replacement office' } });
  });

  it('does not save an edit to a different office or recreate a deleted office', async () => {
    const { context: c, offices } = createHarness();
    c.startSessionMetaEdit('a');
    const input = document.querySelector<HTMLInputElement>('[data-agent="a"] input')!;
    input.value = 'Changed';
    offices.delete('office-1');
    c.officeManager.currentOfficeId = 'office-2';
    input.blur();
    await vi.waitFor(() => expect(c.showClipboardToast).toHaveBeenCalled());
    expect(c.window.copilotBridge.setSessionMeta).not.toHaveBeenCalled();
  });

  it('saves to the original office after switching if it still exists', async () => {
    const { context: c, cache } = createHarness();
    cache.set('office-1', { a: { title: 'Alpha', sessionId: 'session-a' } });
    c.window.copilotBridge.setSessionMeta.mockResolvedValue({ success: true });
    c.startSessionMetaEdit('a');
    const input = document.querySelector<HTMLInputElement>('[data-agent="a"] input')!;
    input.value = 'Changed';
    c.officeManager.currentOfficeId = 'office-2';
    c.cachedSessionMeta = { b: { title: 'Current office' } };
    input.blur();
    await vi.waitFor(() => expect(cache.get('office-1')?.a.title).toBe('Changed'));
    expect(c.window.copilotBridge.setSessionMeta).toHaveBeenCalledWith('office-1', 'a', { title: 'Changed' });
    expect(c.cachedSessionMeta.b.title).toBe('Current office');
  });

  it('refuses to rename an old session after reset removed its ID', async () => {
    const { context: c } = createHarness();
    c.startSessionMetaEdit('a');
    const input = document.querySelector<HTMLInputElement>('[data-agent="a"] input')!;
    input.value = 'Changed';
    c.cachedSessionMeta.a = { title: '' };
    input.blur();
    await vi.waitFor(() => expect(c.showClipboardToast).toHaveBeenCalled());
    expect(c.window.copilotBridge.setSessionMeta).not.toHaveBeenCalled();
  });

  it('refuses a stale edit after a session event even before the initial session ID is known', async () => {
    const { context: c } = createHarness();
    c.cachedSessionMeta.a = { title: '' };
    c.startSessionMetaEdit('a');
    const input = document.querySelector<HTMLInputElement>('[data-agent="a"] input')!;
    input.value = 'Changed';
    c.onMetaUpdated('a', { title: '' }, 'office-1');
    input.blur();
    await vi.waitFor(() => expect(c.showClipboardToast).toHaveBeenCalled());
    expect(c.window.copilotBridge.setSessionMeta).not.toHaveBeenCalled();
  });

  it('refetches the whole office when an agent metadata event invalidates an older fetch', async () => {
    const { context: c } = createHarness();
    const old = deferred<Meta>();
    const fresh = deferred<Meta>();
    c.window.copilotBridge.getAllSessionMeta.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    c.fetchSessionMeta();
    c.onMetaUpdated('a', { title: 'Updated' }, 'office-1');
    old.resolve({ a: { title: 'Old' }, b: { title: 'Old B' } });
    fresh.resolve({ a: { title: 'Updated' }, b: { title: 'New B', sessionId: 'session-b' } });
    await vi.waitFor(() => expect(c.cachedSessionMeta.b).toEqual({ title: 'New B', sessionId: 'session-b' }));
  });

  it('refreshes the session ID after saving a title before metadata hydration', async () => {
    const { context: c } = createHarness();
    c.cachedSessionMeta.a = { title: '' };
    c.window.copilotBridge.setSessionMeta.mockResolvedValue({ success: true });
    c.window.copilotBridge.getAllSessionMeta.mockResolvedValue({ a: { title: 'Changed', sessionId: 'session-a' } });
    c.startSessionMetaEdit('a');
    const input = document.querySelector<HTMLInputElement>('[data-agent="a"] input')!;
    input.value = 'Changed';
    input.blur();
    await vi.waitFor(() => expect(c.cachedSessionMeta.a).toEqual({ title: 'Changed', sessionId: 'session-a' }));
  });
});
