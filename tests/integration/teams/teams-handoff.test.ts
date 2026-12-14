import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamsService } from '../../../electron/teams/teamsService';
import { InMemoryTeamsOnlineStore } from '../../../electron/teams/onlineAgentsStore';
import type { GraphSender } from '../../../electron/teams/graphClient';
import type { AgentEvent, SessionGateway } from '../../../electron/teams/sessionGateway';
import type { InboundMessage, TeamsSettings } from '../../../electron/teams/types';

const officeId = 'office-0';
const agentId = 'generalist';
const ctx = { officeId, agentId, displayName: 'Gene', workingDir: '.' };
const settings: TeamsSettings = {
  enabled: true,
  defaultChannelUrl: 'https://teams.microsoft.com/l/channel/19%3Aabc%40thread.tacv2/Agents?groupId=team-1&tenantId=tenant-1',
  ackEnabled: false, checkInEnabled: false, checkInThresholdMs: 120000, checkInThrottleMs: 60000,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function harness(store = new InMemoryTeamsOnlineStore()) {
  const replies: string[] = [];
  const order: string[] = [];
  let sessionId = 'original';
  let emit!: (e: AgentEvent) => void;
  let exit!: (id: string) => void;
  let seq = 0;
  const graph: GraphSender = {
    createThread: vi.fn(async () => ({ threadRootId: 'root', webUrl: 'https://web/thread' })),
    replyToThread: vi.fn(async (p) => {
      replies.push(p.html);
      order.push(p.html);
      return { messageId: `reply-${++seq}` };
    }),
  };
  const gateway: SessionGateway = {
    getSessionId: vi.fn(async () => sessionId),
    getSessionMeta: async () => ({ title: '' }),
    isAgentReady: async () => true,
    submitPrompt: vi.fn(async (_o, _a, prompt) => { order.push(`submit:${prompt}:${sessionId}`); }),
    submitAnswer: vi.fn(async () => {}),
    respondPlan: vi.fn(async () => {}),
    respondElicitation: vi.fn(async () => {}),
    respondPermission: vi.fn(async () => {}),
    resetSession: vi.fn(async () => 'reset'),
    runControl: vi.fn(async () => ({ executed: false, error: 'unsupported' })),
    setForwarding: vi.fn(),
    onAgentEvent: (cb) => { emit = cb; return () => {}; },
    onSessionExit: (cb) => { exit = cb; return () => {}; },
  };
  const service = new TeamsService({
    store, graph, gateway, tokens: { getToken: async () => 'fake' },
    source: { health: 'connected', start: async () => {}, stop: async () => {} },
    getSettings: () => settings, emitStatus: () => {}, emitToast: () => {}, turnSettleMs: 5,
  });
  services.push(service);
  return {
    service, store, graph, gateway, replies, order,
    rotate: () => { sessionId = 'destination'; },
    event: (event: Omit<AgentEvent, 'agentId'>) => emit({ agentId, ...event }),
    exit: () => exit(agentId),
    inbound: (content: string) => service.handleInbound({
      messageId: `incoming-${++seq}`, channelId: '19:abc@thread.tacv2', threadRootId: 'root',
      senderName: 'Alice', content, composeTime: new Date().toISOString(), hasMarker: false,
    } satisfies InboundMessage),
  };
}

const services: TeamsService[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  for (const service of services.splice(0)) await service.stop();
  vi.clearAllTimers();
  vi.useRealTimers();
});

async function online() {
  const h = harness();
  await h.service.start();
  expect((await h.service.register(ctx)).success).toBe(true);
  h.replies.length = 0;
  h.order.length = 0;
  return h;
}

describe('Teams handoff fencing', () => {
  it('holds before the initiated Graph post resolves, binds durably and releases FIFO only after COMPLETE', async () => {
    const h = await online();
    const warning = deferred<{ messageId: string }>();
    vi.mocked(h.graph.replyToThread).mockImplementationOnce(() => warning.promise);
    const reserve = h.service.reserveHandoff(officeId, agentId, 'op');
    await h.inbound('first');
    await h.inbound('second');
    expect(h.gateway.submitPrompt).not.toHaveBeenCalled();
    expect(h.graph.replyToThread).toHaveBeenLastCalledWith(expect.objectContaining({
      threadRootId: 'root', html: '⚠️ <b>HANDOFF INITIATED</b>',
    }));
    warning.resolve({ messageId: 'notice' });
    await reserve;
    h.rotate();
    await h.service.bindHandoff(officeId, agentId, 'op', 'destination');
    const binding = (await h.store.load()).bindings[0];
    expect(binding).toMatchObject({ sessionId: 'destination', threadRootId: 'root', handle: 'gene' });
    expect(h.gateway.submitPrompt).not.toHaveBeenCalled();
    await h.service.finishHandoff(officeId, agentId, 'op');
    expect(h.order.slice(0, 2)).toEqual(['✅ <b>HANDOFF COMPLETE</b>', 'submit:first:destination']);
    h.event({ kind: 'turn-end' });
    await vi.advanceTimersByTimeAsync(6);
    expect(h.order).toContain('submit:second:destination');
  });

  it('rolls back a failed warning and releases original-session prompts without leaking errors', async () => {
    const h = await online();
    const warning = deferred<{ messageId: string }>();
    vi.mocked(h.graph.replyToThread).mockImplementationOnce(async () => {
      await warning.promise;
      throw new Error('sensitive backend detail');
    });
    const reserve = h.service.reserveHandoff(officeId, agentId, 'op');
    const rejected = expect(reserve).rejects.toThrow('Teams handoff initiation notice failed.');
    await h.inbound('queued');
    warning.resolve({ messageId: 'unused' });
    await rejected;
    expect(h.order).toContain('submit:queued:original');
    expect((await h.service.register(ctx)).success).toBe(true);
  });

  it('no binding emits nothing but still excludes registration and other operations', async () => {
    const h = harness();
    await h.service.start();
    await h.service.reserveHandoff(officeId, agentId, 'op');
    expect(h.graph.replyToThread).not.toHaveBeenCalled();
    expect((await h.service.register(ctx)).success).toBe(false);
    await expect(h.service.goOffline(officeId, agentId)).rejects.toThrow('handoff');
    await expect(h.service.bindHandoff(officeId, agentId, 'other', 'new')).rejects.toThrow('mismatch');
    await expect(h.service.finishHandoff(officeId, agentId, 'other')).rejects.toThrow('mismatch');
    expect(() => h.service.recoverHandoff(officeId, agentId, 'other')).toThrow('mismatch');
    await h.service.bindHandoff(officeId, agentId, 'op', 'new');
    await h.service.finishHandoff(officeId, agentId, 'op');
    expect((await h.service.register(ctx)).success).toBe(true);
  });

  it('rejects dispatch and queued work without posting an initiation notice', async () => {
    const h = await online();
    await h.inbound('active');
    await h.inbound('waiting');
    await expect(h.service.reserveHandoff(officeId, agentId, 'op')).rejects.toThrow('active work');
    expect(h.replies).toEqual([]);
  });

  it.each<AgentEvent['kind']>(['turn-start', 'user-message'])('rejects ambient %s before reservation', async (kind) => {
    const h = await online();
    h.event({ kind, content: 'local' });
    await expect(h.service.reserveHandoff(officeId, agentId, 'op')).rejects.toThrow('active work');
    expect(h.replies.some((text) => text.includes('HANDOFF'))).toBe(false);
  });

  const interactions: Omit<AgentEvent, 'agentId'>[] = [
    { kind: 'ask-user', askUser: { toolId: 'q', requestId: 'q1', question: 'Choose?', options: [{ text: 'Yes' }], freeform: true } },
    { kind: 'plan', plan: { toolId: 'p', requestId: 'p1', summary: 'Plan', planContent: 'Details', actions: ['interactive'], recommendedAction: 'interactive' } },
    { kind: 'elicitation', elicitation: { toolId: 'e', requestId: 'e1', message: 'Form', mode: 'form', fields: [{ name: 'value', title: 'Value', description: '', kind: 'string', required: true, options: [] }] } },
    { kind: 'permission-request', permission: { toolCallId: 'a', toolName: 'write', summary: 'Approval' } },
  ];
  it.each(interactions)('rejects a pending $kind', async (event) => {
    const h = await online();
    h.event(event);
    await expect(h.service.reserveHandoff(officeId, agentId, 'op')).rejects.toThrow('active work');
  });

  it('suppresses generation output but surfaces/resolves questions and restores continuation mirroring at bind', async () => {
    const h = await online();
    await h.service.reserveHandoff(officeId, agentId, 'op');
    h.event({ kind: 'user-message', content: 'private handoff prompt' });
    h.event({ kind: 'turn-start' });
    h.event({ kind: 'message', content: 'private generated content' });
    h.event({ kind: 'turn-end' });
    h.event(interactions[0]);
    await h.inbound('A');
    expect(h.gateway.submitAnswer).toHaveBeenCalled();
    expect(h.replies.join(' ')).not.toContain('private');
    expect(h.replies.join(' ')).toContain('Choose?');
    h.rotate();
    await h.service.bindHandoff(officeId, agentId, 'op', 'destination');
    h.event({ kind: 'user-message', content: 'continuation seed' });
    h.event({ kind: 'message', content: 'continuation output' });
    h.event({ kind: 'turn-end' });
    await Promise.resolve();
    expect(h.replies.join(' ')).toContain('continuation seed');
    expect(h.replies.join(' ')).toContain('continuation output');
    expect(h.gateway.submitPrompt).not.toHaveBeenCalled();
  });

  it('blocks registration, slash reset/control/offline and tolerates session replacement/exit', async () => {
    const h = await online();
    await h.service.reserveHandoff(officeId, agentId, 'op');
    for (const command of ['/new', '/clear', '/compact', '/model test', '/stop']) await h.inbound(command);
    expect(h.gateway.resetSession).not.toHaveBeenCalled();
    expect(h.gateway.runControl).not.toHaveBeenCalled();
    expect((await h.service.register(ctx)).success).toBe(false);
    h.rotate();
    h.exit();
    await h.service.reconcileNow();
    expect(h.service.getStatus(officeId, agentId)?.online).toBe(true);
    await h.service.bindHandoff(officeId, agentId, 'op', 'destination');
    await h.service.finishHandoff(officeId, agentId, 'op');
    expect(h.service.getStatus(officeId, agentId)?.online).toBe(true);
  });

  it('posts FAILED before releasing original queue and never includes the caller error', async () => {
    const h = await online();
    await h.service.reserveHandoff(officeId, agentId, 'op');
    await h.inbound('queued');
    await h.service.finishHandoff(officeId, agentId, 'op', 'private error');
    expect(h.order.slice(-2)).toEqual(['⚠️ <b>HANDOFF FAILED</b>', 'submit:queued:original']);
    expect(h.replies.join(' ')).not.toContain('private error');
  });

  it('keeps the hold after binding persistence or completion notice failure so retry is explicit', async () => {
    const h = await online();
    await h.service.reserveHandoff(officeId, agentId, 'op');
    await h.inbound('queued');
    vi.spyOn(h.store, 'save').mockRejectedValueOnce(new Error('private storage detail'));
    await expect(h.service.bindHandoff(officeId, agentId, 'op', 'destination')).rejects.toThrow('persistence failed');
    expect(h.gateway.submitPrompt).not.toHaveBeenCalled();
    h.rotate();
    await h.service.bindHandoff(officeId, agentId, 'op', 'destination');
    vi.mocked(h.graph.replyToThread).mockRejectedValueOnce(new Error('private Graph detail'));
    await expect(h.service.finishHandoff(officeId, agentId, 'op')).rejects.toThrow('completion notice failed');
    expect(h.gateway.submitPrompt).not.toHaveBeenCalled();
    await h.service.finishHandoff(officeId, agentId, 'op');
    expect(h.order).toContain('submit:queued:destination');
  });

  it('preserves held prompts and pause across finish; resumes into the same destination thread', async () => {
    const h = await online();
    await h.service.reserveHandoff(officeId, agentId, 'op');
    await h.inbound('queued');
    await h.service.pauseAgentConnections();
    h.rotate();
    await h.service.bindHandoff(officeId, agentId, 'op', 'destination');
    await h.service.finishHandoff(officeId, agentId, 'op');
    expect(h.gateway.submitPrompt).not.toHaveBeenCalled();
    expect((await h.store.load()).bindings[0]).toMatchObject({
      pausedByUser: true, sessionId: 'destination', threadRootId: 'root', handle: 'gene',
    });
    await h.service.resumeAgentConnections();
    expect(h.order).toContain('submit:queued:destination');
    expect(h.graph.createThread).toHaveBeenCalledTimes(1);
  });

  it('recovery is silent/idempotent, fences even a busy agent and preserves pending arrivals', async () => {
    const h = await online();
    await h.inbound('active');
    await h.inbound('waiting');
    h.event({ kind: 'message', content: 'discard stale accumulator' });
    h.service.recoverHandoff(officeId, agentId, 'op');
    h.service.recoverHandoff(officeId, agentId, 'op');
    await h.inbound('new arrival');
    await Promise.resolve();
    expect(h.replies).toEqual([]);
    expect(h.gateway.submitPrompt).toHaveBeenCalledTimes(1);
    h.rotate();
    await h.service.bindHandoff(officeId, agentId, 'op', 'destination');
    await h.service.finishHandoff(officeId, agentId, 'op');
    expect(h.order).toContain('submit:waiting:destination');
    h.event({ kind: 'turn-end' });
    await vi.advanceTimersByTimeAsync(6);
    expect(h.order).toContain('submit:new arrival:destination');
  });

  it('restores a journal hold before startup without reconnect notices and queues inbound while session is unavailable', async () => {
    const original = await online();
    const restored = harness(original.store);
    restored.service.recoverHandoff(officeId, agentId, 'op');
    vi.mocked(restored.gateway.getSessionId).mockResolvedValue(null);
    await restored.service.start();
    await restored.inbound('arriving after restart');
    await restored.service.reconcileNow();
    expect(restored.replies).toEqual([]);
    expect(restored.gateway.submitPrompt).not.toHaveBeenCalled();
    restored.rotate();
    vi.mocked(restored.gateway.getSessionId).mockResolvedValue('destination');
    await restored.service.bindHandoff(officeId, agentId, 'op', 'destination');
    await restored.service.finishHandoff(officeId, agentId, 'op');
    expect(restored.order).toContain('submit:arriving after restart:destination');
  });

  it('resuming a global pause during handoff cannot drain held prompts prematurely', async () => {
    const h = await online();
    await h.service.reserveHandoff(officeId, agentId, 'op');
    await h.inbound('queued');
    await h.service.pauseAgentConnections();
    await h.service.resumeAgentConnections();
    await h.inbound('arriving after resume');
    expect(h.gateway.submitPrompt).not.toHaveBeenCalled();
    expect(h.replies.join(' ')).not.toContain('no longer active');
    h.rotate();
    await h.service.bindHandoff(officeId, agentId, 'op', 'destination');
    await h.service.finishHandoff(officeId, agentId, 'op');
    expect(h.order).toContain('submit:queued:destination');
    h.event({ kind: 'turn-end' });
    await vi.advanceTimersByTimeAsync(6);
    expect(h.order).toContain('submit:arriving after resume:destination');
  });

  it('wakes a paused thread during handoff without releasing its incoming prompt before continuation', async () => {
    const h = await online();
    await h.service.reserveHandoff(officeId, agentId, 'op');
    await h.service.pauseAgentConnections();

    await h.inbound('wake during handoff');
    expect(h.gateway.submitPrompt).not.toHaveBeenCalled();
    expect(h.service.getStatus(officeId, agentId)).toMatchObject({ online: true });

    h.rotate();
    await h.service.bindHandoff(officeId, agentId, 'op', 'destination');
    expect(h.gateway.submitPrompt).not.toHaveBeenCalled();
    await h.service.finishHandoff(officeId, agentId, 'op');
    expect(h.order).toContain('submit:wake during handoff:destination');
    expect(h.graph.createThread).toHaveBeenCalledTimes(1);
  });

  it('refuses another reserve/finish while the initial Graph warning is outstanding', async () => {
    const h = await online();
    const warning = deferred<{ messageId: string }>();
    vi.mocked(h.graph.replyToThread).mockImplementationOnce(() => warning.promise);
    const first = h.service.reserveHandoff(officeId, agentId, 'op');
    await expect(h.service.reserveHandoff(officeId, agentId, 'op')).rejects.toThrow('already reserved');
    await expect(h.service.reserveHandoff(officeId, agentId, 'other')).rejects.toThrow('mismatch');
    await expect(h.service.finishHandoff(officeId, agentId, 'op')).rejects.toThrow('busy');
    warning.resolve({ messageId: 'notice' });
    await first;
  });

  it('refuses reservation while a pre-existing registration or slash control awaits', async () => {
    const h = harness();
    await h.service.start();
    const registration = h.service.register(ctx);
    await expect(h.service.reserveHandoff(officeId, agentId, 'op')).rejects.toThrow('active work');
    await registration;
    const control = deferred<Awaited<ReturnType<NonNullable<SessionGateway['runControl']>>>>();
    vi.mocked(h.gateway.runControl!).mockImplementationOnce(() => control.promise);
    const slash = h.inbound('/compact');
    await expect(h.service.reserveHandoff(officeId, agentId, 'op')).rejects.toThrow('active work');
    control.resolve({ executed: false, error: 'unsupported' });
    await slash;
    await h.service.reserveHandoff(officeId, agentId, 'op');
  });
});
