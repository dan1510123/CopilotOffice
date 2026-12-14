import { describe, expect, it } from 'vitest';
import { listenerRegistration, mergeListenerEdits, syncedSpawnedListenerConfig } from '../../../src/office/teamsListenerConfig';
import type { OfficeConfig, TeamsAgentConfig } from '../../../src/office/officeManager';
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

  describe('spawned listener configuration synchronization', () => {
      const config: TeamsAgentConfig = {
        threadUrl: 'https://teams.microsoft.com/l/message/19%3Aabc%40thread.tacv2/root?groupId=g&tenantId=t',
        keywords: ['help'],
        keywordGatingEnabled: true,
        ackDisabled: true,
        initMessageDisabled: true,
        spawnedFromChannelListener: true,
      };
      const office: OfficeConfig = {
        id: 'office-3', name: 'Listener', workingDirectory: '.', createdAt: 1,
        layout: 'default', seatedAgents: [], teamsListener: true,
        teamsAgents: {
          dispatcher: { ...config, threadUrl: 'channel-link', spawnedFromChannelListener: undefined },
        },
      };
      const status = {
        officeId: office.id, agentId: 'worker', online: true, listenerConfig: config,
      };

      it('does not undo user edits or resets when the same live assignment is reported again', () => {
        const teamsAgents = syncedSpawnedListenerConfig(office, status)!;
        const synchronized = { ...office, teamsListenerAssignments: { worker: config.threadUrl } };
        const changed = { ...teamsAgents, worker: { ...config, keywords: ['new-keyword'] } };
        const loaded = deserializeOffices(serializeOffices({
          currentOfficeId: office.id, offices: [{ ...synchronized, teamsAgents: changed }],
        })).offices[0];
        expect(syncedSpawnedListenerConfig(loaded, status)).toBeNull();
        expect(syncedSpawnedListenerConfig(synchronized, status)).toBeNull();
      });

      it('preserves assignments that arrived while an overlay was open and applies explicit resets', () => {
        const latest = { ...office.teamsAgents, worker: config };
        const merged = mergeListenerEdits(latest, {}, new Set(['dispatcher']));
        expect(merged.worker).toEqual(config);
        expect(merged.dispatcher).toBeUndefined();
        expect(mergeListenerEdits(latest, {}, new Set(['worker'])).worker).toBeUndefined();
        expect(() => mergeListenerEdits(latest, {}, new Set(['worker']), {})).toThrow('assignments changed');
        expect(mergeListenerEdits(latest, {
          worker: { ...config, threadUrl: 'manually-changed-thread' },
        }, new Set(['worker'])).worker.spawnedFromChannelListener).toBeUndefined();
      });

      it('merges assigned thread settings without changing the channel listener configuration', () => {
        const teamsAgents = syncedSpawnedListenerConfig(office, status)!;
        expect(teamsAgents.worker).toEqual(config);
        expect(teamsAgents.dispatcher).toBe(office.teamsAgents!.dispatcher);
        expect(office.teamsAgents!.worker).toBeUndefined();
        expect(teamsAgents.worker.keywords).not.toBe(config.keywords);
        expect(syncedSpawnedListenerConfig({
          ...office, teamsAgents, teamsListenerAssignments: { worker: config.threadUrl },
        }, status)).toBeNull();
      });

      it('does not recreate settings for disconnected bindings or unrelated offices', () => {
        expect(syncedSpawnedListenerConfig(office, { ...status, online: false })).toBeNull();
        expect(syncedSpawnedListenerConfig(office, { ...status, officeId: 'office-4' })).toBeNull();
        expect(syncedSpawnedListenerConfig({ ...office, teamsListener: false }, status)).toBeNull();
        expect(syncedSpawnedListenerConfig(office, { ...status, listenerConfig: undefined })).toBeNull();
      });

      it('persists and forwards spawned provenance so reconnect cannot restore channel fan-out', () => {
        const teamsAgents = syncedSpawnedListenerConfig(office, status)!;
        const loaded = deserializeOffices(serializeOffices({
          currentOfficeId: office.id, offices: [{ ...office, teamsAgents }],
        })).offices[0];
        expect(loaded.teamsAgents!.worker).toEqual(config);
        expect(listenerRegistration(loaded, 'worker')).toMatchObject({
          threadUrl: config.threadUrl, spawnedFromChannelListener: true,
        });
      });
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
