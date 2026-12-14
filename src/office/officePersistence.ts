// Pure serialization + persistence boundary for office state (S2-A).
//
// `OfficeManager` is the runtime data layer; this module owns the on-disk /
// localStorage schema and the IO port abstraction so the manager has no
// hardcoded `window.copilotBridge` access. Two layers:
//
//   1. Pure functions: `serializeOffices` / `deserializeOffices` produce and
//      consume the JSON schema. Side-effect free and unit-testable in isolation.
//   2. `OfficePersistencePort`: tiny interface the manager calls to read/write
//      the JSON. Default implementation is `createBridgePersistencePort()` which
//      adapts the existing `window.copilotBridge` surface; tests pass an
//      in-memory implementation.
//
// Backward compatibility: the on-disk schema is unchanged. `deserializeOffices`
// still backfills missing `layout`, missing `seatedAgents`, and drops the legacy
// `index` field. Modern payloads (all offices have unique `office-N` ids) keep
// their stored ids; only legacy payloads (UUID / missing ids) are reindexed to
// `office-N` from array position. Preserving ids is required because per-office
// session-history files are keyed by id — positionally reindexing survivors
// after a deletion would remap later offices onto the wrong session file.

import type { AgentConfig } from '../config/agents';
import { generateRandomOfficeAgents } from '../config/agents';
import type { OfficeConfig, OfficeLayout, PersistedAgentReview, SeatedAgent, TeamsAgentConfig } from './officeManager';

/**
 * Normalize a working-directory string captured from user input.
 *
 * Windows Explorer's "Copy as path" wraps the path in literal double quotes
 * (e.g. `"C:\\path\\to\\dir"`); pasted verbatim into the office path field, the
 * quotes survive `String.trim()` and get persisted into `workingDirectory`.
 * Downstream consumers hand this to `path.resolve`, which treats the quoted
 * string as a relative segment → an invalid path with embedded quotes. Strip a
 * single wrapping pair of double- or single-quotes (and surrounding whitespace)
 * at every point where a working dir is captured or loaded, so quotes never
 * enter the persisted state in the first place.
 */
export function normalizeWorkingDir(p: string): string {
  let s = p.trim();
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      s = s.slice(1, -1).trim();
    }
  }
  return s;
}

/** On-disk / localStorage shape. */
export interface StoredOfficeState {
  currentOfficeId: string | null;
  offices: OfficeConfig[];
}

/** Result of normalizing a parsed payload. `null` parsed input → empty state. */
export interface NormalizedOfficeState {
  currentOfficeId: string | null;
  offices: OfficeConfig[];
}

/**
 * Serialize live office configs to the on-disk JSON shape. The manager passes
 * the runtime state; this function makes no decisions about which fields to
 * persist beyond mirroring `OfficeConfig`.
 */
export function serializeOffices(state: StoredOfficeState): string {
  return JSON.stringify(
    {
      currentOfficeId: state.currentOfficeId,
      offices: state.offices,
    },
    null,
    2
  );
}

/**
 * Legacy data repair: some offices were persisted carrying another office's
 * baked-in agent ids (e.g. office-3 storing `office-6-reserve-*`). Because agent
 * ids double as the office-scoped identity used by bring-online / Teams / status
 * lookups, a duplicated id across two offices makes those flows ambiguous and
 * causes `invalid-target` failures. Rewrite any embedded id of the form
 * `office-<N>-(agent|reserve)-<K>` whose `<N>` differs from THIS office's numeric
 * index to `office-<thisIndex>-<kind>-<K>` (kind + suffix preserved). Idempotent:
 * ids that already match this office, or ids that don't fit the pattern, are left
 * untouched. Only runs for offices whose own id is the modern `office-N` scheme.
 */
const OFFICE_AGENT_ID_RE = /^office-(\d+)-(agent|reserve)-(\d+)$/;

function normalizeAgentIdsForOffice(office: OfficeConfig): void {
  const idMatch = /^office-(\d+)$/.exec(office.id);
  if (!idMatch) return; // only modern office-N ids own a canonical index
  const officeIndex = idMatch[1];

  const remapId = (agentId: string): string => {
    const m = OFFICE_AGENT_ID_RE.exec(agentId);
    if (!m) return agentId;
    const [, embeddedIndex, kind, suffix] = m;
    if (embeddedIndex === officeIndex) return agentId;
    return `office-${officeIndex}-${kind}-${suffix}`;
  };

  if (Array.isArray(office.customAgents)) {
    for (const a of office.customAgents) {
      if (a && typeof a.id === 'string') a.id = remapId(a.id);
    }
  }
  if (office.customReserveAgents && typeof office.customReserveAgents === 'object') {
    for (const key of Object.keys(office.customReserveAgents)) {
      const a = office.customReserveAgents[key];
      if (a && typeof a.id === 'string') a.id = remapId(a.id);
    }
  }
  if (Array.isArray(office.seatedAgents)) {
    for (const s of office.seatedAgents) {
      if (s && typeof s.agentId === 'string') s.agentId = remapId(s.agentId);
    }
  }
  if (Array.isArray(office.flaggedAgents)) {
    office.flaggedAgents = Array.from(new Set(office.flaggedAgents.map(remapId)));
  }
}

/**
 * Roster backfill: new reserve seats (and the agents that fill them) can be
 * added to the office layout in a later release, but offices persisted before
 * that release only carry the reserve agents that existed when they were
 * created. A stool whose desk id has no `customReserveAgents` entry still
 * renders, but is inert — `OfficeScene.setupEmptySeatInteractivity` only makes
 * a seat clickable when a reserve config exists for its desk id.
 *
 * Regenerate this office's roster from the same deterministic seed and copy in
 * only the desk ids that are missing. New desk ids are appended to the end of
 * the generation order, so every previously generated entry keeps its exact
 * name / sprite / id and stored agents are never rewritten. Idempotent.
 */
function backfillReserveAgents(office: OfficeConfig): void {
  // Office-0 and rosterless offices fall back to the built-in default reserve
  // map, which always carries every seat — nothing to backfill.
  if (office.id === 'office-0' || !office.customAgents?.length) return;

  let generated: Record<string, AgentConfig>;
  try {
    generated = generateRandomOfficeAgents(office.id).reserveAgents;
  } catch {
    return; // never let a backfill failure block loading the office
  }

  const existing = office.customReserveAgents ?? {};
  const takenIds = new Set<string>();
  for (const a of office.customAgents ?? []) {
    if (a && typeof a.id === 'string') takenIds.add(a.id);
  }
  for (const a of Object.values(existing)) {
    if (a && typeof a.id === 'string') takenIds.add(a.id);
  }

  let added = 0;
  for (const [deskId, agent] of Object.entries(generated)) {
    if (existing[deskId]) continue;       // never overwrite a stored seat
    if (takenIds.has(agent.id)) continue; // defensive: keep agent ids unique
    existing[deskId] = agent;
    takenIds.add(agent.id);
    added++;
  }

  if (added > 0) {
    office.customReserveAgents = existing;
  }
}

/**
 * Parse and normalize a stored payload. Returns an empty state for null /
 * malformed input rather than throwing — callers (manager init) tolerate
 * partial data and a warning is logged on parse failure.
 */
export function deserializeOffices(stored: string | null): NormalizedOfficeState {
  if (!stored) return { currentOfficeId: null, offices: [] };

  let data: unknown;
  try {
    data = JSON.parse(stored);
  } catch {
    return { currentOfficeId: null, offices: [] };
  }

  if (data === null || typeof data !== 'object') {
    return { currentOfficeId: null, offices: [] };
  }

  const record = data as Record<string, unknown>;
  const rawOffices = Array.isArray(record.offices) ? record.offices : [];

  // Preserve stored `office-N` ids when the payload is already in the modern
  // scheme (every entry is a well-formed object with a unique `office-N` id).
  // Per-office session-history files are keyed by office id, so positionally
  // reindexing the survivors after a deletion would silently remap every office
  // *after* the deleted one onto the wrong session file — wiping their visible
  // history. Legacy payloads (UUID / missing ids, or any malformed entry) still
  // fall back to positional assignment so the original migration behaviour holds.
  const officeIdPattern = /^office-\d+$/;
  const objectOffices = rawOffices.filter(
    (o): o is Record<string, unknown> => o !== null && typeof o === 'object'
  );
  const storedIds = objectOffices.map((o) => o.id);
  const preserveIds =
    objectOffices.length === rawOffices.length &&
    storedIds.every((id) => typeof id === 'string' && officeIdPattern.test(id)) &&
    new Set(storedIds).size === storedIds.length;

  const offices: OfficeConfig[] = [];
  for (let i = 0; i < rawOffices.length; i++) {
    const raw = rawOffices[i];
    if (raw === null || typeof raw !== 'object') continue;
    const cfg = raw as Record<string, unknown>;

    const name = typeof cfg.name === 'string' ? cfg.name : `Office ${i}`;
    const workingDirectory =
      typeof cfg.workingDirectory === 'string' ? normalizeWorkingDir(cfg.workingDirectory) : '.';
    const createdAt = typeof cfg.createdAt === 'number' ? cfg.createdAt : Date.now();
    const layout: OfficeLayout =
      cfg.layout === 'fleet-vteam' ? 'fleet-vteam' : 'default';
    const seatedAgents: SeatedAgent[] = Array.isArray(cfg.seatedAgents)
      ? (cfg.seatedAgents.filter(
          (s): s is SeatedAgent =>
            !!s && typeof s === 'object' &&
            typeof (s as SeatedAgent).deskId === 'string' &&
            typeof (s as SeatedAgent).agentId === 'string'
        ))
      : [];

    const normalized: OfficeConfig = {
      // Keep the stored id in the modern scheme; otherwise reindex from array
      // position (legacy migration — replaces UUID-style / missing ids).
      id: preserveIds ? (cfg.id as string) : `office-${i}`,
      name,
      workingDirectory,
      createdAt,
      layout,
      seatedAgents,
    };
    // Carry custom agent definitions verbatim when present.
    if (cfg.customAgents !== undefined) {
      normalized.customAgents = cfg.customAgents as AgentConfig[];
    }
    if (cfg.customReserveAgents !== undefined) {
      normalized.customReserveAgents = cfg.customReserveAgents as Record<string, AgentConfig>;
    }
    // Carry the optional per-office Teams channel override verbatim.
    if (cfg.teamsChannelUrl !== undefined) {
      normalized.teamsChannelUrl = cfg.teamsChannelUrl as string;
    }
    // Carry the optional per-office Teams relay @mention override verbatim.
    if (cfg.teamsMentionType !== undefined) {
      normalized.teamsMentionType = cfg.teamsMentionType as 'user' | 'tag' | 'none';
    }
    if (cfg.teamsMentionValue !== undefined) {
      normalized.teamsMentionValue = cfg.teamsMentionValue as string;
    }
    // Listener office (spec 023): carry the listener flag + per-agent thread/keyword config.
    if (cfg.teamsListener !== undefined) {
      normalized.teamsListener = cfg.teamsListener === true;
    }
    if (cfg.teamsListenerAssignments && typeof cfg.teamsListenerAssignments === 'object') {
      normalized.teamsListenerAssignments = Object.fromEntries(
        Object.entries(cfg.teamsListenerAssignments).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
      );
    }
    if (cfg.teamsAgents !== null && typeof cfg.teamsAgents === 'object') {
      const rawAgents = cfg.teamsAgents as Record<string, unknown>;
      const cleanAgents: Record<string, TeamsAgentConfig> = {};
      for (const key of Object.keys(rawAgents)) {
        const entry = rawAgents[key];
        if (!entry || typeof entry !== 'object') continue;
        const a = entry as Record<string, unknown>;
        const trimmedPrompt = typeof a.initialPrompt === 'string' ? a.initialPrompt.trim() : '';
        cleanAgents[key] = {
          threadUrl: typeof a.threadUrl === 'string' ? a.threadUrl : '',
          keywords: Array.isArray(a.keywords) ? a.keywords.filter((k): k is string => typeof k === 'string') : [],
          keywordGatingEnabled: a.keywordGatingEnabled === true,
          ackDisabled: a.ackDisabled === true,
          initMessageDisabled: a.initMessageDisabled === true,
          ...(trimmedPrompt ? { initialPrompt: trimmedPrompt } : {}),
          ...(a.spawnedFromChannelListener === true ? { spawnedFromChannelListener: true } : {}),
        };
      }
      if (Object.keys(cleanAgents).length > 0) normalized.teamsAgents = cleanAgents;
    }
    // Carry + validate persisted Done/Waiting review markers (survive restart).
    if (cfg.pendingReviews !== null && typeof cfg.pendingReviews === 'object') {
      const rawReviews = cfg.pendingReviews as Record<string, unknown>;
      const cleanReviews: Record<string, PersistedAgentReview> = {};
      for (const key of Object.keys(rawReviews)) {
        const entry = rawReviews[key];
        if (!entry || typeof entry !== 'object') continue;
        const r = entry as Record<string, unknown>;
        const kind = r.kind === 'waiting' ? 'waiting' : r.kind === 'done' ? 'done' : null;
        if (!kind) continue;
        cleanReviews[key] = {
          agentId: typeof r.agentId === 'string' ? r.agentId : key,
          kind,
          detail: typeof r.detail === 'string' ? r.detail : null,
          at: typeof r.at === 'number' ? r.at : Date.now(),
        };
      }
      if (Object.keys(cleanReviews).length > 0) {
        normalized.pendingReviews = cleanReviews;
      }
    }
    // Carry + validate user "Flagged / Needs attention" markers (survive restart).
    if (Array.isArray(cfg.flaggedAgents)) {
      const cleanFlags = Array.from(
        new Set((cfg.flaggedAgents as unknown[]).filter((v): v is string => typeof v === 'string')),
      );
      if (cleanFlags.length > 0) {
        normalized.flaggedAgents = cleanFlags;
      }
    }
    // Repair legacy id collisions (another office's baked-in agent ids) so every
    // agent id is unique to its own office. Idempotent for already-correct data.
    normalizeAgentIdsForOffice(normalized);
    // Backfill reserve seats added by newer layout revisions (idempotent).
    backfillReserveAgents(normalized);
    offices.push(normalized);
  }

  let currentOfficeId: string | null = null;
  if (record.currentOfficeId !== undefined && record.currentOfficeId !== null) {
    currentOfficeId = String(record.currentOfficeId);
  }
  if (!currentOfficeId || !offices.some((o) => o.id === currentOfficeId)) {
    currentOfficeId = offices.length > 0 ? offices[0].id : null;
  }

  return { currentOfficeId, offices };
}

/**
 * Storage port the OfficeManager calls instead of touching `window` directly.
 * Methods are intentionally narrow — anything the manager needs to mutate
 * persisted state goes through here. All are async / best-effort.
 */
export interface OfficePersistencePort {
  /** Read the durable JSON payload (file-backed). Null when no payload exists. */
  loadDurable(): Promise<string | null>;
  /** Write the durable JSON payload (file-backed). Best-effort. */
  saveDurable(json: string): Promise<void>;
  saveDurableChecked?(json: string): Promise<void>;
  /** Notify the host that a new office session file should be created. */
  createOfficeSession(officeId: string): Promise<void>;
  /** Notify the host that an office's session file should be removed. */
  deleteOfficeSession(officeId: string): Promise<void>;
}

/**
 * In-memory port — default fallback when no host bridge is available
 * (Vitest / SSR). All methods are no-ops; manager still uses localStorage
 * directly for fast synchronous restore.
 */
export function createNoopPersistencePort(): OfficePersistencePort {
  return {
    loadDurable: async () => null,
    saveDurable: async () => {},
    createOfficeSession: async () => {},
    deleteOfficeSession: async () => {},
  };
}

/**
 * Adapter over the existing `window.copilotBridge` surface. Preserves the
 * exact behaviour the inline `loadFromStorage` / `saveToStorage` calls used:
 * fire-and-forget, swallow errors, log a warning.
 */
export function createBridgePersistencePort(): OfficePersistencePort {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const getBridge = (): any =>
    typeof window !== 'undefined' ? (window as any).copilotBridge : undefined;

  return {
    async loadDurable(): Promise<string | null> {
      const bridge = getBridge();
      if (!bridge?.loadOffices) return null;
      try {
        const result = await bridge.loadOffices();
        if (result?.success && typeof result.data === 'string') {
          return result.data;
        }
      } catch (e) {
        console.warn('[OfficePersistence] loadOffices failed:', e);
      }
      return null;
    },
    async saveDurable(json: string): Promise<void> {
      const bridge = getBridge();
      if (!bridge?.saveOffices) return;
      try {
        await bridge.saveOffices(json);
      } catch (e) {
        console.warn('[OfficePersistence] saveOffices failed:', e);
      }
    },
    async saveDurableChecked(json: string): Promise<void> {
      const bridge = getBridge();
      if (!bridge?.saveOffices) throw new Error('Office persistence bridge is unavailable.');
      const result = await bridge.saveOffices(json);
      if (result?.success !== true) throw new Error(result?.error ?? 'Failed to persist office state.');
    },
    async createOfficeSession(officeId: string): Promise<void> {
      const bridge = getBridge();
      if (!bridge?.createOfficeSession) return;
      try {
        await bridge.createOfficeSession(officeId);
      } catch (e) {
        console.warn('[OfficePersistence] createOfficeSession failed:', e);
      }
    },
    async deleteOfficeSession(officeId: string): Promise<void> {
      const bridge = getBridge();
      if (!bridge?.deleteOfficeSession) return;
      try {
        await bridge.deleteOfficeSession(officeId);
      } catch (e) {
        console.warn('[OfficePersistence] deleteOfficeSession failed:', e);
      }
    },
  };
}
