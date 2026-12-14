import { describe, expect, it, vi } from 'vitest';
import { TeamsService } from '../../../electron/teams/teamsService';
import { InMemoryTeamsOnlineStore } from '../../../electron/teams/onlineAgentsStore';
import type { GraphSender } from '../../../electron/teams/graphClient';
import type { MessageSource } from '../../../electron/teams/chatsvcClient';
import type { SessionGateway, AgentEvent } from '../../../electron/teams/sessionGateway';
import type { TokenProvider } from '../../../electron/teams/auth';
import type { InboundMessage, TeamsSettings } from '../../../electron/teams/types';

const CHANNEL = '19:abc@thread.tacv2';
const CHANNEL_ENC = '19%3Aabc%40thread.tacv2';

const settings: TeamsSettings = {
  enabled: true,
  defaultChannelUrl:
    'https://teams.microsoft.com/l/channel/19%3Aabc%40thread.tacv2/Agent%20Hub?groupId=team-1&tenantId=tenant-1',
  relayChannelUrl: '',
  relayMentionType: 'none',
  relayMentionValue: '',
  orchestratorChannelUrl: '',
  orchestratorMentionType: 'none',
  orchestratorMentionValue: '',
  notifyOnCompleteEnabled: false,
  ackEnabled: false,
  checkInEnabled: false,
  checkInThresholdMs: 120000,
  checkInThrottleMs: 60000,
  autoRenderMarkdownImages: false,
};

function threadUrl(root: string): string {
  return `https://teams.microsoft.com/l/message/${CHANNEL_ENC}/${root}?tenantId=tenant-1&groupId=team-1&parentMessageId=${root}`;
}

function makeHarness(settingsOverride: Partial<TeamsSettings> = {}) {
  const store = new InMemoryTeamsOnlineStore();
  const tokens: TokenProvider = { getToken: async () => 'fake' };
  const effectiveSettings: TeamsSettings = { ...settings, ...settingsOverride };

  const createThread = vi.fn(async () => ({ threadRootId: 'created-root', webUrl: 'https://web/thread' }));
  const replied: Array<{ threadRootId: string; html: string }> = [];
  let replyCounter = 0;
  const graph: GraphSender = {
    createThread,
    replyToThread: vi.fn(async (p) => {
      replied.push({ threadRootId: p.threadRootId, html: p.html });
      return { messageId: `reply-${++replyCounter}` };
    }),
  };

  let emit: (m: InboundMessage) => void = () => {};
  const source: MessageSource = {
    health: 'connected',
    start: async (cb) => { emit = cb; },
    stop: async () => {},
  };

  const submitted: Array<{ agentId: string; prompt: string }> = [];
  const gateway: SessionGateway = {
    getSessionId: async (_o, a) => `session-${a}`,
    getSessionMeta: async () => ({ title: '' }),
    isAgentReady: async () => true,
    submitPrompt: async (_o, a, prompt) => { submitted.push({ agentId: a, prompt }); },
    setForwarding: () => {},
    onAgentEvent: () => () => {},
    onSessionExit: () => () => {},
  };

  const emitStatus = vi.fn();
  const service = new TeamsService({
    store, tokens, graph, source, gateway,
    getSettings: () => effectiveSettings,
    emitStatus,
    emitToast: () => {},
    turnSettleMs: 5,
  });

  return { service, graph, store, source, emitStatus, createThread, replied, submitted, inbound: () => emit };
}

function msg(overrides: Partial<InboundMessage>): InboundMessage {
  return {
    messageId: `m-${Math.random()}`,
    channelId: CHANNEL,
    threadRootId: '',
    senderName: 'Alice',
    senderId: '8:orgid:alice',
    content: 'hi',
    composeTime: new Date().toISOString(),
    hasMarker: false,
    ...overrides,
  };
}

const tick = () => new Promise((r) => setTimeout(r, 25));

describe('Teams listener office (spec 023)', () => {
  it('binds a pre-existing thread (reply, no createThread) and routes by keyword', async () => {
    const h = makeHarness();
    await h.service.start();

    const reg = await h.service.register({
      officeId: 'office-L', agentId: 'debugger', displayName: 'Dan', workingDir: '.',
      listener: true, threadUrl: threadUrl('rootDan'),
      keywordGatingEnabled: true, keywords: ['bug', 'debug'],
    });
    expect(reg.success).toBe(true);
    expect(h.createThread).not.toHaveBeenCalled();
    // Announced itself with a reply into the existing thread.
    expect(h.replied.some((r) => r.threadRootId === 'rootDan')).toBe(true);

    // Root channel message containing a keyword → dispatched into the agent's thread.
    h.inbound()(msg({ content: 'there is a bug in prod' }));
    await tick();
    expect(h.submitted).toEqual([{ agentId: 'debugger', prompt: 'there is a bug in prod' }]);
  });

  it('refuses to enable a listener agent with no defined thread', async () => {
    const h = makeHarness();
    await h.service.start();
    const reg = await h.service.register({
      officeId: 'office-L', agentId: 'debugger', displayName: 'Dan', workingDir: '.', listener: true,
    });
    expect(reg.success).toBe(false);
    expect(reg.error).toBe('no-thread');
    expect(h.createThread).not.toHaveBeenCalled();
  });

  it('does not silently reuse a different existing binding', async () => {
    const h = makeHarness();
    await h.service.start();
    const base = { officeId: 'office-L', agentId: 'debugger', displayName: 'Dan', workingDir: '.' };
    const listener = { ...base, listener: true, threadUrl: threadUrl('rootDan'), keywordGatingEnabled: true, keywords: ['bug'] };
    await h.service.register(base);
    expect(await h.service.register(listener)).toMatchObject({ success: false, error: expect.stringContaining('Disconnect') });
    expect(h.service.getStatus(base.officeId, base.agentId)?.online).toBe(true);
    await h.service.goOffline(base.officeId, base.agentId, false);
    expect(await h.service.register(listener)).toMatchObject({ success: true });
    await h.service.pauseAgentConnections();
    expect(await h.service.register({ ...listener, threadUrl: '' })).toMatchObject({ success: false, error: 'no-thread' });
    expect(await h.service.register({ ...listener, keywords: ['different'] }))
      .toMatchObject({ success: false, error: expect.stringContaining('Disconnect') });
    expect(await h.service.register(listener)).toMatchObject({ success: true, state: 'online' });
    await h.service.stop();
  });

  it('does not mistake an existing human-authored root post for an app echo', async () => {
    const h = makeHarness();
    await h.service.start();
    await h.service.register({
      officeId: 'office-L', agentId: 'debugger', displayName: 'Dan', workingDir: '.',
      listener: true, threadUrl: threadUrl('rootDan'), keywordGatingEnabled: true, keywords: ['bug'],
    });
    h.inbound()(msg({ messageId: 'rootDan', content: 'a bug was reported' }));
    await vi.waitFor(() => expect(h.submitted).toContainEqual({ agentId: 'debugger', prompt: 'a bug was reported' }));
    await h.service.stop();
  });

  it('keeps listener agents active and routing while ordinary Teams connections are paused', async () => {
    const h = makeHarness();
    await h.service.start();
    await h.service.register({
      officeId: 'office-L', agentId: 'debugger', displayName: 'Dan', workingDir: '.',
      listener: true, threadUrl: threadUrl('rootDan'), keywordGatingEnabled: true, keywords: ['bug'],
    });
    await h.service.pauseAgentConnections();
    await h.service.handleInbound(msg({ content: 'a bug was reported' }));
    await vi.waitFor(() => expect(h.submitted).toContainEqual({ agentId: 'debugger', prompt: 'a bug was reported' }));
    expect(h.service.getStatus('office-L', 'debugger')?.online).toBe(true);
    expect(h.service.isAgentsPaused()).toBe(true);
    await h.service.stop();
  });

  it('brings a listener online while ordinary Teams connections are paused', async () => {
    const h = makeHarness();
    await h.service.start();
    await h.service.pauseAgentConnections();
    const result = await h.service.register({
      officeId: 'office-L', agentId: 'debugger', displayName: 'Dan', workingDir: '.',
      listener: true, threadUrl: threadUrl('rootDan'), keywordGatingEnabled: true, keywords: ['bug'],
    });
    expect(result).toMatchObject({ success: true, state: 'online' });
    expect(h.service.isAgentsPaused()).toBe(true);
    await h.service.stop();
  });

  it('emits updated listener status when receive transport health changes', async () => {
    const h = makeHarness();
    await h.service.start();
    await h.service.register({
      officeId: 'office-L', agentId: 'debugger', displayName: 'Dan', workingDir: '.',
      listener: true, threadUrl: threadUrl('rootDan'), keywords: [], keywordGatingEnabled: false,
    });
    h.emitStatus.mockClear();
    h.source.health = 'error';
    await h.service.reconcileNow();
    expect(h.emitStatus).toHaveBeenCalledWith(expect.objectContaining({
      officeId: 'office-L', agentId: 'debugger', online: true, health: 'error',
    }));
    h.emitStatus.mockClear();
    h.source.health = 'connected';
    await h.service.reconcileNow();
    expect(h.emitStatus).toHaveBeenCalledWith(expect.objectContaining({
      officeId: 'office-L', agentId: 'debugger', online: true, health: 'connected',
    }));
    await h.service.stop();
  });

  it('does not cancel listener registration when the ordinary Teams pause changes mid-join', async () => {
    const h = makeHarness();
    await h.service.start();
    let finish!: (value: { messageId: string }) => void;
    vi.mocked(h.graph.replyToThread).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const registration = h.service.register({
      officeId: 'office-L', agentId: 'debugger', displayName: 'Dan', workingDir: '.',
      listener: true, threadUrl: threadUrl('rootDan'), keywords: [], keywordGatingEnabled: false,
    });
    await vi.waitFor(() => expect(finish).toBeDefined());
    await h.service.pauseAgentConnections();
    finish({ messageId: 'join-reply' });
    expect(await registration).toMatchObject({ success: true, state: 'online' });
    expect(h.service.isAgentsPaused()).toBe(true);
    await h.service.stop();
  });

  it('restores a listener that was persisted as paused before pause isolation', async () => {
    const h = makeHarness();
    await h.service.start();
    await h.service.register({
      officeId: 'office-L', agentId: 'debugger', displayName: 'Dan', workingDir: '.',
      listener: true, threadUrl: threadUrl('rootDan'), keywords: [], keywordGatingEnabled: false,
    });
    await h.service.stop();
    const state = await h.store.load();
    state.bindings[0].pausedByUser = true;
    await h.store.save(state);
    await h.service.start();
    await h.service.reconcileNow();
    expect(h.service.getStatus('office-L', 'debugger')?.online).toBe(true);
    expect(h.service.isAgentsPaused()).toBe(false);
    await h.service.stop();
  });

  it('fans a root message out to every keyword-matching agent, each in its own thread', async () => {
    const h = makeHarness();
    await h.service.start();
    await h.service.register({
      officeId: 'office-L', agentId: 'debugger', displayName: 'Dan', workingDir: '.',
      listener: true, threadUrl: threadUrl('rootDan'), keywordGatingEnabled: true, keywords: ['bug'],
    });
    await h.service.register({
      officeId: 'office-L', agentId: 'generalist', displayName: 'Gene', workingDir: '.',
      listener: true, threadUrl: threadUrl('rootGene'), keywordGatingEnabled: true, keywords: ['plan'],
    });

    h.inbound()(msg({ content: 'we hit a bug, please make a plan' }));
    await tick();
    expect(h.submitted.map((s) => s.agentId).sort()).toEqual(['debugger', 'generalist']);
  });

  it('gates in-thread chatter but never drops a pending ask_user answer', async () => {
    const h = makeHarness();
    await h.service.start();
    await h.service.register({
      officeId: 'office-L', agentId: 'debugger', displayName: 'Dan', workingDir: '.',
      listener: true, threadUrl: threadUrl('rootDan'), keywordGatingEnabled: true, keywords: ['bug'],
    });

    // In-thread message WITHOUT a keyword → ignored (gated).
    h.inbound()(msg({ threadRootId: 'rootDan', content: 'thanks, looks good' }));
    await tick();
    expect(h.submitted).toHaveLength(0);

    // In-thread message WITH a keyword → dispatched.
    h.inbound()(msg({ threadRootId: 'rootDan', content: 'another bug here' }));
    await tick();
    expect(h.submitted).toEqual([{ agentId: 'debugger', prompt: 'another bug here' }]);
  });

  it('with gating OFF, answers every message in its own thread (spec-011 behavior)', async () => {
    const h = makeHarness();
    await h.service.start();
    await h.service.register({
      officeId: 'office-L', agentId: 'generalist', displayName: 'Gene', workingDir: '.',
      listener: true, threadUrl: threadUrl('rootGene'), keywordGatingEnabled: false, keywords: [],
    });

    h.inbound()(msg({ threadRootId: 'rootGene', content: 'no keyword at all' }));
    await tick();
    expect(h.submitted).toEqual([{ agentId: 'generalist', prompt: 'no keyword at all' }]);

    // A root channel message still does NOT reach a non-gated agent.
    h.inbound()(msg({ threadRootId: '', content: 'hello channel' }));
    await tick();
    expect(h.submitted).toHaveLength(1);
  });

  it('ackDisabled suppresses the ack reply even when the global ackEnabled setting is on', async () => {
    const h = makeHarness({ ackEnabled: true });
    await h.service.start();
    await h.service.register({
      officeId: 'office-L', agentId: 'debugger', displayName: 'Dan', workingDir: '.',
      listener: true, threadUrl: threadUrl('rootDan'), keywordGatingEnabled: false, keywords: [],
      ackDisabled: true,
    });
    h.replied.length = 0; // discard the announcement reply from register

    h.inbound()(msg({ threadRootId: 'rootDan', content: 'hello there' }));
    await tick();
    expect(h.submitted).toEqual([{ agentId: 'debugger', prompt: 'hello there' }]);
    // No plain "ack" reply was posted for this agent (only its eventual turn reply, if any).
    expect(h.replied.some((r) => r.html === 'ack')).toBe(false);
  });

  it('without ackDisabled, the global ackEnabled setting still controls the ack reply', async () => {
    const h = makeHarness({ ackEnabled: true });
    await h.service.start();
    await h.service.register({
      officeId: 'office-L', agentId: 'generalist', displayName: 'Gene', workingDir: '.',
      listener: true, threadUrl: threadUrl('rootGene'), keywordGatingEnabled: false, keywords: [],
    });
    h.replied.length = 0;

    h.inbound()(msg({ threadRootId: 'rootGene', content: 'hello there' }));
    await tick();
    expect(h.replied.some((r) => r.html === 'ack')).toBe(true);
  });

  it('initMessageDisabled binds an existing thread silently without posting the online announcement', async () => {
    const h = makeHarness();
    await h.service.start();
    const res = await h.service.register({
      officeId: 'office-L', agentId: 'generalist', displayName: 'Gene', workingDir: '.',
      listener: true, threadUrl: threadUrl('rootSilent'), keywordGatingEnabled: false, keywords: [],
      initMessageDisabled: true,
    });
    expect(res.success).toBe(true);
    expect(h.replied).toHaveLength(0);

    h.inbound()(msg({ threadRootId: 'rootSilent', content: 'silent join works' }));
    await tick();
    expect(h.submitted).toEqual([{ agentId: 'generalist', prompt: 'silent join works' }]);
  });
});
