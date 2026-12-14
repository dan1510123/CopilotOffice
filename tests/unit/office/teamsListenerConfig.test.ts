import { describe, expect, it } from 'vitest';
import { listenerRegistration } from '../../../src/office/teamsListenerConfig';

describe('listener registration settings', () => {
  const teamsAgents = {
    agent: { threadUrl: 'thread', keywords: ['bug'], keywordGatingEnabled: true, ackDisabled: true },
  };

  it('passes the configured thread and behavior only for listener offices', () => {
    expect(listenerRegistration({ teamsListener: true, teamsAgents }, 'agent')).toEqual({
      listener: true, threadUrl: 'thread', keywords: ['bug'], keywordGatingEnabled: true, ackDisabled: true,
    });
    expect(listenerRegistration({ teamsListener: false, teamsAgents }, 'agent')).toEqual({});
  });

  it('marks an unconfigured listener agent so registration rejects its missing thread', () => {
    expect(listenerRegistration({ teamsListener: true }, 'missing')).toMatchObject({
      listener: true, threadUrl: undefined,
    });
  });
});
