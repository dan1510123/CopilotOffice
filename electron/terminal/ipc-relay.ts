// IPC relay between Electron renderer and the terminal server child process.
// Owns: child process lifecycle, request/response matching, ipcMain handler registration.
// main.ts creates one of these and calls spawnServer() + registerIpc().

import { ipcMain, BrowserWindow } from 'electron';
import { fork, ChildProcess, execSync } from 'child_process';
import { EventEmitter } from 'events';
import * as crypto from 'crypto';
import * as path from 'path';
import type { MainToServer, ServerToMain, MsgQueryAgentStatuses, BackendSelectionInfo, SessionHistoryEntry, ControlCommandName, ControlCommandResult, StartResult } from './protocol';
import { reapRegisteredPtys } from './pty-registry';
import { createDiagnosticLog } from '../diagnostics';
import type { MsgHandoff } from './protocol';
import type { HandoffResult } from './session-handoff';

const diagnosticLog = createDiagnosticLog(path.resolve(process.cwd(), '.logs'), 'main');

export class TerminalRelay {
  /**
   * Event bus for main-process consumers (e.g. the Teams service) that need
   * server→main copilot/terminal events without going through the renderer.
   * Emits: 'copilot-event' (agentId, event), 'copilot-turn-start' (agentId),
   * 'copilot-turn-end' (agentId), 'copilot-tool-start' (agentId, toolName, toolId, status),
   * 'copilot-ask-user' (agentId, toolId, requestId, question, options, freeform),
   * 'session-meta-updated' (agentId, meta, officeId?), 'terminal-exit' (agentId, exitCode).
   * Accepts (via mainSubmitAnswer): 'submit-answer' (officeId, agentId, requestId?, answer, wasFreeform).
   */
  public readonly mainEvents = new EventEmitter();

  private server: ChildProcess | null = null;
  private pendingRequests: Map<string, (result: unknown) => void> = new Map();
  private getWindow: () => BrowserWindow | null;
  /** True while a deliberate shutdown→respawn is in progress (prevents double-spawn). */
  private shuttingDown = false;
  /** Requests that arrived while the server was not connected. Flushed on ready. */
  private queuedRequests: Array<{ msg: MainToServer & { requestId: string }; resolve: (v: unknown) => void }> = [];
  /** Default timeout for IPC request/response round-trips (ms). */
  private static readonly REQUEST_TIMEOUT_MS = 10_000;
  /**
   * Longer timeout for requests whose server handler can block on a COLD
   * backend bring-up — e.g. the sdk backend's per-office headless host: spawn
   * `copilot --headless --port 0` → discover the port (≤15s, `HeadlessCliHost`
   * listening timeout) → attach the SDK `CopilotClient`. This budget must exceed
   * that 15s window so a slow-but-succeeding bring-up is not cut off by the
   * default 10s timeout.
   */
  private static readonly SLOW_START_TIMEOUT_MS = 30_000;
  /** Bridge prompt/interaction requests may wait for an extension reconnect. */
  private static readonly BRIDGE_COMMAND_TIMEOUT_MS = 30_000;
  /** Compaction can invoke the model and legitimately exceed normal IPC budgets. */
  private static readonly CONTROL_COMMAND_TIMEOUT_MS = 130_000;
  /**
   * Bounded wait for a background (Teams) start to become ready. Must stay below
   * {@link SLOW_START_TIMEOUT_MS} so the server's explicit readiness error
   * (not a generic relay timeout) reaches the caller.
   */
  private static readonly ENSURE_ONLINE_READY_TIMEOUT_MS = 20_000;
  /**
   * Request types whose handler may await a cold backend startup:
   * - `start` / `activate` → startTerminalForAgent → sessionBackend.start
   * - `attach` → kept on the slow budget alongside `activate`
   * - `refresh-office-backend` → restarts the office host and its live sessions
   * All other types (fast polls like `query-agent-statuses`, metadata, session
   * file ops) keep the default {@link REQUEST_TIMEOUT_MS} so a genuinely wedged
   * server surfaces quickly instead of hanging the UI for 30s.
   */
  private static readonly SLOW_START_TYPES: ReadonlySet<MainToServer['type']> = new Set([
    'start',
    'attach',
    'activate',
    'refresh-office-backend',
  ]);

  /** Resolve the request-timeout budget for a given message type. */
  private timeoutFor(type: MainToServer['type']): number {
    if (type === 'run-control-command') {
      return TerminalRelay.CONTROL_COMMAND_TIMEOUT_MS;
    }
    if (
      type === 'submit-prompt'
      || type === 'submit-answer'
      || type === 'submit-plan-decision'
      || type === 'submit-elicitation'
    ) {
      return TerminalRelay.BRIDGE_COMMAND_TIMEOUT_MS;
    }
    return TerminalRelay.SLOW_START_TYPES.has(type)
      ? TerminalRelay.SLOW_START_TIMEOUT_MS
      : TerminalRelay.REQUEST_TIMEOUT_MS;
  }
  /** Latest backend-selection outcome reported by the server on 'ready'. */
  private backendInfo: BackendSelectionInfo | null = null;

  constructor(getWindow: () => BrowserWindow | null) {
    this.getWindow = getWindow;
  }

  // ── Server Lifecycle ──────────────────────────────────────────

  spawnServer(distDir: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const serverPath = path.join(distDir, 'terminal', 'server.js');
      console.log('[Relay] Forking terminal server:', serverPath);

      this.server = fork(serverPath, [], {
        cwd: process.cwd(),
        stdio: ['pipe', 'inherit', 'inherit', 'ipc'],
      });
      diagnosticLog('terminal-server-spawn', { pid: this.server.pid });
      this.server.on('error', (error) => diagnosticLog('terminal-server-error', error));
      this.server.on('disconnect', () => diagnosticLog('terminal-server-disconnected'));

      const readyTimeout = setTimeout(() => {
        reject(new Error('Terminal server did not send ready in time'));
      }, 15_000);

      this.server.on('message', (msg: ServerToMain) => {
        this.handleServerMessage(msg, readyTimeout, resolve);
      });

      this.server.on('exit', (code, signal) => {
        diagnosticLog('terminal-server-exit', { code, signal, deliberate: this.shuttingDown });
        console.error(`[Relay] Terminal server exited (code=${code}, signal=${signal})`);
        clearTimeout(readyTimeout);
        this.pendingRequests.forEach((cb) =>
          cb({ success: false, error: 'Terminal server crashed' })
        );
        this.pendingRequests.clear();
        this.server = null;

        // If shutdown() was called deliberately (e.g. hard reload), the caller
        // already called spawnServer() — don't spawn a second one.
        if (this.shuttingDown) {
          console.log('[Relay] Deliberate shutdown — skipping auto-respawn');
          return;
        }

        const win = this.getWindow();
        if (win && !win.isDestroyed()) {
          // The crashed server abandoned its PTY children (node-pty does not
          // reap them on parent death). Reap the recorded survivors before the
          // fresh server starts, so they don't linger holding session locks.
          try {
            const { reaped } = reapRegisteredPtys();
            if (reaped.length > 0) {
              console.log(`[Relay] Reaped ${reaped.length} orphaned PTY tree(s) from crashed server:`, reaped);
            }
          } catch (e) {
            console.error('[Relay] Failed to reap orphaned PTYs after crash:', e);
          }
          console.log('[Relay] Respawning terminal server...');
          this.spawnServer(distDir).catch((e) =>
            console.error('[Relay] Failed to respawn:', e)
          );
        }
      });
    });
  }

  shutdown(): Promise<void> {
    this.shuttingDown = true;
    const oldServer = this.server;
    this.server = null;

    if (!oldServer) {
      this.pendingRequests.clear();
      this.queuedRequests = [];
      return Promise.resolve();
    }

    // Remove all listeners from old server so its exit handler doesn't
    // interfere with a newly spawned server.
    oldServer.removeAllListeners('exit');
    oldServer.removeAllListeners('message');

    // Ask the server to gracefully kill PTYs and exit.
    // Do NOT call oldServer.kill() here — on Windows it's equivalent to
    // SIGKILL and terminates the server before it can process the shutdown
    // message.  The 3-second timeout below is the safety net.
    if (oldServer.connected) {
      try { oldServer.send({ type: 'shutdown' } as MainToServer); } catch { /* ignore */ }
    }

    // Reject any pending requests
    this.pendingRequests.forEach((cb) =>
      cb({ success: false, error: 'Terminal server shut down' })
    );
    this.pendingRequests.clear();
    this.queuedRequests = [];

    // Wait for the old server to actually exit (or timeout after 3s)
    const oldPid = oldServer.pid;
    return new Promise<void>((resolve) => {
      const onExit = () => {
        clearTimeout(timeout);
        resolve();
      };
      oldServer.once('exit', onExit);

      const timeout = setTimeout(() => {
        oldServer.removeListener('exit', onExit);
        // Final safety net: force-kill by PID if still alive
        if (oldPid) {
          try {
            process.kill(oldPid, 0); // throws if already dead
            console.log(`[Relay] Server PID ${oldPid} still alive after timeout — force killing`);
            if (process.platform === 'win32') {
              execSync(`taskkill /T /F /PID ${oldPid}`, { stdio: 'ignore' });
            } else {
              process.kill(oldPid, 'SIGKILL');
            }
          } catch {
            // Process already dead — expected
          }
        }
        resolve();
      }, 3000);
    });
  }

  // ── Internal Helpers ─────────────────────────────────────────

  private send(msg: MainToServer): void {
    if (this.server?.connected) {
      this.server.send(msg);
    }
  }

  private request(msg: MainToServer & { requestId: string }): Promise<unknown> {
    // Lifecycle mutations must never replay against a later server/session.
    if (msg.type === 'handoff' && !this.server?.connected) {
      return Promise.resolve({ success: false, error: 'Terminal server disconnected. Query handoff recovery after reconnect.' });
    }
    const timeoutMs = msg.type === 'start' && msg.deadline !== undefined
      ? Math.max(1, msg.deadline - Date.now()) : this.timeoutFor(msg.type);
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        if (this.pendingRequests.delete(msg.requestId)) {
          this.queuedRequests = this.queuedRequests.filter((q) => q.msg.requestId !== msg.requestId);
          console.warn(`[Relay] Request ${msg.type} (${msg.requestId}) timed out after ${timeoutMs}ms`);
          resolve({ success: false, error: 'Request timed out' });
        }
      }, timeoutMs);

      const respond = (result: unknown) => {
        clearTimeout(timeout);
        resolve(result);
      };
      this.pendingRequests.set(msg.requestId, respond);
      if (!this.server?.connected) {
        this.queuedRequests.push({ msg, resolve: respond });
      } else {
        this.send(msg);
      }
    });
  }

  private id(): string {
    return crypto.randomUUID();
  }

  // ── Main-process gateway (for the Teams service) ──────────────
  // These let a main-process consumer talk to the terminal server directly,
  // reusing the same request/response plumbing as the renderer IPC handlers.

  mainGetSessionId(officeId: string, agentId: string): Promise<string | null> {
    return this.request({ type: 'get-session-id', requestId: this.id(), officeId, agentId }) as Promise<string | null>;
  }

  mainHandoff(args: Omit<MsgHandoff, 'type' | 'requestId'>): Promise<HandoffResult> {
    return this.request({ ...args, type: 'handoff', requestId: this.id() }) as Promise<HandoffResult>;
  }

  /** True only when the agent's PTY is alive AND the CLI has signalled ready. */
  mainIsAgentReady(officeId: string, agentId: string): Promise<boolean> {
    return (
      this.request({ type: 'query-agent-statuses', requestId: this.id(), officeId }) as Promise<
        Record<string, { alive: boolean; ready: boolean; inTurn: boolean }>
      >
    ).then((statuses) => {
      const s = statuses?.[agentId];
      return !!(s && s.alive && s.ready);
    });
  }

  mainGetSessionMeta(officeId: string, agentId: string): Promise<{ title?: string } | null> {
    return this.request({ type: 'get-session-meta', requestId: this.id(), officeId, agentId }) as Promise<{ title?: string } | null>;
  }

  mainWrite(officeId: string, agentId: string, data: string): Promise<{ success: boolean; error?: string }> {
    return this.request({ type: 'write', requestId: this.id(), officeId, agentId, data }) as Promise<{ success: boolean; error?: string }>;
  }

  mainSubmitPrompt(officeId: string, agentId: string, prompt: string, label?: string): Promise<{ success: boolean; error?: string }> {
    return this.request({ type: 'submit-prompt', requestId: this.id(), officeId, agentId, prompt, label }) as Promise<{ success: boolean; error?: string }>;
  }

  /**
   * Ensure an agent's Copilot session is running and ready for programmatic use
   * without claiming a renderer viewer (Teams register). Reuses a live, ready
   * session; otherwise resumes the persisted session in `workingDir` and waits
   * (bounded) for readiness — for the native bridge, its authenticated bridge
   * connection. Resolves with an explicit error when that does not happen.
   */
  mainEnsureSessionOnline(
    officeId: string,
    agentId: string,
    workingDir?: string,
    readyTimeoutMs: number = TerminalRelay.ENSURE_ONLINE_READY_TIMEOUT_MS,
  ): Promise<StartResult> {
    return this.request({
      type: 'start',
      requestId: this.id(),
      officeId,
      agentId,
      workingDir,
      background: true,
      readyTimeoutMs,
    }) as Promise<StartResult>;
  }

  mainAgentStatuses(officeId: string): Promise<Record<string, { alive: boolean; ready: boolean; inTurn: boolean; starting?: boolean }>> {
    return this.request({ type: 'query-agent-statuses', requestId: this.id(), officeId }).then((result) => {
      if (!result || typeof result !== 'object' || 'success' in result) {
        throw new Error('Terminal server did not return agent runtime state.');
      }
      return result as Record<string, { alive: boolean; ready: boolean; inTurn: boolean; starting?: boolean }>;
    });
  }

  mainStartBackground(
    officeId: string, agentId: string, workingDir: string, hostWorkingDir: string,
    requireInactive: boolean, deadline: number,
  ): Promise<StartResult> {
    return this.request({
      type: 'start', requestId: this.id(), officeId, agentId, workingDir, hostWorkingDir,
      launchMode: 'copilot', background: true, requireInactive, deadline,
      readyTimeoutMs: Math.min(TerminalRelay.ENSURE_ONLINE_READY_TIMEOUT_MS, Math.max(1, deadline - Date.now())),
    }) as Promise<StartResult>;
  }

  /**
   * Reset (close + re-mint) an agent's session — the main-process equivalent of the
   * renderer's `terminal-reset-session` IPC. Used by Teams `/new` and `/clear` so a
   * remote user can start a fresh session for the agent. Resolves with the new GUID.
   */
  mainResetSession(officeId: string, agentId: string): Promise<{ success: boolean; sessionId?: string }> {
    return this.request({ type: 'reset-session', requestId: this.id(), officeId, agentId }) as Promise<{ success: boolean; sessionId?: string }>;
  }

  /**
   * Run a session control command (`/compact`, `/usage`, `/model`) via the SDK control
   * plane (unsupported on raw node-pty). Used by Teams slash-command interception.
   */
  mainRunControl(
    officeId: string,
    agentId: string,
    command: ControlCommandName,
    arg?: string,
  ): Promise<ControlCommandResult> {
    return this.request({ type: 'run-control-command', requestId: this.id(), officeId, agentId, command, arg }) as Promise<ControlCommandResult>;
  }

  /**
   * spec 015: answer a pending `ask_user` interaction. Distinct from
   * mainSubmitPrompt — resolves the pending user-input interaction (SDK/native-bridge);
   * raw node-pty reports failure. `requestId` is the single-resolution key.
   */
  mainSubmitAnswer(
    officeId: string,
    agentId: string,
    a: { requestId?: string; answer: string; wasFreeform: boolean },
  ): Promise<{ success: boolean; error?: string }> {
    return this.request({
      type: 'submit-answer',
      requestId: this.id(),
      officeId,
      agentId,
      answerRequestId: a.requestId,
      answer: a.answer,
      wasFreeform: a.wasFreeform,
    }) as Promise<{ success: boolean; error?: string }>;
  }

  /** Fire-and-forget: control whether copilot-events are mirrored to main for an agent without a viewer. */
  mainSetAgentForwarding(officeId: string, agentId: string, enabled: boolean): void {
    this.send({ type: 'set-agent-forwarding', officeId, agentId, enabled });
  }

  /**
   * Approve/reject a pending plan-mode (`exit_plan_mode`) interaction. Resolves the
   * blocked SDK handler (SDK/native-bridge). node-pty reports failure (render-only — the
   * plan is resolved in the local TUI). `planRequestId` is the single-resolution key.
   */
  mainSubmitPlanDecision(
    officeId: string,
    agentId: string,
    d: { requestId?: string; approved: boolean; selectedAction?: string; feedback?: string },
  ): Promise<{ success: boolean; error?: string }> {
    return this.request({
      type: 'submit-plan-decision',
      requestId: this.id(),
      officeId,
      agentId,
      planRequestId: d.requestId,
      approved: d.approved,
      selectedAction: d.selectedAction,
      feedback: d.feedback,
    }) as Promise<{ success: boolean; error?: string }>;
  }

  /**
   * Answer a pending `ask_user` **elicitation** (structured form) interaction. Resolves the
   * native-bridge extension's `onElicitationRequest` handler (or the SDK backend's) with a
   * per-field `content` map. node-pty reports failure (forms are never keystroke-injected).
   * `elicitationRequestId` is the single-resolution key.
   */
  mainSubmitElicitation(
    officeId: string,
    agentId: string,
    e: { requestId?: string; action: 'accept' | 'decline' | 'cancel'; content?: Record<string, string | number | boolean | string[]> },
  ): Promise<{ success: boolean; error?: string }> {
    return this.request({
      type: 'submit-elicitation',
      requestId: this.id(),
      officeId,
      agentId,
      elicitationRequestId: e.requestId,
      action: e.action,
      content: e.content,
    }) as Promise<{ success: boolean; error?: string }>;
  }

  private handleServerMessage(
    msg: ServerToMain,
    readyTimeout: ReturnType<typeof setTimeout>,
    onReady: () => void
  ): void {
    // ready + response don't need a live window
    if (msg.type === 'ready') {
      clearTimeout(readyTimeout);
      this.shuttingDown = false;
      console.log('[Relay] Terminal server ready');

      if (msg.backend) {
        this.backendInfo = msg.backend;
        // Push a fallback notice to the renderer if it's already loaded (covers
        // server respawn after a crash). On first boot the window may not exist
        // yet — the renderer also pulls via getBackendInfo() during init.
        if (msg.backend.fellBack) {
          const win = this.getWindow();
          if (win && !win.isDestroyed()) {
            win.webContents.send('backend-fallback', this.backendInfo);
          }
        }
      }

      // Flush any requests that arrived while the server was down
      if (this.queuedRequests.length > 0) {
        console.log(`[Relay] Flushing ${this.queuedRequests.length} queued request(s)`);
        for (const queued of this.queuedRequests) {
          if (this.pendingRequests.has(queued.msg.requestId)) this.send(queued.msg);
        }
        this.queuedRequests = [];
      }

      onReady();
      this.mainEvents.emit('server-ready');
      return;
    }

    if (msg.type === 'response') {
      const cb = this.pendingRequests.get(msg.requestId);
      if (cb) {
        this.pendingRequests.delete(msg.requestId);
        cb(msg.result);
      }
      return;
    }

    // All other messages forward to the renderer
    // First, mirror them to main-process consumers (e.g. the Teams service),
    // which must receive events even when no renderer window is present.
    switch (msg.type) {
      case 'handoff-progress':
        this.mainEvents.emit('handoff-progress', msg.record);
        break;
      case 'copilot-event':
        if (!msg.voiceOnly) this.mainEvents.emit('copilot-event', msg.agentId, msg.event);
        break;
      case 'copilot-turn-start':
        this.mainEvents.emit('copilot-turn-start', msg.agentId);
        break;
      case 'copilot-turn-end':
        this.mainEvents.emit('copilot-turn-end', msg.agentId, msg.officeId);
        break;
      case 'copilot-user-message':
        // Mirror to main-process consumers (the Teams service streams locally-typed
        // requests into an online thread) — the renderer path is handled below.
        this.mainEvents.emit('copilot-user-message', msg.agentId, msg.text);
        break;
      case 'copilot-tool-start':
        this.mainEvents.emit('copilot-tool-start', msg.agentId, msg.toolName, msg.toolId, msg.status);
        break;
      case 'copilot-ask-user':
        this.mainEvents.emit('copilot-ask-user', msg.agentId, msg.toolId, msg.requestId, msg.question, msg.options, msg.freeform);
        break;
      case 'copilot-ask-user-complete':
        this.mainEvents.emit('copilot-ask-user-complete', msg.agentId, msg.requestId);
        break;
      case 'copilot-plan':
        this.mainEvents.emit('copilot-plan', msg.agentId, msg.toolId, msg.requestId, msg.summary, msg.planContent, msg.actions, msg.recommendedAction);
        break;
      case 'copilot-plan-complete':
        this.mainEvents.emit('copilot-plan-complete', msg.agentId, msg.requestId, msg.approved, msg.selectedAction, msg.feedback);
        break;
      case 'copilot-elicitation':
        this.mainEvents.emit('copilot-elicitation', msg.agentId, msg.toolId, msg.requestId, msg.message, msg.mode, msg.fields);
        break;
      case 'copilot-elicitation-complete':
        this.mainEvents.emit('copilot-elicitation-complete', msg.agentId, msg.requestId, msg.action);
        break;
      case 'session-meta-updated':
        this.mainEvents.emit('session-meta-updated', msg.agentId, msg.meta, msg.officeId);
        break;
      case 'terminal-exit':
        this.mainEvents.emit('terminal-exit', msg.agentId, msg.exitCode, msg.officeId, msg.sessionId);
        break;
    }

    const win = this.getWindow();
    if (!win || win.isDestroyed()) return;

    switch (msg.type) {
      case 'handoff-progress':
        win.webContents.send('handoff-progress', msg.record);
        break;
      case 'terminal-data':
        win.webContents.send('terminal-data', msg.agentId, msg.data, msg.officeId, msg.sessionId);
        break;
      case 'terminal-exit':
        win.webContents.send('terminal-exit', msg.agentId, msg.exitCode, msg.officeId, msg.sessionId);
        break;
      case 'copilot-event':
        win.webContents.send('voice-event', msg.agentId, msg.event, msg.officeId, msg.sessionId);
        if (!msg.mainOnly) win.webContents.send('copilot-event', msg.agentId, msg.event);
        break;
      case 'copilot-tool-start':
        win.webContents.send('copilot-tool-start', msg.agentId, msg.toolName, msg.toolId, msg.status);
        break;
      case 'copilot-ask-user':
        win.webContents.send('copilot-ask-user', msg.agentId, msg.toolId, msg.requestId, msg.question, msg.options, msg.freeform);
        break;
      case 'copilot-ask-user-complete':
        win.webContents.send('copilot-ask-user-complete', msg.agentId, msg.requestId);
        break;
      case 'copilot-elicitation':
        win.webContents.send('copilot-elicitation', msg.agentId, msg.toolId, msg.requestId, msg.message, msg.mode, msg.fields);
        break;
      case 'copilot-elicitation-complete':
        win.webContents.send('copilot-elicitation-complete', msg.agentId, msg.requestId, msg.action);
        break;
      case 'copilot-tool-complete':
        win.webContents.send('copilot-tool-complete', msg.agentId, msg.toolId, msg.success);
        break;
      case 'copilot-turn-end':
        win.webContents.send('copilot-turn-end', msg.agentId, msg.officeId);
        break;
      case 'copilot-turn-start':
        win.webContents.send('copilot-turn-start', msg.agentId);
        break;
      case 'copilot-user-message':
        win.webContents.send('copilot-user-message', msg.agentId, msg.text);
        break;
      case 'session-meta-updated':
        win.webContents.send('session-meta-updated', msg.agentId, msg.meta, msg.officeId);
        break;
      case 'terminal-preload-status':
        win.webContents.send('terminal-preload-status', msg.agentId, msg.status, msg.officeId);
        break;
      case 'backend-online':
        win.webContents.send('backend-online', msg.officeId, msg.backend);
        break;
      case 'backend-session-fallback':
        win.webContents.send('backend-session-fallback', msg.officeId, msg.agentId, msg.reason);
        break;
    }
  }

  // ── IPC Handler Registration ──────────────────────────────────

  registerIpc(): void {
    ipcMain.handle('terminal-backend-info', () => this.backendInfo);

    ipcMain.handle('terminal-start', (_event, officeId: string, agentId: string, workingDir?: string, cols?: number, rows?: number, preseededPrompt?: string, launchMode?: 'copilot' | 'shell', hostWorkingDir?: string) =>
      this.request({ type: 'start', requestId: this.id(), officeId, agentId, workingDir, hostWorkingDir, cols, rows, preseededPrompt, launchMode })
    );

    ipcMain.handle('terminal-attach', (_event, officeId: string, agentId: string, foreground?: boolean) =>
      this.request({ type: 'attach', requestId: this.id(), officeId, agentId, foreground })
    );

    ipcMain.handle(
      'terminal-activate',
      (
        _event,
        officeId: string,
        agentId: string,
        opts?: {
          workingDir?: string;
          hostWorkingDir?: string;
          cols?: number;
          rows?: number;
          launchMode?: 'copilot' | 'shell';
          foreground?: boolean;
          needScrollback?: boolean;
        },
      ) =>
        this.request({
          type: 'activate',
          requestId: this.id(),
          officeId,
          agentId,
          workingDir: opts?.workingDir,
          hostWorkingDir: opts?.hostWorkingDir,
          cols: opts?.cols,
          rows: opts?.rows,
          launchMode: opts?.launchMode,
          foreground: opts?.foreground,
          needScrollback: opts?.needScrollback,
        }),
    );

    ipcMain.handle('terminal-detach', (_event, officeId: string, agentId: string) => {
      this.send({ type: 'detach', officeId, agentId });
      return { success: true };
    });

    // Request/response so the renderer knows if the write actually reached a PTY
    ipcMain.handle('terminal-write', (_event, officeId: string, agentId: string, data: string) =>
      this.request({ type: 'write', requestId: this.id(), officeId, agentId, data })
    );

    // spec 017: answer a pending ask_user via the sanctioned submit-answer channel
    // (resolves the SDK/native-bridge interaction; unsupported on raw node-pty) —
    // NOT raw `write`, which would only select a choice prompt's highlighted option.
    ipcMain.handle(
      'terminal-submit-answer',
      (_event, officeId: string, agentId: string, a: { requestId?: string; answer: string; wasFreeform: boolean }) =>
        this.mainSubmitAnswer(officeId, agentId, a),
    );

    // spec 017: send a follow-up prompt to a specific agent via the sanctioned
    // submit-prompt channel (SDK session.send / native bridge; unsupported on
    // raw node-pty), targeted by agentId — never raw `write`.
    ipcMain.handle(
      'terminal-submit-prompt',
      (_event, officeId: string, agentId: string, prompt: string, label?: string) =>
        this.mainSubmitPrompt(officeId, agentId, prompt, label),
    );

    ipcMain.handle('terminal-resize', (_event, officeId: string, agentId: string, cols: number, rows: number) => {
      this.send({ type: 'resize', officeId, agentId, cols, rows });
      return { success: true };
    });

    ipcMain.handle('set-yolo', (_event, enabled: boolean) => {
      return this.request({ type: 'set-yolo', requestId: this.id(), enabled: !!enabled });
    });

    ipcMain.handle('set-additional-params', (_event, params: string) => {
      this.send({ type: 'set-additional-params', params: String(params ?? '') });
      return { success: true };
    });

    ipcMain.handle('terminal-kill', (_event, officeId: string, agentId: string) =>
      this.request({ type: 'kill', requestId: this.id(), officeId, agentId })
    );

    ipcMain.handle('terminal-exists', (_event, officeId: string, agentId: string) =>
      this.request({ type: 'exists', requestId: this.id(), officeId, agentId })
    );

    ipcMain.handle('terminal-pop-out', (_event, officeId: string, agentId: string) =>
      this.request({ type: 'pop-out', requestId: this.id(), officeId, agentId })
    );

    ipcMain.handle('get-session-id', (_event, officeId: string, agentId: string) =>
      this.request({ type: 'get-session-id', requestId: this.id(), officeId, agentId })
    );

    ipcMain.handle('set-session-id', (_event, officeId: string, agentId: string, sessionId: string) =>
      this.request({ type: 'set-session-id', requestId: this.id(), officeId, agentId, sessionId })
    );

    ipcMain.handle('reset-all-sessions', (_event, officeId: string) =>
      this.request({ type: 'reset-all-sessions', requestId: this.id(), officeId })
    );

    ipcMain.handle('refresh-office-backend', (_event, officeId: string) =>
      this.request({ type: 'refresh-office-backend', requestId: this.id(), officeId })
    );

    ipcMain.handle('terminal-reset-session', (_event, officeId: string, agentId: string) =>
      this.request({ type: 'reset-session', requestId: this.id(), officeId, agentId })
    );

    ipcMain.handle('terminal-restore-session', (_event, officeId: string, agentId: string, sessionId: string) =>
      this.request({ type: 'restore-session', requestId: this.id(), officeId, agentId, sessionId })
    );

    ipcMain.handle('terminal-get-session-history', (_event, officeId: string, agentId: string) =>
      this.request({ type: 'get-session-history', requestId: this.id(), officeId, agentId }) as Promise<SessionHistoryEntry[]>
    );

    ipcMain.handle('terminal-clear-session-history', (_event, officeId: string, agentId: string) =>
      this.request({ type: 'clear-session-history', requestId: this.id(), officeId, agentId })
    );

    ipcMain.handle('list-active-terminals', () =>
      this.request({ type: 'list-active', requestId: this.id() })
    );

    ipcMain.handle('query-agent-statuses', (_event, officeId?: string) =>
      this.request({ type: 'query-agent-statuses', requestId: this.id(), officeId } as MsgQueryAgentStatuses)
    );

    ipcMain.handle('set-session-meta', (_event, officeId: string, agentId: string, meta: { title?: string; description?: string }) =>
      this.request({ type: 'set-session-meta', requestId: this.id(), officeId, agentId, meta })
    );

    ipcMain.handle('get-session-meta', (_event, officeId: string, agentId: string) =>
      this.request({ type: 'get-session-meta', requestId: this.id(), officeId, agentId })
    );

    ipcMain.handle('get-all-session-meta', (_event, officeId: string) =>
      this.request({ type: 'get-all-session-meta', requestId: this.id(), officeId })
    );

    ipcMain.handle('create-office-session', (_event, officeId: string) =>
      this.request({ type: 'create-office-session', requestId: this.id(), officeId })
    );

    ipcMain.handle('delete-office-session', (_event, officeId: string) =>
      this.request({ type: 'delete-office-session', requestId: this.id(), officeId })
    );

    ipcMain.handle('transfer-session', (_event, fromOfficeId: string, toOfficeId: string, agentId: string) =>
      this.request({ type: 'transfer-session', requestId: this.id(), fromOfficeId, toOfficeId, agentId })
    );
  }
}
