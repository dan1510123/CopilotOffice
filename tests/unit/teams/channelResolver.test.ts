import { describe, expect, it } from 'vitest';
import { classifyThread, resolveChannel, activeChannelSet, matchingKeywordBindings } from '../../../electron/teams/channelResolver';
import type { OnlineAgentBinding, KnownThread } from '../../../electron/teams/types';

function binding(overrides: Partial<OnlineAgentBinding>): OnlineAgentBinding {
  return {
    agentId: 'generalist',
    officeId: 'office-0',
    sessionId: 's1',
    handle: 'gene',
    displayName: 'Gene',
    workingDir: '.',
    sessionTitle: '',
    teamId: 'team',
    channelId: 'chanA',
    tenantId: 'tenant',
    threadRootId: 'root1',
    online: true,
    lastConnected: Date.now(),
    ...overrides,
  };
}

describe('resolveChannel', () => {
  it('prefers the office override over the default', () => {
    expect(resolveChannel({ teamsChannelUrl: 'override' }, { defaultChannelUrl: 'default' })).toBe('override');
  });
  it('falls back to the default when no override', () => {
    expect(resolveChannel({}, { defaultChannelUrl: 'default' })).toBe('default');
    expect(resolveChannel({ teamsChannelUrl: '  ' }, { defaultChannelUrl: 'default' })).toBe('default');
  });
  it('returns empty when neither is set', () => {
    expect(resolveChannel({}, { defaultChannelUrl: '' })).toBe('');
  });
});

describe('activeChannelSet', () => {
  it('collects distinct channels of online bindings only', () => {
    const set = activeChannelSet([
      binding({ channelId: 'chanA', online: true }),
      binding({ channelId: 'chanB', online: true }),
      binding({ channelId: 'chanC', online: false }),
    ]);
    expect([...set].sort()).toEqual(['chanA', 'chanB']);
  });
});

describe('classifyThread', () => {
  const bindings = [binding({ channelId: 'chanA', threadRootId: 'root1' })];
  const known: KnownThread[] = [
    { threadRootId: 'root1', noticePosted: false },
    { threadRootId: 'oldRoot', noticePosted: false },
  ];

  it('bound when an online binding owns (channel, root)', () => {
    expect(classifyThread('chanA', 'root1', bindings, known)).toBe('bound');
  });

  it('orphaned when the app created the thread but has no online binding', () => {
    expect(classifyThread('chanA', 'oldRoot', bindings, known)).toBe('orphaned');
  });

  it('foreign for a thread the app never created', () => {
    expect(classifyThread('chanA', 'strangerRoot', bindings, known)).toBe('foreign');
  });
});

describe('matchingKeywordBindings (spec 023)', () => {
  it('returns only online, gated, same-channel bindings whose keywords token-match', () => {
    const dan = binding({ agentId: 'debugger', channelId: 'chanA', keywordGatingEnabled: true, keywords: ['bug'] });
    const gene = binding({ agentId: 'generalist', channelId: 'chanA', keywordGatingEnabled: true, keywords: ['plan'] });
    const offline = binding({ agentId: 'x', channelId: 'chanA', online: false, keywordGatingEnabled: true, keywords: ['bug'] });
    const ungated = binding({ agentId: 'y', channelId: 'chanA', keywordGatingEnabled: false, keywords: ['bug'] });
    const otherChan = binding({ agentId: 'z', channelId: 'chanB', keywordGatingEnabled: true, keywords: ['bug'] });
    const matches = matchingKeywordBindings('chanA', 'there is a bug here', [dan, gene, offline, ungated, otherChan]);
    expect(matches.map((b) => b.agentId)).toEqual(['debugger']);
  });

  it('returns [] when nothing matches', () => {
    const dan = binding({ keywordGatingEnabled: true, keywords: ['bug'] });
    expect(matchingKeywordBindings('chanA', 'hello world', [dan])).toEqual([]);
  });

  it('does not match a sub-word occurrence', () => {
    const dan = binding({ keywordGatingEnabled: true, keywords: ['deploy'] });
    expect(matchingKeywordBindings('chanA', 'redeployment', [dan])).toEqual([]);
  });

  it('excludes dedicated-thread bindings spawned by a channel listener from future root-post fan-out', () => {
    const manual = binding({ agentId: 'debugger', keywordGatingEnabled: true, keywords: ['bug'] });
    const spawned = binding({
      agentId: 'admin',
      threadRootId: 'root-spawned',
      keywordGatingEnabled: true,
      keywords: ['bug'],
      spawnedFromChannelListener: true,
    });
    const matches = matchingKeywordBindings('chanA', 'another bug arrived', [manual, spawned]);
    expect(matches.map((b) => b.agentId)).toEqual(['debugger']);
  });
});
