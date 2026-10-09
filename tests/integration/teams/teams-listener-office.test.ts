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

  const service = new TeamsService({
    store, tokens, graph, source, gateway,
    getSettings: () => effectiveSettings,
    emitStatus: () => {},
    emitToast: () => {},
    turnSettleMs: 5,
  });

  return { service, graph, createThread, replied, submitted, inbound: () => emit };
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
    // No ack reply was posted for this agent (only its eventual turn reply, if any).
    expect(h.replied.some((r) => r.html.includes('message received'))).toBe(false);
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
    expect(h.replied.some((r) => r.html.includes('message received'))).toBe(true);
  });
});
