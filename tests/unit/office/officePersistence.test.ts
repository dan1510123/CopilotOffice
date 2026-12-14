import { describe, expect, it } from 'vitest';
import {
  createNoopPersistencePort,
  deserializeOffices,
  serializeOffices,
} from '../../../src/office/officePersistence';
import type { OfficeConfig } from '../../../src/office/officeManager';
import { generateRandomOfficeAgents } from '../../../src/config/agents';

const baseOffice: OfficeConfig = {
  id: 'office-0',
  name: 'Main Office',
  workingDirectory: '.',
  createdAt: 100,
  layout: 'default',
  seatedAgents: [{ deskId: 'desk-a', agentId: 'generalist' }],
};

describe('office/officePersistence.serializeOffices', () => {
  it('produces pretty-printed JSON with currentOfficeId + offices', () => {
    const json = serializeOffices({ currentOfficeId: 'office-0', offices: [baseOffice] });
    const parsed = JSON.parse(json);
    expect(parsed.currentOfficeId).toBe('office-0');
    expect(parsed.offices).toHaveLength(1);
    expect(parsed.offices[0].name).toBe('Main Office');
    // Pretty-printed for human diffability
    expect(json).toContain('\n');
  });
});

describe('office/officePersistence.deserializeOffices', () => {
  it('returns an empty state for null / empty input', () => {
    expect(deserializeOffices(null)).toEqual({ currentOfficeId: null, offices: [] });
    expect(deserializeOffices('')).toEqual({ currentOfficeId: null, offices: [] });
  });

  it('returns an empty state for malformed JSON instead of throwing', () => {
    expect(deserializeOffices('{not json')).toEqual({ currentOfficeId: null, offices: [] });
    expect(deserializeOffices('null')).toEqual({ currentOfficeId: null, offices: [] });
    expect(deserializeOffices('42')).toEqual({ currentOfficeId: null, offices: [] });
  });

  it('round-trips a current payload without loss', () => {
    const json = serializeOffices({ currentOfficeId: 'office-0', offices: [baseOffice] });
    const restored = deserializeOffices(json);
    expect(restored.currentOfficeId).toBe('office-0');
    expect(restored.offices).toHaveLength(1);
    expect(restored.offices[0]).toMatchObject(baseOffice);
  });

  it('reindexes ids from array position (legacy UUID ids dropped)', () => {
    const legacy = JSON.stringify({
      currentOfficeId: 'uuid-xyz',
      offices: [
        { id: 'uuid-xyz', name: 'Legacy A', workingDirectory: '.', createdAt: 1 },
        { id: 'uuid-abc', name: 'Legacy B', workingDirectory: '.', createdAt: 2 },
      ],
    });
    const restored = deserializeOffices(legacy);
    expect(restored.offices.map((o) => o.id)).toEqual(['office-0', 'office-1']);
    // currentOfficeId did not match any reindexed id → falls back to first office
    expect(restored.currentOfficeId).toBe('office-0');
  });

  it('preserves stored office-N ids with a gap (post-deletion) instead of reindexing', () => {
    // After deleting office-3, the durable config keeps stable ids 0,1,2,4.
    // Reindexing to 0,1,2,3 would remap office-4 onto office-3's session-history
    // file and orphan its real history — the bug this guards against.
    const afterDelete = JSON.stringify({
      currentOfficeId: 'office-4',
      offices: [
        { id: 'office-0', name: 'Main', workingDirectory: '.', createdAt: 1, layout: 'default', seatedAgents: [] },
        { id: 'office-1', name: 'GMM', workingDirectory: '.', createdAt: 2, layout: 'default', seatedAgents: [] },
        { id: 'office-2', name: 'AIQB', workingDirectory: '.', createdAt: 3, layout: 'default', seatedAgents: [] },
        { id: 'office-4', name: 'Teams', workingDirectory: '.', createdAt: 4, layout: 'default', seatedAgents: [] },
      ],
    });
    const restored = deserializeOffices(afterDelete);
    expect(restored.offices.map((o) => o.id)).toEqual(['office-0', 'office-1', 'office-2', 'office-4']);
    expect(restored.offices.map((o) => o.name)).toEqual(['Main', 'GMM', 'AIQB', 'Teams']);
    expect(restored.currentOfficeId).toBe('office-4');
  });

  it('reindexes when a stored id is not in the office-N scheme', () => {
    // Mixed/legacy ids → positional migration still applies.
    const mixed = JSON.stringify({
      currentOfficeId: 'office-0',
      offices: [
        { id: 'office-0', name: 'A', workingDirectory: '.', createdAt: 1 },
        { id: 'weird-id', name: 'B', workingDirectory: '.', createdAt: 2 },
      ],
    });
    const restored = deserializeOffices(mixed);
    expect(restored.offices.map((o) => o.id)).toEqual(['office-0', 'office-1']);
  });

  it('reindexes when stored office-N ids contain a duplicate', () => {
    const dup = JSON.stringify({
      currentOfficeId: 'office-1',
      offices: [
        { id: 'office-1', name: 'A', workingDirectory: '.', createdAt: 1 },
        { id: 'office-1', name: 'B', workingDirectory: '.', createdAt: 2 },
      ],
    });
    const restored = deserializeOffices(dup);
    expect(restored.offices.map((o) => o.id)).toEqual(['office-0', 'office-1']);
  });

  it('backfills missing layout and seatedAgents on legacy payloads', () => {
    const legacy = JSON.stringify({
      currentOfficeId: null,
      offices: [{ id: 'x', name: 'L', workingDirectory: '.', createdAt: 1 }],
    });
    const restored = deserializeOffices(legacy);
    expect(restored.offices[0].layout).toBe('default');
    expect(restored.offices[0].seatedAgents).toEqual([]);
  });

  it('drops the legacy `index` field and other unknown keys', () => {
    const legacy = JSON.stringify({
      currentOfficeId: 'office-0',
      offices: [
        { id: 'x', index: 7, name: 'L', workingDirectory: '.', createdAt: 1, layout: 'default', seatedAgents: [] },
      ],
    });
    const restored = deserializeOffices(legacy);
    expect((restored.offices[0] as Record<string, unknown>).index).toBeUndefined();
  });

  it('preserves customAgents / customReserveAgents verbatim', () => {
    const custom = JSON.stringify({
      currentOfficeId: 'office-0',
      offices: [
        {
          id: 'office-0',
          name: 'X',
          workingDirectory: '.',
          createdAt: 1,
          layout: 'default',
          seatedAgents: [],
          customAgents: [{ id: 'custom-a' }],
          customReserveAgents: { foo: { id: 'foo' } },
        },
      ],
    });
    const restored = deserializeOffices(custom);
    expect((restored.offices[0] as Record<string, unknown>).customAgents).toEqual([{ id: 'custom-a' }]);
    expect((restored.offices[0] as Record<string, unknown>).customReserveAgents).toEqual({
      foo: { id: 'foo' },
    });
  });

  it('repairs legacy agent id collisions to the office\'s own index', () => {
    // office-3 (DRI) was persisted carrying office-6's baked-in ids.
    const collided = JSON.stringify({
      currentOfficeId: 'office-3',
      offices: [
        {
          id: 'office-3',
          name: 'DRI',
          workingDirectory: '.',
          createdAt: 1,
          layout: 'default',
          seatedAgents: [{ deskId: 'unassigned-above-4', agentId: 'office-6-reserve-2' }],
          customAgents: [{ id: 'office-6-agent-0' }, { id: 'office-6-agent-1' }],
          customReserveAgents: {
            'desk-a': { id: 'office-6-reserve-0' },
            'desk-b': { id: 'office-6-reserve-4' },
          },
          flaggedAgents: ['office-6-agent-0', 'generalist'],
        },
      ],
    });
    const restored = deserializeOffices(collided);
    const office = restored.offices[0] as Record<string, unknown>;
    expect(office.customAgents).toEqual([{ id: 'office-3-agent-0' }, { id: 'office-3-agent-1' }]);
    // toMatchObject: unrelated reserve seats may be backfilled by newer layouts.
    expect(office.customReserveAgents).toMatchObject({
      'desk-a': { id: 'office-3-reserve-0' },
      'desk-b': { id: 'office-3-reserve-4' },
    });
    expect(restored.offices[0].seatedAgents).toEqual([
      { deskId: 'unassigned-above-4', agentId: 'office-3-reserve-2' },
    ]);
    // Flagged agent ids follow the same office-N remap; non-matching ids are left as-is.
    expect(office.flaggedAgents).toEqual(['office-3-agent-0', 'generalist']);
  });

  it('leaves already-correct agent ids untouched (idempotent)', () => {
    const correct = JSON.stringify({
      currentOfficeId: 'office-2',
      offices: [
        {
          id: 'office-2',
          name: 'OK',
          workingDirectory: '.',
          createdAt: 1,
          layout: 'default',
          seatedAgents: [{ deskId: 'd', agentId: 'office-2-reserve-1' }],
          customAgents: [{ id: 'office-2-agent-0' }],
          customReserveAgents: { d: { id: 'office-2-reserve-1' } },
        },
      ],
    });
    const restored = deserializeOffices(correct);
    const office = restored.offices[0] as Record<string, unknown>;
    expect(office.customAgents).toEqual([{ id: 'office-2-agent-0' }]);
    expect(office.customReserveAgents).toMatchObject({ d: { id: 'office-2-reserve-1' } });
    expect(restored.offices[0].seatedAgents).toEqual([{ deskId: 'd', agentId: 'office-2-reserve-1' }]);
  });

  it('does not remap ids that do not match the office-N-kind-K pattern', () => {
    const custom = JSON.stringify({
      currentOfficeId: 'office-1',
      offices: [
        {
          id: 'office-1',
          name: 'Named',
          workingDirectory: '.',
          createdAt: 1,
          layout: 'default',
          seatedAgents: [{ deskId: 'd', agentId: 'generalist' }],
          customAgents: [{ id: 'custom-a' }],
          customReserveAgents: { d: { id: 'validator' } },
        },
      ],
    });
    const restored = deserializeOffices(custom);
    const office = restored.offices[0] as Record<string, unknown>;
    expect(office.customAgents).toEqual([{ id: 'custom-a' }]);
    expect(office.customReserveAgents).toMatchObject({ d: { id: 'validator' } });
    expect(restored.offices[0].seatedAgents).toEqual([{ deskId: 'd', agentId: 'generalist' }]);
  });

  it('coerces invalid layout strings to "default"', () => {
    const bad = JSON.stringify({
      currentOfficeId: 'office-0',
      offices: [{ id: 'x', name: 'L', workingDirectory: '.', createdAt: 1, layout: 'not-a-layout' }],
    });
    expect(deserializeOffices(bad).offices[0].layout).toBe('default');
  });

  it('honors a valid fleet-vteam layout', () => {
    const fleet = JSON.stringify({
      currentOfficeId: 'office-0',
      offices: [{ id: 'x', name: 'F', workingDirectory: '.', createdAt: 1, layout: 'fleet-vteam' }],
    });
    expect(deserializeOffices(fleet).offices[0].layout).toBe('fleet-vteam');
  });

  it('filters malformed seatedAgents entries', () => {
    const mixed = JSON.stringify({
      currentOfficeId: 'office-0',
      offices: [
        {
          id: 'x',
          name: 'L',
          workingDirectory: '.',
          createdAt: 1,
          seatedAgents: [
            { deskId: 'd1', agentId: 'gene' },
            { deskId: 'no-agent' },
            null,
            'string',
            { deskId: 'd2', agentId: 'dan' },
          ],
        },
      ],
    });
    const restored = deserializeOffices(mixed);
    expect(restored.offices[0].seatedAgents).toEqual([
      { deskId: 'd1', agentId: 'gene' },
      { deskId: 'd2', agentId: 'dan' },
    ]);
  });

  it('falls back to office-0 when currentOfficeId references a missing office', () => {
    const mismatch = JSON.stringify({
      currentOfficeId: 'office-999',
      offices: [{ id: 'whatever', name: 'L', workingDirectory: '.', createdAt: 1 }],
    });
    expect(deserializeOffices(mismatch).currentOfficeId).toBe('office-0');
  });
});

describe('office/officePersistence — listener office (spec 023)', () => {
  it('round-trips teamsListener + teamsAgents config', () => {
    const office: OfficeConfig = {
      ...baseOffice,
      teamsListener: true,
      teamsAgents: {
        debugger: { threadUrl: 'https://teams/thread', keywords: ['bug', 'debug'], keywordGatingEnabled: true, ackDisabled: true, initMessageDisabled: true },
      },
    };
    const restored = deserializeOffices(serializeOffices({ currentOfficeId: 'office-0', offices: [office] }));
    expect(restored.offices[0].teamsListener).toBe(true);
    expect(restored.offices[0].teamsAgents).toEqual({
      debugger: { threadUrl: 'https://teams/thread', keywords: ['bug', 'debug'], keywordGatingEnabled: true, ackDisabled: true, initMessageDisabled: true },
    });
  });

  it('sanitizes malformed teamsAgents entries and drops non-string/non-boolean noise', () => {
    const raw = JSON.stringify({
      currentOfficeId: 'office-0',
      offices: [
        {
          ...baseOffice,
          teamsListener: 'yes',
          teamsAgents: {
            good: { threadUrl: 'u', keywords: ['a', 1, 'b'], keywordGatingEnabled: true, ackDisabled: 'nope', initMessageDisabled: 'nope' },
            bad: 42,
            partial: { keywords: null },
          },
        },
      ],
    });
    const office = deserializeOffices(raw).offices[0];
    // teamsListener is true only for a strict boolean true (string 'yes' ⇒ false).
    expect(office.teamsListener).toBe(false);
    expect(office.teamsAgents!.good).toEqual({ threadUrl: 'u', keywords: ['a', 'b'], keywordGatingEnabled: true, ackDisabled: false, initMessageDisabled: false });
    expect(office.teamsAgents!.bad).toBeUndefined();
    expect(office.teamsAgents!.partial).toEqual({ threadUrl: '', keywords: [], keywordGatingEnabled: false, ackDisabled: false, initMessageDisabled: false });
  });

  it('omits teamsAgents entirely when there are no valid entries', () => {
    const office = deserializeOffices(serializeOffices({ currentOfficeId: 'office-0', offices: [baseOffice] })).offices[0];
    expect(office.teamsAgents).toBeUndefined();
  });
});

describe('office/officePersistence.createNoopPersistencePort', () => {
  it('returns a port whose methods resolve without side effects', async () => {
    const port = createNoopPersistencePort();
    await expect(port.loadDurable()).resolves.toBeNull();
    await expect(port.saveDurable('{}')).resolves.toBeUndefined();
    await expect(port.createOfficeSession('office-0')).resolves.toBeUndefined();
    await expect(port.deleteOfficeSession('office-0')).resolves.toBeUndefined();
  });
});


describe('office/officePersistence — reserve seat backfill', () => {
  // Desk ids that existed before the "below table" seats were added.
  const LEGACY_DESK_IDS = [
    'unassigned-left-4', 'unassigned-right-4', 'unassigned-above-4',
    'unassigned-left-13', 'unassigned-right-13', 'unassigned-above-13',
  ];
  const NEW_DESK_IDS = [
    'unassigned-below-left-4', 'unassigned-below-right-4',
    'unassigned-below-left-13', 'unassigned-below-right-13',
  ];

  /** Build a payload for an office persisted with only the legacy 6 seats. */
  function legacyPayload(officeId = 'office-3') {
    const gen = generateRandomOfficeAgents(officeId);
    const reserve: Record<string, unknown> = {};
    for (const id of LEGACY_DESK_IDS) reserve[id] = gen.reserveAgents[id];
    return {
      gen,
      reserve,
      json: JSON.stringify({
        currentOfficeId: officeId,
        offices: [{
          id: officeId,
          name: 'Legacy',
          workingDirectory: '.',
          createdAt: 1,
          layout: 'default',
          seatedAgents: [{ deskId: 'unassigned-left-4', agentId: gen.reserveAgents['unassigned-left-4'].id }],
          customAgents: gen.coreAgents,
          customReserveAgents: reserve,
        }],
      }),
    };
  }

  it('backfills reserve seats added after the office was created', () => {
    const { json } = legacyPayload();
    const reserve = deserializeOffices(json).offices[0].customReserveAgents!;
    expect(Object.keys(reserve)).toHaveLength(10);
    for (const deskId of NEW_DESK_IDS) {
      expect(reserve[deskId]).toBeDefined();
    }
  });

  it('never rewrites reserve agents that were already stored', () => {
    const { json, reserve: original } = legacyPayload();
    const reserve = deserializeOffices(json).offices[0].customReserveAgents!;
    for (const deskId of LEGACY_DESK_IDS) {
      expect(reserve[deskId]).toEqual(original[deskId]);
    }
  });

  it('keeps every agent id unique after backfill', () => {
    const { json } = legacyPayload();
    const office = deserializeOffices(json).offices[0];
    const ids = [
      ...(office.customAgents ?? []).map((a) => a.id),
      ...Object.values(office.customReserveAgents ?? {}).map((a) => a.id),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('preserves the seated-agent mapping across backfill', () => {
    const { json, reserve: original } = legacyPayload();
    const office = deserializeOffices(json).offices[0];
    expect(office.seatedAgents).toEqual([
      { deskId: 'unassigned-left-4', agentId: (original['unassigned-left-4'] as { id: string }).id },
    ]);
  });

  it('is idempotent — a second load adds nothing', () => {
    const { json } = legacyPayload();
    const once = deserializeOffices(json).offices[0];
    const twice = deserializeOffices(
      serializeOffices({ currentOfficeId: 'office-3', offices: [once] }),
    ).offices[0];
    expect(twice).toEqual(once);
  });

  it('leaves office-0 alone (it uses the built-in default reserve map)', () => {
    const json = JSON.stringify({
      currentOfficeId: 'office-0',
      offices: [{
        id: 'office-0', name: 'Main', workingDirectory: '.',
        createdAt: 1, layout: 'default', seatedAgents: [],
      }],
    });
    expect(deserializeOffices(json).offices[0].customReserveAgents).toBeUndefined();
  });
});
