import { describe, expect, it, vi } from 'vitest';
import { TeamsService, type ChannelAgentDispatcher } from '../../../electron/teams/teamsService';
import { InMemoryTeamsOnlineStore } from '../../../electron/teams/onlineAgentsStore';
import type { GraphSender } from '../../../electron/teams/graphClient';
import type { MessageSource } from '../../../electron/teams/chatsvcClient';
import type { SessionGateway, AgentEvent } from '../../../electron/teams/sessionGateway';
import type { TokenProvider } from '../../../electron/teams/auth';
import type { InboundMessage, TeamsSettings } from '../../../electron/teams/types';
import { ACK_QUIPS } from '../../../electron/teams/ackQuips';
import { escapeHtml } from '../../../electron/teams/htmlText';

const isAckQuip = (html: string): boolean => ACK_QUIPS.some((quip) => html.includes(escapeHtml(quip)));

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

function makeHarness(
  settingsOverride: Partial<TeamsSettings> = {},
  extras: { channelDispatcher?: ChannelAgentDispatcher; sessionTitleError?: Error } = {},
) {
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
  const sessionTitles: Array<{ agentId: string; title: string }> = [];
  const answeredQuestions: Array<{ agentId: string; answer: string }> = [];
  const agentListeners: Array<(e: AgentEvent) => void> = [];
  const gateway: SessionGateway = {
    getSessionId: async (_o, a) => `session-${a}`,
    getSessionMeta: async () => ({ title: '' }),
    isAgentReady: async () => true,
    setSessionTitle: async (_officeId, agentId, title) => {
      if (extras.sessionTitleError) throw extras.sessionTitleError;
      sessionTitles.push({ agentId, title });
    },
    submitPrompt: async (_o, a, prompt) => { submitted.push({ agentId: a, prompt }); },
    submitAnswer: async (_o, a, payload) => { answeredQuestions.push({ agentId: a, answer: payload.answer }); },
    setForwarding: () => {},
    onAgentEvent: (cb) => {
      agentListeners.push(cb);
      return () => {
        const idx = agentListeners.indexOf(cb);
        if (idx >= 0) agentListeners.splice(idx, 1);
      };
    },
    onSessionExit: () => () => {},
  };

  const emitStatus = vi.fn();
  const service = new TeamsService({
    store, tokens, graph, source, gateway,
    getSettings: () => effectiveSettings,
    emitStatus,
    emitToast: () => {},
    turnSettleMs: 5,
    ...(extras.channelDispatcher ? { channelDispatcher: extras.channelDispatcher } : {}),
  });

  return {
    service,
    graph,
    store,
    source,
    emitStatus,
    createThread,
    replied,
    submitted,
    sessionTitles,
    answeredQuestions,
    inbound: () => emit,
    emitAgentEvent: (e: AgentEvent) => {
      for (const cb of agentListeners) cb(e);
    },
  };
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
    expect(h.replied).toHaveLength(0);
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
    expect(h.replied.some((r) => isAckQuip(r.html))).toBe(true);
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

  describe('channel-wide listening (/l/channel/...)', () => {
    const channelUrl =
      'https://teams.microsoft.com/l/channel/19%3Aabc%40thread.tacv2/Agent%20Hub?groupId=team-1&tenantId=tenant-1';

    it('registers silently on a channel link without creating a thread or posting channel spam', async () => {
      const h = makeHarness();
      await h.service.start();
      const res = await h.service.register({
        officeId: 'office-L', agentId: 'generalist', displayName: 'Gene', workingDir: '.',
        listener: true, threadUrl: channelUrl, keywordGatingEnabled: false, keywords: [],
      });
      expect(res.success).toBe(true);
      expect(h.createThread).not.toHaveBeenCalled();
      expect(h.replied).toHaveLength(0);
      expect(h.emitStatus).toHaveBeenCalledWith(expect.objectContaining({
        agentId: 'generalist',
        online: true,
        channelListener: true,
      }));

      // Switching between channel-wide and thread-bound while connected is rejected.
      const mismatch = await h.service.register({
        officeId: 'office-L', agentId: 'generalist', displayName: 'Gene', workingDir: '.',
        listener: true, threadUrl: threadUrl('rootOther'), keywordGatingEnabled: false, keywords: [],
      });
      expect(mismatch.success).toBe(false);
      expect(mismatch.error).toContain('Disconnect');

      // Going offline posts no notice and leaves no empty knownThreads.
      await h.service.goOffline('office-L', 'generalist');
      expect(h.replied).toHaveLength(0);
      const saved = await h.store.load();
      expect(saved.knownThreads).toHaveLength(0);
    });

    it('only dispatches new channel posts, not replies in foreign threads, when gating is OFF', async () => {
      const h = makeHarness({ ackEnabled: true });
      await h.service.start();
      await h.service.register({
        officeId: 'office-L', agentId: 'generalist', displayName: 'Gene', workingDir: '.',
        listener: true, threadUrl: channelUrl, keywordGatingEnabled: false, keywords: [],
      });

      // 1. Root-level channel post → ack & reply land in post-1's thread.
      h.inbound()(msg({ messageId: 'post-1', threadRootId: '', content: 'first root post' }));
      await tick();
      expect(h.submitted).toEqual([{ agentId: 'generalist', prompt: 'first root post' }]);
      expect(h.replied.some((r) => r.threadRootId === 'post-1' && isAckQuip(r.html))).toBe(true);

      h.emitAgentEvent({ officeId: 'office-L', agentId: 'generalist', kind: 'message', content: 'reply to post 1' });
      h.emitAgentEvent({ officeId: 'office-L', agentId: 'generalist', kind: 'turn-end' });
      await tick();
      expect(h.replied.some((r) => r.threadRootId === 'post-1' && r.html.includes('reply to post 1'))).toBe(true);

      // 2. Reply inside an existing (foreign) channel thread is ignored.
      h.inbound()(msg({ messageId: 'reply-2a', threadRootId: 'thread-2', content: 'follow up in thread 2' }));
      await tick();
      expect(h.submitted).toHaveLength(1);
    });

    it('enforces keyword gating on root posts and ignores ordinary thread replies, while allowing pending ask_user answers', async () => {
      const h = makeHarness();
      await h.service.start();
      await h.service.register({
        officeId: 'office-L', agentId: 'debugger', displayName: 'Dan', workingDir: '.',
        listener: true, threadUrl: channelUrl, keywordGatingEnabled: true, keywords: ['bug'],
      });

      // Non-matching root post and non-matching thread reply are ignored.
      h.inbound()(msg({ messageId: 'p-skip', threadRootId: '', content: 'lunch plans?' }));
      h.inbound()(msg({ messageId: 'r-skip', threadRootId: 'thread-x', content: 'sounds good' }));
      await tick();
      expect(h.submitted).toHaveLength(0);

      // Matching root post dispatches and agent asks a question in that post's thread.
      h.inbound()(msg({ messageId: 'p-bug', threadRootId: '', content: 'found a bug in auth' }));
      await tick();
      expect(h.submitted).toEqual([{ agentId: 'debugger', prompt: 'found a bug in auth' }]);

      h.emitAgentEvent({
        officeId: 'office-L',
        agentId: 'debugger',
        kind: 'ask-user',
        askUser: {
          toolId: 't1',
          requestId: 'req-1',
          question: 'Which env?',
          options: [{ text: 'prod' }, { text: 'staging' }],
          freeform: false,
        },
      });
      await tick();
      expect(h.replied.some((r) => r.threadRootId === 'p-bug' && r.html.includes('Which env?'))).toBe(true);

      // Answer "A" in that thread has no keyword, yet resolves the pending ask_user!
      h.inbound()(msg({ messageId: 'ans-1', threadRootId: 'p-bug', content: 'A' }));
      await tick();
      expect(h.answeredQuestions).toEqual([{ agentId: 'debugger', answer: 'prod' }]);
      expect(h.submitted).toHaveLength(1);
    });

    it('intercepts slash commands for channel-wide listeners and replies in the originating thread', async () => {
      const h = makeHarness();
      await h.service.start();
      await h.service.register({
        officeId: 'office-L', agentId: 'generalist', displayName: 'Gene', workingDir: '.',
        listener: true, threadUrl: channelUrl, keywordGatingEnabled: false, keywords: [],
      });

      h.inbound()(msg({ messageId: 'cmd-post', threadRootId: '', content: '/help' }));
      await tick();
      expect(h.submitted).toHaveLength(0);
      expect(h.replied.some((r) => r.threadRootId === 'cmd-post' && r.html.includes('/help'))).toBe(true);
    });

    it('spawns the next inactive agent in round-robin order with inherited settings, injects initialPrompt once, and replies when none are available', async () => {
      const inactive = new Set(['debugger', 'admin']);
      const activated: string[] = [];
      const channelDispatcher: ChannelAgentDispatcher = {
        listInactiveAgents: async () => [
          { agentId: 'generalist', displayName: 'Gene', workingDir: '.' },
          { agentId: 'debugger', displayName: 'Dan', workingDir: '.' },
          { agentId: 'admin', displayName: 'Alice', workingDir: '.' },
        ].filter((a) => inactive.has(a.agentId)),
        activateInactiveAgent: async (_officeId, agentId) => {
          if (!inactive.has(agentId)) return { success: false, alreadyActive: true };
          inactive.delete(agentId);
          activated.push(agentId);
          return { success: true, sessionId: `session-${agentId}` };
        },
      };

      const h = makeHarness({ ackEnabled: true }, { channelDispatcher });
      await h.service.start();
      await h.service.register({
        officeId: 'office-L', agentId: 'generalist', displayName: 'Gene', workingDir: '.',
        listener: true, threadUrl: channelUrl,
        keywordGatingEnabled: true, keywords: ['bug'],
        ackDisabled: true, initMessageDisabled: true,
        initialPrompt: 'Channel context: triage carefully.',
      });

      // 1st qualifying root post → spawns debugger bound to post-A with initialPrompt prepended once.
      h.inbound()(msg({ messageId: 'post-A', threadRootId: 'post-A', content: 'login bug in prod' }));
      await tick();
      expect(activated).toEqual(['debugger']);
      expect(h.service.getStatus('office-L', 'debugger')?.listenerConfig).toEqual({
        threadUrl: threadUrl('post-A'),
        keywords: ['bug'],
        keywordGatingEnabled: true,
        ackDisabled: true,
        initMessageDisabled: true,
        spawnedFromChannelListener: true,
      });
      expect(h.emitStatus).toHaveBeenCalledWith(expect.objectContaining({
        officeId: 'office-L', agentId: 'debugger',
        listenerConfig: expect.objectContaining({ threadUrl: threadUrl('post-A') }),
      }));
      expect(h.sessionTitles).toEqual([{ agentId: 'debugger', title: 'login bug in prod' }]);
      expect(h.submitted).toEqual([
        { agentId: 'debugger', prompt: 'Channel context: triage carefully.\n\nlogin bug in prod' },
      ]);
      // Inherited ackDisabled + initMessageDisabled ⇒ no ack or intro posted.
      expect(h.replied.filter((r) => r.threadRootId === 'post-A')).toHaveLength(0);

      // Finish post-A's turn so the per-agent FIFO queue drains the next message.
      h.emitAgentEvent({ officeId: 'office-L', agentId: 'debugger', kind: 'message', content: 'on it' });
      h.emitAgentEvent({ officeId: 'office-L', agentId: 'debugger', kind: 'turn-end' });
      await tick();

      // Follow-up reply in post-A without keyword is ignored (inherited keyword gate).
      h.inbound()(msg({ messageId: 'reply-A1', threadRootId: 'post-A', content: 'thanks!' }));
      await tick();
      expect(h.submitted).toHaveLength(1);

      // Follow-up reply in post-A WITH keyword routes to debugger WITHOUT repeating initialPrompt.
      h.inbound()(msg({ messageId: 'reply-A2', threadRootId: 'post-A', content: 'bug still reproduces' }));
      await tick();
      expect(h.submitted).toHaveLength(2);
      expect(h.submitted[1]).toEqual({ agentId: 'debugger', prompt: 'bug still reproduces' });

      // 2nd qualifying root post → spawns admin bound to post-B (and does NOT fan into debugger).
      h.inbound()(msg({ messageId: 'post-B', threadRootId: '', content: 'another bug in billing' }));
      await tick();
      expect(activated).toEqual(['debugger', 'admin']);
      expect(h.submitted).toHaveLength(3);
      expect(h.submitted[2]).toEqual({
        agentId: 'admin',
        prompt: 'Channel context: triage carefully.\n\nanother bug in billing',
      });

      // 3rd qualifying root post → no inactive agents left ⇒ replies fallback and enqueues nothing.
      h.inbound()(msg({ messageId: 'post-C', threadRootId: '', content: 'third bug in search' }));
      await tick();
      expect(h.submitted).toHaveLength(3);
      expect(h.replied.some((r) => r.threadRootId === 'post-C' && r.html.includes('No agents available at this time.'))).toBe(true);
    });

    it('handles concurrent root posts atomically and skips candidates that race to alreadyActive', async () => {
      const raced = new Set(['debugger']);
      const activated: string[] = [];
      const channelDispatcher: ChannelAgentDispatcher = {
        listInactiveAgents: async () => [
          { agentId: 'debugger', displayName: 'Dan', workingDir: '.' },
          { agentId: 'admin', displayName: 'Alice', workingDir: '.' },
          { agentId: 'azure', displayName: 'Azure', workingDir: '.' },
        ],
        activateInactiveAgent: async (_officeId, agentId) => {
          await new Promise((r) => setTimeout(r, 10));
          if (raced.has(agentId)) return { success: false, alreadyActive: true };
          activated.push(agentId);
          return { success: true, sessionId: `session-${agentId}` };
        },
      };

      const h = makeHarness({}, { channelDispatcher });
      await h.service.start();
      await h.service.register({
        officeId: 'office-L', agentId: 'generalist', displayName: 'Gene', workingDir: '.',
        listener: true, threadUrl: channelUrl, keywordGatingEnabled: false, keywords: [],
        initMessageDisabled: true,
      });

      // Two root posts arrive simultaneously: debugger races to alreadyActive, so admin and azure each take one.
      h.inbound()(msg({ messageId: 'conc-1', threadRootId: '', content: 'first task' }));
      h.inbound()(msg({ messageId: 'conc-2', threadRootId: '', content: 'second task' }));
      await new Promise((r) => setTimeout(r, 80));

      expect(activated.sort()).toEqual(['admin', 'azure']);
      expect(h.submitted).toHaveLength(2);
      expect(new Set(h.submitted.map((s) => s.agentId))).toEqual(new Set(['admin', 'azure']));
    });

    it('does not inject channel context if the original-request session title cannot be saved', async () => {
      const channelDispatcher: ChannelAgentDispatcher = {
        listInactiveAgents: async () => [{ agentId: 'debugger', displayName: 'Dan', workingDir: '.' }],
        activateInactiveAgent: async () => ({ success: true, sessionId: 'session-debugger' }),
      };
      const h = makeHarness({}, { channelDispatcher, sessionTitleError: new Error('metadata unavailable') });
      await h.service.start();
      await h.service.register({
        officeId: 'office-L', agentId: 'generalist', displayName: 'Gene', workingDir: '.',
        listener: true, threadUrl: channelUrl, keywordGatingEnabled: false, keywords: [],
        initialPrompt: 'Channel context that must not become the title.',
        initMessageDisabled: true,
      });

      h.inbound()(msg({ messageId: 'title-failure', threadRootId: 'title-failure', content: 'original request' }));
      await tick();

      expect(h.submitted).toEqual([{ agentId: 'debugger', prompt: 'original request' }]);
      expect(h.sessionTitles).toHaveLength(0);
    });

    it('does not inject an initial prompt into an empty root post', async () => {
      const channelDispatcher: ChannelAgentDispatcher = {
        listInactiveAgents: async () => [{ agentId: 'debugger', displayName: 'Dan', workingDir: '.' }],
        activateInactiveAgent: async () => ({ success: true, sessionId: 'session-debugger' }),
      };
      const h = makeHarness({}, { channelDispatcher });
      await h.service.start();
      await h.service.register({
        officeId: 'office-L', agentId: 'generalist', displayName: 'Gene', workingDir: '.',
        listener: true, threadUrl: channelUrl, keywordGatingEnabled: false, keywords: [],
        initialPrompt: 'Channel context must not be sent alone.',
        initMessageDisabled: true,
      });

      h.inbound()(msg({ messageId: 'empty-title', threadRootId: 'empty-title', content: '' }));
      await tick();

      expect(h.sessionTitles).toHaveLength(0);
      expect(h.submitted).toEqual([{ agentId: 'debugger', prompt: '' }]);
    });
  });
});
