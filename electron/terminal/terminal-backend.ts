import { execSync, spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { SdkEventSource, type CopilotEventSource, type SdkCopilotSession } from './event-source';
import type { CopilotClient, CopilotSession, ExitPlanModeHandler, ExitPlanModeResult, ElicitationHandler, ElicitationResult } from '@github/copilot-sdk';
import { createOnPermissionRequest } from './sdk-permissions';
import type { ControlCommand, ControlData } from './protocol';
import { loadCustomAgents } from './custom-agents';
import { resolveSkillDirectories } from './custom-skills';
import { sessionConfigFromArgs } from './session-params';

// ── spec 015: ask_user (SDK user-input interaction) answer channel ──────────────
//
// Registering an `onUserInputRequest` handler on every managed SDK session
// is a spike-verified PREREQUISITE: without it the runtime advertises the tool as
// unavailable (`requestUserInput` is false) and the model refuses to call `ask_user`.
//
// CRITICAL (spike 2026-07-13): the `onUserInputRequest` CALLBACK receives only
// `{ question, choices, allowFreeform }` — it carries NO `requestId` and NO `toolCallId`.
// The ONLY correlation the callback provides is `ctx.sessionId`. The interaction
// `requestId` exists solely on the parallel event stream (`user_input.requested` /
// `user_input.completed`), which is what Teams relays and echoes back. Therefore the
// pending resolver MUST be keyed by `sessionId` alone — keying it by the callback's
// (absent) requestId can never match the event-derived requestId, and the answer is
// dropped. `ask_user` blocks the turn, so there is at most ONE pending user-input per
// session at a time; a single-slot-per-session map is the correct and sufficient model.
// The resolver is resolved out-of-band by `handlePendingUserInput(sessionId, …)` when a
// Teams (or local) answer arrives; the agent keeps waiting until then. Keying by
// `sessionId` also makes cross-agent collision impossible and lets a torn-down session's
// resolver be GC'd (`clearPendingUserInputForSession`).

interface PendingUserInputEntry {
  resolve: (a: { answer: string; wasFreeform: boolean }) => void;
  sessionId: string;
}

/** Pending ask_user interactions keyed by `sessionId` (one blocking interaction per session). */
const pendingUserInput = new Map<string, PendingUserInputEntry>();

interface UserInputRequest {
  requestId?: unknown;
  toolCallId?: unknown;
}

/**
 * Build the SDK `onUserInputRequest` handler (spec 015 prerequisite). Registered on
 * every managed SDK/ui-server session so `ask_user` is usable. `sessionId` is the ONLY
 * correlation key (see module header) — the callback provides no requestId. Returns a
 * promise resolved LATE by {@link handlePendingUserInput} when the answer arrives.
 */
export function makeUserInputHandler(
  sessionId: string,
): (
  request: UserInputRequest,
  ctx?: { sessionId?: string },
) => Promise<{ answer: string; wasFreeform: boolean }> {
  return (_request, ctx) =>
    new Promise((resolve) => {
      // Prefer the closure sessionId (deterministic, matches the server's PtyProcess
      // sessionId used at answer time); fall back to ctx only if the closure id is empty.
      const scope = sessionId || ctx?.sessionId || '';
      const existing = pendingUserInput.get(scope);
      if (existing) {
        // ask_user blocks the turn, so a second pending interaction for the same session
        // should not occur. If it somehow does, the old resolver would leak — warn.
        console.warn(
          `[terminal-backend] makeUserInputHandler: replacing an UNRESOLVED pending user-input for session="${scope}" (its promise will never resolve)`,
        );
      }
      pendingUserInput.set(scope, { resolve, sessionId: scope });
    });
}

/**
 * Resolve the pending `ask_user` interaction for `sessionId` (spec 015). Idempotent: an
 * unknown or already-resolved session is a no-op + warn (supports the single-resolution
 * Teams/local race). Returns true only when a stored resolver actually fired. The
 * event-stream `requestId` (Teams' single-resolution key) is accepted for diagnostics
 * only — the resolver itself is correlated by session (the callback has no requestId).
 */
export function handlePendingUserInput(
  sessionId: string,
  answer: { answer: string; wasFreeform: boolean },
): boolean {
  const entry = pendingUserInput.get(sessionId);
  if (!entry) {
    console.warn(
      `[terminal-backend] handlePendingUserInput: no pending user-input for session="${sessionId}" (already resolved or unknown) — no-op`,
    );
    return false;
  }
  pendingUserInput.delete(sessionId);
  entry.resolve({ answer: answer.answer, wasFreeform: answer.wasFreeform });
  return true;
}

/**
 * GC the outstanding pending user-input interaction owned by `sessionId` (spec 015).
 * Called when a session exits/resets/is killed so an agent torn down mid-`ask_user` cannot
 * leak an unresolved resolver. Returns the number of entries dropped (0 or 1).
 */
export function clearPendingUserInputForSession(sessionId: string): number {
  return pendingUserInput.delete(sessionId) ? 1 : 0;
}

/** Test/diagnostics helper: number of outstanding pending user-input interactions. */
export function pendingUserInputCount(): number {
  return pendingUserInput.size;
}

/** Programmatic transport that can resolve an `ask_user` answer. */
export type AnswerTransport = 'bridge' | 'sdk';

/**
 * Decide how an `ask_user` answer is delivered for a backend process (spec 015).
 * Native-bridge and UI-server processes expose `submitAnswer`: they resolve the
 * request through the authenticated broker or the session's UI RPC respectively.
 * SDK backends expose `submitPrompt` (a real programmatic session) and resolve
 * the pending interaction by `requestId` via {@link handlePendingUserInput}. The raw
 * node-pty backend omits both and has no programmatic session: returns `null`, and
 * the caller must report an explicit failure (answers are never typed as keystrokes).
 * This is the single source of truth for the server's submit-answer routing.
 */
export function answerTransport(
  proc: Pick<TerminalProcess, 'submitPrompt' | 'submitAnswer'>,
): AnswerTransport | null {
  if (typeof proc.submitAnswer === 'function') return 'bridge';
  return typeof proc.submitPrompt === 'function' ? 'sdk' : null;
}

/** Programmatic transport that can resolve an `ask_user` **elicitation** (structured form). */
export type ElicitationTransport = 'bridge' | 'sdk';

/**
 * Decide how an `ask_user` elicitation answer is delivered for a backend process. Mirrors
 * {@link answerTransport}: native-bridge processes expose `submitElicitation` (resolved in the
 * TUI's bridge extension over the broker); SDK backends expose `submitPrompt` and resolve the
 * pending interaction by `sessionId` via {@link handlePendingElicitation}. The raw node-pty
 * backend has neither → `null` (the caller reports an explicit failure).
 */
export function elicitationTransport(
  proc: Pick<TerminalProcess, 'submitPrompt' | 'submitElicitation'>,
): ElicitationTransport | null {
  if (typeof proc.submitElicitation === 'function') return 'bridge';
  return typeof proc.submitPrompt === 'function' ? 'sdk' : null;
}

/** Kinds of programmatic input the server may route to an agent's session. */
export type ProgrammaticInputKind = 'prompt' | 'control' | 'answer';

const PROGRAMMATIC_INPUT_NOUN: Record<ProgrammaticInputKind, string> = {
  prompt: 'programmatic prompts',
  control: 'control commands',
  answer: 'ask_user answers',
};

/**
 * Explicit error for programmatic input sent to a process without a programmatic
 * session (the raw node-pty backend). Programmatic input is never synthesized as
 * keystrokes; raw `write()` stays reserved for human typing and shell input.
 */
export function programmaticInputUnsupportedError(kind: ProgrammaticInputKind): string {
  return `${PROGRAMMATIC_INPUT_NOUN[kind]} require the SDK/native-bridge backend`;
}

// ── plan mode (SDK exit_plan_mode interaction) approval channel ─────────────────
//
// Mirrors the ask_user (spec 015) machinery above. When a managed SDK/ui-server session
// enters plan mode and the agent calls `exit_plan_mode`, the SDK invokes the registered
// `onExitPlanModeRequest` handler and BLOCKS the turn on the promise it returns. Like
// `onUserInputRequest`, the callback carries no requestId — the parallel event stream
// (`exit_plan_mode.requested` / `.completed`) carries the `requestId` that Teams relays
// and echoes back — so the pending resolver is keyed by `sessionId` alone (at most one
// blocking plan approval per session at a time). The resolver is fired out-of-band by
// {@link handlePendingPlanApproval} when a Teams reply arrives; a local TUI approval
// resolves the runtime directly and surfaces as `exit_plan_mode.completed`, which the
// Teams consumer uses to clear its pending record (first-resolver-wins). node-pty has no
// SDK client and therefore never registers this handler — plan approval there stays a
// native TUI selector (render-only in Teams).

interface PendingPlanApprovalEntry {
  resolve: (r: ExitPlanModeResult) => void;
  sessionId: string;
}

/** Pending plan approvals keyed by `sessionId` (one blocking plan interaction per session). */
const pendingPlanApproval = new Map<string, PendingPlanApprovalEntry>();

/**
 * Build the SDK `onExitPlanModeRequest` handler. Registered on every managed
 * SDK/ui-server session so a Teams-online agent's plan can be approved/rejected from the
 * thread. Returns a promise resolved LATE by {@link handlePendingPlanApproval} when the
 * decision arrives. The relay of the plan itself rides the normal event stream
 * (`exit_plan_mode.requested` → server watcherCallback), NOT this callback.
 */
export function makeExitPlanModeHandler(sessionId: string): ExitPlanModeHandler {
  return (_request, ctx) =>
    new Promise<ExitPlanModeResult>((resolve) => {
      const scope = sessionId || ctx?.sessionId || '';
      const existing = pendingPlanApproval.get(scope);
      if (existing) {
        // exit_plan_mode blocks the turn, so a second pending approval for the same
        // session should not occur. If it somehow does, the old resolver would leak — warn.
        console.warn(
          `[terminal-backend] makeExitPlanModeHandler: replacing an UNRESOLVED pending plan approval for session="${scope}" (its promise will never resolve)`,
        );
      }
      pendingPlanApproval.set(scope, { resolve, sessionId: scope });
    });
}

/**
 * Resolve the pending plan approval for `sessionId`. Idempotent: an unknown or
 * already-resolved session is a no-op + warn (supports the single-resolution Teams/local
 * race). Returns true only when a stored resolver actually fired.
 */
export function handlePendingPlanApproval(sessionId: string, result: ExitPlanModeResult): boolean {
  const entry = pendingPlanApproval.get(sessionId);
  if (!entry) {
    console.warn(
      `[terminal-backend] handlePendingPlanApproval: no pending plan approval for session="${sessionId}" (already resolved or unknown) — no-op`,
    );
    return false;
  }
  pendingPlanApproval.delete(sessionId);
  entry.resolve(result);
  return true;
}

/**
 * GC the outstanding pending plan approval owned by `sessionId`. Called when a session
 * exits/resets/is killed so an agent torn down mid-plan cannot leak an unresolved
 * resolver. Returns the number of entries dropped (0 or 1).
 */
export function clearPendingPlanApprovalForSession(sessionId: string): number {
  return pendingPlanApproval.delete(sessionId) ? 1 : 0;
}

/** Test/diagnostics helper: number of outstanding pending plan approvals. */
export function pendingPlanApprovalCount(): number {
  return pendingPlanApproval.size;
}

// ── ask_user elicitation (SDK structured-form interaction) answer channel ────────
//
// Mirrors the ask_user (user_input) and plan (exit_plan_mode) machinery above. The
// structured, multi-field `ask_user` form is raised by the runtime as an
// `elicitation.requested` event and resolved through the SDK `onElicitationRequest`
// handler (or an MCP server's elicitation). The callback carries the sessionId via its
// context — the resolver is keyed by `sessionId` alone (at most one blocking elicitation
// per session). It is fired out-of-band by {@link handlePendingElicitation} when a Teams
// reply arrives; a local TUI answer resolves the runtime directly and surfaces as
// `elicitation.completed`, which the Teams consumer uses to clear its pending record
// (first-resolver-wins). node-pty has no SDK client and never registers this handler.

interface PendingElicitationEntry {
  resolve: (r: ElicitationResult) => void;
  sessionId: string;
}

/** Pending elicitations keyed by `sessionId` (one blocking elicitation per session). */
const pendingElicitation = new Map<string, PendingElicitationEntry>();

/**
 * Build the SDK `onElicitationRequest` handler. Registered on every managed SDK session so a
 * Teams-online agent's structured `ask_user` form (or an MCP elicitation) can be answered from
 * the thread. Returns a promise resolved LATE by {@link handlePendingElicitation}. The relay of
 * the form itself rides the normal event stream (`elicitation.requested`), NOT this callback.
 */
export function makeElicitationHandler(sessionId: string): ElicitationHandler {
  return (ctx) =>
    new Promise<ElicitationResult>((resolve) => {
      const scope = sessionId || ctx?.sessionId || '';
      if (pendingElicitation.get(scope)) {
        console.warn(
          `[terminal-backend] makeElicitationHandler: replacing an UNRESOLVED pending elicitation for session="${scope}" (its promise will never resolve)`,
        );
      }
      pendingElicitation.set(scope, { resolve, sessionId: scope });
    });
}

/**
 * Resolve the pending elicitation for `sessionId`. Idempotent: an unknown or already-resolved
 * session is a no-op + warn (supports the single-resolution Teams/local race). Returns true
 * only when a stored resolver actually fired.
 */
export function handlePendingElicitation(sessionId: string, result: ElicitationResult): boolean {
  const entry = pendingElicitation.get(sessionId);
  if (!entry) {
    console.warn(
      `[terminal-backend] handlePendingElicitation: no pending elicitation for session="${sessionId}" (already resolved or unknown) — no-op`,
    );
    return false;
  }
  pendingElicitation.delete(sessionId);
  entry.resolve(result);
  return true;
}

/**
 * GC the outstanding pending elicitation owned by `sessionId`. Called when a session
 * exits/resets/is killed so an agent torn down mid-form cannot leak an unresolved resolver.
 * Returns the number of entries dropped (0 or 1).
 */
export function clearPendingElicitationForSession(sessionId: string): number {
  return pendingElicitation.delete(sessionId) ? 1 : 0;
}

/** Test/diagnostics helper: number of outstanding pending elicitations. */
export function pendingElicitationCount(): number {
  return pendingElicitation.size;
}

export interface TerminalExitEvent {
  exitCode: number;
}

/** A bridge registration observed for a process's native TUI (initial connect or replacement). */
export interface TerminalSessionChange {
  /** Session the TUI is attached to now — authoritative over any persisted id. */
  sessionId: string;
  /** Session the bridge was attached to before this registration, if any. */
  previousSessionId?: string;
}

/** Decision on a pending plan-mode (`exit_plan_mode`) interaction. */
export interface TerminalPlanDecision {
  requestId?: string;
  approved: boolean;
  selectedAction?: string;
  feedback?: string;
}

/** Answer to a pending `ask_user` **elicitation** (structured form) interaction. */
export interface TerminalElicitationDecision {
  /** SDK `elicitation.requested` id (single-resolution key); optional/'' when unavailable. */
  requestId?: string;
  /** `accept` (submitted the form), `decline`, or `cancel`. */
  action: 'accept' | 'decline' | 'cancel';
  /** Submitted form values keyed by field name; present only when `action === 'accept'`. */
  content?: Record<string, string | number | boolean | string[]>;
}

export interface TerminalProcess {
  readonly pid: number;
  /** Explicit capability for awaited programmatic prompts and control, not PTY readiness. */
  readonly supportsProgrammaticControl?: boolean;
  /** Current authoritative session id for reconnecting backends (native bridge). */
  getSessionId?(): string;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  onData(callback: (data: string) => void): void;
  onExit(callback: (event: TerminalExitEvent) => void): void;
  /**
   * Force-kill the underlying process (tree). Returns true only when the kill
   * command itself completed without throwing (same heuristic the pty-registry
   * startup reaper uses) — callers that track the process in the on-disk PTY
   * registry must not unregister it on a false return, so a failed kill is
   * retried by the reaper on next launch instead of silently becoming an
   * untraceable orphan.
   */
  kill(): boolean;
  /**
   * Optional: submit a full prompt to the underlying agent atomically, bypassing
   * the character-by-character line editor. Implemented by SDK-backed processes
   * (calls `session.send({ prompt, mode: 'enqueue' })` directly). Backends that
   * omit it (raw node-pty) do not accept programmatic prompts — callers report an
   * explicit failure instead of typing keystrokes. May return a promise (native
   * bridge) that settles once the agent accepted the prompt or rejects with an
   * explicit error; callers must await it.
   *
   * `label`, when provided, is rendered as a display-only tag in front of the
   * echoed prompt (e.g. "[Teams · Alice]"). It is NEVER included in the text
   * sent to the agent — the model receives only `text`.
   */
  submitPrompt?(text: string, label?: string): void | Promise<void>;

  /**
   * Optional: answer the session's pending `ask_user` interaction through a
   * dedicated control channel (native bridge or UI-server RPC). Rejects with an explicit error
   * when there is no pending interaction or the channel is unavailable.
   */
  submitAnswer?(answer: { requestId?: string; answer: string; wasFreeform: boolean }): Promise<void>;

  /**
   * Optional: resolve the session's pending plan-mode decision through a
   * dedicated control channel (native bridge). Rejects with an explicit error
   * when there is no pending plan or the channel is unavailable.
   */
  submitPlanDecision?(decision: TerminalPlanDecision): Promise<void>;

  /**
   * Optional: resolve the session's pending `ask_user` elicitation (structured form)
   * through a dedicated control channel (native bridge). Rejects with an explicit error
   * when there is no pending elicitation or the channel is unavailable.
   */
  submitElicitation?(decision: TerminalElicitationDecision): Promise<void>;

  /**
   * Optional: resolves once the process's programmatic control channel is
   * connected (native bridge registration); rejects after `timeoutMs`.
   */
  whenReady?(timeoutMs?: number): Promise<void>;

  /**
   * Optional: observe bridge registrations for this process's TUI — the first
   * connect and every later session replacement (e.g. `/clear`). The listener
   * is invoked synchronously, before any event from the new registration is
   * delivered. Returns an unsubscribe function.
   */
  onSessionChange?(listener: (change: TerminalSessionChange) => void): () => void;

  /**
   * Optional: run a session control command (`/compact`, `/usage`, `/model`) via the
   * SDK control plane (`session.rpc.*`) and return structured, postable data. Implemented
   * by SDK-backed and native-bridge processes; the raw node-pty backend omits it (the
   * server reports the command as unsupported). Rejects if the session's RPC surface
   * does not support the requested command.
   */
  runControl?(cmd: ControlCommand): Promise<ControlData>;

  /**
   * Optional: build the {@link CopilotEventSource} for this process's agent.
   * SDK-backed processes (ui-server) return an {@link SdkEventSource} bound to the
   * live session so status/tool/turn events come from `session.on(...)` instead of
   * tailing `events.jsonl`. Backends that omit it are driven by the file watcher.
   */
  createEventSource?(): CopilotEventSource;

  /**
   * Optional: make this agent's session the one the hosted runtime's TUI renders
   * (T024). Called when a viewer attaches / the visible agent switches. Implemented
   * by the ui-server backend (`client.setForegroundSessionId`); a no-op concept for
   * backends where each agent already owns its own PTY.
   */
  setForeground?(): Promise<void>;
}

export interface StartTerminalOptions {
  sessionId: string;
  officeId?: string;
  /**
   * Stable identity of the terminal being started (the server's composite
   * `${officeId}:${agentId}` key). Backends that allocate per-terminal
   * resources (native bridge credentials) use it as a readable prefix.
   */
  terminalKey?: string;
  shell: string;
  cols: number;
  rows: number;
  cwd: string;
  /** Office-level cwd for the shared ui-server host; session cwd may be agent-specific. */
  hostCwd?: string;
  env: { [key: string]: string };
  /** YOLO/auto-approve posture for this session (FR-009). Defaults to false. */
  yolo?: boolean;
  /**
   * Live YOLO/auto-approve getter (ui-server backend). Unlike the `yolo` boolean
   * — captured once at session-create time and used for the node-pty `--yolo`
   * launch flag — this is evaluated on every permission request so toggling YOLO
   * takes effect on already-running ui-server sessions. Falls back to `yolo`.
   */
  isYoloEnabled?: () => boolean;
  /**
   * Extra CLI arguments from the app's "additional parameters" setting
   * (e.g. ['--model', 'gpt-5.4']). For the ui-server backend these are appended
   * to the per-office host launch (`copilot <extraArgs> --ui-server --port 0`);
   * the host is created once per office, so the args are captured from the first
   * agent that starts it. Empty/omitted = none.
   */
  extraArgs?: string[];
}

export interface TerminalBackend {
  readonly name: string;
  isAvailable(): boolean;
  start(options: StartTerminalOptions): Promise<TerminalProcess>;
  restartOffice?(officeId: string): Promise<void>;
  setYolo?(enabled: boolean): Promise<void>;
  stop?(): Promise<void>;
}

function splitPathEntries(pathValue: string): string[] {
  return pathValue.split(path.delimiter).filter(Boolean);
}

function normalizeEntry(entry: string): string {
  return path.normalize(entry).replace(/[\\\/]+$/, '');
}

function getRepoNodeModulesBin(repoRoot: string): string {
  return normalizeEntry(path.join(repoRoot, 'node_modules', '.bin'));
}

function isRepoNodeModulesBin(entry: string, repoRoot: string): boolean {
  return normalizeEntry(entry).toLowerCase() === getRepoNodeModulesBin(repoRoot).toLowerCase();
}

export function sanitizeCopilotPath(pathValue: string | undefined, repoRoot: string): string {
  if (!pathValue) return '';
  return splitPathEntries(pathValue)
    .filter((entry) => !isRepoNodeModulesBin(entry, repoRoot))
    .join(path.delimiter);
}

/**
 * Resolve the Copilot CLI binary that ships as a transitive dependency of
 * `@github/copilot-sdk` (`@github/copilot` → `@github/copilot-<platform>-<arch>`).
 *
 * This binary is a real native `copilot` executable (not the extensionless VS
 * Code wrapper), so it can be `pty.spawn`'d directly AND can host `--ui-server`.
 * Preferring it makes CLI resolution deterministic and npm-managed instead of
 * depending on whatever `copilot` happens to be first on the user's PATH (which
 * on dev machines is often the VS Code copilot-chat shim that cannot host
 * ui-server). Returns null if the platform package isn't installed.
 */
export function resolveBundledCopilotCliPath(): string | null {
  try {
    const platformPackage = `@github/copilot-${process.platform}-${process.arch}`;
    const resolved = require.resolve(platformPackage);
    return resolved || null;
  } catch {
    return null;
  }
}

export function resolveCopilotCliPath(repoRoot: string, pathValue: string | undefined): string | null {
  const bundled = resolveBundledCopilotCliPath();
  if (bundled) {
    return bundled;
  }

  const sanitizedPath = sanitizeCopilotPath(pathValue, repoRoot);
  const env = { ...process.env, PATH: sanitizedPath };

  try {
    const command = os.platform() === 'win32' ? 'where.exe copilot' : 'which -a copilot';
    const output = execSync(command, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] });
    const candidates = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .filter((candidate) => !candidate.toLowerCase().includes(`${path.sep}node_modules${path.sep}.bin${path.sep}copilot`.toLowerCase()));

    return candidates[0] || null;
  } catch {
    return null;
  }
}

/**
 * Interpret the raw output of a `copilot --ui-server` probe.
 *
 * The Copilot CLI's argument parser is strict: an unrecognized flag produces
 * `error: unknown option '...'`. `--ui-server` is an undocumented-but-recognized
 * flag (TUI + local control server mode), so a CLI that supports it does NOT emit
 * that error — in a non-interactive context it falls through to a normal path
 * (e.g. "No prompt provided. Run in an interactive terminal ..."). Returns true
 * when the flag is recognized (supported), false when reported unknown.
 *
 * Pure and unit-testable — kept separate from the process-spawning probe below.
 */
export function interpretUiServerProbe(output: string): boolean {
  if (/listening on port \d+/i.test(output)) return true;
  // CLI >= 1.0.98 only announces the port under a TTY, so the probe passes a bogus
  // trailing flag: the strict parser reports the FIRST unknown argument, which is
  // the sentinel only when `--ui-server` itself was recognized.
  return new RegExp(`unexpected argument '${UI_SERVER_PROBE_SENTINEL}'`, 'i').test(output)
    && !/unexpected argument '--ui-server'/i.test(output);
}

const UI_SERVER_PROBE_SENTINEL = '--copilot-office-probe-unknown';
export const UI_SERVER_PORT_REGEX = /listening on port (\d+)/i;

const uiServerProbeCache = new Map<string, boolean>();

/**
 * Probe whether the resolved Copilot CLI supports the (undocumented) `--ui-server`
 * TUI+server mode. Runs the CLI with the flag in a non-interactive context (no TTY,
 * piped stdio) and requires the control-port announcement via
 * {@link interpretUiServerProbe}. Results are cached per `cliPath`. Never throws.
 *
 * A CLI that does not support the hidden flag ignores it and launches the
 * normal interactive TUI. A process timeout alone is therefore not evidence of
 * support; only an announced control port is.
 */
export function probeUiServerSupport(cliPath: string | null): boolean {
  if (!cliPath) return false;
  const cached = uiServerProbeCache.get(cliPath);
  if (cached !== undefined) return cached;

  const launch = createSdkCliLaunchConfig(cliPath);
  const command = [`"${launch.cliPath}"`, ...launch.cliArgs, '--ui-server', '--port', '0', UI_SERVER_PROBE_SENTINEL].join(' ');

  let supported = false;
  try {
    const output = execSync(command, { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    supported = interpretUiServerProbe(output);
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    supported = interpretUiServerProbe(`${e.stdout ?? ''}${e.stderr ?? ''}`);
  }

  uiServerProbeCache.set(cliPath, supported);
  return supported;
}

class NodePtyProcess implements TerminalProcess {
  readonly supportsProgrammaticControl = false;

  constructor(
    private readonly proc: {
      pid: number;
      write(data: string): void;
      resize(cols: number, rows: number): void;
      onData(callback: (data: string) => void): void;
      onExit(callback: (event: TerminalExitEvent) => void): void;
      kill(): void;
    }
  ) {}

  get pid(): number {
    return this.proc.pid;
  }

  write(data: string): void {
    this.proc.write(data);
  }

  resize(cols: number, rows: number): void {
    this.proc.resize(cols, rows);
  }

  onData(callback: (data: string) => void): void {
    this.proc.onData(callback);
  }

  onExit(callback: (event: TerminalExitEvent) => void): void {
    this.proc.onExit(callback);
  }

  kill(): boolean {
    try {
      if (os.platform() === 'win32') {
        try {
          execSync(`taskkill /T /F /PID ${this.proc.pid}`, { stdio: 'ignore' });
        } catch {
          this.proc.kill();
        }
      } else {
        this.proc.kill();
      }
      return true;
    } catch {
      // Already dead, or insufficient permissions.
      return false;
    }
  }
}

export class NodePtyBackend implements TerminalBackend {
  readonly name = 'node-pty';

  constructor(private readonly pty: typeof import('node-pty')) {}

  static tryCreate(): NodePtyBackend | null {
    try {
      const pty = require('node-pty') as typeof import('node-pty');
      return new NodePtyBackend(pty);
    } catch {
      return null;
    }
  }

  isAvailable(): boolean {
    return true;
  }

  async start(options: StartTerminalOptions): Promise<TerminalProcess> {
    const proc = this.pty.spawn(options.shell, [], {
      name: 'xterm-256color',
      cols: options.cols,
      rows: options.rows,
      cwd: options.cwd,
      env: options.env,
    });

    return new NodePtyProcess(proc);
  }
}

// ── Session control (Teams slash-command execution via the SDK control plane) ────
//
// The managed SDK/ui-server session is a full `CopilotSession` exposing a typed
// `rpc` surface. `/compact`, `/usage` and `/model` map to real RPC calls that return
// structured, postable content — so Teams can execute them instead of enqueueing the
// slash text as a model prompt. Only the narrow subset used here is typed; each call
// site guards for method presence so an older runtime degrades to a clear error
// (which the server turns into a graceful Teams notice) rather than throwing opaquely.

type ControlSession = {
  rpc?: {
    history?: {
      compact?(params?: { instructions?: string }): Promise<{
        success?: boolean;
        tokensRemoved?: number;
        messagesRemoved?: number;
        summaryContent?: string;
      }>;
    };
    usage?: {
      getMetrics?(): Promise<{
        totalPremiumRequestCost?: number;
        totalUserRequests?: number;
        totalApiDurationMs?: number;
      }>;
    };
    metadata?: {
      contextInfo?(params: {
        promptTokenLimit: number;
        outputTokenLimit: number;
        selectedModel?: string;
      }): Promise<{
        contextInfo?: { totalTokens?: number; promptTokenLimit?: number; compactionThreshold?: number } | null;
      }>;
    };
    model?: {
      getCurrent?(): Promise<{ modelId?: string; reasoningEffort?: string }>;
      switchTo?(params: { modelId: string }): Promise<{ modelId?: string }>;
    };
  };
};

/**
 * Execute a control command against an SDK-backed session's RPC surface. Shared by
 * {@link CopilotSdkProcess} and {@link UiServerProcess}. Rejects with a descriptive
 * error when the session lacks the required RPC method.
 */
export async function runSessionControl(session: ControlSession, cmd: ControlCommand): Promise<ControlData> {
  const rpc = session?.rpc;
  if (!rpc) throw new Error('SDK session exposes no rpc control surface');

  switch (cmd.command) {
    case 'compact': {
      if (!rpc.history?.compact) throw new Error('compaction is not supported by this session');
      const r = await rpc.history.compact(cmd.arg ? { instructions: cmd.arg } : undefined);
      return {
        kind: 'compact',
        success: !!r?.success,
        tokensRemoved: r?.tokensRemoved ?? 0,
        messagesRemoved: r?.messagesRemoved ?? 0,
        summary: r?.summaryContent,
      };
    }
    case 'usage': {
      if (!rpc.usage?.getMetrics) throw new Error('usage metrics are not supported by this session');
      const m = await rpc.usage.getMetrics();
      let ctx: { totalTokens?: number; promptTokenLimit?: number; compactionThreshold?: number } | undefined;
      try {
        const info = await rpc.metadata?.contextInfo?.({ promptTokenLimit: 0, outputTokenLimit: 0 });
        ctx = info?.contextInfo ?? undefined;
      } catch {
        ctx = undefined; // context breakdown is best-effort — usage metrics alone still post.
      }
      return {
        kind: 'usage',
        premiumRequestCost: m?.totalPremiumRequestCost,
        userRequests: m?.totalUserRequests,
        apiDurationMs: m?.totalApiDurationMs,
        totalTokens: ctx?.totalTokens,
        promptTokenLimit: ctx?.promptTokenLimit,
        compactionThreshold: ctx?.compactionThreshold,
      };
    }
    case 'model': {
      if (!rpc.model?.getCurrent) throw new Error('model control is not supported by this session');
      let switchedTo: string | undefined;
      if (cmd.arg && rpc.model.switchTo) {
        const s = await rpc.model.switchTo({ modelId: cmd.arg });
        switchedTo = s?.modelId ?? cmd.arg;
      }
      const cur = await rpc.model.getCurrent();
      return { kind: 'model', current: cur?.modelId, reasoningEffort: cur?.reasoningEffort, switchedTo };
    }
    default: {
      const never: never = cmd.command;
      throw new Error(`unknown control command: ${String(never)}`);
    }
  }
}

class CopilotSdkProcess implements TerminalProcess {
  readonly supportsProgrammaticControl = true;

  private readonly dataListeners: Array<(data: string) => void> = [];
  private readonly exitListeners: Array<(event: TerminalExitEvent) => void> = [];
  private readonly streamedMessageIds = new Set<string>();
  private queuedSend: Promise<void> = Promise.resolve();
  private lineBuffer = '';
  private closed = false;
  private promptPending = false;

  constructor(
    readonly pid: number,
    private readonly sessionId: string,
    private readonly session: any,
    private readonly disconnectSession: () => Promise<void>,
  ) {
    this.bindSessionEvents();
    queueMicrotask(() => {
      this.emitData('\x1b[36m[Copilot SDK backend connected]\x1b[0m\r\n');
      this.emitPrompt();
    });
  }

  write(data: string): void {
    if (this.closed) return;

    for (const ch of data) {
      if (ch === '\r' || ch === '\n') {
        const prompt = this.lineBuffer.trim();
        this.lineBuffer = '';
        this.emitData('\r\n');

        if (!prompt) {
          this.emitPrompt();
          continue;
        }

        this.enqueuePrompt(prompt);
        continue;
      }

      if (ch === '\b' || ch === '\x7f') {
        if (this.lineBuffer.length > 0) {
          this.lineBuffer = this.lineBuffer.slice(0, -1);
          this.emitData('\b \b');
        }
        continue;
      }

      this.lineBuffer += ch;
      this.emitData(ch);
    }
  }

  /**
   * Submit a complete prompt directly to the SDK session, bypassing the
   * line-editor. Handles multi-line prompts atomically (no premature submit on
   * embedded newlines) and echoes the prompt so it appears in the terminal as
   * if typed. This is the robust path used by programmatic drivers (e.g. Teams
   * remote dispatch) instead of racing keystrokes through `write()`.
   */
  submitPrompt(text: string, label?: string): void {
    if (this.closed) return;
    const prompt = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (!prompt) return;
    // Discard any half-typed line and echo the submitted prompt. The optional
    // label is a DISPLAY-ONLY tag (dimmed cyan) — it is never sent to the agent.
    this.lineBuffer = '';
    const tag = label ? `\x1b[2;36m[${label}]\x1b[0m ` : '';
    this.emitData(`${tag}${prompt.replace(/\n/g, '\r\n')}\r\n`);
    this.enqueuePrompt(prompt);
  }

  /** Run a control command (`/compact`, `/usage`, `/model`) via the SDK RPC surface. */
  runControl(cmd: ControlCommand): Promise<ControlData> {
    return runSessionControl(this.session as unknown as ControlSession, cmd);
  }

  /** Queue a prompt for the SDK session, serialized after any in-flight send. */
  private enqueuePrompt(prompt: string): void {
    this.promptPending = true;
    this.queuedSend = this.queuedSend
      .then(async () => {
        await this.session.send({ prompt, mode: 'enqueue' });
      })
      .catch((error: unknown) => {
        this.emitData(`\x1b[31m[SDK send failed: ${String(error)}]\x1b[0m\r\n`);
        this.emitPrompt();
      });
  }

  resize(_cols: number, _rows: number): void {
    // The SDK is event-driven rather than PTY-driven, so terminal resizing does not apply.
  }

  onData(callback: (data: string) => void): void {
    this.dataListeners.push(callback);
  }

  onExit(callback: (event: TerminalExitEvent) => void): void {
    this.exitListeners.push(callback);
  }

  kill(): boolean {
    // Synthetic PID — never tracked in the on-disk PTY registry (see
    // registerPty call site), so there is nothing for a caller to leave
    // behind on "failure". The async disconnect below is best-effort cleanup
    // of the SDK session, not an OS process kill.
    if (this.closed) return true;
    this.closed = true;

    this.disconnectSession()
      .catch((error: unknown) => {
        this.emitData(`\x1b[31m[SDK disconnect failed: ${String(error)}]\x1b[0m\r\n`);
      })
      .finally(() => {
        this.emitExit({ exitCode: 0 });
      });
    return true;
  }

  handleHostExit(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.emitData(`\r\n\x1b[31m[SDK host exited: ${error.message}]\x1b[0m\r\n`);
    this.emitExit({ exitCode: 1 });
  }

  createEventSource(): CopilotEventSource {
    return new SdkEventSource(
      this.sessionId,
      this.session as unknown as SdkCopilotSession,
    );
  }

  private bindSessionEvents(): void {
    this.session.on((event: any) => {
      switch (event.type) {
        case 'assistant.message_delta':
          if (event.data?.messageId) {
            this.streamedMessageIds.add(String(event.data.messageId));
          }
          if (event.data?.deltaContent) {
            this.emitData(String(event.data.deltaContent));
          }
          break;

        case 'assistant.message':
          if (event.data?.messageId && this.streamedMessageIds.has(String(event.data.messageId))) {
            break;
          }
          if (event.data?.content) {
            this.emitData(String(event.data.content));
          }
          break;

        case 'tool.execution_start':
          if (event.data?.toolName) {
            this.emitData(`\r\n\x1b[2m[tool] ${String(event.data.toolName)}\x1b[0m\r\n`);
          }
          break;

        case 'tool.execution_partial_result':
          if (event.data?.partialOutput) {
            this.emitData(String(event.data.partialOutput));
          }
          break;

        case 'tool.execution_complete':
          if (event.data?.error?.message) {
            this.emitData(`\r\n\x1b[31m[tool error] ${String(event.data.error.message)}\x1b[0m\r\n`);
          }
          break;

        case 'assistant.turn_end':
        case 'session.idle':
          if (this.promptPending) {
            this.promptPending = false;
            this.emitData('\r\n');
            this.emitPrompt();
          }
          break;
      }
    });
  }

  private emitPrompt(): void {
    this.emitData('> ');
  }

  private emitData(data: string): void {
    for (const listener of this.dataListeners) {
      listener(data);
    }
  }

  private emitExit(event: TerminalExitEvent): void {
    for (const listener of this.exitListeners) {
      listener(event);
    }
  }
}

type HeadlessHostStatus = 'launching' | 'listening' | 'crashed' | 'stopped';

type HeadlessSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcessWithoutNullStreams;

const spawnHeadless: HeadlessSpawn = (command, args, options) =>
  spawn(command, [...args], options) as ChildProcessWithoutNullStreams;

const HEADLESS_PORT_PATTERN = /CLI server listening on port\s+(\d+)/i;

/** Incremental parser for the headless CLI's buffered port announcement. */
export class HeadlessPortParser {
  private buffer = '';

  push(chunk: string | Buffer): number | null {
    this.buffer = (this.buffer + chunk.toString()).slice(-64 * 1024);
    const match = HEADLESS_PORT_PATTERN.exec(this.buffer);
    if (!match) return null;
    const port = Number(match[1]);
    return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : null;
  }
}

export function buildHeadlessHostArgs(extraArgs: readonly string[] = []): string[] {
  return [...extraArgs, '--headless', '--port', '0', '--no-auto-update'];
}

function buildHeadlessHostEnv(
  env: { [key: string]: string },
  repoRoot: string,
): { [key: string]: string } {
  const sanitizedPath = sanitizeCopilotPath(env.PATH ?? env.Path ?? process.env.PATH, repoRoot);
  return {
    ...env,
    PATH: sanitizedPath,
    Path: sanitizedPath,
    COPILOT_AUTO_UPDATE: 'false',
  };
}

export class HeadlessCliHost {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly listeningPromise: Promise<number>;
  private readonly exitListeners = new Set<(error: Error) => void>();
  private statusValue: HeadlessHostStatus = 'launching';

  constructor(
    readonly officeId: string,
    cliPath: string,
    repoRoot: string,
    options: Pick<StartTerminalOptions, 'cwd' | 'hostCwd' | 'env' | 'extraArgs'>,
    spawnProcess: HeadlessSpawn = spawnHeadless,
    listeningTimeoutMs = 15_000,
  ) {
    let settle!: (port: number) => void;
    let fail!: (error: Error) => void;
    this.listeningPromise = new Promise<number>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    void this.listeningPromise.catch(() => { /* caller observes via whenListening */ });

    const parser = new HeadlessPortParser();
    let settled = false;
    const resolvePort = (chunk: string | Buffer) => {
      if (settled) return;
      const port = parser.push(chunk);
      if (port === null) return;
      settled = true;
      this.statusValue = 'listening';
      clearTimeout(timeout);
      settle(port);
    };
    const rejectStartup = (error: Error) => {
      if (settled) return;
      settled = true;
      this.statusValue = 'crashed';
      clearTimeout(timeout);
      fail(error);
    };

    this.proc = spawnProcess(
      cliPath,
      buildHeadlessHostArgs(options.extraArgs),
      {
        cwd: options.hostCwd ?? options.cwd,
        env: buildHeadlessHostEnv(options.env, repoRoot),
        shell: false,
        windowsHide: true,
        stdio: 'pipe',
      },
    );
    const timeout = setTimeout(() => {
      rejectStartup(new Error(`Timed out waiting for headless Copilot host for office ${officeId}`));
      this.stop();
    }, listeningTimeoutMs);

    this.proc.stdout.on('data', resolvePort);
    this.proc.stderr.on('data', resolvePort);
    this.proc.once('error', (error) => rejectStartup(error));
    this.proc.once('exit', (code, signal) => {
      if (this.statusValue !== 'stopped') this.statusValue = 'crashed';
      const error = new Error(
        `Headless Copilot host for office ${officeId} exited (code=${String(code)}, signal=${String(signal)})`,
      );
      rejectStartup(error);
      if (this.statusValue === 'crashed') {
        for (const listener of this.exitListeners) listener(error);
      }
    });
  }

  get status(): HeadlessHostStatus {
    return this.statusValue;
  }

  whenListening(): Promise<number> {
    return this.listeningPromise;
  }

  onExit(callback: (error: Error) => void): () => void {
    this.exitListeners.add(callback);
    return () => this.exitListeners.delete(callback);
  }

  stop(): void {
    if (this.statusValue === 'stopped') return;
    this.statusValue = 'stopped';
    if (this.proc.killed) return;
    if (os.platform() === 'win32' && typeof this.proc.pid === 'number') {
      try {
        execSync(`taskkill /T /F /PID ${this.proc.pid}`, { stdio: 'ignore' });
        return;
      } catch {
        // Fall through to the direct child kill if tree termination fails.
      }
    }
    this.proc.kill();
  }
}

type SdkHostClient = {
  start(): Promise<void>;
  createSession(options: Record<string, unknown>): Promise<any>;
  resumeSession(sessionId: string, options: Record<string, unknown>): Promise<any>;
  stop?(): Promise<unknown>;
  forceStop?(): Promise<void>;
};

type SdkHostClientConstructor = new (options?: Record<string, unknown>) => SdkHostClient;

type SdkOfficeEntry = {
  host: HeadlessCliHost;
  client: SdkHostClient | null;
  startPromise: Promise<SdkHostClient>;
  processes: Set<CopilotSdkProcess>;
};

const DEFAULT_SDK_OFFICE_ID = '__default__';

export class CopilotSdkBackend implements TerminalBackend {
  readonly name = 'sdk';
  private readonly offices = new Map<string, SdkOfficeEntry>();
  private nextPid = 1_000_000;

  constructor(
    private readonly CopilotClient: SdkHostClientConstructor,
    private readonly RuntimeConnection: RuntimeConnectionForUri,
    private readonly approveAll: unknown,
    private readonly cliPath: string,
    private readonly repoRoot = process.cwd(),
    private readonly spawnProcess: HeadlessSpawn = spawnHeadless,
  ) {}

  static async tryCreate(cliPath: string | null): Promise<CopilotSdkBackend | null> {
    if (!cliPath) {
      return null;
    }
    // The headless host is intentionally spawned without a shell. Windows
    // command scripts require cmd.exe and therefore are not valid host binaries;
    // normal packaged installs resolve the native platform executable first.
    if (os.platform() === 'win32' && /\.(bat|cmd)$/i.test(cliPath)) {
      return null;
    }

    try {
      const sdk = await import('@github/copilot-sdk') as {
        CopilotClient?: SdkHostClientConstructor;
        RuntimeConnection?: RuntimeConnectionForUri;
        approveAll?: unknown;
      };
      if (!sdk.CopilotClient || !sdk.RuntimeConnection?.forUri) return null;
      return new CopilotSdkBackend(
        sdk.CopilotClient,
        sdk.RuntimeConnection,
        sdk.approveAll,
        cliPath,
      );
    } catch {
      return null;
    }
  }

  isAvailable(): boolean {
    return true;
  }

  async start(options: StartTerminalOptions): Promise<TerminalProcess> {
    const officeId = options.officeId ?? DEFAULT_SDK_OFFICE_ID;
    const entry = this.getOrCreateOfficeEntry(officeId, options);
    let client: SdkHostClient;
    try {
      client = await entry.startPromise;
    } catch (error) {
      await this.disposeOfficeEntry(officeId, entry);
      throw error instanceof Error ? error : new Error(String(error));
    }

    // Session creation is isolated: a bad resume/create request for one agent
    // must not tear down the shared office host and disconnect sibling agents.
    const session = await this.resumeOrCreateSession(client, options);
    const process = new CopilotSdkProcess(this.nextPid++, options.sessionId, session, async () => {
      await session.disconnect();
    });
    entry.processes.add(process);
    process.onExit(() => entry.processes.delete(process));
    return process;
  }

  async restartOffice(officeId: string): Promise<void> {
    const entry = this.offices.get(officeId);
    if (entry) await this.disposeOfficeEntry(officeId, entry);
  }

  async stop(): Promise<void> {
    const entries = [...this.offices.entries()];
    this.offices.clear();
    await Promise.all(entries.map(async ([, entry]) => {
      if (entry.client) await this.stopClient(entry.client);
      entry.host.stop();
    }));
  }

  private getOrCreateOfficeEntry(officeId: string, options: StartTerminalOptions): SdkOfficeEntry {
    const existing = this.offices.get(officeId);
    if (existing && existing.host.status !== 'crashed' && existing.host.status !== 'stopped') {
      return existing;
    }
    if (existing) {
      this.offices.delete(officeId);
      if (existing.client) void this.stopClient(existing.client);
      existing.host.stop();
    }

    const host = new HeadlessCliHost(
      officeId,
      this.cliPath,
      this.repoRoot,
      options,
      this.spawnProcess,
    );
    const startPromise = host.whenListening()
      .then(async (port) => {
        const connectedClient = new this.CopilotClient({
          connection: this.RuntimeConnection.forUri(`localhost:${port}`),
        });
        entry.client = connectedClient;
        await connectedClient.start();
        return connectedClient;
      });
    const entry: SdkOfficeEntry = { host, client: null, startPromise, processes: new Set() };
    host.onExit((error) => {
      if (this.offices.get(officeId) !== entry) return;
      this.offices.delete(officeId);
      for (const process of entry.processes) process.handleHostExit(error);
      entry.processes.clear();
      if (entry.client) void this.stopClient(entry.client);
    });
    this.offices.set(officeId, entry);
    return entry;
  }

  private async disposeOfficeEntry(officeId: string, entry: SdkOfficeEntry): Promise<void> {
    if (this.offices.get(officeId) === entry) this.offices.delete(officeId);
    if (entry.client) await this.stopClient(entry.client);
    entry.host.stop();
  }

  private async stopClient(client: SdkHostClient): Promise<void> {
    try {
      await client.stop?.();
    } catch {
      await client.forceStop?.();
    }
  }

  private async resumeOrCreateSession(client: SdkHostClient, options: StartTerminalOptions): Promise<any> {
    const { config, unmappedFlags } = sessionConfigFromArgs(options.extraArgs ?? []);
    if (unmappedFlags.length) {
      console.warn(`[terminal-backend] Additional Parameters not mapped to SDK session config (host arguments only): ${unmappedFlags.join(', ')}`);
    }
    const sharedConfig: Record<string, unknown> = {
      ...config,
      streaming: true,
      workingDirectory: options.cwd,
      // Inject the user's custom agents (~/.copilot/agents + <cwd>/.github/agents).
      // SDK-created sessions don't auto-discover them the way the TUI does, so
      // without this "New Session" loses every custom agent. See ./custom-agents.
      customAgents: loadCustomAgents(options.cwd),
      // Inject the user's skills too (~/.copilot/skills + <cwd>/.github/skills).
      // SDK-created sessions don't auto-discover them (enableConfigDiscovery
      // defaults to false), so without this the model never loads any skill even
      // though the hosted TUI's `/` menu still lists them. See ./custom-skills.
      enableSkills: true,
      skillDirectories: resolveSkillDirectories(options.cwd),
      // CLI >= 1.0.98 rejects the SDK's legacy `{ kind: 'approved' }` (approveAll).
      onPermissionRequest: createOnPermissionRequest({ yolo: true }),
      // spec 015 prerequisite (forStdio path): register the user-input handler so
      // the model is told `ask_user` is available and Teams/local answers can
      // resolve the pending interaction late. See makeUserInputHandler.
      onUserInputRequest: makeUserInputHandler(options.sessionId),
      // Plan mode: register the exit_plan_mode approval handler so a Teams-online agent's
      // plan can be approved/rejected from the thread (resolved late via
      // handlePendingPlanApproval). The plan content itself relays over the event stream.
      onExitPlanModeRequest: makeExitPlanModeHandler(options.sessionId),
      // ask_user elicitation: register the structured-form handler so a Teams-online agent's
      // multi-field ask_user form (or an MCP server's elicitation) can be answered from the
      // thread (resolved late via handlePendingElicitation). The form relays over the event
      // stream (`elicitation.requested`). Left at the default `legacy` askUserVariant so the
      // single-question `onUserInputRequest` path is unchanged; this only adds elicitation.
      onElicitationRequest: makeElicitationHandler(options.sessionId),
    };

    try {
      return await client.resumeSession(options.sessionId, sharedConfig);
    } catch {
      return client.createSession({
        sessionId: options.sessionId,
        ...sharedConfig,
      });
    }
  }
}

type UiServerStatus = 'launching' | 'listening' | 'ready' | 'crashed' | 'stopped';

type UiServerPty = import('node-pty').IPty;

type UiServerSession = {
  send(request: { prompt: string; mode: 'enqueue' }): Promise<unknown>;
  disconnect(): Promise<void> | void;
  rpc?: {
    ui: Pick<CopilotSession['rpc']['ui'], 'handlePendingUserInput'>;
    permissions?: Pick<CopilotSession['rpc']['permissions'], 'setMode'>;
  };
};

type UiServerClient = {
  start(): Promise<void>;
  createSession(options: Record<string, unknown>): Promise<UiServerSession>;
  resumeSession(sessionId: string, options: Record<string, unknown>): Promise<UiServerSession>;
  getSessionMetadata: CopilotClient['getSessionMetadata'];
  setForegroundSessionId(sessionId: string): Promise<void>;
  listSessions(): Promise<unknown>;
  stop?(): Promise<void>;
};

type UiServerClientConstructor = new (options?: Record<string, unknown>) => UiServerClient;

type RuntimeConnectionForUri = {
  forUri(uri: string): unknown;
};

function buildUiServerEnv(env: { [key: string]: string }, repoRoot: string): { [key: string]: string } {
  const sanitizedPath = sanitizeCopilotPath(env.PATH ?? env.Path ?? process.env.PATH, repoRoot);
  return {
    ...env,
    PATH: sanitizedPath,
    Path: sanitizedPath,
    // Pin the bundled runtime: never let the self-updating SEA drift off the
    // npm-locked version (avoids the SDK↔runtime mismatch crash + session picker).
    COPILOT_AUTO_UPDATE: 'false',
  };
}

/**
 * Hosts one real Copilot TUI runtime for an office by launching
 * `copilot --ui-server --port 0` inside node-pty.
 *
 * The PTY remains the source of terminal bytes and human keystroke input; the
 * discovered local control port is used only by {@link ControlPlaneClient}.
 */
export class UiServerHostRuntime {
  private readonly proc: UiServerPty;
  private readonly listeningPromise: Promise<number>;
  private readonly listeningTimeout: NodeJS.Timeout;
  private resolveListening!: (port: number) => void;
  private rejectListening!: (error: Error) => void;
  private controlPort: number | null = null;
  private promoDismissed = false;
  private startupBuffer = '';

  status: UiServerStatus = 'launching';

  constructor(
    readonly officeId: string,
    pty: typeof import('node-pty'),
    cliPath: string,
    repoRoot: string,
    options: Pick<StartTerminalOptions, 'cols' | 'rows' | 'cwd' | 'env' | 'extraArgs' | 'yolo'>,
    listeningTimeoutMs = 15_000,
  ) {
    const launch = createSdkCliLaunchConfig(cliPath);
    this.listeningPromise = new Promise<number>((resolve, reject) => {
      this.resolveListening = resolve;
      this.rejectListening = reject;
    });
    // Defensive: guarantee the stored promise always has a handler so a
    // port-discovery timeout/exit can NEVER surface as a fatal unhandled
    // rejection that crashes the whole terminal server. Consumers still receive
    // the rejection through their own `await whenListening()`.
    this.listeningPromise.catch(() => { /* handled by awaiters */ });
    this.listeningTimeout = setTimeout(() => {
      this.status = 'crashed';
      this.rejectListening(new Error(`Timed out waiting for Copilot UI server port for office ${officeId}`));
    }, listeningTimeoutMs);

    const extraArgs = (options.extraArgs ?? []).filter((a) => a && a.trim().length > 0);
    // FR-009: under ui-server the SDK client's onPermissionRequest handler does NOT
    // reliably intercept permission prompts for the hosted runtime (esp. resumed
    // sessions), so YOLO must be enforced at the runtime itself. Launch the host
    // with `--yolo` (all tool/path/url permissions) when YOLO is on. This is
    // captured at host-creation; SDK sessions also synchronize their own mode.
    const yoloArgs = options.yolo ? ['--yolo'] : [];
    this.proc = pty.spawn(launch.cliPath, [...launch.cliArgs, ...extraArgs, ...yoloArgs, '--ui-server', '--port', '0'], {
      name: 'xterm-256color',
      cols: options.cols,
      rows: options.rows,
      cwd: options.cwd,
      env: buildUiServerEnv(options.env, repoRoot),
    });

    this.proc.onData((data) => {
      // Parse the control port FIRST so that if a single PTY chunk ever carries
      // both late startup noise and the "listening on port" line, we never write
      // stray input into an already-live runtime.
      const match = UI_SERVER_PORT_REGEX.exec(data);
      if (match && this.controlPort === null) {
        this.controlPort = Number(match[1]);
        this.status = 'listening';
        this.startupBuffer = '';
        clearTimeout(this.listeningTimeout);
        this.resolveListening(this.controlPort);
        return;
      }

      // Before the server is listening, watch for the CLI's install-nudge
      // "install the desktop app?" promo modal, which blocks --ui-server
      // startup by waiting on stdin. It is a one-time nudge per profile —
      // gated by `appInstallNudgeResponded` in ~/.copilot/config.json — so it
      // fires on a fresh machine/user (or when a CLI upgrade adds a new
      // interstitial), not on a fixed schedule. Dismiss it once with ESC
      // (cancel/dismiss) — verified to close the nudge without triggering an
      // install and to generalize to reworded modals better than a Y/N key.
      // Detection uses a bounded rolling buffer because the prompt text can
      // straddle PTY chunk boundaries.
      if (this.controlPort === null && !this.promoDismissed) {
        this.startupBuffer = (this.startupBuffer + data).slice(-4000);
        if (/install it\?|Yes, install/i.test(this.startupBuffer)) {
          this.promoDismissed = true;
          try {
            this.proc.write('\x1b');
          } catch {
            // PTY already gone; onExit will surface the failure.
          }
        }
      }
    });

    this.proc.onExit((event) => {
      clearTimeout(this.listeningTimeout);
      if (this.status !== 'stopped') {
        this.status = 'crashed';
        this.rejectListening(new Error(`Copilot UI server exited before ready (code ${event.exitCode})`));
      }
    });
  }

  get pid(): number {
    return this.proc.pid;
  }

  get rawPty(): UiServerPty {
    return this.proc;
  }

  whenListening(): Promise<number> {
    return this.listeningPromise;
  }

  markReady(): void {
    if (this.status === 'listening') {
      this.status = 'ready';
    }
  }

  stop(): void {
    if (this.status === 'stopped') return;
    this.status = 'stopped';
    clearTimeout(this.listeningTimeout);
    try {
      if (os.platform() === 'win32') {
        try {
          execSync(`taskkill /T /F /PID ${this.proc.pid}`, { stdio: 'ignore' });
        } catch {
          this.proc.kill();
        }
      } else {
        this.proc.kill();
      }
    } catch {
      // Runtime is already gone.
    }
  }
}

/**
 * SDK control-plane client attached to an already-running UI-server runtime.
 *
 * This intentionally does not pass auth options: `RuntimeConnection.forUri`
 * connects to a hosted runtime that owns authentication and GitHub identity.
 */
export class ControlPlaneClient {
  private readonly sessions = new Map<string, { session: UiServerSession; isYoloEnabled: () => boolean }>();
  private permissionUpdate: Promise<void> = Promise.resolve();
  private client: UiServerClient | null = null;
  private startPromise: Promise<void> | null = null;
  private CopilotClient: UiServerClientConstructor | null = null;
  private RuntimeConnection: RuntimeConnectionForUri | null = null;

  constructor(private readonly runtime: UiServerHostRuntime) {}

  async start(): Promise<void> {
    if (!this.startPromise) {
      this.startPromise = this.startClient();
    }

    await this.startPromise;
  }

  async createOrResumeSession(
    sessionId: string,
    cwd: string,
    isYoloEnabled: () => boolean = () => false,
    extraArgs: readonly string[] = [],
  ): Promise<UiServerSession> {
    const { config, unmappedFlags } = sessionConfigFromArgs(extraArgs);
    if (unmappedFlags.length) {
      console.warn(`[terminal-backend] Additional Parameters not mapped to SDK session config (host arguments only): ${unmappedFlags.join(', ')}`);
    }
    const client = await this.getStartedClient();
    // FR-009: map the app's YOLO posture onto the SDK permission handler.
    // Results come from ./sdk-permissions: CLI >= 1.0.98 only accepts
    // approve-once / approve-for-session / reject / user-not-available.
    // `isYoloEnabled` is evaluated PER REQUEST (not captured), so toggling YOLO in
    // the app takes effect on already-running ui-server sessions without a reopen.
    const onPermissionRequest = (request: unknown, invocation?: unknown) =>
      createOnPermissionRequest({ yolo: isYoloEnabled() })(request, invocation);
    const sharedConfig: Record<string, unknown> = {
      ...config,
      streaming: true,
      workingDirectory: cwd,
      // Inject the user's custom agents (~/.copilot/agents + <cwd>/.github/agents)
      // so SDK-created ("New Session") sessions expose them like the TUI does.
      customAgents: loadCustomAgents(cwd),
      // Inject the user's skills too (~/.copilot/skills + <cwd>/.github/skills)
      // so SDK-created ("New Session") sessions load them like the TUI does.
      // See ./custom-skills.
      enableSkills: true,
      skillDirectories: resolveSkillDirectories(cwd),
      onPermissionRequest,
      // spec 015 prerequisite: advertise `ask_user` (requestUserInput: true) and
      // provide the late-resolvable answer channel. Without this the model refuses
      // to call ask_user. The relay of the question itself rides the normal event
      // stream (user_input.requested → server watcherCallback).
      onUserInputRequest: makeUserInputHandler(sessionId),
      // Plan mode: register the exit_plan_mode approval handler (ControlPlaneClient /
      // ui-server path). See resumeOrCreateSession for the rationale.
      onExitPlanModeRequest: makeExitPlanModeHandler(sessionId),
    };

    // SDK 1.0.14 documents undefined metadata as absent. Resume errors have no
    // supported absence discriminant, so never turn an RPC/config failure into
    // a fresh session (which could silently discard the persisted conversation).
    // Older clients without the metadata API may still resume, but must fail
    // explicitly on resume errors rather than attempt an unverified creation.
    const absent = typeof client.getSessionMetadata === 'function'
      && await client.getSessionMetadata(sessionId) === undefined;
    const session = absent
      ? await client.createSession({
        sessionId,
        ...sharedConfig,
      })
      : await client.resumeSession(sessionId, sharedConfig);
    this.sessions.set(sessionId, { session, isYoloEnabled });
    try {
      await this.synchronizePermissions(sessionId);
      return session;
    } catch (error) {
      this.forgetSession(sessionId);
      await session.disconnect();
      throw error;
    }
  }

  forgetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  synchronizePermissions(onlySessionId?: string): Promise<void> {
    const update = this.permissionUpdate.then(async () => {
      const failures: string[] = [];
      for (const [sessionId, { session, isYoloEnabled }] of this.sessions) {
        if (onlySessionId !== undefined && sessionId !== onlySessionId) continue;
        const mode = isYoloEnabled() ? 'allow-all' : 'manual';
        try {
          const permissions = session.rpc?.permissions;
          if (!permissions) throw new Error('Permission-mode RPC is unavailable');
          const result = await permissions.setMode({ mode, source: 'rpc' });
          if (!result.success || result.mode !== mode) {
            throw new Error(`Requested ${mode}, runtime returned ${result.mode} (success=${result.success})`);
          }
        } catch (error) {
          failures.push(`${sessionId}: ${String(error)}`);
        }
      }
      if (failures.length) throw new Error(`Failed to synchronize session permissions: ${failures.join('; ')}`);
    });
    // Keep later updates usable after a failed attempt; the caller receives the rejection.
    this.permissionUpdate = update.catch(() => {});
    return update;
  }

  async setForeground(sessionId: string): Promise<void> {
    const client = await this.getStartedClient();
    await client.setForegroundSessionId(sessionId);
  }

  async listSessions(): Promise<unknown> {
    const client = await this.getStartedClient();
    return client.listSessions();
  }

  async stop(): Promise<void> {
    this.sessions.clear();
    if (this.client?.stop) {
      await this.client.stop();
    }
  }

  private async getStartedClient(): Promise<UiServerClient> {
    await this.start();
    if (!this.client) {
      throw new Error('Control plane client did not initialize');
    }

    return this.client;
  }

  private async startClient(): Promise<void> {
    const port = await this.runtime.whenListening();
    await this.loadSdk();
    if (!this.CopilotClient || !this.RuntimeConnection) {
      throw new Error('Copilot SDK did not expose required ui-server APIs');
    }

    this.client = new this.CopilotClient({
      connection: this.RuntimeConnection.forUri(`localhost:${port}`),
    });
    await this.client.start();
    this.runtime.markReady();
  }

  private async loadSdk(): Promise<void> {
    if (this.CopilotClient && this.RuntimeConnection) return;

    const sdk = await import('@github/copilot-sdk') as unknown as {
      CopilotClient?: UiServerClientConstructor;
      RuntimeConnection?: RuntimeConnectionForUri;
    };
    if (!sdk.CopilotClient || !sdk.RuntimeConnection?.forUri) {
      throw new Error('Installed Copilot SDK lacks RuntimeConnection.forUri support');
    }

    this.CopilotClient = sdk.CopilotClient;
    this.RuntimeConnection = sdk.RuntimeConnection;
  }
}

export class UiServerProcess implements TerminalProcess {
  readonly supportsProgrammaticControl = true;

  private static nextSyntheticPid = 1_000_000;
  private readonly dataDisposables: Array<{ dispose(): void }> = [];
  private readonly exitDisposables: Array<{ dispose(): void }> = [];
  private readonly exitListeners: Array<(event: TerminalExitEvent) => void> = [];
  private queuedSend: Promise<void> = Promise.resolve();
  private closed = false;

  readonly pid: number;

  constructor(
    private readonly sessionId: string,
    private readonly session: UiServerSession,
    private readonly runtime: UiServerHostRuntime,
    private readonly client: ControlPlaneClient,
  ) {
    this.pid = UiServerProcess.nextSyntheticPid++;
  }

  write(data: string): void {
    if (this.closed || this.runtime.status === 'launching' || this.runtime.status === 'crashed' || this.runtime.status === 'stopped') {
      return;
    }

    this.runtime.rawPty.write(data);
  }

  resize(cols: number, rows: number): void {
    if (this.closed) return;
    this.runtime.rawPty.resize(cols, rows);
  }

  onData(callback: (data: string) => void): void {
    const disposable = this.runtime.rawPty.onData(callback);
    this.dataDisposables.push(disposable);
  }

  onExit(callback: (event: TerminalExitEvent) => void): void {
    this.exitListeners.push(callback);
    const disposable = this.runtime.rawPty.onExit((event) => {
      callback({ exitCode: event.exitCode });
    });
    this.exitDisposables.push(disposable);
  }

  /**
   * Submit a full prompt through the SDK control plane. The optional label is
   * intentionally not sent; server/UI wiring may render it separately later.
   * Resolves on SDK acceptance, not model completion; submission errors reject.
   */
  async submitPrompt(text: string, _label?: string): Promise<void> {
    if (this.closed) throw new Error('Cannot submit a prompt on a closed session');
    const prompt = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (!prompt) return;

    const submission = this.queuedSend.then(async () => {
      if (this.closed) throw new Error('Cannot submit a prompt on a closed session');
      await this.session.send({ prompt, mode: 'enqueue' });
    });
    // Keep later submissions usable without hiding this submission's failure.
    this.queuedSend = submission.catch(() => {});
    await submission;
  }

  async submitAnswer(answer: { requestId?: string; answer: string; wasFreeform: boolean }): Promise<void> {
    if (this.closed) throw new Error('Cannot answer a question on a closed session');
    if (!answer.requestId) throw new Error('Answer requires a pending user-input request ID');
    const ui = this.session.rpc?.ui;
    if (!ui?.handlePendingUserInput) {
      throw new Error('User-input answers are not supported by this UI-server session');
    }
    // A foreground TUI can own the interaction without invoking our SDK callback.
    // Resolve the runtime request itself, never simulated terminal input.
    const result = await ui.handlePendingUserInput({
      requestId: answer.requestId,
      response: { answer: answer.answer, wasFreeform: answer.wasFreeform },
    });
    if (!result.success) {
      throw new Error(`User-input request "${answer.requestId}" is no longer pending`);
    }
  }

  /** Run a control command (`/compact`, `/usage`, `/model`) via the SDK RPC surface. */
  runControl(cmd: ControlCommand): Promise<ControlData> {
    return runSessionControl(this.session as unknown as ControlSession, cmd);
  }

  kill(): boolean {
    // Synthetic PID, never registered for OS-level reaping; the shared office
    // runtime is intentionally left running for sibling agents.
    if (this.closed) return true;
    this.closed = true;
    this.client.forgetSession?.(this.sessionId);
    for (const disposable of this.dataDisposables) {
      disposable.dispose();
    }
    for (const disposable of this.exitDisposables) {
      disposable.dispose();
    }

    Promise.resolve(this.session.disconnect())
      .catch((error: unknown) => {
        console.warn(`[UiServerProcess] Failed to disconnect session ${this.sessionId}: ${String(error)}`);
      })
      .finally(() => {
        this.emitExit({ exitCode: 0 });
      });
    return true;
  }

  setForeground(): Promise<void> {
    return this.client.setForeground(this.sessionId);
  }

  /**
   * Build the SDK-backed event source for this agent (T011). Status/tool/turn
   * events flow from `session.on(...)` via {@link SdkEventSource}, normalized to
   * the shared `CopilotEvent` shape, instead of tailing `events.jsonl`.
   */
  createEventSource(): CopilotEventSource {
    return new SdkEventSource(this.sessionId, this.session as unknown as SdkCopilotSession);
  }

  private emitExit(event: TerminalExitEvent): void {
    for (const listener of this.exitListeners) {
      listener(event);
    }
  }
}

type UiServerOfficeEntry = {
  runtime: UiServerHostRuntime;
  client: ControlPlaneClient;
  /** True once any session took foreground; later starts must not steal the shared TUI. */
  foregroundClaimed: boolean;
};

/**
 * All offices share ONE ui-server host (a fixed ~1 GB of host + helper processes
 * each, versus ~10 MB per extra SDK session). Host-level settings (yolo, env,
 * extra args, cwd) come from whichever agent starts the host first.
 */
export const UI_SERVER_SHARED_HOST_ID = '__shared__';

export function buildUiServerHostOptions(options: StartTerminalOptions): StartTerminalOptions {
  return { ...options, cwd: options.hostCwd ?? options.cwd };
}

/**
 * Terminal backend for SDK Control Plane Variant 1: one shared Copilot
 * TUI+server runtime across offices, with per-agent SDK sessions multiplexed onto
 * that runtime.
 *
 * Wired into server.ts: backend selection + start-time fallback (T008/T039),
 * SDK event source (T011), and foreground-switch on viewer attach (T024).
 */
export class UiServerBackend implements TerminalBackend {
  readonly name = 'ui-server';
  private readonly offices = new Map<string, UiServerOfficeEntry>();

  constructor(
    private readonly pty: typeof import('node-pty'),
    private readonly cliPath: string | null,
    private readonly repoRoot = process.cwd(),
  ) {}

  static tryCreate(cliPath: string | null, repoRoot = process.cwd()): UiServerBackend | null {
    try {
      // Always host the PINNED native exe; a PATH wrapper (.bat/.cmd/shim) is
      // not spawnable as a --ui-server host.
      const resolved = resolveBundledCopilotCliPath() ?? cliPath;
      if (!resolved || (os.platform() === 'win32' && !/\.exe$/i.test(resolved))) return null;
      if (!probeUiServerSupport(resolved)) return null;
      const pty = require('node-pty') as typeof import('node-pty');
      return new UiServerBackend(pty, resolved, repoRoot);
    } catch {
      return null;
    }
  }

  isAvailable(): boolean {
    return probeUiServerSupport(this.cliPath);
  }

  async start(options: StartTerminalOptions): Promise<TerminalProcess> {
    if (!this.cliPath) {
      throw new Error('Cannot start ui-server backend without a resolved Copilot CLI path');
    }

    const officeId = UI_SERVER_SHARED_HOST_ID;
    const entry = this.getOrCreateOfficeEntry(officeId, options);
    try {
      await entry.client.start();
    } catch (error) {
      // Only host/control-plane initialization owns shared runtime teardown.
      // Concurrent failed starts must not evict a newer replacement entry.
      if (this.offices.get(officeId) === entry) {
        this.offices.delete(officeId);
        try { void Promise.resolve(entry.client.stop()).catch(() => { /* best effort */ }); } catch { /* best effort */ }
        try { entry.runtime.stop(); } catch { /* best effort */ }
      }
      throw error instanceof Error ? error : new Error(String(error));
    }

    const session = await entry.client.createOrResumeSession(
      options.sessionId,
      options.cwd,
      options.isYoloEnabled ?? (() => options.yolo ?? false),
      options.extraArgs,
    );
    const process = new UiServerProcess(options.sessionId, session, entry.runtime, entry.client);
    if (!entry.foregroundClaimed) {
      entry.foregroundClaimed = true;
      try {
        await process.setForeground();
      } catch (error) {
        entry.foregroundClaimed = false;
        entry.client.forgetSession(options.sessionId);
        try { await session.disconnect(); } catch { /* preserve foreground failure */ }
        throw error;
      }
    }
    return process;
  }

  /** Apply the current live setting to every connected session without restarting the host. */
  async setYolo(): Promise<void> {
    await Promise.all([...this.offices.values()].map((entry) => entry.client.synchronizePermissions()));
  }

  /** Restarts the single shared host; the office id is irrelevant (all offices share it). */
  async restartOffice(_officeId?: string): Promise<void> {
    const entry = this.offices.get(UI_SERVER_SHARED_HOST_ID);
    if (!entry) return;

    this.offices.delete(UI_SERVER_SHARED_HOST_ID);
    try {
      await entry.client.stop();
    } finally {
      entry.runtime.stop();
    }
  }

  async stop(): Promise<void> {
    const entries = [...this.offices.values()];
    this.offices.clear();
    await Promise.all(entries.map(async (entry) => {
      try {
        await entry.client.stop();
      } finally {
        entry.runtime.stop();
      }
    }));
  }

  private getOrCreateOfficeEntry(officeId: string, options: StartTerminalOptions): UiServerOfficeEntry {
    const existing = this.offices.get(officeId);
    if (existing && existing.runtime.status !== 'crashed' && existing.runtime.status !== 'stopped') {
      return existing;
    }

    const runtime = new UiServerHostRuntime(
      officeId,
      this.pty,
      this.cliPath!,
      this.repoRoot,
      buildUiServerHostOptions(options),
    );
    const client = new ControlPlaneClient(runtime);
    const entry: UiServerOfficeEntry = { runtime, client, foregroundClaimed: false };
    this.offices.set(officeId, entry);
    return entry;
  }
}

function createSdkCliLaunchConfig(cliPath: string): { cliPath: string; cliArgs: string[] } {
  if (os.platform() === 'win32' && /\.(bat|cmd)$/i.test(cliPath)) {
    const commandProcessor = process.env.ComSpec || path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'cmd.exe');
    return {
      cliPath: commandProcessor,
      cliArgs: ['/c', cliPath, '--no-auto-update'],
    };
  }

  return { cliPath, cliArgs: ['--no-auto-update'] };
}
