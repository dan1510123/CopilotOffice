import { describe, expect, it } from 'vitest';
import { listenerRegistration } from '../../../src/office/teamsListenerConfig';
import { deserializeOffices, serializeOffices } from '../../../src/office/officePersistence';

describe('listener registration settings', () => {
  const teamsAgents = {
    agent: {
      threadUrl: 'thread',
      keywords: ['bug'],
      keywordGatingEnabled: true,
      ackDisabled: true,
      initMessageDisabled: true,
      initialPrompt: 'Always include repro steps.',
    },
  };

  it('passes the configured thread and behavior only for listener offices', () => {
    expect(listenerRegistration({ teamsListener: true, teamsAgents }, 'agent')).toEqual({
      listener: true,
      threadUrl: 'thread',
      keywords: ['bug'],
      keywordGatingEnabled: true,
      ackDisabled: true,
      initMessageDisabled: true,
      initialPrompt: 'Always include repro steps.',
    });
    expect(listenerRegistration({ teamsListener: false, teamsAgents }, 'agent')).toEqual({});
  });

  it('persists and trims initialPrompt through officePersistence round-trip', () => {
    const json = serializeOffices({
      currentOfficeId: 'office-0',
      offices: [{
        id: 'office-0',
        name: 'Listener',
        workingDirectory: '.',
        createdAt: 1,
        layout: 'default',
        seatedAgents: [],
        teamsListener: true,
        teamsAgents: {
          generalist: {
            threadUrl: 'https://teams.microsoft.com/l/channel/19%3Aabc%40thread.tacv2/General?groupId=g&tenantId=t',
            keywords: ['bug'],
            keywordGatingEnabled: true,
            ackDisabled: false,
            initMessageDisabled: true,
            initialPrompt: '  Triage context  ',
          },
        },
      }],
    });
    const loaded = deserializeOffices(json);
    expect(loaded.offices[0]?.teamsAgents?.generalist?.initialPrompt).toBe('Triage context');
  });

  it('marks an unconfigured listener agent so registration rejects its missing thread', () => {
    expect(listenerRegistration({ teamsListener: true }, 'missing')).toMatchObject({
      listener: true, threadUrl: undefined,
    });
  });
});
