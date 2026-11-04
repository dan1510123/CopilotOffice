// Terminal Server — runs as a forked child process.
// Owns all PTY processes, event watchers, scrollback buffers, and session persistence.
// Communicates with Electron main via process.send() / process.on('message').

import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { spawn, execSync } from 'child_process';
import { CopilotEvent, CopilotEventSource, FileWatcherEventSourceFactory } from './event-source';
import { formatToolStatus, buildAskUserRelay, buildPlanRelay, buildElicitationRelay, UserInputToolTracker } from './events-watcher';
import type { MainToServer, ServerToMain, MsgSetSessionMeta, MsgGetSessionMeta, MsgQueryAgentStatuses, SessionHistoryEntry, ActivateResult, StartResult } from './protocol';
import { coerceHistory, pushArchivedEntry, promoteHistoryEntry } from './session-history';
import { CopilotSdkBackend, NodePtyBackend, UiServerBackend, UI_SERVER_SHARED_HOST_ID, resolveCopilotCliPath, sanitizeCopilotPath, TerminalBackend, TerminalProcess, handlePendingUserInput, answerTransport, programmaticInputUnsupportedError, clearPendingUserInputForSession, handlePendingPlanApproval, clearPendingPlanApprovalForSession, elicitationTransport, handlePendingElicitation, clearPendingElicitationForSession } from './terminal-backend';
import type { TerminalSessionChange } from './terminal-backend';
import { initializeNativeBridge, selectNativeBridgeBackend, NATIVE_BRIDGE_BACKEND_NAME } from './native-bridge-backend';
import { isNativeBridgeEnvName, type NativeBridgeBroker } from './native-bridge-broker';
import { applyBridgeSessionChange } from './bridge-session-change';
import { ReadyWaiters } from './ready-waiters';
import { deliverPreseededPrompt, PreseededPromptQueue } from './preseeded-prompt';
import { terminalOffices } from './terminal-aliases';
import {
  addAgentViewer,
  hasActiveViewer as hasActiveViewerForMaps,
  removeAgentViewer,
  type ViewerMaps,
} from './agent-viewers';
import {
  shouldForwardSharedHostData,
  foregroundAfterStart,
  shouldReassertForeground,
  officeOf,
} from './office-foreground';
import { repairDuplicateSessionIds } from './session-repair';
import { registerPty, unregisterPty } from './pty-registry';
import { resolveAccessibleWorkingDir } from './working-dir';
import { parseAdditionalParams } from './session-params';
import { installProcessDiagnostics } from '../diagnostics';
import { evictUnbridgedReusedTerminal } from './unbridged-recovery';
import { didTerminalBackendFallBack, parseTerminalBackend } from '../../src/config/terminalBackend';
import { SessionHandoff, type HandoffLaunch, type HandoffRecord, type HandoffTarget } from './session-handoff';
import { resolveCopilotHome } from './custom-agents';
import { resolveSkillDirectories } from './custom-skills';

installProcessDiagnostics('terminal-server');

// Pin the bundled runtime process-wide: the SDK's forStdio backend spawns the
// Copilot runtime inheriting this process's env, so setting COPILOT_AUTO_UPDATE
// here guarantees the drift guard even on the one launch path that does not
// build its own env object. Belt-and-suspenders with the per-spawn --no-auto-update
// flag and per-backend env; keeps the self-updating SEA on the npm-locked version.
process.env.COPILOT_AUTO_UPDATE = 'false';

// Native-bridge credentials are minted per TUI and handed ONLY to that TUI's
// child env. Drop any inherited from a parent (e.g. this app started from inside
// an agent's own TUI) so they can never leak into our other children.
for (const name of Object.keys(process.env)) {
  if (isNativeBridgeEnvName(name)) delete process.env[name];
}

// ── State ───────────────────────────────────────────────────────

interface PtyProcess {
  pid: number;
  process: TerminalProcess;
  agentId: string;
  sessionId: string;
  workingDir?: string;
  hostWorkingDir?: string;
  launchMode: 'copilot' | 'shell';
  launch?: HandoffLaunch;
}

const ptyProcesses: Map<string, PtyProcess> = new Map();

/**
 * Last successfully-resolved launch directories per composite key.
 *
 * Safety net for the "new session opened in the wrong folder" class of bug: the
 * `activate` cold path (and any other restart path) can reach
 * `startTerminalForAgent` without a `workingDir` — e.g. a viewer re-activates an
 * agent whose PTY was just killed by `reset-session`. Without a remembered
 * directory the resolver silently fell back to `process.cwd()` (the app repo),
 * so the fresh session was created in CopilotOffice instead of the office's
 * folder. Entries survive PTY death on purpose; they are cleared only when the
 * agent is fully removed (kill).
 */
const lastLaunchDirs: Map<string, { workingDir: string; hostWorkingDir: string }> = new Map();

// ── Feature 002 forensic logging ──
// Set to true (or define COPILOT_OFFICE_DEBUG_COLD_START=1) to surface the
// per-agent cold-start log lines documented in
// `specs/002-fix-terminal-cold-start/contracts/terminal-protocol.md`.
// Default false so production builds stay quiet.
const DEBUG_COLD_START = process.env.COPILOT_OFFICE_DEBUG_COLD_START === '1';

// Dual-key viewer bookkeeping (R-002 — see electron/terminal/agent-viewers.ts
// for the full invariant). `agentToTerminal` maps a viewer-side composite key
// to the PTY's original terminal key for transferred fleet sessions;
// `activeAgentViewers` tracks every key with a live viewer attached.
//
// MUTATIONS THAT MAY INVOLVE TRANSFERRED SESSIONS MUST GO THROUGH
// addAgentViewer / removeAgentViewer / hasActiveViewer so both the alias
// key and the original PTY key stay in sync. Direct `Set.add` / `Set.delete`
// calls are intentionally allowed in non-transfer cleanup paths (PTY exit,
// reset-session, shutdown) where the dual-key contract does not apply.
const agentToTerminal: Map<string, string> = new Map();
const activeAgentViewers: Set<string> = new Set();
// Composite keys whose copilot-events must be mirrored to main-process consumers
// (e.g. the Teams service) even when no renderer is viewing the agent.
const agentForwardKeys: Set<string> = new Set();
const viewerMaps: ViewerMaps = { activeAgentViewers, agentToTerminal };
// ui-server shared-host foreground tracking: every agent in an office shares ONE
// host TUI (rawPty) that renders only the foreground session. Keyed by the single
// shared host id -> composite key of the agent that owns the shared stream.
const officeForegroundCk: Map<string, string> = new Map();
const agentWatchers: Map<string, CopilotEventSource> = new Map();
let terminalBackend: TerminalBackend | null = null;
// Shared authenticated broker for the native-bridge backend (one per server).
// Every native TUI gets its own credentials on it; closed on shutdown.
let nativeBridgeBroker: NativeBridgeBroker | null = null;
// Lazily-created node-pty backend used only as a start-time fallback when the
// ui-server backend fails to bring an office runtime online (probe success is
// necessary but not sufficient), so a failed start never leaves an agent unstarted.
let nodePtyFallbackBackend: TerminalBackend | null = null;
function getNodePtyFallbackBackend(): TerminalBackend | null {
  if (terminalBackend && terminalBackend.name === 'node-pty') return terminalBackend;
  if (!nodePtyFallbackBackend) {
    nodePtyFallbackBackend = NodePtyBackend.tryCreate();
  }
  return nodePtyFallbackBackend;
}
// Dedicated node-pty backend for the PC Terminal / local shell. A local shell
// (powershell/bash) is a plain OS process with nothing to do with Copilot, so it
// always runs on node-pty regardless of the office's control-plane backend. This
// is its normal, expected backend, so it has its own accessor.
let shellBackend: TerminalBackend | null = null;
function getShellBackend(): TerminalBackend | null {
  if (terminalBackend && terminalBackend.name === 'node-pty') return terminalBackend;
  if (!shellBackend) {
    shellBackend = NodePtyBackend.tryCreate();
  }
  return shellBackend;
}
const eventSourceFactory = new FileWatcherEventSourceFactory();

// Track per-agent ready state so it can be queried by the renderer
const agentReadyState: Map<string, boolean> = new Map();

// Callers awaiting an agent's ready signal (bounded) — e.g. the Teams
// ensure-session-online seam. Settled by signalReady, or failed when the
// session exits first. Keyed by terminal key.
const agentReadyWaiters = new ReadyWaiters((key) => agentReadyState.get(key) === true);

function waitForAgentReady(key: string, timeoutMs: number): Promise<void> {
  return agentReadyWaiters.wait(key, timeoutMs, (waitedKey, waitedMs) =>
    `Copilot session for ${waitedKey} did not become ready within ${Math.round(waitedMs / 1000)}s` +
    (terminalBackend?.name === NATIVE_BRIDGE_BACKEND_NAME
      ? ' — its bridge extension has not connected (the TUI may be waiting for input such as folder trust)'
      : ''),
  );
}

// Track per-agent turn activity (between turn_start and turn_end)
const agentInTurn: Map<string, boolean> = new Map();
const handoffActivity = new Map<string, { busy: boolean; tools: Set<string>; interactions: Set<string> }>();

// Per-agent raw scrollback buffer (preserves ANSI escape sequences)
const MAX_BUFFER_BYTES = 512 * 1024; // 512 KB
const agentScrollbackBuffers: Map<string, string[]> = new Map();
const agentScrollbackBytes: Map<string, number> = new Map();

// Session persistence — per-office session files: .data/{officeId}.sessions.json
const DATA_DIR = path.join(process.cwd(), '.data');
const OLD_SESSION_FILE = path.join(DATA_DIR, 'copilot-office-sessions.json');
const OFFICES_FILE = path.join(DATA_DIR, 'copilot-offices.json');

function handoffPreflight(target: HandoffTarget): HandoffLaunch {
  const ck = compositeKey(target.officeId, target.agentId);
  const key = getTerminalKey(target.officeId, target.agentId);
  const proc = key ? ptyProcesses.get(key) : undefined;
  const activity = handoffActivity.get(ck);
  if (key !== ck || !proc || proc.launchMode !== 'copilot' || !proc.launch
    || proc.process.supportsProgrammaticControl !== true || !agentReadyState.get(ck)) {
    throw new Error('Handoff requires a ready ordinary-agent session with programmatic control.');
  }
  if (getOfficeSession(target.officeId).sessionIds.get(target.agentId) !== target.sourceSessionId) {
    throw new Error('The selected session is no longer current.');
  }
  if (inFlightStarts.has(ck) || agentInTurn.get(ck) || activity?.busy
    || activity?.tools.size || activity?.interactions.size) {
    throw new Error('Handoff is available only when idle with no pending tools, questions, or approvals.');
  }
  if (!resolveSkillDirectories(proc.workingDir ?? '').some((dir) =>
    fs.existsSync(path.join(dir, 'handoff-me', 'SKILL.md')))) {
    throw new Error('The selected agent cannot find the handoff-me skill.');
  }
  return { ...proc.launch, yolo: terminalBackend?.name === 'ui-server' ? yoloEnabled : proc.launch.yolo };
}

function handoffProcess(target: HandoffTarget): PtyProcess {
  const key = getTerminalKey(target.officeId, target.agentId);
  const proc = key ? ptyProcesses.get(key) : undefined;
  if (!proc) throw new Error('Handoff agent has no running session.');
  return proc;
}

const handoffs = new SessionHandoff({
  copilotHome: resolveCopilotHome(),
  journalFile: path.join(DATA_DIR, 'session-handoffs.json'),
  preflight: handoffPreflight,
  snapshotLaunch: async (target, launch) => {
    const proc = handoffProcess(target);
    if (!proc.process.runControl) throw new Error('Cannot preserve the current model: session control is unavailable.');
    const model = await proc.process.runControl({ command: 'model' });
    if (model.kind !== 'model' || !model.current) throw new Error('Cannot determine the current agent model.');
    return { ...launch, additionalParams: `${launch.additionalParams} --model ${JSON.stringify(model.current)}`
      + (model.reasoningEffort ? ` --reasoning-effort ${JSON.stringify(model.reasoningEffort)}` : '') };
  },
  currentSession: (target) => getOfficeSession(target.officeId).sessionIds.get(target.agentId),
  submit: async (target, prompt) => {
    const proc = handoffProcess(target);
    if (!proc.process.submitPrompt) throw new Error(programmaticInputUnsupportedError('prompt'));
    await proc.process.submitPrompt(prompt, 'Handoff');
  },
  rotate: async (record) => {
    const ck = compositeKey(record.officeId, record.agentId);
    const proc = ptyProcesses.get(ck);
    const hadViewer = hasActiveViewer(ck);
    const wasForeground = officeForegroundCk.get(UI_SERVER_SHARED_HOST_ID) === ck;
    if (proc) {
      if (!killPtyProcess(proc)) throw new Error('Cannot rotate: source process cleanup failed.');
      ptyProcesses.delete(ck);
      agentToTerminal.delete(ck);
    }
    // Some backends synchronously emit exit from kill(), clearing viewer/foreground state.
    // Restore only the outgoing selection; a later user attach still takes precedence.
    if (hadViewer) addAgentViewer(ck, viewerMaps);
    if (wasForeground && !officeForegroundCk.has(UI_SERVER_SHARED_HOST_ID)) {
      officeForegroundCk.set(UI_SERVER_SHARED_HOST_ID, ck);
    }
    agentWatchers.get(ck)?.stop();
    agentWatchers.delete(ck);
    agentReadyState.delete(ck);
    agentInTurn.delete(ck);
    handoffActivity.delete(ck);
    pendingPreseededPrompts.delete(ck);
    agentScrollbackBuffers.delete(ck);
    agentScrollbackBytes.delete(ck);
    const data = getOfficeSession(record.officeId);
    archiveSessionId(record.officeId, record.agentId);
    data.sessionIds.set(record.agentId, record.destinationSessionId!);
    data.sessionMeta.delete(record.agentId);
    hasAutoTitled.delete(ck);
    await saveOfficeSessionFile(record.officeId, true);
    send({ type: 'session-meta-updated', officeId: record.officeId, agentId: record.agentId,
      meta: { title: '', sessionId: record.destinationSessionId } });
  },
  ready: async (record) => {
    await saveOfficeSessionFile(record.officeId, true);
    const launch = record.launch;
    const result = await startTerminalForAgent(record.officeId, record.agentId, launch.workingDir,
      launch.cols, launch.rows, undefined, 'copilot', launch.hostWorkingDir, launch);
    if (!result.success) throw new Error(result.error ?? 'Destination could not start.');
    const proc = handoffProcess(record);
    if (proc.process.supportsProgrammaticControl !== true) throw new Error('Destination has no programmatic control.');
    if (proc.process.whenReady) await proc.process.whenReady(60_000);
    else await waitForAgentReady(compositeKey(record.officeId, record.agentId), 60_000);
    if (proc.sessionId !== record.destinationSessionId) throw new Error('Backend attached a different destination session.');
    // Keep an existing viewer attached without claiming another agent's foreground.
    if (officeForegroundCk.get(UI_SERVER_SHARED_HOST_ID) === compositeKey(record.officeId, record.agentId)) {
      await proc.process.setForeground?.();
    }
  },
  onProgress: (record) => send({ type: 'handoff-progress', record }),
});

// Per-office session state
interface OfficeSessionData {
  sessionIds: Map<string, string>;          // agentId → current sessionId
  sessionHistory: Map<string, SessionHistoryEntry[]>; // agentId → past sessions (spec 019)
  sessionMeta: Map<string, { title: string }>; // agentId → metadata
}

const officeSessions: Map<string, OfficeSessionData> = new Map();
const hasAutoTitled: Set<string> = new Set(); // keyed by `${officeId}:${agentId}`

function getSessionFile(officeId: string): string {
  return path.join(DATA_DIR, `${officeId}.sessions.json`);
}

function getOfficeSession(officeId: string): OfficeSessionData {
  let data = officeSessions.get(officeId);
  if (!data) {
    data = { sessionIds: new Map(), sessionHistory: new Map(), sessionMeta: new Map() };
    officeSessions.set(officeId, data);
  }
  return data;
}

// Composite key for PTY/runtime maps: `${officeId}:${agentId}`
function compositeKey(officeId: string, agentId: string): string {
  return `${officeId}:${agentId}`;
}

// Clear an office's shared-host foreground pointer only when it points at the key.
function clearForegroundIf(_officeId: string, ck: string): void {
  if (officeForegroundCk.get(UI_SERVER_SHARED_HOST_ID) === ck) officeForegroundCk.delete(UI_SERVER_SHARED_HOST_ID);
}

/**
 * Check if a composite key has an active viewer, including alias keys.
 * Delegates to the dual-key helper so transferred fleet sessions are handled
 * uniformly (R-002). See `electron/terminal/agent-viewers.ts` for the invariant.
 */
function hasActiveViewer(ck: string): boolean {
  return hasActiveViewerForMaps(ck, viewerMaps);
}

// ── Helpers ─────────────────────────────────────────────────────

function send(msg: ServerToMain): void {
  if (process.send) {
    process.send(msg);
  }
}

function appendToScrollback(agentId: string, data: string): void {
  let buf = agentScrollbackBuffers.get(agentId);
  if (!buf) {
    buf = [];
    agentScrollbackBuffers.set(agentId, buf);
    agentScrollbackBytes.set(agentId, 0);
  }
  buf.push(data);
  const currentBytes = (agentScrollbackBytes.get(agentId) || 0) + data.length;
  agentScrollbackBytes.set(agentId, currentBytes);
  // Trim oldest chunks if over byte limit
  while ((agentScrollbackBytes.get(agentId) || 0) > MAX_BUFFER_BYTES && buf.length > 1) {
    const removed = buf.shift()!;
    agentScrollbackBytes.set(agentId, (agentScrollbackBytes.get(agentId) || 0) - removed.length);
  }
}

async function loadOfficeSessionFile(officeId: string): Promise<void> {
  try {
    await fs.promises.mkdir(DATA_DIR, { recursive: true });
    const filePath = getSessionFile(officeId);
    const raw = await fs.promises.readFile(filePath, 'utf8').catch(() => null);
    const data = getOfficeSession(officeId);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed.current && typeof parsed.current === 'object') {
        data.sessionIds = new Map(Object.entries(parsed.current));
        data.sessionHistory = new Map(
          Object.entries(parsed.history || {}).map(([k, v]) => [k, coerceHistory(v)])
        );
        data.sessionMeta = new Map(
          Object.entries(parsed.metadata || {}).map(([k, v]) => [k, v as { title: string }])
        );
      } else {
        // Legacy flat format: { agentId: sessionId }
        data.sessionIds = new Map(Object.entries(parsed));
        data.sessionHistory = new Map();
        data.sessionMeta = new Map();
        await saveOfficeSessionFile(officeId);
      }
      // V3 (spec 002): repair duplicate sessionIds across agents in this office.
      // First occurrence wins; subsequent duplicates get a freshly minted UUID.
      const repaired = repairDuplicateSessionIds(officeId, data);
      if (repaired) {
        await saveOfficeSessionFile(officeId);
      }
      console.log(`[TermServer] Loaded sessions for ${officeId}: ${data.sessionIds.size} current, ${data.sessionHistory.size} history`);
    }
  } catch (e) {
    console.error(`[TermServer] Failed to load sessions for ${officeId}:`, e);
  }
}

const sessionSaveQueues = new Map<string, Promise<void>>();

async function saveOfficeSessionFile(officeId: string, strict = false): Promise<void> {
  const write = async () => {
    await fs.promises.mkdir(DATA_DIR, { recursive: true });
    const data = getOfficeSession(officeId);
    const json = {
      current: Object.fromEntries(data.sessionIds),
      history: Object.fromEntries(data.sessionHistory),
      metadata: Object.fromEntries(data.sessionMeta),
    };
    const destination = getSessionFile(officeId);
    await fs.promises.writeFile(`${destination}.tmp`, JSON.stringify(json, null, 2));
    await fs.promises.rename(`${destination}.tmp`, destination);
  };
  const prior = sessionSaveQueues.get(officeId) ?? Promise.resolve();
  const task = prior.then(write, write);
  sessionSaveQueues.set(officeId, task);
  try {
    await task;
  } catch (error) {
    console.error(`[TermServer] Failed to save sessions for ${officeId}:`, error);
    if (strict) throw error;
  } finally {
    if (sessionSaveQueues.get(officeId) === task) sessionSaveQueues.delete(officeId);
  }
}

async function createEmptySessionFile(officeId: string): Promise<void> {
  await fs.promises.mkdir(DATA_DIR, { recursive: true });
  const filePath = getSessionFile(officeId);
  try {
    await fs.promises.access(filePath, fs.constants.F_OK);
    // File already exists — load it instead of overwriting
    await loadOfficeSessionFile(officeId);
  } catch {
    // File doesn't exist — create empty
    const empty = { current: {}, history: {}, metadata: {} };
    await fs.promises.writeFile(filePath, JSON.stringify(empty, null, 2));
    getOfficeSession(officeId); // ensure in-memory entry
    console.log(`[TermServer] Created empty session file for ${officeId}: ${filePath}`);
  }
}

function archiveSessionId(officeId: string, agentId: string): void {
  const data = getOfficeSession(officeId);
  const oldId = data.sessionIds.get(agentId);
  if (oldId) {
    const history = data.sessionHistory.get(agentId) || [];
    // Snapshot the current title at archive time; dedupe by id (spec 019).
    pushArchivedEntry(history, oldId, data.sessionMeta.get(agentId)?.title);
    data.sessionHistory.set(agentId, history);
  }
}

/** Migrate the old global session file to per-office files. */
async function migrateGlobalSessionFile(): Promise<void> {
  try {
    const migratedMarker = OLD_SESSION_FILE + '.migrated';
    // Skip if already migrated
    try {
      await fs.promises.access(migratedMarker, fs.constants.F_OK);
      return;
    } catch { /* not migrated yet */ }

    // Check if old global file exists
    let oldRaw: string | null = null;
    try {
      oldRaw = await fs.promises.readFile(OLD_SESSION_FILE, 'utf8');
    } catch {
      return; // no old file to migrate
    }

    // Load offices list to find the first office
    let firstOfficeId = 'office-0';
    try {
      const officesRaw = await fs.promises.readFile(OFFICES_FILE, 'utf8');
      const officesData = JSON.parse(officesRaw);
      if (Array.isArray(officesData.offices) && officesData.offices.length > 0) {
        // Use the first office in the array (index 0)
        firstOfficeId = officesData.offices[0].id || 'office-0';
      }
    } catch { /* use default */ }

    // Copy old sessions to first office's file
    const firstOfficeFile = getSessionFile(firstOfficeId);
    try {
      await fs.promises.access(firstOfficeFile, fs.constants.F_OK);
      // First office file already exists — don't overwrite
    } catch {
      await fs.promises.writeFile(firstOfficeFile, oldRaw);
      console.log(`[TermServer] Migrated global sessions to ${firstOfficeFile}`);
    }

    // Rename old file as backup
    await fs.promises.rename(OLD_SESSION_FILE, migratedMarker);
    console.log(`[TermServer] Renamed old session file to ${migratedMarker}`);
  } catch (e) {
    console.error('[TermServer] Migration error:', e);
  }
}

/** Load all per-office session files from .data/ directory. */
async function loadAllOfficeSessions(): Promise<void> {
  await fs.promises.mkdir(DATA_DIR, { recursive: true });

  // Run migration first
  await migrateGlobalSessionFile();

  // Discover all *.sessions.json files
  try {
    const files = await fs.promises.readdir(DATA_DIR);
    for (const file of files) {
      const match = file.match(/^(.+)\.sessions\.json$/);
      if (match) {
        await loadOfficeSessionFile(match[1]);
      }
    }
  } catch (e) {
    console.error('[TermServer] Failed to scan session files:', e);
  }
}

function getTerminalKey(officeId: string, agentId: string): string | null {
  const ck = compositeKey(officeId, agentId);
  const assignedKey = agentToTerminal.get(ck);
  if (assignedKey && ptyProcesses.has(assignedKey)) return assignedKey;
  if (ptyProcesses.has(ck)) return ck;
  return null;
}

/** Owning office plus every transferred-office alias for this live terminal. */
function officesForTerminal(
  owningOfficeId: string,
  agentId: string,
  terminalKey: string,
): string[] {
  return terminalOffices(agentToTerminal, owningOfficeId, agentId, terminalKey);
}

/**
 * Native bridge: a registration reported the session the TUI is actually on.
 * It is authoritative — after `/clear` (or a session replacement inside the
 * TUI) the same PTY keeps running on a NEW session. Update the live process and
 * the persisted current session (archiving the prior one once), reset per-turn
 * tracking, and notify the session-metadata path so renderers rebind their
 * terminal generation token instead of dropping the live native output.
 */
function applyNativeBridgeSessionChange(
  officeId: string,
  agentId: string,
  terminalKey: string,
  change: TerminalSessionChange,
): void {
  const entry = ptyProcesses.get(terminalKey);
  if (!entry || !change.sessionId) return;
  const ck = compositeKey(officeId, agentId);
  const previousLiveSessionId = entry.sessionId;
  if (previousLiveSessionId !== change.sessionId) {
    entry.sessionId = change.sessionId;
    // Interactions pending on the replaced session can never be answered now.
    clearPendingUserInputForSession(previousLiveSessionId);
    clearPendingPlanApprovalForSession(previousLiveSessionId);
    clearPendingElicitationForSession(previousLiveSessionId);
  }

  for (const office of officesForTerminal(officeId, agentId, terminalKey)) {
    const result = applyBridgeSessionChange(getOfficeSession(office), agentId, change.sessionId);
    if (!result.changed) continue;
    const officeCk = compositeKey(office, agentId);
    if (result.title) hasAutoTitled.add(officeCk);
    else hasAutoTitled.delete(officeCk);
    agentInTurn.set(officeCk, false);
    void saveOfficeSessionFile(office);
    console.log(
      `[lifecycle] native bridge session for ${officeCk}: ${result.previousSessionId ?? '(none)'} -> ${result.sessionId}` +
      `${result.restoredFromHistory ? ' (restored from history)' : ''}`,
    );
    if (result.collidesWithAgentId) {
      console.warn(`[TermServer] ${officeCk} is now on session ${result.sessionId}, which ${result.collidesWithAgentId} in ${office} also claims`);
    }
    send({
      type: 'session-meta-updated',
      agentId,
      officeId: office,
      meta: { title: result.title, sessionId: result.sessionId },
    });
  }
}

function killAllPtyProcesses(): void {
  console.log(`[TermServer] Killing ${ptyProcesses.size} PTY processes`);
  ptyProcesses.forEach((proc) => killPtyProcess(proc));
  ptyProcesses.clear();
  agentToTerminal.clear();
  agentWatchers.forEach((w) => w.stop());
  agentWatchers.clear();
  pendingPreseededPrompts.clear();
  // Note: each killPtyProcess() already unregistered its own PID from the
  // registry, so no blanket reset is needed here (a reset would also wipe a
  // co-running instance's live entries).
}

/** Platform-aware process-tree kill. On Windows, uses taskkill /T /F to kill
 *  the entire tree (shell + copilot CLI + children). Single canonical kill
 *  function — all PTY kill sites must use this, never bare proc.process.kill().
 *  Returns success; the PID registry entry is removed only when the kill
 *  itself reported success, so a failed kill is retried by the startup reaper
 *  (electron/terminal/pty-registry.ts) instead of silently leaking a
 *  registry-invisible orphan. */
function killPtyProcess(proc: PtyProcess): boolean {
  const killed = proc.process.kill();
  if (killed) {
    unregisterPty(proc.pid);
  } else {
    console.warn(`[TermServer] Kill failed for pid ${proc.pid} (${proc.agentId}) — leaving registry entry for startup reaper retry`);
  }
  return killed;
}

// ── PTY Lifecycle ───────────────────────────────────────────────

/** Global YOLO flag, synced from the renderer via the `set-yolo` message.
 *  When true, copilot CLI sessions launch with `--yolo` (auto-approves all
 *  tool/file/URL permissions). Applies to the next launch — already-running
 *  PTYs are unaffected. */
let yoloEnabled = false;

/** Global additional-parameters string, synced from the renderer via the
 *  `set-additional-params` message. Appended to copilot CLI launches when
 *  non-empty (e.g. "--model gpt-5.4"). Applies to the next launch. */
let additionalParams = '';

/** Offices for which an SDK control plane (sdk host or native bridge) has come
 *  online, so the `backend-online` confirmation is emitted at most once per office. */
const backendOnlineOffices = new Set<string>();

/** Stores every pre-seeded prompt to send once the agent signals ready. */
const pendingPreseededPrompts = new PreseededPromptQueue();

function queuePreseededPrompt(ck: string, prompt: string | undefined): void {
  pendingPreseededPrompts.push(ck, prompt);
}

function takePreseededPrompts(ck: string): string[] {
  return pendingPreseededPrompts.take(ck);
}

type StartTerminalResult = StartResult;

/**
 * In-flight start coalescing (R-DBL): `startTerminalForAgentImpl` awaits the
 * backend before it registers the process in `ptyProcesses`/`agentToTerminal`.
 * Two concurrent starts for the SAME agent (e.g. auto-warm racing a user click)
 * both pass the "already running" dedup check, both spawn a backend process, and
 * EACH registers an `onData` listener. The second overwrites the maps, orphaning
 * the first process whose onData listener is never disposed, so the agent's
 * output (and echoed keystrokes) render twice. Coalescing concurrent starts per
 * composite key so a single backend process is ever created closes that race.
 */
const inFlightStarts = new Map<string, Promise<StartTerminalResult>>();
const unbridgedRecoveries = new Map<string, Promise<StartTerminalResult>>();

function startTerminalForAgent(
  officeId: string,
  agentId: string,
  workingDir?: string,
  cols?: number,
  rows?: number,
  preseededPrompt?: string,
  launchMode: 'copilot' | 'shell' = 'copilot',
  hostWorkingDir?: string,
  handoffLaunch?: HandoffLaunch,
): Promise<StartTerminalResult> {
  const ck = compositeKey(officeId, agentId);
  const pending = inFlightStarts.get(ck);
  if (pending) {
    queuePreseededPrompt(ck, preseededPrompt);
    // A start for this agent is already in flight — reuse its result rather than
    // spawning a second backend process (and a second onData listener).
    return pending.then((r) => (r.success ? { ...r, reused: true } : r));
  }
  queuePreseededPrompt(ck, preseededPrompt);
  const started = startTerminalForAgentImpl(
    officeId,
    agentId,
    workingDir,
    cols,
    rows,
    undefined,
    launchMode,
    hostWorkingDir,
    handoffLaunch,
  );
  const tracked = started.then((result) => {
    if (!result.success) pendingPreseededPrompts.delete(ck);
    return result;
  });
  inFlightStarts.set(ck, tracked);
  return tracked.finally(() => {
    inFlightStarts.delete(ck);
  });
}

async function recoverUnbridgedTerminal(
  officeId: string,
  agentId: string,
  workingDir: string | undefined,
  cols: number | undefined,
  rows: number | undefined,
  preseededPrompt: string | undefined,
  launchMode: 'copilot' | 'shell' | undefined,
  hostWorkingDir: string | undefined,
  agentKey: string,
  terminalKey: string,
  staleProcess: PtyProcess,
  readyTimeoutMs: number,
  failure: StartTerminalResult,
): Promise<StartTerminalResult> {
  if (!evictUnbridgedReusedTerminal(
    ptyProcesses,
    agentToTerminal,
    terminalKey,
    staleProcess,
    killPtyProcess,
  )) {
    return failure;
  }

  // A reused native TUI can remain visibly alive after its extension exits. It
  // cannot serve Teams, so replace it once while retaining the persisted
  // session ID for continuity.
  console.warn(`[TermServer] Replacing reused TUI for ${agentKey} after bridge-readiness timeout (pid ${staleProcess.pid})`);
  agentWatchers.get(terminalKey)?.stop();
  agentWatchers.delete(terminalKey);
  agentReadyState.delete(terminalKey);
  agentInTurn.delete(terminalKey);

  let replacement = await startTerminalForAgent(
    officeId,
    agentId,
    workingDir,
    cols,
    rows,
    preseededPrompt,
    launchMode,
    hostWorkingDir,
  );
  const replacementKey = getTerminalKey(officeId, agentId) ?? agentKey;
  const replacementProcess = ptyProcesses.get(replacementKey);
  try {
    if (!replacement.success || !replacementProcess) {
      throw new Error(replacement.error ?? `Failed to replace unbridged TUI for ${agentKey}`);
    }
    if (typeof replacementProcess.process.whenReady === 'function') {
      await replacementProcess.process.whenReady(readyTimeoutMs);
    } else {
      await waitForAgentReady(replacementKey, readyTimeoutMs);
    }
    return {
      ...replacement,
      sessionId: replacementProcess.process.getSessionId?.() ?? replacementProcess.sessionId,
      ready: true,
    };
  } catch (error) {
    replacement = {
      ...replacement,
      success: false,
      ready: false,
      error: `Replacement TUI did not become ready: ${String((error as Error)?.message ?? error)}`,
    };
    if (
      replacementProcess
      && !replacement.reused
      && ptyProcesses.get(replacementKey) === replacementProcess
      && !hasActiveViewerForMaps(replacementKey, viewerMaps)
    ) {
      if (killPtyProcess(replacementProcess)) {
        ptyProcesses.delete(replacementKey);
        agentToTerminal.delete(agentKey);
      }
    }
    return replacement;
  }
}

async function startTerminalForAgentImpl(
  officeId: string,
  agentId: string,
  workingDir?: string,
  cols?: number,
  rows?: number,
  preseededPrompt?: string,
  launchMode: 'copilot' | 'shell' = 'copilot',
  hostWorkingDir?: string,
  handoffLaunch?: HandoffLaunch,
): Promise<StartTerminalResult> {
  // Spec 008-smoke: force shell mode end-to-end when the e2e harness is driving
  // the app. Avoids depending on a real copilot CLI binary on the test runner
  // while still exercising the full IPC + PTY + xterm pipeline.
  if (process.env.COPILOT_E2E === '1') {
    launchMode = 'shell';
  }
  const shellOnlyMode = launchMode === 'shell';
  // The PC Terminal / local shell is a plain OS shell (powershell/bash), not a
  // Copilot process — it always runs on its dedicated node-pty shell backend
  // regardless of the office's control-plane backend (native-bridge/sdk). This is
  // the expected, normal path for shell mode.
  let sessionBackend: TerminalBackend | null = terminalBackend;
  if (shellOnlyMode && terminalBackend?.name !== 'node-pty') {
    const shell = getShellBackend();
    if (!shell || !shell.isAvailable()) {
      return { success: false, error: 'shell mode requires node-pty backend' };
    }
    sessionBackend = shell;
  }
  if (!sessionBackend || !sessionBackend.isAvailable()) {
    return { success: false, error: 'terminal backend not available' };
  }

  const ck = compositeKey(officeId, agentId);

  const existingTerminalKey = agentToTerminal.get(ck);
  if (existingTerminalKey && ptyProcesses.has(existingTerminalKey)) {
    const existing = ptyProcesses.get(existingTerminalKey)!;
    try {
      for (const prompt of takePreseededPrompts(ck)) {
        await deliverPreseededPrompt(existing.process, prompt);
      }
    } catch (error) {
      return {
        success: false,
        pid: existing.pid,
        sessionId: existing.sessionId,
        reused: true,
        error: `Failed to deliver pre-seeded prompt to reused session: ${String((error as Error)?.message ?? error)}`,
      };
    }
    return {
      success: true,
      pid: existing.pid,
      sessionId: existing.sessionId,
      reused: true,
      ready: agentReadyState.get(ck) === true,
    };
  }

  const officeData = getOfficeSession(officeId);
  let sessionId: string;
  if (shellOnlyMode) {
    // The PC Terminal / local shell is not a Copilot session — node-pty shell
    // mode never resumes a session GUID. Use an ephemeral id so we don't mint or
    // persist a bogus entry into copilot-office-sessions.json. Live reuse is
    // still handled above via the ptyProcesses/agentToTerminal check.
    sessionId = crypto.randomUUID();
  } else {
    sessionId = officeData.sessionIds.get(agentId) ?? '';
    if (!sessionId) {
      sessionId = crypto.randomUUID();
      officeData.sessionIds.set(agentId, sessionId);
      await saveOfficeSessionFile(officeId);
      console.log(`[TermServer] New session GUID for ${ck}: ${sessionId}`);
    } else {
      console.log(`[TermServer] Reusing session GUID for ${ck}: ${sessionId}`);
    }
  }

  const terminalKey = ck;
  const shell = os.platform() === 'win32' ? 'powershell.exe' : 'bash';
  // Restart paths (notably `activate`'s cold branch) may not carry the launch
  // directories. Reuse the last ones we resolved for this agent instead of
  // letting the resolver silently collapse to process.cwd().
  const remembered = lastLaunchDirs.get(ck);
  const requestedWorkingDir = workingDir ?? remembered?.workingDir;
  const requestedHostWorkingDir = hostWorkingDir ?? remembered?.hostWorkingDir ?? requestedWorkingDir;
  if (!workingDir && requestedWorkingDir) {
    console.warn(
      `[workingDir] ${ck}: start requested without a workingDir; reusing last known "${requestedWorkingDir}"`,
    );
  } else if (!requestedWorkingDir) {
    console.warn(
      `[workingDir] ${ck}: start requested without a workingDir and no last-known directory; ` +
      `falling back to process.cwd()="${process.cwd()}"`,
    );
  }
  let cwd: string;
  let hostCwd: string;
  try {
    cwd = await resolveAccessibleWorkingDir(requestedWorkingDir);
    hostCwd = await resolveAccessibleWorkingDir(requestedHostWorkingDir);
  } catch (error) {
    const message = String((error as Error)?.message ?? error);
    console.error(`[workingDir] ${ck}: ${message}`);
    return { success: false, error: message };
  }
  lastLaunchDirs.set(ck, { workingDir: cwd, hostWorkingDir: hostCwd });
  console.log(
    `[workingDir] ${ck}: terminalStart requested="${requestedWorkingDir ?? '(none)'}" finalCwd="${cwd}" ` +
    `hostRequested="${requestedHostWorkingDir ?? '(none)'}" hostCwd="${hostCwd}"`,
  );

  const taggedEnv = {
    ...process.env,
    PATH: sanitizeCopilotPath(process.env.PATH, process.cwd()),
    COPILOT_OFFICE_PROCESS: 'true',
    COPILOT_OFFICE_AGENT: agentId,
    // Pin the bundled runtime: prevent the self-updating SEA from drifting off
    // the npm-locked version across every backend (node-pty typed launch too).
    COPILOT_AUTO_UPDATE: 'false',
  } as { [key: string]: string };

  try {
    const startOptions = {
      sessionId,
      terminalKey,
      shell,
      cols: cols ?? 120,
      rows: rows ?? 30,
      cwd,
      hostCwd,
      env: taggedEnv,
      officeId,
      yolo: handoffLaunch?.yolo ?? yoloEnabled,
      // Live getter so toggling YOLO takes effect on already-running ui-server
      // sessions (the permission handler evaluates this per request).
      isYoloEnabled: () => yoloEnabled,
      // Additional-parameters setting (e.g. "--model gpt-5.4"). node-pty appends
      // these to its `copilot --session-id` launch below; the sdk backend
      // appends them to the per-office headless host launch (once per office).
      extraArgs: parseAdditionalParams(handoffLaunch?.additionalParams ?? additionalParams),
    };

    // Backend used for THIS session — may differ from the selected backend if the
    // ui-server start fails and we fall back to node-pty.
    let activeBackend: TerminalBackend = sessionBackend;
    let sessionFallbackReason: string | undefined;
    let proc: TerminalProcess;
    try {
      proc = await sessionBackend.start(startOptions);
    } catch (startError) {
      if (sessionBackend.name === 'ui-server' && !shellOnlyMode) {
        const fallback = getNodePtyFallbackBackend();
        if (fallback && fallback.isAvailable()) {
          console.warn(`[lifecycle] ui-server start failed for ${ck} (${String(startError)}); falling back to node-pty for this session`);
          activeBackend = fallback;
          sessionFallbackReason = String((startError as Error)?.message ?? startError);
          proc = await fallback.start(startOptions);
        } else {
          throw startError;
        }
      } else {
        throw startError;
      }
    }
    ptyProcesses.set(terminalKey, {
      pid: proc.pid,
      process: proc,
      agentId: terminalKey,
      sessionId,
      workingDir: cwd,
      hostWorkingDir: hostCwd,
      launchMode,
      launch: { workingDir: cwd, hostWorkingDir: hostCwd, cols: cols ?? 120, rows: rows ?? 30,
        yolo: startOptions.yolo, additionalParams: handoffLaunch?.additionalParams ?? additionalParams },
    });

    agentToTerminal.set(ck, terminalKey);

    // Foreground hijack guard (R-FG): under the shared ui-server host every newly
    // started agent calls setForeground() on the host, which routes ALL rawPty
    // input to its foreground session. If this start is for a DIFFERENT agent
    // than the one the viewer attached to, re-assert the intended foreground.
    if (activeBackend.name === 'ui-server') {
      const intendedCk = officeForegroundCk.get(UI_SERVER_SHARED_HOST_ID);
      if (shouldReassertForeground(intendedCk, ck)) {
        const fgKey = agentToTerminal.get(intendedCk!);
        const fgProc = fgKey ? ptyProcesses.get(fgKey) : null;
        if (fgProc && typeof fgProc.process.setForeground === 'function') {
          void Promise.resolve(fgProc.process.setForeground()).catch((err: unknown) => {
            console.warn(`[lifecycle] re-assert foreground failed for ${intendedCk}: ${String(err)}`);
          });
        }
      }
    }

    // Per-agent ui-server -> node-pty fallback: surface it so a broken attach is never silent.
    if (sessionFallbackReason) {
      send({ type: 'backend-session-fallback', officeId, agentId, reason: sessionFallbackReason });
    }

    // Announce once per office when an SDK control plane is online (sdk host or
    // ui-server runtime attached; the native bridge announces on its first
    // bridge registration below).
    if ((activeBackend.name === 'sdk' || activeBackend.name === 'ui-server') && !backendOnlineOffices.has(officeId)) {
      backendOnlineOffices.add(officeId);
      send({ type: 'backend-online', officeId, backend: activeBackend.name });
    }

    // Persist the PTY root PID so a crashed/ungracefully-killed session can be
    // reaped on the next launch (see electron/terminal/pty-registry.ts). Only
    // real OS PIDs are tracked — node-pty shells and native-bridge TUIs (the
    // pinned CLI spawned directly under node-pty). The SDK backends hand out
    // synthetic PIDs (1_000_000+) that must never be force-killed.
    if (activeBackend.name === 'node-pty' || activeBackend.name === NATIVE_BRIDGE_BACKEND_NAME) {
      registerPty({ pid: proc.pid, agentId, sessionId, startedAt: Date.now() });
    }

    if (!shellOnlyMode) {
      // Signal that the PTY is spawned and copilot CLI is starting
      send({ type: 'terminal-preload-status', agentId, status: 'preloading', officeId });
    }

    let hasSignalledReady = shellOnlyMode;
    let skippedEventCount = 0;
    agentReadyState.set(ck, shellOnlyMode);

    const signalReady = () => {
      if (shellOnlyMode || hasSignalledReady) return;
      hasSignalledReady = true;
      agentReadyState.set(ck, true);
      console.log(`[TermServer] Agent ${ck} signalled READY at ${Date.now()} (skipped ${skippedEventCount} startup events)`);
      send({ type: 'terminal-preload-status', agentId, status: 'ready', officeId });
      agentReadyWaiters.settle(ck);

      // Deliver the pre-seeded prompt once the CLI is ready through the backend's
      // programmatic submit (SDK session.send — for the native bridge, through
      // the authenticated extension so it renders in the native TUI). A backend
      // without one (raw node-pty) fails explicitly; prompts are never typed.
      const prompts = takePreseededPrompts(ck);
      if (prompts.length > 0) {
        console.log(`[TermServer] Delivering ${prompts.length} pre-seeded prompt(s) for ${ck}`);
        void prompts.reduce(
          (chain, prompt) => chain.then(() => deliverPreseededPrompt(proc, prompt)).then(() => undefined),
          Promise.resolve(),
        ).catch((error: unknown) => {
          console.error(`[TermServer] Pre-seeded prompt for ${ck} was not delivered: ${String((error as Error)?.message ?? error)}`);
          send({ type: 'terminal-preload-status', agentId, status: 'failed', officeId });
        });
      }
    };

    if (!shellOnlyMode && typeof proc.onSessionChange === 'function') {
      // Native bridge: the extension's authenticated registration is the ready
      // signal, and every registration carries the session the TUI is really
      // on. Apply it BEFORE signalling ready so a pre-seeded prompt and the
      // persisted mapping already point at the authoritative session (/clear
      // re-registers on a new session through this same path).
      const unsubscribeSessionChanges = proc.onSessionChange((change) => {
        if (ptyProcesses.get(terminalKey)?.process !== proc) return;
        applyNativeBridgeSessionChange(officeId, agentId, terminalKey, change);
        if (!hasSignalledReady) {
          if (!backendOnlineOffices.has(officeId)) {
            backendOnlineOffices.add(officeId);
            send({ type: 'backend-online', officeId, backend: activeBackend.name });
          }
          signalReady();
        }
      });
      proc.onExit(() => unsubscribeSessionChanges());
      setTimeout(() => {
        if (!hasSignalledReady && ptyProcesses.get(terminalKey)?.process === proc) {
          console.warn(`[lifecycle] native bridge for ${ck} has not connected after 60s — programmatic prompts will fail until it does (the TUI may be waiting for input such as folder trust)`);
        }
      }, 60_000).unref?.();
    }

    if (!shellOnlyMode) {
      // EventsWatcher — defer start so the preloading signal has time to reach
      // the renderer and render 'starting' before the watcher processes historical
      // events and potentially fires signalReady() (which sends 'ready').
      // T011: SDK-backed processes (sdk) supply their own event source
      // (session.on → normalized CopilotEvent); others use the file watcher.
      const watcher = proc.createEventSource ? proc.createEventSource() : eventSourceFactory.create(sessionId);
      agentWatchers.set(ck, watcher);
      const userInputTools = new UserInputToolTracker();

      if (activeBackend.name === 'sdk' || activeBackend.name === 'copilot-sdk' || activeBackend.name === 'ui-server') {
        setTimeout(signalReady, 50);
      }

      const watcherCallback = (event: CopilotEvent, isHistorical: boolean) => {
        // Ready detection works on ALL events (historical + new) so both
        // detection paths (first turn_end and "Environment loaded") remain functional.
        if (!hasSignalledReady && (event.type === 'assistant.turn_end' || event.type === 'user.message')) {
          signalReady();
        }

        // Historical events (from a resumed session's existing events.jsonl) are
        // used for ready detection above but never forwarded to the renderer.
        // Forwarding them caused two bugs: (1) tool events before ready triggered
        // invalid starting→thinking transitions, and (2) turn/user events after
        // ready left the agent stuck in thinking with no matching turn_end.
        if (isHistorical) {
          skippedEventCount++;
          return;
        }

        // New events before ready are also skipped — the CLI is still loading.
        if (!hasSignalledReady) {
          skippedEventCount++;
          return;
        }

        // A stopped source may still have queued events. Never attribute those to its replacement.
        if (ptyProcesses.get(terminalKey)?.process !== proc) return;
        const eventSessionId = watcher.getSessionId();
        if (eventSessionId !== ptyProcesses.get(terminalKey)?.sessionId) return;
        let activity = handoffActivity.get(ck);
        if (!activity) {
          activity = { busy: false, tools: new Set(), interactions: new Set() };
          handoffActivity.set(ck, activity);
        }
        if (event.type === 'user.message' || event.type === 'assistant.turn_start') activity.busy = true;
        if (event.type === 'session.idle') activity.busy = false;
        if (event.type === 'tool.execution_start') activity.tools.add(String(event.data.toolCallId));
        if (event.type === 'tool.execution_complete') activity.tools.delete(String(event.data.toolCallId));
        if (['user_input', 'exit_plan_mode', 'elicitation', 'permission'].some((prefix) => event.type === `${prefix}.requested`)) {
          activity.interactions.add(`${event.type.split('.')[0]}:${String(event.data.requestId ?? '')}`);
        }
        if (['user_input', 'exit_plan_mode', 'elicitation', 'permission'].some((prefix) => event.type === `${prefix}.completed`)) {
          activity.interactions.delete(`${event.type.split('.')[0]}:${String(event.data.requestId ?? '')}`);
        }
        handoffs.observe({ officeId, agentId, sourceSessionId: eventSessionId }, event);

        // Forward tool events
        if (event.type === 'tool.execution_start') {
          const d = event.data as { toolCallId: string; toolName: string; arguments: Record<string, unknown> };
          console.log(`[TermServer] Forwarding tool_start for ${ck}: ${d.toolName}`);
          send({ type: 'copilot-tool-start', agentId, toolName: d.toolName, toolId: d.toolCallId, status: formatToolStatus(d.toolName, d.arguments) });
          // spec 015: node-pty/degraded path — there is no SDK `user_input.requested`
          // event, so surface the ask_user payload best-effort from the tool arguments
          // IN ADDITION to the unchanged copilot-tool-start above (requestId unavailable).
          // buildAskUserRelay returns null unless this is an ask_user on the node-pty
          // backend, so SDK-backed sessions never double-emit copilot-ask-user here.
          const askRelay = buildAskUserRelay(event, activeBackend.name);
          if (askRelay) {
            send({ type: 'copilot-ask-user', agentId, toolId: askRelay.toolId, requestId: askRelay.requestId, question: askRelay.question, options: askRelay.options, freeform: askRelay.freeform });
          }
          // Plan mode (node-pty/degraded path): surface the plan payload best-effort from
          // the exit_plan_mode tool arguments IN ADDITION to copilot-tool-start above
          // (requestId unavailable → render-only; approval resolves in the local TUI).
          const planRelayTool = buildPlanRelay(event, activeBackend.name);
          if (planRelayTool) {
            send({ type: 'copilot-plan', agentId, toolId: planRelayTool.toolId, requestId: planRelayTool.requestId, summary: planRelayTool.summary, planContent: planRelayTool.planContent, actions: planRelayTool.actions, recommendedAction: planRelayTool.recommendedAction });
          }
        } else if (event.type === 'user_input.requested') {
          // spec 015: SDK-backed session — `ask_user` is the SDK user-input
          // interaction. The payload arrives natively. Emit copilot-tool-start with
          // the same static status the node-pty path uses (FR-016) PLUS the dedicated
          // copilot-ask-user carrying the requestId single-resolution key.
          const askRelay = buildAskUserRelay(event, activeBackend.name);
          if (askRelay) {
            console.log(`[TermServer] Forwarding ask_user (user_input.requested) for ${ck}: requestId=${askRelay.requestId}, ${askRelay.options.length} option(s)`);
            askRelay.toolId = userInputTools.start(askRelay.requestId, askRelay.toolId);
            send({ type: 'copilot-tool-start', agentId, toolName: 'ask_user', toolId: askRelay.toolId, status: 'Waiting for your answer' });
            send({ type: 'copilot-ask-user', agentId, toolId: askRelay.toolId, requestId: askRelay.requestId, question: askRelay.question, options: askRelay.options, freeform: askRelay.freeform });
          }
        } else if (event.type === 'user_input.completed') {
          // spec 015 (hardening h1): the SDK signals a resolved ask_user interaction.
          // Forward it ALWAYS (outside the viewer gate, next to user_input.requested)
          // so the main-process Teams consumer can PRECISELY clear a locally-answered
          // question by requestId instead of relying on a "any subsequent event" heuristic.
          const d = (event.data ?? {}) as { requestId?: unknown };
          const completedRequestId = d.requestId != null ? String(d.requestId) : '';
          console.log(`[TermServer] Forwarding ask_user complete (user_input.completed) for ${ck}: requestId=${completedRequestId}`);
          send({ type: 'copilot-ask-user-complete', agentId, requestId: completedRequestId });
          const toolId = userInputTools.complete(completedRequestId);
          if (toolId !== undefined) {
            send({ type: 'copilot-tool-complete', agentId, toolId, success: true });
          }
        } else if (event.type === 'exit_plan_mode.requested') {
          // Plan mode (SDK-backed): the ephemeral request carries the plan payload
          // natively (incl. the requestId single-resolution key). Emit copilot-tool-start
          // for status parity plus the dedicated copilot-plan carrying the plan content
          // and available actions so the Teams consumer can relay + resolve it.
          const planRelay = buildPlanRelay(event, activeBackend.name);
          if (planRelay) {
            console.log(`[TermServer] Forwarding plan (exit_plan_mode.requested) for ${ck}: requestId=${planRelay.requestId}, ${planRelay.actions.length} action(s)`);
            send({ type: 'copilot-tool-start', agentId, toolName: 'exit_plan_mode', toolId: planRelay.toolId, status: 'Awaiting plan approval' });
            send({ type: 'copilot-plan', agentId, toolId: planRelay.toolId, requestId: planRelay.requestId, summary: planRelay.summary, planContent: planRelay.planContent, actions: planRelay.actions, recommendedAction: planRelay.recommendedAction });
          }
        } else if (event.type === 'exit_plan_mode.completed') {
          // Plan mode resolved (SDK-backed) — mirrors user_input.completed. Forward
          // ALWAYS (outside the viewer gate) so the Teams consumer can PRECISELY clear a
          // locally-approved plan by requestId (first-resolver-wins).
          const d = (event.data ?? {}) as { requestId?: unknown; approved?: unknown; selectedAction?: unknown; feedback?: unknown };
          const completedRequestId = d.requestId != null ? String(d.requestId) : '';
          console.log(`[TermServer] Forwarding plan complete (exit_plan_mode.completed) for ${ck}: requestId=${completedRequestId}, approved=${d.approved}`);
          send({ type: 'copilot-plan-complete', agentId, requestId: completedRequestId, approved: Boolean(d.approved), selectedAction: d.selectedAction != null ? String(d.selectedAction) : undefined, feedback: d.feedback != null ? String(d.feedback) : undefined });
        } else if (event.type === 'elicitation.requested') {
          // ask_user elicitation (SDK/native-bridge): the structured multi-field form. The
          // payload arrives natively (incl. the requestId single-resolution key). Emit
          // copilot-tool-start for status parity (same label as ask_user) PLUS the dedicated
          // copilot-elicitation carrying the normalized fields so the Teams consumer can
          // relay + resolve it. url-mode elicitations relay with empty fields (render-only).
          const elicitRelay = buildElicitationRelay(event);
          if (elicitRelay) {
            console.log(`[TermServer] Forwarding elicitation (elicitation.requested) for ${ck}: requestId=${elicitRelay.requestId}, mode=${elicitRelay.mode}, ${elicitRelay.fields.length} field(s)`);
            // Only emit copilot-tool-start when a real tool call backs this elicitation.
            // MCP-server-initiated elicitations carry no toolCallId; a tool-start with an
            // empty toolId would register an active tool that never completes (no matching
            // tool.execution_complete), pinning the agent at "Waiting for your answer".
            if (elicitRelay.toolId) {
              userInputTools.start(elicitRelay.requestId, elicitRelay.toolId);
              send({ type: 'copilot-tool-start', agentId, toolName: 'ask_user', toolId: elicitRelay.toolId, status: 'Waiting for your answer' });
            }
            send({ type: 'copilot-elicitation', agentId, toolId: elicitRelay.toolId, requestId: elicitRelay.requestId, message: elicitRelay.message, mode: elicitRelay.mode, fields: elicitRelay.fields });
          }
        } else if (event.type === 'elicitation.completed') {
          // Elicitation resolved (mirrors user_input.completed). Forward ALWAYS (outside the
          // viewer gate) so the Teams consumer can PRECISELY clear a locally-answered form by
          // requestId (first-resolver-wins).
          const d = (event.data ?? {}) as { requestId?: unknown; action?: unknown };
          const completedRequestId = d.requestId != null ? String(d.requestId) : '';
          console.log(`[TermServer] Forwarding elicitation complete (elicitation.completed) for ${ck}: requestId=${completedRequestId}, action=${d.action}`);
          send({ type: 'copilot-elicitation-complete', agentId, requestId: completedRequestId, action: d.action != null ? String(d.action) : '' });
          const toolId = userInputTools.complete(completedRequestId);
          if (toolId !== undefined) {
            send({ type: 'copilot-tool-complete', agentId, toolId, success: d.action === 'accept' });
          }
        } else if (event.type === 'tool.execution_complete') {
          const d = event.data as { toolCallId: string; success: boolean };
          console.log(`[TermServer] Forwarding tool_complete for ${ck}: ${d.toolCallId}`);
          send({ type: 'copilot-tool-complete', agentId, toolId: d.toolCallId, success: d.success });
        }

        if (event.type === 'assistant.turn_end') {
          console.log(`[TermServer] Forwarding turn_end for ${ck}`);
          for (const targetOfficeId of officesForTerminal(officeId, agentId, terminalKey)) {
            agentInTurn.set(compositeKey(targetOfficeId, agentId), false);
            send({ type: 'copilot-turn-end', agentId, officeId: targetOfficeId });
          }
        } else if (event.type === 'assistant.turn_start') {
          agentInTurn.set(ck, true);
          console.log(`[TermServer] Forwarding turn_start for ${ck}`);
          send({ type: 'copilot-turn-start', agentId });
        } else if (event.type === 'user.message') {
          let rawUserText = '';
          {
            const d = (event.data ?? {}) as Record<string, unknown>;
            const raw = d.content || d.message || d.text || d.input || d.prompt || d.body || '';
            rawUserText = String(raw);
          }
          console.log(`[TermServer] Forwarding user_message for ${ck}, data keys: ${JSON.stringify(Object.keys(event.data || {}))}`);
          send({ type: 'copilot-user-message', agentId, text: rawUserText });

          // Auto-set the title in the owning office and every transferred alias.
          const d = event.data as Record<string, unknown>;
          const msgText = d?.content || d?.message || d?.text || d?.input || d?.prompt || d?.body || '';
          const raw = String(msgText).trim();
          for (const targetOfficeId of officesForTerminal(officeId, agentId, terminalKey)) {
            const targetCk = compositeKey(targetOfficeId, agentId);
            const targetData = getOfficeSession(targetOfficeId);
            const existing = targetData.sessionMeta.get(agentId);
            const existingTitle = typeof existing?.title === 'string' ? existing.title.trim() : '';
            if (existingTitle) {
              hasAutoTitled.add(targetCk);
            } else if (raw) {
              const title = raw.length > 80 ? raw.slice(0, 77) + '...' : raw;
              const meta = existing || { title: '' };
              meta.title = title;
              targetData.sessionMeta.set(agentId, meta);
              void saveOfficeSessionFile(targetOfficeId);
              hasAutoTitled.add(targetCk);
              console.log(`[TermServer] Auto-titled ${targetCk}: "${title}"`);
              send({ type: 'session-meta-updated', agentId, officeId: targetOfficeId, meta: { ...meta } });
            } else {
              hasAutoTitled.delete(targetCk);
            }
          }
        } else if (event.type === 'subagent.started') {
          const d = event.data as { toolCallId?: string; agentName?: string; agentDisplayName?: string };
          console.log(`[TermServer] Subagent started for ${ck}: ${d.agentName ?? 'unknown'} (toolCallId: ${d.toolCallId ?? '?'})`);
        } else if (event.type === 'subagent.completed') {
          const d = event.data as { toolCallId?: string; agentName?: string };
          console.log(`[TermServer] Subagent completed for ${ck}: ${d.agentName ?? 'unknown'} (toolCallId: ${d.toolCallId ?? '?'})`);
        } else if (event.type === 'subagent.failed') {
          const d = event.data as { toolCallId?: string; agentName?: string; error?: string };
          console.log(`[TermServer] Subagent FAILED for ${ck}: ${d.agentName ?? 'unknown'} (toolCallId: ${d.toolCallId ?? '?'}, error: ${d.error ?? 'unknown'})`);
        }

        // Sub-agent lifecycle events are critical for fleet tracking and must always
        // be forwarded, even without an active terminal viewer. This matches how
        // copilot-tool-start / copilot-tool-complete are already sent unconditionally.
        // Without this, FleetTracker goes silent when MeetingScene cleanup detaches
        // the viewer before FleetTracker can re-attach it.
        const isFleetCriticalEvent =
          event.type.startsWith('subagent.') ||
          event.type === 'system.notification' ||
          (event.type === 'tool.execution_start' && (event.data as { toolName?: string })?.toolName === 'task');

        if (isFleetCriticalEvent || hasActiveViewer(ck)) {
          send({ type: 'copilot-event', agentId, officeId, sessionId: ptyProcesses.get(terminalKey)?.sessionId, event });
        } else if (agentForwardKeys.has(ck) || [
          'user.message', 'assistant.message', 'assistant.turn_end', 'session.idle', 'session.error',
        ].includes(event.type)) {
          // Background Teams/voice consumers need replies without attaching a TUI
          // viewer. mainOnly keeps the ordinary conversation renderer unchanged.
          send({
            type: 'copilot-event', agentId, officeId,
            sessionId: ptyProcesses.get(terminalKey)?.sessionId, event, mainOnly: true,
            voiceOnly: !agentForwardKeys.has(ck),
          });
        } else {
          console.warn(`[TermServer] Dropped copilot-event ${event.type} for ${ck} — no active viewer (viewers: [${[...activeAgentViewers].join(', ')}])`);
        }
      };

      // Defer watcher start by 100ms so the 'preloading' IPC message has time to
      // reach the renderer and render 'starting' before the watcher processes
      // historical events and fires signalReady() (which sends 'ready').
      setTimeout(() => watcher.start(watcherCallback), 100);
    }

    // Batched PTY data output
    const MAX_PENDING_BYTES = 65536;
    let pendingData = '';
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const flushData = () => {
      flushTimer = null;
      if (pendingData && hasActiveViewer(ck)) {
        send({
          type: 'terminal-data',
          agentId,
          data: pendingData,
          officeId,
          sessionId: getOfficeSession(officeId).sessionIds.get(agentId),
        });
      }
      pendingData = '';
    };

    // ui-server: every agent in an office shares ONE host TUI (rawPty) whose bytes
    // only render the *foreground* session, yet all agents' onData callbacks fire.
    // Attribute the shared stream to exactly one agent (the office foreground) so
    // output can't leak into another session's scrollback/live view. An existing
    // foreground is never overwritten by a starting agent (see foregroundAfterStart).
    const isSharedHostBackend = activeBackend.name === 'ui-server';
    if (isSharedHostBackend) {
      officeForegroundCk.set(UI_SERVER_SHARED_HOST_ID, foregroundAfterStart(officeForegroundCk.get(UI_SERVER_SHARED_HOST_ID), ck));
    }

    proc.onData((data: string) => {
      if (isSharedHostBackend && !shouldForwardSharedHostData(ck, officeForegroundCk.get(UI_SERVER_SHARED_HOST_ID))) {
        return;
      }
      appendToScrollback(ck, data);
      // Ready signal from PTY output. Newer CLI builds do not always emit the old
      // "Environment loaded" marker, so accept either the legacy marker or the
      // interactive help footer that appears once startup finishes.
      if (!shellOnlyMode && activeBackend?.name === 'node-pty' && !hasSignalledReady) {
        const hasLegacyReadyMarker = data.includes('Environment loaded');
        const hasInteractiveFooter = data.includes('/ commands') || data.includes('? help');
        if (hasLegacyReadyMarker || hasInteractiveFooter) {
          console.log(`[TermServer] Ready signal for ${ck}: PTY marker detected`);
          signalReady();
        }
      }
      if (!hasActiveViewer(ck)) return;
      pendingData += data;
      if (pendingData.length >= MAX_PENDING_BYTES) {
        if (flushTimer) clearTimeout(flushTimer);
        flushData();
      } else if (!flushTimer) {
        flushTimer = setTimeout(flushData, 16);
      }
    });

    proc.onExit(({ exitCode }: { exitCode: number }) => {
      unregisterPty(proc.pid);
      // Fail any caller still waiting for this session to become ready — unless
      // a newer process already took over this terminal key (kill-then-relaunch).
      const currentEntry = ptyProcesses.get(terminalKey);
      if (!currentEntry || currentEntry.process === proc) {
        agentReadyWaiters.settle(ck, new Error(`Copilot session for ${ck} exited before it was ready (code ${exitCode})`));
      }
      // Identity guard: only tear down the shared per-agent (ck / terminalKey) state
      // if THIS process is still the registered one. A kill-then-relaunch under the
      // same composite key (e.g. spec 020 restore-session) can start a new PTY before
      // this old process's async onExit fires; without this guard the stale exit would
      // delete the *new* session's tracking entries and orphan it.
      if (ptyProcesses.get(terminalKey)?.process === proc) {
        send({
          type: 'terminal-exit',
          agentId,
          exitCode,
          officeId,
          sessionId: getOfficeSession(officeId).sessionIds.get(agentId),
        });
        ptyProcesses.delete(terminalKey);
        activeAgentViewers.delete(ck);
        clearForegroundIf(officeId, ck);
        agentScrollbackBuffers.delete(ck);
        agentScrollbackBytes.delete(ck);
        agentReadyState.delete(ck);
        agentInTurn.delete(ck);
        pendingPreseededPrompts.delete(ck);
        const w = agentWatchers.get(ck);
        if (w) { w.stop(); agentWatchers.delete(ck); }
      }
      // spec 015 hardening (h3): GC any pending ask_user resolvers owned by this
      // session so an agent torn down mid-question can't leak an unresolved resolver.
      // Session-scoped (not ck-scoped) — safe to run unconditionally for the dead id.
      const dropped = clearPendingUserInputForSession(sessionId);
      if (dropped > 0) {
        console.log(`[TermServer] Cleared ${dropped} pending ask_user interaction(s) for exited session ${sessionId} (${ck})`);
      }
      // Same GC for plan-mode approvals: an agent torn down mid-plan must not leak an
      // unresolved exit_plan_mode resolver.
      const droppedPlans = clearPendingPlanApprovalForSession(sessionId);
      if (droppedPlans > 0) {
        console.log(`[TermServer] Cleared ${droppedPlans} pending plan approval(s) for exited session ${sessionId} (${ck})`);
      }
      // Same GC for ask_user elicitations: an agent torn down mid-form must not leak an
      // unresolved onElicitationRequest resolver.
      const droppedElicitations = clearPendingElicitationForSession(sessionId);
      if (droppedElicitations > 0) {
        console.log(`[TermServer] Cleared ${droppedElicitations} pending elicitation(s) for exited session ${sessionId} (${ck})`);
      }
    });

    if (!shellOnlyMode && activeBackend.name === 'node-pty') {
      // Start copilot CLI
      setTimeout(() => {
        const yoloFlag = yoloEnabled ? ' --yolo' : '';
        const extraParams = additionalParams ? ` ${additionalParams}` : '';
        console.log(`[TermServer] Starting copilot --session-id for ${ck}: ${sessionId}${yoloEnabled ? ' (yolo)' : ''}${additionalParams ? ` (params: ${additionalParams})` : ''}`);
        proc.write(`copilot --session-id=${sessionId} --no-auto-update${yoloFlag}${extraParams}\r`);
      }, 500);
    }

    return { success: true, pid: proc.pid, sessionId };
  } catch (error) {
    return { success: false, error: String(error) };
  }
}

// ── Message Handler ─────────────────────────────────────────────

async function handleMessage(msg: MainToServer): Promise<void> {
  if (msg.type === 'handoff') {
    try {
      handoffs.assertAvailable();
      let record: HandoffRecord | undefined;
      if (msg.action === 'query') {
        let eligible = false;
        let reason: string | undefined;
        if (msg.target) {
          record = handoffs.get(msg.target);
          try {
            handoffPreflight(msg.target);
            eligible = !handoffs.locked(msg.target);
          } catch (error) {
            reason = error instanceof Error ? error.message : String(error);
          }
        }
        send({ type: 'response', requestId: msg.requestId, result: {
          success: true, records: handoffs.list(), record, eligible, reason,
        } });
        return;
      }
      if (msg.action === 'reserve') {
        if (!msg.target) throw new Error('Missing handoff target.');
        record = handoffs.reserve(msg.target);
      } else {
        if (!msg.operationId) throw new Error('Missing handoff operation ID.');
        if (msg.action === 'run' || msg.action === 'retry') {
          handoffs.run(msg.operationId, msg.action === 'retry', msg.confirmUncertainDelivery === true);
        }
        else if (msg.action === 'seed') {
          // Acknowledge before the model request; final state arrives through progress.
          void handoffs.seed(msg.operationId).catch((error: unknown) =>
            handoffs.fail(msg.operationId!, error instanceof Error ? error.message : String(error)));
        } else if (msg.action === 'abort') handoffs.abort(msg.operationId);
        else if (msg.action === 'fail') handoffs.fail(msg.operationId, msg.error ?? 'Handoff coordination failed.', msg.finalizationOnly);
      }
      send({ type: 'response', requestId: msg.requestId, result: { success: true, record } });
    } catch (error) {
      send({ type: 'response', requestId: msg.requestId, result: {
        success: false, error: error instanceof Error ? error.message : String(error),
      } });
    }
    return;
  }
  const mutatedOffice = 'officeId' in msg ? msg.officeId : 'fromOfficeId' in msg ? msg.fromOfficeId : undefined;
  const locked = handoffs.list().some((record) => handoffs.locked(record)
    && (!mutatedOffice || record.officeId === mutatedOffice
      || (msg.type === 'transfer-session' && record.officeId === msg.toOfficeId))
    && (!('agentId' in msg) || record.agentId === msg.agentId));
  // Keep the native TUI usable for manual consent/answers while generation runs.
  // A new human prompt cancels generation; a changed session fails identity checks before rotation.
  const manualGenerationInput = msg.type === 'write'
    && !/\/(?:new|clear)\b/.test(msg.data)
    && handoffs.get({ officeId: msg.officeId, agentId: msg.agentId })?.stage === 'generating';
  if (locked && ['write', 'submit-prompt', 'run-control-command', 'kill', 'reset-session', 'restore-session',
    'reset-all-sessions', 'refresh-office-backend', 'set-session-id', 'delete-office-session', 'transfer-session',
    'clear-session-history', 'set-session-meta', 'pop-out', 'set-yolo', 'set-additional-params'].includes(msg.type) && !manualGenerationInput) {
    if ('requestId' in msg) send({ type: 'response', requestId: msg.requestId,
      result: { success: false, error: 'Handoff owns this session. Wait for completion or resolve its recovery state.' } });
    return;
  }
  if (locked && (msg.type === 'start' || msg.type === 'activate')
    && ((msg.type === 'start' && msg.preseededPrompt) || !getTerminalKey(msg.officeId, msg.agentId))) {
    send({ type: 'response', requestId: msg.requestId, result: { success: false, error: 'Handoff is rotating this session.' } });
    return;
  }
  switch (msg.type) {
    case 'start': {
      const ck = compositeKey(msg.officeId, msg.agentId);
      // `result.reused` also covers callers coalesced onto a still-pending
      // fresh start. Capture actual pre-existence before starting so only a
      // genuinely pre-existing, unbridged TUI is eligible for replacement.
      const existingKeyBeforeStart = getTerminalKey(msg.officeId, msg.agentId);
      const hadExistingTerminal = !!(existingKeyBeforeStart && ptyProcesses.has(existingKeyBeforeStart));
      if (msg.deadline !== undefined && Date.now() >= msg.deadline) {
        send({ type: 'response', requestId: msg.requestId, result: { success: false, error: 'Startup request expired before execution.' } });
        break;
      }
      if (msg.requireInactive && (hadExistingTerminal || inFlightStarts.has(ck))) {
        send({ type: 'response', requestId: msg.requestId, result: {
          success: false, alreadyActive: true, error: 'Agent already has an active or starting session.',
        } });
        break;
      }
      // A main-process (background) start — the Teams ensure-online seam — must
      // never claim a renderer viewer. Renderer starts register through the
      // dual-key helper (R-002).
      if (!msg.background) addAgentViewer(ck, viewerMaps);
      let result: StartTerminalResult = await startTerminalForAgent(
        msg.officeId,
        msg.agentId,
        msg.workingDir,
        msg.cols,
        msg.rows,
        msg.preseededPrompt,
        msg.launchMode,
        msg.hostWorkingDir,
      );
      if (msg.deadline !== undefined && Date.now() >= msg.deadline) {
        const key = getTerminalKey(msg.officeId, msg.agentId) ?? ck;
        const process = ptyProcesses.get(key);
        if (!hadExistingTerminal && !result.reused && process && !hasActiveViewerForMaps(key, viewerMaps)) {
          if (killPtyProcess(process)) {
            ptyProcesses.delete(key);
            agentToTerminal.delete(ck);
          }
        }
        if (!hadExistingTerminal && !result.reused) send({ type: 'terminal-preload-status', agentId: msg.agentId, officeId: msg.officeId, status: 'failed' });
        send({ type: 'response', requestId: msg.requestId, result: {
          ...result, success: false, ready: false, error: 'Startup request expired before the backend became ready.',
        } });
        break;
      }
      if (result.success && msg.readyTimeoutMs && msg.readyTimeoutMs > 0) {
        const readyKey = getTerminalKey(msg.officeId, msg.agentId) ?? ck;
        const readyProc = ptyProcesses.get(readyKey);
        if (readyProc?.process.supportsProgrammaticControl !== true) {
          if (!hadExistingTerminal && !result.reused && readyProc && !hasActiveViewerForMaps(readyKey, viewerMaps)) {
            if (killPtyProcess(readyProc)) {
              ptyProcesses.delete(readyKey);
              agentToTerminal.delete(ck);
            }
          }
          if (!hadExistingTerminal && !result.reused) {
            send({ type: 'terminal-preload-status', agentId: msg.agentId, officeId: msg.officeId, status: 'failed' });
          }
          send({ type: 'response', requestId: msg.requestId, result: {
            ...result, success: false, ready: false, error: 'This terminal backend does not support programmatic session control.',
          } });
          break;
        }
        try {
          if (readyProc && typeof readyProc.process.whenReady === 'function') {
            // Native bridge readiness is live, not latched: a PTY can remain
            // alive while its extension reconnects after /clear or a socket loss.
            await readyProc.process.whenReady(Math.min(msg.readyTimeoutMs, Math.max(1, (msg.deadline ?? Infinity) - Date.now())));
            if (msg.deadline !== undefined && Date.now() >= msg.deadline) throw new Error('Session readiness deadline exceeded.');
            result = {
              ...result,
              sessionId: readyProc.process.getSessionId?.() ?? readyProc.sessionId,
              ready: true,
            };
          } else {
            await waitForAgentReady(readyKey, Math.min(msg.readyTimeoutMs, Math.max(1, (msg.deadline ?? Infinity) - Date.now())));
            if (msg.deadline !== undefined && Date.now() >= msg.deadline) throw new Error('Session readiness deadline exceeded.');
            result = { ...result, ready: true };
          }
        } catch (error) {
          result = { ...result, success: false, ready: false, error: String((error as Error)?.message ?? error) };
          const activeRecovery = unbridgedRecoveries.get(readyKey);
          if (activeRecovery) {
            result = await activeRecovery;
          } else if (
            hadExistingTerminal
            && (msg.deadline === undefined || Date.now() < msg.deadline)
            && readyProc
            && typeof readyProc.process.whenReady === 'function'
            && !hasActiveViewerForMaps(readyKey, viewerMaps)
          ) {
            const recovery = recoverUnbridgedTerminal(
              msg.officeId,
              msg.agentId,
              msg.workingDir,
              msg.cols,
              msg.rows,
              msg.preseededPrompt,
              msg.launchMode,
              msg.hostWorkingDir,
              ck,
              readyKey,
              readyProc,
              Math.min(msg.readyTimeoutMs, Math.max(1, (msg.deadline ?? Infinity) - Date.now())),
              result,
            );
            unbridgedRecoveries.set(readyKey, recovery);
            try {
              result = await recovery;
            } finally {
              if (unbridgedRecoveries.get(readyKey) === recovery) {
                unbridgedRecoveries.delete(readyKey);
              }
            }
          } else if (!hadExistingTerminal && readyProc && ptyProcesses.get(readyKey) === readyProc) {
            // Each native-bridge attempt uses a unique random terminal key, so
            // a failed fresh start must not remain as a zombie process.
            console.warn(`[TermServer] Killing freshly-spawned PTY for ${readyKey} after bridge-readiness timeout (pid ${readyProc.pid})`);
            if (killPtyProcess(readyProc)) {
              ptyProcesses.delete(readyKey);
              agentToTerminal.delete(ck);
            }
          }
        }
      }
      if (!result.success && !result.alreadyActive && !hadExistingTerminal && !result.reused) {
        send({ type: 'terminal-preload-status', agentId: msg.agentId, officeId: msg.officeId, status: 'failed' });
      }
      send({ type: 'response', requestId: msg.requestId, result });
      break;
    }

    case 'write': {
      const key = getTerminalKey(msg.officeId, msg.agentId);
      const proc = key ? ptyProcesses.get(key) : null;
      if (proc) {
        proc.process.write(msg.data);
        send({ type: 'response', requestId: msg.requestId, result: { success: true } });
      } else {
        const ck = compositeKey(msg.officeId, msg.agentId);
        const alias = agentToTerminal.get(ck);
        console.log(`[TermServer] WRITE FAILED — no PTY for ${ck} (alias=${alias ?? 'none'}, key=${key ?? 'none'}, ptyKeys=[${[...ptyProcesses.keys()].join(', ')}])`);
        send({ type: 'response', requestId: msg.requestId, result: { success: false, error: `No PTY for ${ck}` } });
      }
      break;
    }

    case 'submit-prompt': {
      // Programmatic prompt submission (e.g. Teams remote) through the backend's
      // atomic submit (SDK: session.send enqueue; native bridge: authenticated
      // extension). The raw node-pty backend has no programmatic session, so the
      // request fails explicitly — prompts are never injected as keystrokes.
      const key = getTerminalKey(msg.officeId, msg.agentId);
      const proc = key ? ptyProcesses.get(key) : null;
      if (proc) {
        // A programmatic submit implies a main-process consumer (Teams) is driving
        // this turn and needs the resulting assistant.message events, even if no
        // renderer is viewing the session. Enable forwarding here so it can't be
        // lost if the separate set-agent-forwarding message was dropped (e.g. across
        // a terminal-server reconnect); this rides the reliable request path.
        agentForwardKeys.add(compositeKey(msg.officeId, msg.agentId));
        const backendProc = proc.process;
        if (typeof backendProc.submitPrompt !== 'function') {
          const error = programmaticInputUnsupportedError('prompt');
          console.warn(`[TermServer] SUBMIT-PROMPT REJECTED for ${compositeKey(msg.officeId, msg.agentId)}: ${error}`);
          send({ type: 'response', requestId: msg.requestId, result: { success: false, error } });
          break;
        }
        // Await the submit so the caller learns whether the agent actually
        // accepted the prompt.
        try {
          await backendProc.submitPrompt(msg.prompt, msg.label);
        } catch (error) {
          const ck = compositeKey(msg.officeId, msg.agentId);
          const message = String((error as Error)?.message ?? error);
          console.warn(`[TermServer] SUBMIT-PROMPT FAILED for ${ck}: ${message}`);
          send({ type: 'response', requestId: msg.requestId, result: { success: false, error: message } });
          break;
        }
        send({ type: 'response', requestId: msg.requestId, result: { success: true } });
      } else {
        const ck = compositeKey(msg.officeId, msg.agentId);
        console.log(`[TermServer] SUBMIT-PROMPT FAILED — no PTY for ${ck}`);
        send({ type: 'response', requestId: msg.requestId, result: { success: false, error: `No PTY for ${ck}` } });
      }
      break;
    }

    case 'run-control-command': {
      // Teams slash-command interception (`/compact`, `/usage`, `/model`). SDK-backed
      // and native-bridge backends execute the command through `session.rpc.*` and
      // return structured, postable data. The raw node-pty backend has no SDK
      // session, so the command is reported as unsupported (never typed).
      const key = getTerminalKey(msg.officeId, msg.agentId);
      const proc = key ? ptyProcesses.get(key) : null;
      if (!proc) {
        const ck = compositeKey(msg.officeId, msg.agentId);
        console.log(`[TermServer] RUN-CONTROL FAILED — no PTY for ${ck}`);
        send({ type: 'response', requestId: msg.requestId, result: { executed: false, error: `No PTY for ${ck}` } });
        break;
      }
      // Ensure any resulting events reach the main-process Teams consumer even
      // without a renderer viewer (mirrors submit-prompt).
      agentForwardKeys.add(compositeKey(msg.officeId, msg.agentId));
      const backendProc = proc.process;
      if (typeof backendProc.runControl === 'function') {
        try {
          const data = await backendProc.runControl({ command: msg.command, arg: msg.arg });
          send({ type: 'response', requestId: msg.requestId, result: { executed: true, via: 'sdk', data } });
        } catch (error) {
          send({ type: 'response', requestId: msg.requestId, result: { executed: false, error: String((error as Error)?.message ?? error) } });
        }
      } else {
        send({ type: 'response', requestId: msg.requestId, result: { executed: false, error: programmaticInputUnsupportedError('control') } });
      }
      break;
    }

    case 'submit-answer': {
      // spec 015: answer a pending ask_user interaction. Distinct from submit-prompt —
      // this resolves the pending user-input interaction, it does NOT enqueue a new
      // prompt. Native bridge → its extension over the broker. SDK backend →
      // handlePendingUserInput(requestId) (resolves the late onUserInputRequest
      // promise). node-pty backend → explicit failure (answers are never typed).
      const key = getTerminalKey(msg.officeId, msg.agentId);
      const proc = key ? ptyProcesses.get(key) : null;
      if (proc) {
        // A Teams answer resumes this turn; ensure its resulting events reach the
        // main-process Teams consumer even without a renderer viewer.
        agentForwardKeys.add(compositeKey(msg.officeId, msg.agentId));
        const backendProc = proc.process;
        const transport = answerTransport(backendProc);
        if (transport === 'bridge') {
          // Native bridge and UI-server own their request-aware answer transport.
          try {
            await backendProc.submitAnswer!({
              requestId: msg.answerRequestId,
              answer: msg.answer,
              wasFreeform: msg.wasFreeform,
            });
            send({ type: 'response', requestId: msg.requestId, result: { success: true } });
          } catch (error) {
            const message = String((error as Error)?.message ?? error);
            console.warn(`[TermServer] submit-answer via backend failed for ${compositeKey(msg.officeId, msg.agentId)} (answerRequestId="${msg.answerRequestId ?? ''}"): ${message}`);
            send({ type: 'response', requestId: msg.requestId, result: { success: false, error: message } });
          }
        } else if (transport === 'sdk') {
          // SDK backend: resolve the session's single pending interaction.
          // The resolver is correlated by sessionId (the onUserInputRequest callback
          // carries no requestId — see terminal-backend module header); answerRequestId
          // is the event-derived id, kept for diagnostics only.
          const resolved = handlePendingUserInput(proc.sessionId, { answer: msg.answer, wasFreeform: msg.wasFreeform });
          if (!resolved) {
            console.warn(`[TermServer] submit-answer: no pending user-input for session="${proc.sessionId}" (answerRequestId="${msg.answerRequestId ?? ''}", ${compositeKey(msg.officeId, msg.agentId)}) — no-op (already resolved or unknown)`);
          }
          // FR (hardening h2): report the REAL outcome so the caller (Teams consumer)
          // can keep the question open + re-prompt instead of silently dropping the
          // reply when the resolver was missing (transient/ownership mismatch).
          send({ type: 'response', requestId: msg.requestId, result: { success: resolved, error: resolved ? undefined : 'no pending user-input to resolve' } });
        } else {
          // node-pty backend: no programmatic session to resolve the interaction.
          const error = programmaticInputUnsupportedError('answer');
          console.warn(`[TermServer] SUBMIT-ANSWER REJECTED for ${compositeKey(msg.officeId, msg.agentId)}: ${error}`);
          send({ type: 'response', requestId: msg.requestId, result: { success: false, error } });
        }
      } else {
        const ck = compositeKey(msg.officeId, msg.agentId);
        console.log(`[TermServer] SUBMIT-ANSWER FAILED — no PTY for ${ck}`);
        send({ type: 'response', requestId: msg.requestId, result: { success: false, error: `No PTY for ${ck}` } });
      }
      break;
    }

    case 'submit-plan-decision': {
      // Plan mode: approve/reject a pending exit_plan_mode interaction from Teams.
      // SDK backend → handlePendingPlanApproval(sessionId) resolves the blocked
      // onExitPlanModeRequest handler. node-pty backend → render-only: there is no SDK
      // responder, so report failure so the Teams consumer keeps the plan resolvable in-app.
      const key = getTerminalKey(msg.officeId, msg.agentId);
      const proc = key ? ptyProcesses.get(key) : null;
      if (proc) {
        // A plan decision resumes this turn; ensure its resulting events reach the
        // main-process Teams consumer even without a renderer viewer.
        agentForwardKeys.add(compositeKey(msg.officeId, msg.agentId));
        const backendProc = proc.process;
        if (typeof backendProc.submitPlanDecision === 'function') {
          // Native bridge: resolve the extension's blocked plan decision over the
          // authenticated broker and report the real outcome.
          try {
            await backendProc.submitPlanDecision({
              requestId: msg.planRequestId,
              approved: msg.approved,
              selectedAction: msg.selectedAction,
              feedback: msg.feedback,
            });
            send({ type: 'response', requestId: msg.requestId, result: { success: true } });
          } catch (error) {
            const message = String((error as Error)?.message ?? error);
            console.warn(`[TermServer] submit-plan-decision via bridge failed for ${compositeKey(msg.officeId, msg.agentId)}: ${message}`);
            send({ type: 'response', requestId: msg.requestId, result: { success: false, error: message } });
          }
        } else if (answerTransport(backendProc) === 'sdk') {
          const resolved = handlePendingPlanApproval(proc.sessionId, {
            approved: msg.approved,
            selectedAction: msg.selectedAction,
            feedback: msg.feedback,
          });
          if (!resolved) {
            console.warn(`[TermServer] submit-plan-decision: no pending plan approval for session="${proc.sessionId}" (${compositeKey(msg.officeId, msg.agentId)}) — no-op (already resolved or unknown)`);
          }
          send({ type: 'response', requestId: msg.requestId, result: { success: resolved, error: resolved ? undefined : 'no pending plan approval to resolve' } });
        } else {
          console.warn(`[TermServer] submit-plan-decision: node-pty backend for ${compositeKey(msg.officeId, msg.agentId)} — plan approval must be resolved in the local TUI (render-only)`);
          send({ type: 'response', requestId: msg.requestId, result: { success: false, error: 'plan approval is not resolvable from Teams on the node-pty backend' } });
        }
      } else {
        const ck = compositeKey(msg.officeId, msg.agentId);
        console.log(`[TermServer] SUBMIT-PLAN-DECISION FAILED — no PTY for ${ck}`);
        send({ type: 'response', requestId: msg.requestId, result: { success: false, error: `No PTY for ${ck}` } });
      }
      break;
    }

    case 'submit-elicitation': {
      // ask_user elicitation: answer a pending structured form from Teams. Native bridge →
      // its extension resolves the blocked onElicitationRequest over the broker. SDK backend
      // → handlePendingElicitation(sessionId) resolves the blocked handler. node-pty backend
      // → explicit failure (forms are never typed as keystrokes).
      const key = getTerminalKey(msg.officeId, msg.agentId);
      const proc = key ? ptyProcesses.get(key) : null;
      if (proc) {
        // A form answer resumes this turn; ensure its resulting events reach the
        // main-process Teams consumer even without a renderer viewer.
        agentForwardKeys.add(compositeKey(msg.officeId, msg.agentId));
        const backendProc = proc.process;
        const transport = elicitationTransport(backendProc);
        if (transport === 'bridge') {
          // Native bridge: resolve the extension's blocked elicitation over the broker.
          try {
            await backendProc.submitElicitation!({
              requestId: msg.elicitationRequestId,
              action: msg.action,
              content: msg.content,
            });
            send({ type: 'response', requestId: msg.requestId, result: { success: true } });
          } catch (error) {
            const message = String((error as Error)?.message ?? error);
            console.warn(`[TermServer] submit-elicitation via bridge failed for ${compositeKey(msg.officeId, msg.agentId)} (elicitationRequestId="${msg.elicitationRequestId ?? ''}"): ${message}`);
            send({ type: 'response', requestId: msg.requestId, result: { success: false, error: message } });
          }
        } else if (transport === 'sdk') {
          // SDK backend: resolve the session's single pending elicitation (keyed by sessionId).
          const resolved = handlePendingElicitation(proc.sessionId, {
            action: msg.action,
            ...(msg.content ? { content: msg.content } : {}),
          });
          if (!resolved) {
            console.warn(`[TermServer] submit-elicitation: no pending elicitation for session="${proc.sessionId}" (elicitationRequestId="${msg.elicitationRequestId ?? ''}", ${compositeKey(msg.officeId, msg.agentId)}) — no-op (already resolved or unknown)`);
          }
          send({ type: 'response', requestId: msg.requestId, result: { success: resolved, error: resolved ? undefined : 'no pending elicitation to resolve' } });
        } else {
          // node-pty backend: no programmatic session to resolve the interaction.
          const error = programmaticInputUnsupportedError('answer');
          console.warn(`[TermServer] SUBMIT-ELICITATION REJECTED for ${compositeKey(msg.officeId, msg.agentId)}: ${error}`);
          send({ type: 'response', requestId: msg.requestId, result: { success: false, error } });
        }
      } else {
        const ck = compositeKey(msg.officeId, msg.agentId);
        console.log(`[TermServer] SUBMIT-ELICITATION FAILED — no PTY for ${ck}`);
        send({ type: 'response', requestId: msg.requestId, result: { success: false, error: `No PTY for ${ck}` } });
      }
      break;
    }

    case 'set-agent-forwarding': {
      // Teams remote: keep copilot-event flowing to main-process consumers for an
      // agent even when no renderer is viewing it, so replies can be posted back.
      const ck = compositeKey(msg.officeId, msg.agentId);
      if (msg.enabled) agentForwardKeys.add(ck);
      else agentForwardKeys.delete(ck);
      break;
    }

    case 'resize': {
      const key = getTerminalKey(msg.officeId, msg.agentId);
      const proc = key ? ptyProcesses.get(key) : null;
      if (proc) proc.process.resize(msg.cols, msg.rows);
      break;
    }

    case 'set-yolo': {
      yoloEnabled = msg.enabled;
      console.log(`[TermServer] YOLO mode ${yoloEnabled ? 'ENABLED' : 'disabled'}`);
      try {
        await terminalBackend?.setYolo?.(yoloEnabled);
        send({ type: 'response', requestId: msg.requestId, result: { success: true } });
      } catch (error) {
        const message = String(error);
        console.error(`[TermServer] Failed to apply YOLO mode to active sessions: ${message}`);
        send({ type: 'response', requestId: msg.requestId, result: { success: false, error: message } });
      }
      break;
    }

    case 'set-additional-params': {
      additionalParams = (msg.params ?? '').trim();
      console.log(`[TermServer] Additional params ${additionalParams ? `set: ${additionalParams}` : 'cleared'}`);
      break;
    }

    case 'kill': {
      const ck = compositeKey(msg.officeId, msg.agentId);
      const key = getTerminalKey(msg.officeId, msg.agentId);
      const proc = key ? ptyProcesses.get(key) : null;
      if (proc) {
        try {
          killPtyProcess(proc);
          ptyProcesses.delete(key!);
          agentToTerminal.delete(ck);
          clearForegroundIf(msg.officeId, ck);
          // Archive old session ID and clear it so next start generates a fresh one
          archiveSessionId(msg.officeId, msg.agentId);
          const officeData = getOfficeSession(msg.officeId);
          officeData.sessionIds.delete(msg.agentId);
          await saveOfficeSessionFile(msg.officeId);
          // Stop event watcher
          const w = agentWatchers.get(ck);
          if (w) { w.stop(); agentWatchers.delete(ck); }
          agentReadyState.delete(ck);
          agentInTurn.delete(ck);
          pendingPreseededPrompts.delete(ck);
          send({ type: 'response', requestId: msg.requestId, result: { success: true } });
        } catch (error) {
          send({ type: 'response', requestId: msg.requestId, result: { success: false, error: String(error) } });
        }
      } else {
        send({ type: 'response', requestId: msg.requestId, result: { success: false, error: 'No terminal for this agent' } });
      }
      break;
    }

    case 'attach': {
      const ck = compositeKey(msg.officeId, msg.agentId);
      console.log(`[TermServer] Attaching viewer for ${ck}`);
      // Dual-key invariant (R-002): for transferred fleet sessions, this also
      // marks the original terminal key so PTY/event closures bound to the
      // source composite key continue forwarding. See agent-viewers.ts.
      const { aliasKey } = addAgentViewer(ck, viewerMaps);
      if (aliasKey) {
        console.log(`[TermServer] Also marking original key ${aliasKey} as active viewer (transferred session)`);
      }

      // Bring this agent's session to the foreground of its office's hosted TUI
      // runtime (ui-server only; other backends own a PTY per agent). Event
      // subscription (addAgentViewer above) is safe for many agents; the host
      // FOREGROUND (render + keyboard target) belongs to exactly ONE, so only a
      // genuine user-view attach (foreground === true) claims it — background
      // attaches can never steal the input target. Awaited so keystrokes never
      // race to the previous foreground agent; failure is non-fatal.
      const attachedKey = getTerminalKey(msg.officeId, msg.agentId);
      const attachedProc = attachedKey ? ptyProcesses.get(attachedKey) : null;
      const isSharedHost = !!attachedProc && typeof attachedProc.process.setForeground === 'function';
      if (isSharedHost && msg.foreground === true) {
        officeForegroundCk.set(UI_SERVER_SHARED_HOST_ID, ck);
        try {
          await attachedProc!.process.setForeground?.();
        } catch (err: unknown) {
          console.warn(`[lifecycle] setForeground failed for ${ck}: ${String(err)}`);
        }
      }
      const chunks = agentScrollbackBuffers.get(ck) || [];
      const rawScrollback = chunks.join('');
      send({ type: 'response', requestId: msg.requestId, result: { success: true, scrollback: rawScrollback } });
      break;
    }

    case 'detach': {
      const ck = compositeKey(msg.officeId, msg.agentId);
      console.log(`[TermServer] Detaching viewer for ${ck}`);
      // Pairs with addAgentViewer on attach: dual-key removal for transferred sessions.
      removeAgentViewer(ck, viewerMaps);
      break;
    }

    case 'activate': {
      // Spec 021 Phase 2 — atomic activation. One round-trip that ensures the
      // terminal exists, registers the viewer, and returns the authoritative
      // session payload. Faithfully composed from the same primitives as the
      // `start` + `attach` cases so behavior is identical.
      const ck = compositeKey(msg.officeId, msg.agentId);
      const existed = getTerminalKey(msg.officeId, msg.agentId) !== null;

      if (!existed) {
        // Cold path — mirror the `start` case bookkeeping (activeAgentViewers.add
        // happens via addAgentViewer below; startTerminalForAgent owns the rest).
        const startResult = await startTerminalForAgent(
          msg.officeId,
          msg.agentId,
          msg.workingDir,
          msg.cols,
          msg.rows,
          undefined,
          msg.launchMode,
          msg.hostWorkingDir,
        );
        if (!startResult.success) {
          const failure: ActivateResult = { success: false, error: startResult.error || 'terminal start failed' };
          send({ type: 'response', requestId: msg.requestId, result: failure });
          break;
        }
      }

      // Register the viewer (dual-key aware). Idempotent for the cold path.
      const { aliasKey } = addAgentViewer(ck, viewerMaps);
      if (aliasKey) {
        console.log(`[TermServer] Also marking original key ${aliasKey} as active viewer (transferred session)`);
      }

      // Bring this agent's session to the foreground of its office's hosted TUI
      // runtime (ui-server only; other backends own a PTY per agent). Event
      // subscription (addAgentViewer above) is safe for many agents; the host
      // FOREGROUND (render + keyboard target) belongs to exactly ONE, so only a
      // genuine user-view attach (foreground === true) claims it — background
      // attaches can never steal the input target. Awaited so keystrokes never
      // race to the previous foreground agent; failure is non-fatal.
      const attachedKey = getTerminalKey(msg.officeId, msg.agentId);
      const attachedProc = attachedKey ? ptyProcesses.get(attachedKey) : null;
      const isSharedHost = !!attachedProc && typeof attachedProc.process.setForeground === 'function';
      if (isSharedHost && msg.foreground === true) {
        officeForegroundCk.set(UI_SERVER_SHARED_HOST_ID, ck);
        try {
          await attachedProc!.process.setForeground?.();
        } catch (err: unknown) {
          console.warn(`[lifecycle] setForeground failed for ${ck}: ${String(err)}`);
        }
      }
      const officeData = getOfficeSession(msg.officeId);
      const result: ActivateResult = {
        success: true,
        existed,
        sessionId: officeData.sessionIds.get(msg.agentId) || null,
        title: officeData.sessionMeta.get(msg.agentId)?.title ?? null,
      };
      if (msg.needScrollback) {
        const chunks = agentScrollbackBuffers.get(ck) || [];
        result.scrollback = chunks.join('');
      }
      send({ type: 'response', requestId: msg.requestId, result });
      break;
    }

    case 'exists': {
      send({ type: 'response', requestId: msg.requestId, result: getTerminalKey(msg.officeId, msg.agentId) !== null });
      break;
    }

    case 'get-session-id': {
      const officeData = getOfficeSession(msg.officeId);
      send({ type: 'response', requestId: msg.requestId, result: officeData.sessionIds.get(msg.agentId) || null });
      break;
    }

    case 'set-session-id': {
      const normalized = msg.sessionId.trim().toLowerCase();
      const officeData = getOfficeSession(msg.officeId);
      const current = officeData.sessionIds.get(msg.agentId);
      const changed = !!normalized && current !== normalized;

      // Spec 007 defense-in-depth: reject if proposed id collides with
      // another agent's id in the same office. Prevents any future renderer
      // bug from re-introducing duplicate session ids in the persisted file
      // (cf. the parseSessionId greedy regex removed in spec 007).
      if (changed && normalized) {
        for (const [otherAgent, otherSid] of officeData.sessionIds) {
          if (otherAgent !== msg.agentId && otherSid === normalized) {
            console.warn(`[TermServer] Rejected set-session-id ${normalized} for ${compositeKey(msg.officeId, msg.agentId)} — already in use by ${otherAgent}`);
            send({ type: 'response', requestId: msg.requestId, result: { success: false, error: 'sessionId already in use by another agent in this office' } });
            return;
          }
        }
      }

      if (changed) {
        archiveSessionId(msg.officeId, msg.agentId);
        officeData.sessionIds.set(msg.agentId, normalized);
        await saveOfficeSessionFile(msg.officeId);
        console.log(`[TermServer] Updated session ID for ${compositeKey(msg.officeId, msg.agentId)}: ${current ?? '(none)'} -> ${normalized}`);
      }

      const key = getTerminalKey(msg.officeId, msg.agentId);
      const proc = key ? ptyProcesses.get(key) : null;
      if (proc && changed) {
        proc.sessionId = normalized;
      }

      send({ type: 'response', requestId: msg.requestId, result: { success: true } });
      break;
    }

    case 'restore-session': {
      // Spec 020: restore/switch an agent's active session to a previously-archived
      // session. Reject-before-mutate — steps 1–3 make NO state change on failure.
      const ck = compositeKey(msg.officeId, msg.agentId);
      const officeData = getOfficeSession(msg.officeId);
      // Normalize the target the same way set-session-id does.
      const target = msg.sessionId.trim().toLowerCase();
      const current = officeData.sessionIds.get(msg.agentId);
      const history = officeData.sessionHistory.get(msg.agentId) || [];

      // (1) Target already current → no-op success. Checked BEFORE the history-
      // membership guard so a duplicate/late restore (whose target was already
      // promoted out of history by the first request) is still an idempotent no-op
      // rather than a spurious "not in history" error.
      if (current && current.trim().toLowerCase() === target) {
        send({ type: 'response', requestId: msg.requestId, result: { success: true, sessionId: current } });
        break;
      }

      // (2) Target must exist in this agent's history. Match on NORMALIZED ids so a
      // legacy / externally-edited entry whose stored id isn't canonical lowercase
      // still resolves; operate on the entry's exact stored id thereafter.
      const targetEntry = history.find((e) => e.id.trim().toLowerCase() === target);
      if (!targetEntry) {
        send({ type: 'response', requestId: msg.requestId, result: { success: false, error: 'target session not in history' } });
        break;
      }
      const targetId = targetEntry.id;

      // (3) Collision guard — reuse the set-session-id loop: reject an id already
      // active for another agent in the same office (no mutation).
      for (const [otherAgent, otherSid] of officeData.sessionIds) {
        if (otherAgent !== msg.agentId && otherSid.trim().toLowerCase() === target) {
          console.warn(`[TermServer] Rejected restore-session ${target} for ${ck} — already in use by ${otherAgent}`);
          send({ type: 'response', requestId: msg.requestId, result: { success: false, error: 'sessionId already in use by another agent in this office' } });
          return;
        }
      }

      // (4) Archive the CURRENT session (title snapshot BEFORE meta clear; dedupe — 019).
      archiveSessionId(msg.officeId, msg.agentId);

      // (5) Promote: remove the target from history (by its exact stored id),
      // capturing its title snapshot.
      const promoted = promoteHistoryEntry(history, targetId);
      officeData.sessionHistory.set(msg.agentId, history);

      // (6) Set the current pointer to the promoted session's exact id.
      officeData.sessionIds.set(msg.agentId, targetId);

      // (7) Restore the promoted entry's title into meta (legacy no-title clears it).
      const restoredTitle = promoted?.title ?? '';
      if (restoredTitle) officeData.sessionMeta.set(msg.agentId, { title: restoredTitle });
      else officeData.sessionMeta.delete(msg.agentId);
      hasAutoTitled.delete(ck);
      send({ type: 'session-meta-updated', agentId: msg.agentId, officeId: msg.officeId, meta: { title: restoredTitle } });

      // (8) Kill the existing PTY (if any) + clean up so the renderer's normal
      // attach/start flow relaunches `copilot --session-id=<target>`. Reuse the
      // kill/reset cleanup sequence — do NOT mutate proc.sessionId in place (that
      // keeps the OLD session running).
      const restoreKey = getTerminalKey(msg.officeId, msg.agentId);
      const restoreProc = restoreKey ? ptyProcesses.get(restoreKey) : null;
      if (restoreProc) {
        killPtyProcess(restoreProc);
        ptyProcesses.delete(restoreKey!);
        agentToTerminal.delete(ck);
        clearForegroundIf(msg.officeId, ck);
      }
      const restoreWatcher = agentWatchers.get(ck);
      if (restoreWatcher) { restoreWatcher.stop(); agentWatchers.delete(ck); }
      agentReadyState.delete(ck);
      agentInTurn.delete(ck);
      pendingPreseededPrompts.delete(ck);
      // Clear the outgoing session's scrollback so the restored session starts clean.
      agentScrollbackBuffers.delete(ck);
      agentScrollbackBytes.delete(ck);

      // Best-effort resume (FR-013): the CLI resume is not guaranteed to rehydrate
      // prior context, so the renderer surfaces an advisory.
      const resumeContextUncertain = true;

      // (9) Persist the new { current, history, metadata } mapping.
      await saveOfficeSessionFile(msg.officeId);
      console.log(`[TermServer] Restored session for ${ck}: ${current ?? '(none)'} -> ${targetId}`);

      // (10) Respond.
      send({ type: 'response', requestId: msg.requestId, result: { success: true, sessionId: targetId, resumeContextUncertain } });
      break;
    }

    case 'pop-out': {
      const ck = compositeKey(msg.officeId, msg.agentId);
      const officeData = getOfficeSession(msg.officeId);
      const sid = officeData.sessionIds.get(msg.agentId);
      if (!sid) {
        send({ type: 'response', requestId: msg.requestId, result: { success: false, error: 'No session found for agent' } });
        break;
      }
      const termKey = agentToTerminal.get(ck);
      const ptyProc = termKey ? ptyProcesses.get(termKey) : null;
      const cwd = ptyProc?.workingDir ?? process.cwd();
      try {
        const wtArgs = ['-d', cwd, 'copilot', '--session-id', sid, '--no-auto-update'];
        if (yoloEnabled) wtArgs.push('--yolo');
        if (additionalParams) wtArgs.push(...parseAdditionalParams(additionalParams));
        spawn('wt', wtArgs, { detached: true, stdio: 'ignore' }).unref();
        send({ type: 'response', requestId: msg.requestId, result: { success: true } });
      } catch (error) {
        send({ type: 'response', requestId: msg.requestId, result: { success: false, error: String(error) } });
      }
      break;
    }

    case 'reset-session': {
      const ck = compositeKey(msg.officeId, msg.agentId);
      console.log(`[TermServer] Resetting session for ${ck}`);
      // Kill PTY if alive
      const resetKey = getTerminalKey(msg.officeId, msg.agentId);
      const resetProc = resetKey ? ptyProcesses.get(resetKey) : null;
      if (resetProc) {
        killPtyProcess(resetProc);
        ptyProcesses.delete(resetKey!);
        agentToTerminal.delete(ck);
      }
      // Stop event watcher
      const resetWatcher = agentWatchers.get(ck);
      if (resetWatcher) { resetWatcher.stop(); agentWatchers.delete(ck); }
      agentReadyState.delete(ck);
      agentInTurn.delete(ck);
      pendingPreseededPrompts.delete(ck);
      // Clear scrollback
      agentScrollbackBuffers.delete(ck);
      agentScrollbackBytes.delete(ck);
      activeAgentViewers.delete(ck);
      clearForegroundIf(msg.officeId, ck);
      const officeDataReset = getOfficeSession(msg.officeId);
      // Archive old session ID (snapshots the current title) BEFORE clearing
      // metadata, otherwise the archived entry loses its title (spec 019).
      archiveSessionId(msg.officeId, msg.agentId);
      // Clear session metadata
      officeDataReset.sessionMeta.delete(msg.agentId);
      hasAutoTitled.delete(ck);
      send({ type: 'session-meta-updated', agentId: msg.agentId, officeId: msg.officeId, meta: { title: '' } });
      // Generate new session ID (but don't start PTY)
      const newSessionId = crypto.randomUUID();
      officeDataReset.sessionIds.set(msg.agentId, newSessionId);
      await saveOfficeSessionFile(msg.officeId);
      console.log(`[TermServer] Reset session for ${ck}: new GUID ${newSessionId}`);
      send({ type: 'response', requestId: msg.requestId, result: { success: true, sessionId: newSessionId } });
      break;
    }

    case 'get-session-history': {
      const officeData = getOfficeSession(msg.officeId);
      const history = officeData.sessionHistory.get(msg.agentId) || [];
      send({ type: 'response', requestId: msg.requestId, result: history });
      break;
    }

    case 'clear-session-history': {
      const officeData = getOfficeSession(msg.officeId);
      officeData.sessionHistory.delete(msg.agentId);
      await saveOfficeSessionFile(msg.officeId);
      console.log(`[TermServer] Cleared session history for ${compositeKey(msg.officeId, msg.agentId)}`);
      send({ type: 'response', requestId: msg.requestId, result: { success: true } });
      break;
    }

    case 'reset-all-sessions': {
      const officeId = msg.officeId;
      console.log(`[TermServer] Resetting all sessions for ${officeId}`);
      const officeData = getOfficeSession(officeId);
      // Kill PTYs for this office
      for (const agentId of officeData.sessionIds.keys()) {
        const ck = compositeKey(officeId, agentId);
        const key = agentToTerminal.get(ck);
        if (key) {
          const proc = ptyProcesses.get(key);
          if (proc) {
            killPtyProcess(proc);
            ptyProcesses.delete(key);
          }
          agentToTerminal.delete(ck);
        }
        const w = agentWatchers.get(ck);
        if (w) { w.stop(); agentWatchers.delete(ck); }
        agentScrollbackBuffers.delete(ck);
        agentScrollbackBytes.delete(ck);
        agentReadyState.delete(ck);
        agentInTurn.delete(ck);
        pendingPreseededPrompts.delete(ck);
        activeAgentViewers.delete(ck);
        clearForegroundIf(officeId, ck);
        hasAutoTitled.delete(ck);
        send({ type: 'session-meta-updated', agentId, officeId, meta: { title: '' } });
      }
      officeData.sessionMeta.clear();
      // Regenerate fresh GUIDs
      for (const agentId of officeData.sessionIds.keys()) {
        officeData.sessionIds.set(agentId, crypto.randomUUID());
      }
      await saveOfficeSessionFile(officeId);
      console.log(`[TermServer] All sessions reset for ${officeId}`);
      send({ type: 'response', requestId: msg.requestId, result: { success: true } });
      break;
    }

    case 'refresh-office-backend': {
      const { officeId } = msg;
      const restartedAgentIds: string[] = [];
      if ((terminalBackend?.name !== 'ui-server' && terminalBackend?.name !== 'sdk') || typeof terminalBackend.restartOffice !== 'function') {
        send({
          type: 'response',
          requestId: msg.requestId,
          result: {
            success: false,
            restartedAgentIds,
            error: 'The active terminal backend does not support office refresh (ui-server or sdk only)',
          },
        });
        break;
      }

      // ui-server shares ONE host across all offices, so restarting it takes every
      // office's sessions down with it — restart them all, not just the requested one.
      const restartsWholeHost = terminalBackend.name === 'ui-server';
      const restartTargets: Array<{
        officeId: string;
        agentId: string;
        workingDir?: string;
        hostWorkingDir?: string;
        viewed: boolean;
        forwarded: boolean;
      }> = [];

      for (const [ck, key] of agentToTerminal) {
        const targetOfficeId = officeOf(ck);
        if ((!restartsWholeHost && targetOfficeId !== officeId) || key !== ck) continue;
        const proc = ptyProcesses.get(key);
        if (!proc || proc.launchMode !== 'copilot') continue;
        restartTargets.push({
          officeId: targetOfficeId,
          agentId: ck.slice(targetOfficeId.length + 1),
          workingDir: proc.workingDir,
          hostWorkingDir: proc.hostWorkingDir,
          viewed: activeAgentViewers.has(ck),
          forwarded: agentForwardKeys.has(ck),
        });
      }

      console.log(`[lifecycle] refreshing ${terminalBackend.name} office=${officeId} wholeHost=${restartsWholeHost} agents=${restartTargets.map((target) => compositeKey(target.officeId, target.agentId)).join(',') || '(none)'}`);

      for (const target of restartTargets) {
        const ck = compositeKey(target.officeId, target.agentId);
        const proc = ptyProcesses.get(ck);
        if (proc) {
          killPtyProcess(proc);
          ptyProcesses.delete(ck);
        }
        agentToTerminal.delete(ck);
        clearForegroundIf(target.officeId, ck);
        const watcher = agentWatchers.get(ck);
        if (watcher) {
          watcher.stop();
          agentWatchers.delete(ck);
        }
        agentScrollbackBuffers.delete(ck);
        agentScrollbackBytes.delete(ck);
        agentReadyState.delete(ck);
        agentInTurn.delete(ck);
      }

      backendOnlineOffices.delete(officeId);
      if (restartsWholeHost) {
        for (const target of restartTargets) backendOnlineOffices.delete(target.officeId);
      }
      try {
        await terminalBackend.restartOffice(officeId);
        for (const target of restartTargets) {
          const ck = compositeKey(target.officeId, target.agentId);
          if (target.viewed) addAgentViewer(ck, viewerMaps);
          if (target.forwarded) agentForwardKeys.add(ck);
          const result = await startTerminalForAgent(
            target.officeId,
            target.agentId,
            target.workingDir,
            undefined,
            undefined,
            undefined,
            'copilot',
            target.hostWorkingDir,
          );
          if (!result.success) {
            throw new Error(result.error || `Failed to restart ${target.agentId}`);
          }
          if (target.officeId === officeId) restartedAgentIds.push(target.agentId);
        }

        if (restartTargets.length > 0 && !backendOnlineOffices.has(officeId)) {
          throw new Error(`${terminalBackend.name} backend restart did not come online`);
        }

        send({
          type: 'response',
          requestId: msg.requestId,
          result: { success: true, restartedAgentIds },
        });
      } catch (error) {
        send({
          type: 'response',
          requestId: msg.requestId,
          result: {
            success: false,
            restartedAgentIds,
            error: String((error as Error)?.message ?? error),
          },
        });
      }
      break;
    }
    case 'list-active': {
      const activeAgentIds = Array.from(agentToTerminal.keys())
        .filter(ck => {
          const key = agentToTerminal.get(ck);
          return key && ptyProcesses.has(key);
        })
        .map(ck => ck.split(':')[1] ?? ck);
      console.log(`[TermServer] Active terminals: ${activeAgentIds.join(', ') || '(none)'}`);
      send({ type: 'response', requestId: msg.requestId, result: activeAgentIds });
      break;
    }

    case 'query-agent-statuses': {
      const { officeId } = msg as MsgQueryAgentStatuses;
      const statuses: Record<string, { alive: boolean; ready: boolean; inTurn: boolean; starting?: boolean }> = {};
      for (const [ck] of agentToTerminal) {
        if (officeId && !ck.startsWith(officeId + ':')) continue;
        const agentId = ck.split(':')[1] ?? ck;
        const key = agentToTerminal.get(ck);
        const alive = !!(key && ptyProcesses.has(key));
        const process = key ? ptyProcesses.get(key)?.process : undefined;
        const ready = alive && (nativeBridgeBroker && process?.whenReady
          ? nativeBridgeBroker.isReady(key ?? ck)
          : agentReadyState.get(ck) ?? false);
        const inTurn = agentInTurn.get(ck) ?? false;
        statuses[agentId] = { alive, ready, inTurn };
      }
      for (const [ck] of inFlightStarts) {
        if (officeId && !ck.startsWith(officeId + ':')) continue;
        const agentId = ck.slice(ck.indexOf(':') + 1);
        statuses[agentId] = { ...(statuses[agentId] ?? { alive: false, ready: false, inTurn: false }), starting: true };
      }
      send({ type: 'response', requestId: msg.requestId, result: statuses });
      break;
    }

    case 'set-session-meta': {
      const { officeId, agentId, meta } = msg as MsgSetSessionMeta;
      const officeData = getOfficeSession(officeId);
      const existing = officeData.sessionMeta.get(agentId) || { title: '' };
      if (meta.title !== undefined) existing.title = meta.title;
      const ck = compositeKey(officeId, agentId);
      if ((existing.title || '').trim()) {
        hasAutoTitled.add(ck);
      } else {
        hasAutoTitled.delete(ck);
      }
      officeData.sessionMeta.set(agentId, existing);
      await saveOfficeSessionFile(officeId);
      send({ type: 'response', requestId: msg.requestId, result: { success: true } });
      break;
    }

    case 'get-session-meta': {
      const gmMsg = msg as MsgGetSessionMeta;
      const officeData = getOfficeSession(gmMsg.officeId);
      const meta = officeData.sessionMeta.get(gmMsg.agentId) || null;
      send({ type: 'response', requestId: msg.requestId, result: meta });
      break;
    }

    case 'get-all-session-meta': {
      const officeData = getOfficeSession(msg.officeId);
      // Spec 009-enhancement: include the current sessionId per agent so the
      // dashboard can render the id under the title without an extra RPC.
      const merged: Record<string, { title: string; sessionId?: string }> = {};
      for (const [agentId, meta] of officeData.sessionMeta.entries()) {
        const sessionId = officeData.sessionIds.get(agentId);
        merged[agentId] = sessionId ? { ...meta, sessionId } : { ...meta };
      }
      // Also surface agents that have a sessionId but no metadata entry yet
      // (e.g., session minted but no first user message → no auto-title yet).
      for (const [agentId, sessionId] of officeData.sessionIds.entries()) {
        if (!merged[agentId]) merged[agentId] = { title: '', sessionId };
      }
      send({ type: 'response', requestId: msg.requestId, result: merged });
      break;
    }

    case 'create-office-session': {
      await createEmptySessionFile(msg.officeId);
      send({ type: 'response', requestId: msg.requestId, result: { success: true } });
      break;
    }

    case 'delete-office-session': {
      const filePath = getSessionFile(msg.officeId);
      try {
        await fs.promises.unlink(filePath);
        officeSessions.delete(msg.officeId);
        console.log(`[TermServer] Deleted session file for ${msg.officeId}`);
      } catch { /* file may not exist */ }
      send({ type: 'response', requestId: msg.requestId, result: { success: true } });
      break;
    }

    case 'transfer-session': {
      // Copy session ID, metadata, and scrollback from one office to another for a given agent.
      // Also registers a PTY alias so the same terminal process is accessible under the new office key.
      const fromData = getOfficeSession(msg.fromOfficeId);
      const toData = getOfficeSession(msg.toOfficeId);
      const sid = fromData.sessionIds.get(msg.agentId);
      if (!sid) {
        send({ type: 'response', requestId: msg.requestId, result: { success: false, error: 'No session to transfer' } });
        break;
      }

      // Copy session ID and metadata
      toData.sessionIds.set(msg.agentId, sid);
      const meta = fromData.sessionMeta.get(msg.agentId);
      if (meta) toData.sessionMeta.set(msg.agentId, { ...meta });

      // Register PTY alias: map the new composite key to the existing terminal key
      const fromCk = compositeKey(msg.fromOfficeId, msg.agentId);
      const toCk = compositeKey(msg.toOfficeId, msg.agentId);
      const existingTermKey = agentToTerminal.get(fromCk);
      if (existingTermKey && ptyProcesses.has(existingTermKey)) {
        agentToTerminal.set(toCk, existingTermKey);
        // Copy scrollback buffer so attach works from the new office
        const scrollback = agentScrollbackBuffers.get(fromCk);
        if (scrollback) agentScrollbackBuffers.set(toCk, [...scrollback]);
        const bytes = agentScrollbackBytes.get(fromCk);
        if (bytes !== undefined) agentScrollbackBytes.set(toCk, bytes);
        // Copy ready state
        const ready = agentReadyState.get(fromCk);
        if (ready !== undefined) agentReadyState.set(toCk, ready);
        // Copy turn state
        const turnState = agentInTurn.get(fromCk);
        if (turnState !== undefined) agentInTurn.set(toCk, turnState);
        // Do NOT share the EventsWatcher — it's bound to the original composite key's
        // closure. Sharing causes the destination's kill/reset to stop() the source's
        // watcher via the shared object reference. The destination creates its own watcher
        // when startTerminalForAgent is called for a new session.
        // Carry over active viewer registration so PTY output is forwarded under the new key
        // (dual-key helper: toCk now aliases existingTermKey — R-002).
        if (activeAgentViewers.has(fromCk)) {
          addAgentViewer(toCk, viewerMaps);
        }
      }

      // Copy session history
      const history = fromData.sessionHistory.get(msg.agentId);
      if (history) toData.sessionHistory.set(msg.agentId, [...history]);

      await saveOfficeSessionFile(msg.toOfficeId);
      console.log(`[TermServer] Transferred session for ${msg.agentId}: ${msg.fromOfficeId} → ${msg.toOfficeId} (sid=${sid})`);
      send({ type: 'response', requestId: msg.requestId, result: { success: true, sessionId: sid } });
      break;
    }

    case 'shutdown': {
      console.log('[TermServer] Shutdown requested');
      killAllPtyProcesses();
      try {
        await terminalBackend?.stop?.();
      } finally {
        await closeNativeBridgeBroker();
        process.exit(0);
      }
    }
  }
}

/** Close the shared bridge broker (revokes every credential/connection). Never throws. */
async function closeNativeBridgeBroker(): Promise<void> {
  const broker = nativeBridgeBroker;
  nativeBridgeBroker = null;
  try {
    await broker?.close();
  } catch (error) {
    console.warn(`[TermServer] Failed to close native bridge broker: ${String((error as Error)?.message ?? error)}`);
  }
}

// ── Bootstrap ───────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log('[TermServer] Starting...');

  const resolvedCopilotCliPath = resolveCopilotCliPath(process.cwd(), process.env.PATH);
  // Backend selection (T008). Values mirror src/config/terminalBackend.ts
  // ('ui-server' | 'native-bridge' | 'node-pty' | 'sdk'); the renderer decides and
  // passes the choice via COPILOT_TERMINAL_BACKEND. Default is ui-server (one
  // --ui-server TUI per office, SDK session per agent). If its probe fails we
  // report the reason and fall back to native-bridge (one pinned native TUI per
  // agent, driven through the authenticated SDK extension bridge). When the
  // bridge capability check fails we fall back GLOBALLY to sdk (headless host + custom renderer) —
  // never to an unauthenticated raw-PTY programmatic path. node-pty is used only
  // when explicitly selected or for shell mode.
  const preferredBackend = parseTerminalBackend(process.env.COPILOT_TERMINAL_BACKEND);
  let backendFallbackReason: string | undefined;
  const selectNativeBridge = async (): Promise<void> => {
    const selection = await selectNativeBridgeBackend({
      initialize: () => initializeNativeBridge({ repoRoot: process.cwd() }),
      createSdkFallback: () => CopilotSdkBackend.tryCreate(resolvedCopilotCliPath),
    });
    terminalBackend = selection.backend;
    nativeBridgeBroker = selection.broker;
    backendFallbackReason = [backendFallbackReason, selection.fallbackReason].filter(Boolean).join('; ') || undefined;
    if (selection.ready) {
      console.log(
        `[TermServer] Native bridge ready: cli=${selection.ready.capability.cliPath} ` +
        `extensionSdk=${selection.ready.capability.extensionSdkPath} extension=${selection.ready.extensionPath}`,
      );
    } else {
      console.error(`[TermServer] ${backendFallbackReason}; using ${terminalBackend?.name ?? 'no backend'} (never a raw-PTY programmatic fallback)`);
    }
  };
  if (preferredBackend === 'ui-server') {
    // Default: one `copilot --ui-server` TUI per office, SDK session per agent.
    // isAvailable() runs the --ui-server capability probe (undocumented flag). On
    // failure fall back to native-bridge (which itself falls back to sdk), never
    // to a user-facing error.
    let candidate: TerminalBackend | null = null;
    try {
      const created = UiServerBackend.tryCreate(resolvedCopilotCliPath);
      candidate = created && created.isAvailable() ? created : null;
    } catch (error) {
      console.warn(`[lifecycle] ui-server probe threw: ${String((error as Error)?.message ?? error)}`);
    }
    if (candidate) {
      terminalBackend = candidate;
    } else {
      backendFallbackReason = 'UI-server is unavailable on this Copilot CLI';
      console.warn('[lifecycle] backend=ui-server requested but --ui-server is unavailable on this CLI; falling back to native-bridge');
      await selectNativeBridge();
    }
  } else if (preferredBackend === 'native-bridge') {
    await selectNativeBridge();
  } else if (preferredBackend === 'sdk') {
    terminalBackend = await CopilotSdkBackend.tryCreate(resolvedCopilotCliPath);
    if (!terminalBackend) {
      backendFallbackReason = 'SDK backend could not initialize';
      console.error('[TermServer] SDK backend could not initialize; not falling back to node-pty');
    }
  } else if (preferredBackend === 'node-pty') {
    terminalBackend = NodePtyBackend.tryCreate();
  }

  if (resolvedCopilotCliPath) {
    console.log(`[TermServer] Using Copilot CLI at: ${resolvedCopilotCliPath}`);
  } else {
    console.warn('[TermServer] Could not resolve a non-local Copilot CLI path');
  }

  if (terminalBackend) {
    console.log(`[TermServer] ${terminalBackend.name} backend loaded`);
  } else {
    console.error('[TermServer] Failed to load any terminal backend');
  }

  await loadAllOfficeSessions();

  // Listen for messages from parent
  process.on('message', (msg: MainToServer) => {
    handleMessage(msg).catch((e) => {
      console.error('[TermServer] Unhandled error in message handler:', e);
    });
  });

  // Clean up on unexpected exit
  process.on('SIGTERM', () => {
    killAllPtyProcesses();
    void Promise.resolve(terminalBackend?.stop?.())
      .catch(() => undefined)
      .then(() => closeNativeBridgeBroker())
      .finally(() => process.exit(0));
  });

  // Signal ready, including the backend-selection outcome so the renderer can
  // surface a toast when a requested backend fell back (ui-server → native-bridge → sdk).
  const loadedBackendName = terminalBackend?.name ?? 'none';
  const fellBack = didTerminalBackendFallBack(preferredBackend, loadedBackendName);
  send({
    type: 'ready',
    backend: {
      name: loadedBackendName,
      requested: preferredBackend,
      fellBack,
      reason: backendFallbackReason,
    },
  });
  console.log('[TermServer] Ready');
}

main();
