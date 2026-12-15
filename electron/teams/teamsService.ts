// Teams service orchestrator (T016 + US1–US5 + lifecycle).
//
// Owns: the online-agent bindings, the receive transport, prompt dispatch, reply posting,
// reconnect/teardown/GC lifecycle. Injectable deps make it unit-testable without live
// network/auth/terminal.

import type { TokenProvider } from './auth';
import type { GraphSender } from './graphClient';
import type { MessageSource } from './chatsvcClient';
import type { SessionGateway, AgentEvent } from './sessionGateway';
import type { TeamsOnlineStore } from './onlineAgentsStore';
import { gcStale } from './onlineAgentsStore';
import { DispatchQueue, type DispatchItem } from './dispatchQueue';
import { MessageFilter } from './messageFilter';
import { normalizeHandle, assignHandle } from './handleRegistry';
import { parseChannelLink } from './channelLink';
import { formatThreadLink, parseThreadLink } from './threadLink';
import { resolveChannel, activeChannelSet } from './channelResolver';
import { tokenMatch, normalizeKeywords } from './keywordMatch';
import { chunkReply } from './chunk';
import { escapeHtml, linkifyHtml } from './htmlText';
import { extractImageMarkers, loadHostedImages, hostedImagesHtml } from './imageMarker';
import type { HostedImage } from './imageMarker';
import { shouldAutoRenderMarkdown, hasExistingImageSentinel } from './markdownDetect';
import { createAutoImageRenderer } from './autoImageRenderer';
import type { AutoImageRenderer } from './autoImageRenderer';
import { normalizeWorkingDir } from './workingDir';
import { extractFileMarkers, loadAttachmentFiles } from './fileMarker';
import type { AttachmentFile } from './fileMarker';
import { pickAckQuip, pickOrchestratorAckQuip } from './ackQuips';
import { tlog, twarn } from './log';
import { isAzLoginError } from './auth';
import { isOrchestratorKey } from '../orchestrator/orchestratorIdentity';
import type { TeamsAgentsPauseResult } from '../orchestrator/types';
import { resolveSlashCommand, type SlashCommand } from './slashCommands';
import { formatControlData, formatHelp } from './slashCommandFormat';
import type {
  TeamsSettings,
  OnlineAgentBinding,
  KnownThread,
  InboundMessage,
  OnlineAgentStatus,
  PendingQuestion,
  AskUserOption,
  PendingPlan,
  PlanOption,
  PendingElicitation,
  ElicitationFieldView,
  ElicitationFieldOptionView,
  ChannelCoords,
  ThreadCoords,
} from './types';

export interface TeamsToast {
  level: 'info' | 'warn' | 'error';
  message: string;
  /** Optional display duration (ms). Omitted ⇒ renderer default. */
  durationMs?: number;
}

export interface AgentInfo {
  displayName: string;
  workingDir: string;
}

/** Context the renderer supplies when bringing an agent online. */
export interface RegisterContext {
  officeId: string;
  agentId: string;
  displayName: string;
  workingDir: string;
  /** Internal coordinator seam: use only after verifying this session is ready. */
  readySessionId?: string;
  /** Internal lifecycle budget; late registration may retain a thread but must never enable routing. */
  deadline?: number;
  /** Per-office override channel deep-link (office.teamsChannelUrl); may be empty. */
  officeChannelUrl?: string;
  /**
   * Per-office relay @mention override (office.teamsMentionType/teamsMentionValue). When
   * type is 'none' or value is empty, the global operator-configured mention applies.
   */
  officeMentionType?: 'user' | 'tag' | 'none';
  officeMentionValue?: string;
  /**
   * Listener office (spec 023): bind this PRE-EXISTING Teams thread (a message/thread
   * deep-link) instead of auto-creating one. When present and valid, the thread's link
   * also defines the channel (no office/default channel needed). The agent announces
   * itself with a reply into the thread rather than starting a new one.
   */
  threadUrl?: string;
  /** Listener office (spec 023): tracked keywords seeded into the binding (token match). */
  keywords?: string[];
  /** Listener office (spec 023): when true, the agent only answers keyword-matching messages. */
  keywordGatingEnabled?: boolean;
  /**
   * Listener office (spec 023): when true this is a listener office, so a missing/invalid
   * {@link threadUrl} is a hard error (`no-thread`) — threads are never auto-created and an
   * agent cannot come online until a thread has been defined for it.
   */
  listener?: boolean;
  /**
   * Listener office (spec 023): when true, this agent never posts the "message received"
   * ack reply, regardless of the global {@link TeamsSettings.ackEnabled} setting.
   */
  ackDisabled?: boolean;
  /**
   * Listener office (spec 023): when true, skip posting the initial "is now online"
   * (and reconnect) announcement message when binding an existing thread.
   */
  initMessageDisabled?: boolean;
  /**
   * Listener office (spec 023): optional context prompt prepended once to the first
   * message of each newly triggered channel thread.
   */
  initialPrompt?: string;
  /**
   * Listener office (spec 023): internal flag marking a dedicated-thread binding
   * auto-spawned by a channel-wide listener (excluded from future root-post fan-out).
   */
  spawnedFromChannelListener?: boolean;
}

export interface InactiveOfficeAgent {
  agentId: string;
  displayName: string;
  workingDir: string;
}

export interface ChannelAgentDispatcher {
  listInactiveAgents(officeId: string): Promise<InactiveOfficeAgent[]>;
  activateInactiveAgent(
    officeId: string,
    agentId: string,
  ): Promise<{ success: boolean; sessionId?: string; alreadyActive?: boolean; error?: string }>;
  deactivateAgent?(officeId: string, agentId: string): Promise<void>;
}

export interface RegisterResult {
  success: boolean;
  handle?: string;
  threadWebUrl?: string;
  state?: 'online' | 'paused';
  error?: string;
}

interface RegistrationThread extends KnownThread {
  /** Recovery metadata for a thread whose registration did not complete. */
  registrationBinding?: OnlineAgentBinding;
}

export interface TeamsServiceDeps {
  store: TeamsOnlineStore;
  tokens: TokenProvider;
  graph: GraphSender;
  /**
   * Optional distinct-identity notifier used ONLY for the end-of-response completion
   * ping (the relay/Dump-channel sender). Reply content always posts via {@link graph}
   * (the signed-in user); this sends one message per response so a Power Automate flow
   * re-posts it under a distinct bot identity with an @mention. Omit to disable.
   */
  notifier?: GraphSender;
  /** Whether the completion notification is active (relay Dump channel configured + flag on). */
  isNotifyActive?: () => boolean;
  source: MessageSource;
  gateway: SessionGateway;
  /** Current global Teams settings. */
  getSettings: () => TeamsSettings;
  /**
   * Optional child-process markdown→image renderer for the spec-018 auto-render feature.
   * Injected in tests; defaults to {@link createAutoImageRenderer} in production. The whole
   * auto-render path is additionally gated by {@link TeamsSettings.autoRenderMarkdownImages}
   * (default ON).
   */
  autoRenderer?: AutoImageRenderer;
  /** Emit a per-agent status change to the renderer. */
  emitStatus: (s: OnlineAgentStatus) => void;
  /** Emit a toast to the renderer. */
  emitToast: (t: TeamsToast) => void;
  now?: () => number;
  /**
   * Quiet period (ms) after a turn-end before a dispatch is closed out (forwarding
   * stopped, queue released). Bridges the gap between a tool-using response's turns
   * so no later turn is missed. Defaults to {@link TURN_SETTLE_MS}; tests may lower it.
   */
  turnSettleMs?: number;
  /**
   * Optional inactive-agent pool for channel-wide listeners: when wired, each qualifying
   * channel root post spins up the next available inactive agent in the same office and
   * binds it to the triggering post as its dedicated thread.
   */
  channelDispatcher?: ChannelAgentDispatcher;
}

interface PendingTurn {
  officeId: string;
  agentId: string;
  binding: OnlineAgentBinding;
  chunks: string[];
  resolve: () => void;
  startedAt: number;
  lastCheckIn: number;
  /**
   * Text of the most recent non-empty turn flushed during this dispatch. Drives the
   * end-of-response completion notification's preview. Undefined ⇒ the agent produced
   * no text this dispatch, so no completion ping is sent.
   */
  lastReplyText?: string;
  /**
   * Debounce timer armed on each `turn-end` and cancelled if the agent resumes
   * (new message/turn/tool) before it fires. Null when not waiting to settle.
   */
  settleTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Accumulator for a locally-driven (non-Teams) turn on an online agent. Mirrors the
 * subset of {@link PendingTurn} the ambient stream needs. No `resolve` (there is no
 * dispatch-queue promise to settle) — a local turn just streams its text into the
 * thread and, once idle, fires the same end-of-response completion notification as a
 * Teams-driven dispatch.
 */
interface AmbientTurn {
  officeId: string;
  agentId: string;
  binding: OnlineAgentBinding;
  chunks: string[];
  startedAt: number;
  /**
   * Text of the most recent non-empty turn flushed during this local response. Drives
   * the end-of-response completion notification's empty-turn skip. Undefined ⇒ the agent
   * produced no text this response, so no completion ping is sent.
   */
  lastReplyText?: string;
  settleTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * A relayed orchestrator tool-approval gate awaiting an in-thread Approve/Deny reply
 * (spec 016 Workstream B). At most one per online agent; transient, in-memory,
 * main-process only (never persisted). Distinct from {@link PendingQuestion} — it
 * resolves via `gateway.respondPermission`, NOT `submitAnswer`.
 */
interface PendingApproval {
  agentId: string;
  officeId: string;
  binding: OnlineAgentBinding;
  toolCallId: string;
  toolName: string;
  summary: string;
  /** Single-resolution latch — first Approve/Deny (or the timeout) wins. */
  resolved: boolean;
  createdAt: number;
  /** Auto-deny timer; cleared on resolution. */
  timer: ReturnType<typeof setTimeout> | null;
}

const RECONCILE_MS = 15_000;

/**
 * A single Teams-driven prompt can span MULTIPLE copilot turns: an agent that uses
 * a tool emits `message → tool → turn_end` and then resumes in a fresh
 * `turn_start → message → turn_end`. Finalizing on the first `turn_end` would post
 * only the pre-tool text and silently drop the real answer (and any office-image
 * sentinel it carries). Instead we debounce finalization by this quiet period on
 * each `turn_end`, cancelling if the agent produces more output first, so the whole
 * multi-turn response is accumulated and posted once the agent truly goes idle.
 */
const TURN_SETTLE_MS = 2500;

/** Long-lived duration (ms) for the actionable "run az login" credential toast. */
const AUTH_TOAST_DURATION_MS = 60_000;

/**
 * spec 016 (Workstream B): how long a relayed orchestrator approval waits for an
 * in-thread Approve/Deny reply before it auto-resolves as DENY. Preserves the
 * non-YOLO invariant (nothing runs without an explicit approval) even when the
 * remote driver goes silent.
 */
const PERMISSION_TIMEOUT_MS = 5 * 60 * 1000;

/** While the credential stays broken, re-emit the az-login toast at most this often. */
const AUTH_TOAST_REPEAT_MS = 5 * 60 * 1000;

/**
 * Diagnostic outcome of the spec-018 auto-render hook (FR-013). Every value except
 * `rendered` means the plain-text reply stands alone (already posted) — no reply is
 * ever dropped. Returned for logging/testing; has no side effects itself.
 */
type AutoRenderOutcome =
  | 'disabled'
  | 'skipped-empty'
  | 'skipped-existing-sentinel'
  | 'skipped-no-markdown'
  | 'skipped-no-renderer'
  | 'fallback-render-error'
  | 'fallback-image-rejected'
  | 'fallback-send-failed'
  | 'fallback-error'
  | 'rendered';

export class TeamsService {
  private bindings: OnlineAgentBinding[] = [];
  private knownThreads: RegistrationThread[] = [];
  private readonly filter: MessageFilter;
  private readonly queue: DispatchQueue;
  private readonly pending = new Map<string, PendingTurn>(); // key = agentId
  /**
   * Ambient (locally-driven) turn accumulators, keyed by agentId. Populated only
   * when an online agent produces output that was NOT triggered by a Teams dispatch
   * (i.e. someone drove the agent in the app's own terminal). Streams those turns
   * into the bound thread so the channel mirrors everything the online agent does,
   * not just replies to Teams-originated requests. Disjoint from {@link pending}:
   * an agent with an in-flight Teams dispatch never uses this map.
   */
  private readonly ambient = new Map<string, AmbientTurn>(); // key = agentId
  /**
   * Pending `ask_user` questions awaiting an answer, keyed by agentId (spec 015).
   * At most one per online agent — a new `ask-user` supersedes the prior record.
   * Transient, in-memory, main-process only (never persisted). Distinct from
   * {@link pending} (in-flight Teams dispatches) and {@link ambient}.
   */
  private readonly pendingQuestions = new Map<string, PendingQuestion>(); // key = agentId
  /**
   * Pending `exit_plan_mode` approvals awaiting an in-thread decision, keyed by agentId.
   * At most one per online agent; transient, in-memory. Resolved via `gateway.respondPlan`.
   * Only populated on the SDK/native-bridge backend (non-empty requestId) — the node-pty
   * backend is render-only (plan approved in the local TUI).
   */
  private readonly pendingPlans = new Map<string, PendingPlan>(); // key = agentId
  /**
   * Pending `ask_user` **elicitation** (structured multi-field form) answers awaiting an
   * in-thread reply, keyed by agentId. At most one per online agent; transient, in-memory.
   * Resolved via `gateway.respondElicitation`. Only populated on the SDK/native-bridge
   * backend (non-empty requestId, form mode, ≥1 field) — other cases are render-only.
   */
  private readonly pendingElicitations = new Map<string, PendingElicitation>(); // key = agentId
  /**
   * Pending orchestrator tool-approval gates awaiting an in-thread Approve/Deny reply
   * (spec 016 Workstream B), keyed by agentId. At most one per online agent; transient,
   * in-memory. Resolved via `gateway.respondPermission` — never `submitAnswer`.
   */
  private readonly pendingApprovals = new Map<string, PendingApproval>(); // key = agentId
  /**
   * One-shot origin tags for the NEXT ambient turn per agentId → expiry timestamp
   * (spec 017). Set when the orchestrator dispatches an approved follow-up prompt so
   * the target agent's mirrored request reads "🎩 Orchestrator" instead of the default
   * "👤 Human local request". Consumed by the next ambient user-message; TTL-bounded so
   * an undelivered prompt can't mislabel a later genuine local request.
   */
  private readonly orchestratorPromptOrigins = new Map<string, number>(); // key = agentId → expiry
  private static readonly ORCH_ORIGIN_TTL_MS = 2 * 60 * 1000;
  /**
   * Message ids of every message the app has posted (thread roots + replies).
   * Primary self-loop guard: an inbound message whose id is here is our own echo
   * and is dropped before all other processing. Deterministic — does not depend on
   * content markers surviving Teams' sanitizer. Capped FIFO to bound memory.
   */
  private readonly postedMessageIds = new Set<string>();
  private readonly postedOrder: string[] = [];
  private static readonly MAX_POSTED_IDS = 2000;
  private unsubEvent: (() => void) | null = null;
  private unsubExit: (() => void) | null = null;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private readonly now: () => number;
  private readonly settleMs: number;
  /** Child-process markdown→image renderer for the spec-018 auto-render feature. */
  private readonly autoRenderer: AutoImageRenderer;
  /** True once a hard token failure has been surfaced and not yet recovered. */
  private authBroken = false;
  /** Timestamp of the last az-login toast (throttle guard). 0 ⇒ never shown. */
  private lastAuthToastAt = 0;
  /** Last observed receive-transport health, to emit connect/reconnect notices once per transition. */
  private lastTransportHealth: 'connected' | 'disconnected' | 'error' | 'unknown' = 'unknown';
  /**
   * True while the top-bar "Teams: Connection Paused" toggle (or the
   * orchestrator's set_teams_agents_connection tool) has paused non-orchestrator
   * agent connections. Distinct from {@link TeamsSettings.enabled} — that flag
   * is the full feature kill switch (closes the shared transport, affects every
   * binding including the orchestrator's); this only gates per-binding
   * forwarding/online state and is set/cleared by {@link pauseAgentConnections}
   * / {@link resumeAgentConnections}.
   */
  private agentsPaused = false;
  private inboundWake: { bindings: Set<OnlineAgentBinding>; promise: Promise<TeamsAgentsPauseResult> } | null = null;
  private readonly registrations = new Map<string, { signature: string; promise: Promise<RegisterResult> }>();
  private readonly registrationIntents = new Map<string, number>();
  private registrationEpoch = 0;
  private pauseEpoch = 0;
  /** Keep externally-created threads even if local persistence or the connecting intent fails. */
  private readonly registrationThreads = new Map<string, OnlineAgentBinding>();
  /** Round-robin cursor per `${officeId}:${channelId}` for channel-listener spawning. */
  private readonly channelRoundRobinCursor = new Map<string, string>();
  /** In-flight channel-listener agent reservations (`${officeId}:${agentId}`) to prevent double-pick races. */
  private readonly pendingAssignments = new Set<string>();

  constructor(private readonly deps: TeamsServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.settleMs = deps.turnSettleMs ?? TURN_SETTLE_MS;
    this.autoRenderer = deps.autoRenderer ?? createAutoImageRenderer({ warn: (m) => twarn(m) });
    this.filter = new MessageFilter(this.now);
    this.queue = new DispatchQueue((item) => this.processDispatch(item));
  }

  // ── Lifecycle ────────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    tlog('Service starting…');

    const state = await this.deps.store.load();
    // 30-day GC (FR-024a).
    const { kept, removed } = gcStale(state.bindings, this.now());
    this.bindings = kept.map((b) => ({
      ...b, online: false, ...(b.boundExistingThread ? { pausedByUser: false } : {}),
    })); // reconnect is event-driven
    this.knownThreads = state.knownThreads;
    this.registrationThreads.clear();
    for (const thread of this.knownThreads) {
      const b = thread.registrationBinding;
      if (b) {
        if (b.boundExistingThread) b.pausedByUser = false;
        this.registrationThreads.set(JSON.stringify([b.officeId, b.agentId]), b);
      }
    }
    // A pause persists across restarts (pausedByUser survives on each binding),
    // but `agentsPaused` itself is in-memory only — recompute it from the
    // reloaded bindings so the pill/tool report "Paused" immediately after a
    // restart instead of falsely showing "Active" while every paused binding
    // sits dark (reconcile() correctly keeps skipping them either way; this
    // only fixes what the status/pill SHOWS).
    this.agentsPaused = [...this.bindings, ...this.registrationThreads.values()]
      .some((b) => b.pausedByUser && !b.boundExistingThread && !isOrchestratorKey(b.officeId, b.agentId));
    tlog(`Loaded ${this.bindings.length} persisted binding(s), ${this.knownThreads.length} known thread(s).`);
    if (removed.length > 0) {
      await this.persist();
      tlog(`GC removed ${removed.length} stale binding(s) (>30 days).`);
      this.deps.emitToast({
        level: 'info',
        message: `Teams: cleaned up ${removed.length} stale agent binding(s) (>30 days).`,
      });
    }

    this.unsubEvent = this.deps.gateway.onAgentEvent((e) => this.onAgentEvent(e));
    this.unsubExit = this.deps.gateway.onSessionExit((agentId) => this.onSessionExit(agentId));

    await this.deps.source.start((m) => {
      void this.handleInbound(m);
    });
    this.updateSourceChannels();
    tlog(`Receive transport started (health=${this.deps.source.health}).`);

    this.reconcileTimer = setInterval(() => void this.reconcile(), RECONCILE_MS);
    // Attempt immediate reconnect for persisted bindings.
    void this.reconcile();
  }

  async stop(): Promise<void> {
    this.started = false;
    this.registrationEpoch++;
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = null;
    this.unsubEvent?.();
    this.unsubExit?.();
    this.unsubEvent = this.unsubExit = null;
    // Clear any in-flight ambient turn timers so nothing fires after stop.
    for (const rec of this.ambient.values()) {
      if (rec.settleTimer) clearTimeout(rec.settleTimer);
    }
    this.ambient.clear();
    // Forwarding is enabled for an agent's whole online lifetime (register/reconnect),
    // so stopping the service — e.g. when Teams remote is disabled in settings, which
    // calls stop() WITHOUT goOffline — must disable it for every online binding, else
    // the terminal server keeps mirroring events for agents that are no longer served.
    for (const b of this.bindings) {
      if (b.online) this.deps.gateway.setForwarding(b.officeId, b.agentId, false);
    }
    // Drop all queued work BEFORE resolving in-flight dispatches: resolving a dispatch
    // promise lets DispatchQueue.drain() advance, so a non-empty queue would otherwise
    // start a NEW dispatch mid-shutdown (re-enabling forwarding + submitting a prompt).
    // With queues cleared, the drain loop simply finds nothing and exits. (started is
    // already false above, so processDispatch also self-guards as defense in depth.)
    for (const [agentId, rec] of this.pending) {
      this.queue.clear(rec.officeId, agentId);
      this.cancelSettle(rec);
      rec.resolve();
      this.pending.delete(agentId);
    }
    await this.deps.source.stop();
    tlog('Service stopped.');
  }

  // ── Public API (invoked from IPC) ────────────────────────────

  getStatuses(): OnlineAgentStatus[] {
    return this.bindings.map((b) => this.toStatus(b));
  }

  getStatus(officeId: string, agentId: string): OnlineAgentStatus | null {
    const b = this.findBinding(officeId, agentId);
    return b ? this.toStatus(b) : null;
  }

  /** Whether the top-bar/orchestrator pause toggle currently has agent connections paused. */
  isAgentsPaused(): boolean {
    return this.agentsPaused;
  }

  /**
   * Pause Teams streaming for every online, non-orchestrator binding: disables
   * forwarding (stops mirroring the agent's activity out) and marks the binding
   * offline + `pausedByUser`. The shared receive transport stays subscribed so
   * a valid reply to a paused thread can resume agent connections. This does
   * NOT touch the shared receive transport (the
   * orchestrator's own binding needs it to stay connected) and does NOT remove
   * the binding or its thread mapping — `resumeAgentConnections()` reconnects
   * every one of them back into its EXISTING thread via the normal event-driven
   * reconcile path (posts "🔄 Reconnected"), exactly like a dropped-then-restored
   * session. The orchestrator's binding (ORCHESTRATOR_OFFICE_ID/ORCHESTRATOR_AGENT_ID)
   * is always skipped — this never affects the orchestrator's Teams presence.
   */
  async pauseAgentConnections(): Promise<TeamsAgentsPauseResult> {
    if (!this.deps.getSettings().enabled) {
      return { outcome: 'unavailable', count: 0, message: 'Teams remote is disabled in settings.' };
    }
    this.pauseEpoch++;
    let onlineCount = 0;
    for (const b of this.bindings) {
      if (b.boundExistingThread || isOrchestratorKey(b.officeId, b.agentId)) continue;
      // Tag EVERY non-orchestrator binding, not just currently-online ones —
      // one that's offline-but-reconnecting (e.g. right after app start, or a
      // dropped session mid-retry) must also be marked so reconcile()'s
      // event-driven reconnect (and register()) treat it as paused instead of
      // silently bringing it back online mid-pause.
      b.pausedByUser = true;
      if (!b.online) continue;
      b.online = false;
      this.deps.gateway.setForwarding(b.officeId, b.agentId, false);
      // Immediately quiesce dispatch state (queue/ambient/in-flight turn) so an
      // already-in-progress turn can't post a late reply after the user asked
      // to pause — mirrors goOffline()'s cleanup, but the binding/thread itself
      // is kept (unlike goOffline, which removes it).
      this.quiesceDispatchState(b.officeId, b.agentId);
      this.deps.emitStatus(this.toStatus(b));
      onlineCount++;
    }
    this.agentsPaused = true;
    await this.persist();
    this.updateSourceChannels();
    tlog(`Paused ${onlineCount} agent Teams connection(s) (orchestrator unaffected).`);
    return {
      outcome: onlineCount > 0 ? 'paused' : 'already-paused',
      count: onlineCount,
      message:
        onlineCount > 0
          ? `Paused ${onlineCount} agent Teams connection(s). The orchestrator's own Teams presence is unaffected.`
          : 'No online agent Teams connections to pause (orchestrator unaffected either way).',
    };
  }

  /**
   * Resume every binding paused by {@link pauseAgentConnections}: clears the
   * `pausedByUser` tag and runs an immediate reconcile pass, which re-onlines
   * each one into its SAME existing thread (session + binding were never torn
   * down) and posts its usual "🔄 Reconnected" notice — identical to a normal
   * dropped-connection recovery. The orchestrator is never touched (it was
   * never paused).
   */
  async resumeAgentConnections(): Promise<TeamsAgentsPauseResult> {
    if (!this.deps.getSettings().enabled) {
      return { outcome: 'unavailable', count: 0, message: 'Teams remote is disabled in settings.' };
    }
    const toResume = this.bindings.filter((b) => b.pausedByUser && !b.boundExistingThread);
    for (const b of toResume) b.pausedByUser = false;
    this.agentsPaused = false;
    for (const b of toResume) this.deps.emitStatus(this.toStatus(b));
    if (toResume.length > 0) {
      await this.persist();
    }
    // Let the normal event-driven path do the actual reconnect (ready-check,
    // forwarding re-enable, "Reconnected" notice) — reuse reconcile(), don't
    // duplicate its logic here.
    await this.reconcile();
    tlog(`Resumed ${toResume.length} paused agent Teams connection(s).`);
    return {
      outcome: toResume.length > 0 ? 'resumed' : 'already-active',
      count: toResume.length,
      message:
        toResume.length > 0
          ? `Resuming ${toResume.length} agent Teams connection(s) — they will reconnect shortly.`
          : 'No paused agent Teams connections to resume.',
    };
  }

  /**
   * Note that the orchestrator just dispatched an approved follow-up prompt to `agentId`
   * (spec 017). Tags the agent's NEXT ambient turn so its mirrored request is attributed
   * to the orchestrator. No-op unless the agent is currently online in Teams (bounds the
   * flag to a surface where it can matter).
   */
  noteOrchestratorPrompt(agentId: string): void {
    const online = this.bindings.some((b) => b.agentId === agentId && b.online);
    if (!online) return;
    this.orchestratorPromptOrigins.set(agentId, this.now() + TeamsService.ORCH_ORIGIN_TTL_MS);
  }

  /** Consume a pending orchestrator-origin tag for `agentId`; true only if set and unexpired. */
  private consumeOrchestratorOrigin(agentId: string): boolean {
    const expiry = this.orchestratorPromptOrigins.get(agentId);
    if (expiry == null) return false;
    this.orchestratorPromptOrigins.delete(agentId);
    return expiry > this.now();
  }

  /** Ensure a ready session, reuse/create its thread, and bind with single-flight intent guards. */
  register(
    ctx: RegisterContext,
  ): Promise<RegisterResult> {
    const key = JSON.stringify([ctx.officeId, ctx.agentId]);
    const signature = JSON.stringify([
      ctx.displayName, normalizeWorkingDir(ctx.workingDir || ''),
      ctx.officeChannelUrl, ctx.officeMentionType, ctx.officeMentionValue,
      ctx.readySessionId, ctx.listener, ctx.threadUrl, ctx.keywordGatingEnabled, ctx.keywords, ctx.ackDisabled, ctx.initMessageDisabled,
      (ctx.initialPrompt || '').trim(), !!ctx.spawnedFromChannelListener,
    ]);
    const pending = this.registrations.get(key);
    if (pending) {
      return pending.signature === signature
        ? pending.promise
        : Promise.resolve({ success: false, error: 'Registration already in progress for this agent.' });
    }
    const intent = this.registrationIntents.get(key) ?? 0;
    const epoch = this.registrationEpoch;
    const pauseEpoch = this.pauseEpoch;
    const cancelled = () =>
      (ctx.deadline !== undefined && Date.now() >= ctx.deadline) ||
      epoch !== this.registrationEpoch ||
      intent !== (this.registrationIntents.get(key) ?? 0) ||
      (!ctx.listener && !isOrchestratorKey(ctx.officeId, ctx.agentId) && pauseEpoch !== this.pauseEpoch) ||
      !this.deps.getSettings().enabled;
    const promise = Promise.resolve()
      .then(() => this.registerOnce(ctx, key, cancelled))
      .catch((e: unknown) => ({
        success: false,
        error: `Teams registration failed: ${(e as Error).message}`,
        ...(this.registrationThreads.has(key)
          ? { threadWebUrl: this.registrationThreads.get(key)!.threadWebUrl }
          : {}),
      }))
      .finally(() => { this.registrations.delete(key); });
    this.registrations.set(key, { signature, promise });
    return promise;
  }

  private async registerOnce(
    ctx: RegisterContext,
    key: string,
    cancelled: () => boolean,
  ): Promise<RegisterResult> {
    const { officeId, agentId } = ctx;
    const settings = this.deps.getSettings();
    if (!settings.enabled) return { success: false, error: 'Teams remote is disabled in settings.' };
    const cancellationResult = (b?: OnlineAgentBinding): RegisterResult => ({
      success: false, error: 'Registration cancelled by a newer Teams connection intent.',
      ...(b ? { handle: b.handle, threadWebUrl: b.threadWebUrl } : {}),
    });
    if (cancelled()) return cancellationResult();
    let verifiedSessionId: string | null = null;
    if (ctx.readySessionId !== undefined) {
      verifiedSessionId = await this.deps.gateway.getSessionId(officeId, agentId);
      if (cancelled()) return cancellationResult();
      if (!ctx.readySessionId || verifiedSessionId !== ctx.readySessionId) {
        return { success: false, error: 'Verified ready session is stale: session id no longer matches.' };
      }
      const ready = await this.deps.gateway.isAgentReady(officeId, agentId).catch(() => false);
      if (cancelled()) return cancellationResult();
      if (!ready) return { success: false, error: 'Verified ready session is stale: agent is no longer ready.' };
    }
    // Spec 023 listener office: accept either an existing thread link (`/l/message/...`)
    // OR a channel link (`/l/channel/...` for channel-wide listening). Otherwise fall back
    // to the office/default channel + an auto-created thread (spec-011 behavior).
    let threadCoords: ThreadCoords | null = null;
    let channelListenerCoords: ChannelCoords | null = null;
    if (ctx.threadUrl && ctx.threadUrl.trim()) {
      threadCoords = parseThreadLink(ctx.threadUrl);
      if (!threadCoords && ctx.listener) {
        channelListenerCoords = parseChannelLink(ctx.threadUrl);
      }
      if (!threadCoords && !channelListenerCoords) {
        return { success: false, error: 'invalid-thread-link' };
      }
    }
    const isChannelListener = !!channelListenerCoords;
    const listenerTargetCoords = threadCoords ?? channelListenerCoords;
    if (ctx.listener && !listenerTargetCoords) {
      // Listener offices never auto-create: a thread or channel must be defined before enabling.
      return { success: false, error: 'no-thread' };
    }
    const existingBinding = this.findBinding(officeId, agentId) ?? this.registrationThreads.get(key);
    if (ctx.listener && listenerTargetCoords && existingBinding) {
      const requestedKeywords = normalizeKeywords(ctx.keywords);
      const expectedThreadRootId = threadCoords ? threadCoords.threadRootId : '';
      if (!existingBinding.boundExistingThread
        || !!existingBinding.channelListener !== isChannelListener
        || existingBinding.channelId !== listenerTargetCoords.channelId
        || existingBinding.teamId !== listenerTargetCoords.teamId
        || existingBinding.threadRootId !== expectedThreadRootId
        || !!existingBinding.keywordGatingEnabled !== !!ctx.keywordGatingEnabled
        || !!existingBinding.ackDisabled !== !!ctx.ackDisabled
        || !!existingBinding.initMessageDisabled !== !!ctx.initMessageDisabled
        || (existingBinding.initialPrompt || '').trim() !== (ctx.initialPrompt || '').trim()
        || JSON.stringify(normalizeKeywords(existingBinding.keywords)) !== JSON.stringify(requestedKeywords)) {
        return { success: false, error: 'Disconnect the existing Teams connection before changing listener settings.' };
      }
    }
    // A paused binding still owns its thread and must not be silently replaced.
    if (existingBinding?.pausedByUser && !this.registrationThreads.has(key)) {
      return { success: true, state: 'paused', handle: existingBinding.handle, threadWebUrl: existingBinding.threadWebUrl };
    }

    const coords: ChannelCoords | null = listenerTargetCoords
      ? { teamId: listenerTargetCoords.teamId, channelId: listenerTargetCoords.channelId, tenantId: listenerTargetCoords.tenantId }
      : parseChannelLink(resolveChannel({ teamsChannelUrl: ctx.officeChannelUrl }, settings));
    if (!coords) {
      return { success: false, error: 'no-channel' };
    }
    tlog(`Register requested: ${ctx.displayName} (${officeId}:${agentId}) → channel ${coords.channelId}`);

    const workingDir = normalizeWorkingDir(ctx.workingDir || '');
    // Make sure the agent's session is actually up before binding a thread to it:
    // reuse a live, ready session (an already-connected bridge), otherwise resume
    // the persisted session in the agent's folder and wait boundedly. This runs in
    // the main process and never claims a renderer viewer.
    if (verifiedSessionId === null && this.deps.gateway.ensureSessionOnline) {
      let ensured: { success: boolean; error?: string };
      try {
        ensured = await this.deps.gateway.ensureSessionOnline(officeId, agentId, workingDir || undefined);
      } catch (e) {
        ensured = { success: false, error: (e as Error).message };
      }
      if (cancelled()) return cancellationResult();
      if (!ensured.success) {
        twarn(`Register aborted for ${officeId}:${agentId}: ${ensured.error ?? 'session not online'}`);
        return {
          success: false,
          error: `Couldn't bring the agent's Copilot session online: ${ensured.error ?? 'unknown error'}`,
        };
      }
    }

    const sessionId = verifiedSessionId ?? await this.deps.gateway.getSessionId(officeId, agentId);
    if (cancelled()) return cancellationResult();
    if (!sessionId) {
      return { success: false, error: 'No active session for this agent. Open its terminal first.' };
    }

    const displayName = ctx.displayName || agentId;

    // Offline and partially-created bindings still own their thread.
    const existing = this.findBinding(officeId, agentId) ?? this.registrationThreads.get(key);
    if (existing) {
      existing.sessionId = sessionId;
      return this.finishRegistration(existing, key, cancelled, true);
    }

    const meta = await this.deps.gateway.getSessionMeta(officeId, agentId);
    if (cancelled()) return cancellationResult();
    const sessionTitle = meta?.title?.trim() || '';

    const base = normalizeHandle(displayName);
    let handle: string;
    try {
      handle = assignHandle(base, this.onlineHandles());
    } catch {
      return { success: false, error: 'Could not derive a valid handle from the agent name.' };
    }

    const subject = sessionTitle ? `${displayName}: ${sessionTitle}` : `${displayName}: ${handle}`;
    const introHtml = this.buildIntro({ displayName, workingDir }, handle, sessionTitle, sessionId);

    let threadRootId: string;
    let threadWebUrl: string;
    if (channelListenerCoords) {
      // Spec 023 channel-wide listener: subscribe to the whole channel without creating
      // a thread or posting a channel announcement; each inbound message replies in its
      // own thread (`msg.threadRootId || msg.messageId`).
      threadRootId = '';
      threadWebUrl = (ctx.threadUrl || '').trim();
      tlog(`Bound channel-wide listener (channel=${channelListenerCoords.channelId}) for @${handle}.`);
    } else if (threadCoords) {
      // Spec 023: bind a PRE-EXISTING thread and guard the announcement's echo.
      threadRootId = threadCoords.threadRootId;
      threadWebUrl = (ctx.threadUrl || '').trim();
      if (!ctx.initMessageDisabled) {
        try {
          const posted = await this.deps.graph.replyToThread({
            teamId: threadCoords.teamId,
            channelId: threadCoords.channelId,
            threadRootId: threadCoords.threadRootId,
            html: introHtml,
          });
          if (posted.messageId) this.rememberPosted(posted.messageId);
        } catch (e) {
          return { success: false, error: `Failed to join Teams thread: ${(e as Error).message}` };
        }
      }
      tlog(`Bound existing thread (root=${threadRootId}) for @${handle}${ctx.initMessageDisabled ? ' (silent)' : ''}.`);
    } else {
      let thread: { threadRootId: string; webUrl: string };
      try {
        thread = await this.deps.graph.createThread({
          teamId: coords.teamId,
          channelId: coords.channelId,
          subject,
          html: introHtml,
        });
      } catch (e) {
        return { success: false, error: `Failed to create Teams thread: ${(e as Error).message}` };
      }
      threadRootId = thread.threadRootId;
      threadWebUrl = thread.webUrl;
      tlog(`Thread created (root=${threadRootId}) for @${handle}.`);
      // Record our own post id so its Trouter echo is dropped (self-loop guard, D9).
      this.rememberPosted(threadRootId);
    }

    const paused = this.agentsPaused && !ctx.listener && !isOrchestratorKey(officeId, agentId);
    const trimmedInitialPrompt = (ctx.initialPrompt || '').trim();
    const binding: OnlineAgentBinding = {
      agentId,
      officeId,
      sessionId,
      handle,
      displayName,
      workingDir,
      sessionTitle,
      teamId: coords.teamId,
      channelId: coords.channelId,
      tenantId: coords.tenantId,
      mentionType: ctx.officeMentionType,
      mentionValue: ctx.officeMentionValue,
      threadRootId,
      threadWebUrl,
      keywordGatingEnabled: ctx.keywordGatingEnabled ?? false,
      keywords: normalizeKeywords(ctx.keywords),
      boundExistingThread: !!(threadCoords || channelListenerCoords),
      channelListener: isChannelListener || undefined,
      ...(trimmedInitialPrompt ? { initialPrompt: trimmedInitialPrompt } : {}),
      ...(ctx.spawnedFromChannelListener ? { spawnedFromChannelListener: true } : {}),
      ackDisabled: ctx.ackDisabled === true,
      initMessageDisabled: ctx.initMessageDisabled === true,
      online: false,
      pausedByUser: paused,
      lastConnected: this.now(),
    };
    this.registrationThreads.set(key, binding);
    this.rememberThread(threadRootId);
    if (cancelled()) {
      // A Graph create cannot be undone. Preserve its identity and report partial creation.
      this.retainRegistrationThread(binding);
      try {
        await this.persist();
      } catch (e) {
        return {
          ...cancellationResult(binding),
          error: `Registration cancelled; Teams thread created but persistence failed: ${(e as Error).message}`,
        };
      }
      return cancellationResult(binding);
    }
    return this.finishRegistration(binding, key, cancelled);
  }

  private async finishRegistration(
    binding: OnlineAgentBinding,
    key: string,
    cancelled: () => boolean,
    reconnect = false,
  ): Promise<RegisterResult> {
    const { officeId, agentId, handle, threadWebUrl } = binding;
    const wasOnline = binding.online;
    binding.pausedByUser = this.agentsPaused && !binding.boundExistingThread && !isOrchestratorKey(officeId, agentId);
    this.registrationThreads.set(key, binding);
    const thread = this.knownThreads.find((t) => t.threadRootId === binding.threadRootId);
    if (thread) delete thread.registrationBinding;
    if (!this.findBinding(officeId, agentId)) this.bindings.push(binding);
    try {
      await this.persist();
    } catch (e) {
      if (reconnect && wasOnline && binding.online && this.findBinding(officeId, agentId) === binding) {
        this.registrationThreads.delete(key);
        return { success: false, handle, threadWebUrl,
          error: `Registration persistence failed; the existing Teams connection was preserved: ${(e as Error).message}` };
      }
      binding.online = false;
      this.retainRegistrationThread(binding);
      this.deps.gateway.setForwarding(officeId, agentId, false);
      this.deps.emitStatus(this.toStatus(binding));
      this.updateSourceChannels();
      return {
        success: false, handle, threadWebUrl,
        error: `Teams thread retained but registration persistence failed: ${(e as Error).message}`,
      };
    }
    if (cancelled()) {
      if (reconnect && wasOnline && binding.online && this.findBinding(officeId, agentId) === binding) {
        this.registrationThreads.delete(key);
        return { success: false, handle, threadWebUrl, error: 'Registration cancelled; the existing Teams connection was preserved.' };
      }
      if (binding.pausedByUser && this.findBinding(officeId, agentId) === binding) {
        this.registrationThreads.delete(key);
      } else {
        binding.online = false;
        this.retainRegistrationThread(binding);
        try {
          await this.persist();
        } catch (e) {
          return {
            success: false, handle, threadWebUrl,
            error: `Registration cancelled; Teams thread retained but persistence failed: ${(e as Error).message}`,
          };
        }
      }
      return {
        success: false, handle, threadWebUrl,
        error: 'Registration cancelled by a newer Teams connection intent.',
      };
    }
    this.registrationThreads.delete(key);
    binding.online = !binding.pausedByUser;
    binding.lastConnected = this.now();
    this.updateSourceChannels();
    // Keep event mirroring on for the WHOLE time the agent is online (not just during
    // a Teams-driven turn) so locally-driven turns are captured and streamed to the
    // thread too. Disabled again in goOffline.
    this.deps.gateway.setForwarding(officeId, agentId, binding.online);
    this.deps.emitStatus(this.toStatus(binding));
    tlog(`${binding.pausedByUser ? 'PAUSED' : 'ONLINE'}: @${handle} (${officeId}:${agentId}). Active channels: ${activeChannelSet(this.bindings).size}.`);

    if (reconnect && !wasOnline && binding.online && !binding.initMessageDisabled && binding.threadRootId) {
      void this.safeReply(binding, `${this.agentLabel(binding)} 🔄 Reconnected — back online and ready. Reply here to continue.`);
    }
    return { success: true, state: binding.online ? 'online' : 'paused', handle, threadWebUrl };
  }

  private retainRegistrationThread(binding: OnlineAgentBinding): void {
    if (!binding.threadRootId) return;
    this.rememberThread(binding.threadRootId);
    const thread = this.knownThreads.find((t) => t.threadRootId === binding.threadRootId)!;
    thread.registrationBinding = { ...binding, online: false };
  }

  /** Take an agent offline (connection only; session untouched). */
  async goOffline(officeId: string, agentId: string, postNotice = true): Promise<{ success: boolean }> {
    const key = JSON.stringify([officeId, agentId]);
    this.registrationIntents.set(key, (this.registrationIntents.get(key) ?? 0) + 1);
    const b = this.findBinding(officeId, agentId);
    if (!b) return { success: true };
    tlog(`OFFLINE: @${b.handle} (${officeId}:${agentId}).`);
    // spec 015 (FR-009): an outstanding ask_user question is no longer answerable once the
    // agent leaves. Clear the record and notice the thread (before the generic offline notice).
    const abandoned = this.pendingQuestions.get(agentId);
    if (abandoned) {
      this.pendingQuestions.delete(agentId);
      if (postNotice && b.online && b.threadRootId) {
        await this.safeReply(b, `${this.agentLabel(b)} ⚠️ This question is no longer answerable (agent offline).`);
      }
    }
    // spec 016 (Workstream B): auto-deny any outstanding orchestrator approval so its gate
    // promise doesn't hang, then clear the record.
    const abandonedApproval = this.pendingApprovals.get(agentId);
    if (abandonedApproval) {
      this.pendingApprovals.delete(agentId);
      if (abandonedApproval.timer) clearTimeout(abandonedApproval.timer);
      if (!abandonedApproval.resolved) {
        abandonedApproval.resolved = true;
        void this.deps.gateway
          .respondPermission(officeId, agentId, abandonedApproval.toolCallId, 'deny')
          .catch((err) => twarn('respondPermission (offline) failed:', (err as Error).message));
      }
    }
    // Plan mode: auto-reject any outstanding exit_plan_mode approval so the blocked
    // handler resolves (approved:false) and the turn doesn't hang, then clear the record.
    const abandonedPlan = this.pendingPlans.get(agentId);
    if (abandonedPlan) {
      this.pendingPlans.delete(agentId);
      if (!abandonedPlan.resolved) {
        abandonedPlan.resolved = true;
        void this.deps.gateway
          .respondPlan(officeId, agentId, { requestId: abandonedPlan.requestId || undefined, approved: false, feedback: 'Agent taken offline before the plan was reviewed.' })
          .catch((err) => twarn('respondPlan (offline) failed:', (err as Error).message));
      }
      if (postNotice && b.online && b.threadRootId) {
        await this.safeReply(b, `${this.agentLabel(b)} ⚠️ This plan is no longer approvable (agent offline).`);
      }
    }
    // ask_user elicitation: auto-cancel any outstanding form so the blocked handler resolves
    // (action:'cancel') and the turn doesn't hang, then clear the record.
    const abandonedElicit = this.pendingElicitations.get(agentId);
    if (abandonedElicit) {
      this.pendingElicitations.delete(agentId);
      if (!abandonedElicit.resolved) {
        abandonedElicit.resolved = true;
        void this.deps.gateway
          .respondElicitation(officeId, agentId, { requestId: abandonedElicit.requestId || undefined, action: 'cancel' })
          .catch((err) => twarn('respondElicitation (offline) failed:', (err as Error).message));
      }
      if (postNotice && b.online && b.threadRootId) {
        await this.safeReply(b, `${this.agentLabel(b)} ⚠️ This form is no longer answerable (agent offline).`);
      }
    }
    if (postNotice && (b.online || b.pausedByUser) && b.threadRootId) {
      await this.safeReply(b, '🔌 This agent has gone offline. Replies here will not be answered.');
    }
    // Stop event mirroring now that the agent is leaving (enabled for the whole online
    // lifetime in register/reconnect).
    this.deps.gateway.setForwarding(officeId, agentId, false);
    this.quiesceDispatchState(officeId, agentId);
    this.bindings = this.bindings.filter((x) => !(x.officeId === officeId && x.agentId === agentId));
    await this.persist();
    this.updateSourceChannels();
    this.deps.emitStatus({ agentId, officeId, online: false, handle: b.handle, health: 'disconnected', workingDir: b.workingDir });
    return { success: true };
  }

  // ── Inbound handling ─────────────────────────────────────────

  async handleInbound(msg: InboundMessage): Promise<void> {
    // Primary self-loop guard (research D9): drop the Trouter echo of any message
    // this app posted, keyed on message id. Deterministic — does not rely on the
    // content marker surviving Teams' sanitizer.
    tlog(`Inbound: id=${msg.messageId ?? '∅'} thread=${msg.threadRootId ?? '∅'} from "${msg.senderName}": ${truncate(msg.content ?? '', 60)}`);
    if (msg.messageId && this.postedMessageIds.has(msg.messageId)) {
      tlog(`Inbound dropped (own echo) id=${msg.messageId}.`);
      return;
    }
    // Validate paused threads through the same dedup, self-post, bot, stale,
    // channel and injection checks as online threads, before allowing a wake.
    // For channel-wide listeners with an active pending interaction (ask_user/plan/
    // elicitation/approval), temporarily project the interaction's threadRootId so
    // an in-thread answer routes straight to the resolver without needing a keyword.
    const routableBindings = !msg.threadRootId
      ? this.bindings
      : this.bindings.map((b) => {
          if (b.channelListener && b.online) {
            const pendingThread = this.pendingInteractionThread(b.agentId);
            if (pendingThread && pendingThread === msg.threadRootId) {
              return { ...b, threadRootId: pendingThread };
            }
          }
          return b.pausedByUser || this.inboundWake?.bindings.has(b) ? { ...b, online: true } : b;
        });
    const result = this.filter.evaluate(msg, routableBindings, this.knownThreads);
    if (result.action === 'ignore') {
      tlog(`Ignored inbound (${result.reason ?? 'unspecified'}) from "${msg.senderName}".`);
      return;
    }

    if (result.action === 'orphaned-notice') {
      tlog(`Orphaned thread ${msg.threadRootId} messaged by "${msg.senderName}" — posting inactive notice.`);
      await this.postOrphanedNotice(msg);
      return;
    }

    // Root-message keyword fan-out (spec 023): a channel-level post that matched one or more
    // keyword-gated agents. Each gets the same prompt and replies in its own thread. A root
    // message can't be an answer to a pending interaction, so this bypasses the ask_user /
    // approval / plan resolvers below entirely.
    if (result.bindings && result.bindings.length > 0) {
      const fanOutCmd = resolveSlashCommand(msg.content.trim());
      if (fanOutCmd) {
        for (const b of result.bindings) {
          const targetThreadRootId = b.channelListener
            ? (msg.threadRootId || msg.messageId)
            : b.threadRootId;
          if (!targetThreadRootId) continue;
          const replyBinding = targetThreadRootId !== b.threadRootId
            ? { ...b, threadRootId: targetThreadRootId }
            : b;
          await this.handleSlashCommand(fanOutCmd, replyBinding);
        }
        return;
      }
      tlog(
        `Keyword fan-out: "${msg.senderName}" → ${result.bindings
          .map((b) => `@${b.handle}`)
          .join(', ')} (matched: ${(result.matchedKeywords ?? []).join(', ') || 'n/a'}).`,
      );
      for (const b of result.bindings) {
        if (b.channelListener && this.deps.channelDispatcher) {
          await this.dispatchChannelListenerRoot(b, msg);
        } else {
          const initialMsg = b.channelListener ? this.applyInitialPrompt(b, msg) : msg;
          await this.dispatchPrompt(b, initialMsg);
        }
      }
      return;
    }

    // dispatch
    const binding = result.binding && this.findBinding(result.binding.officeId, result.binding.agentId);
    if (!binding) return;

    if (binding.pausedByUser || this.inboundWake?.bindings.has(binding)) {
      if (!this.inboundWake) {
        const bindings = new Set(this.bindings.filter((b) => b.pausedByUser));
        this.inboundWake = { bindings, promise: this.resumeAgentConnections() };
      }
      const wake = this.inboundWake;
      try {
        await wake.promise;
      } catch (e) {
        twarn('Failed to resume agent Teams connections:', (e as Error).message);
        if (this.started && this.findBinding(binding.officeId, binding.agentId) === binding) {
          await this.safeReply(binding, `${this.agentLabel(binding)} ⚠️ Couldn't resume the Teams connection. Resume it in the app, then try your message again.`);
        }
        return;
      } finally {
        if (this.inboundWake === wake) this.inboundWake = null;
      }
      if (!this.started || this.findBinding(binding.officeId, binding.agentId) !== binding) return;
      if (!binding.online || binding.pausedByUser) {
        await this.safeReply(binding, `${this.agentLabel(binding)} ⚠️ This agent isn't ready yet. Please try your message again when it is ready.`);
        return;
      }
    }

    const content = msg.content.trim();
    // Teams slash-command interception: an allow-listed command is executed via the
    // control plane, NOT enqueued as a model prompt. Unknown slashes fall through so
    // skill invocations and arbitrary slashes still reach the model.
    const cmd = resolveSlashCommand(content);
    if (cmd) {
      const replyBinding = binding.channelListener && msg.threadRootId
        ? { ...binding, threadRootId: msg.threadRootId }
        : binding;
      await this.handleSlashCommand(cmd, replyBinding);
      return;
    }

    // spec 016 (Workstream B): if this agent has a pending orchestrator approval gate,
    // a thread reply is an Approve/Deny decision, not a new prompt. Route it to the
    // approval resolver (→ gateway.respondPermission), not the dispatch queue.
    const pendingApp = this.pendingApprovals.get(binding.agentId);
    if (pendingApp) {
      if (!pendingApp.resolved) {
        await this.resolveApproval(pendingApp, msg.content);
      }
      return;
    }

    // Plan mode: if this agent has a pending exit_plan_mode plan, a thread reply is an
    // approval decision (a selector letter) or free-form change request — not a new
    // prompt. Route it to the plan resolver (→ gateway.respondPlan). A resolved record
    // (near-simultaneous second reply) drops the reply as a no-op (single-resolution).
    const pendingPlanRec = this.pendingPlans.get(binding.agentId);
    if (pendingPlanRec) {
      if (!pendingPlanRec.resolved) {
        await this.resolvePlanDecision(pendingPlanRec, msg.content);
      }
      return;
    }

    // spec 015 (FR-012): if this agent has a pending `ask_user` question, a thread reply is
    // an ANSWER, not a new prompt. Route it to the resolver instead of the dispatch queue.
    // A record that is already resolved (near-simultaneous second reply, or the brief window
    // before the record clears) drops the reply as a no-op (single-resolution — FR-007).
    const pendingQ = this.pendingQuestions.get(binding.agentId);
    if (pendingQ) {
      if (!pendingQ.resolved) {
        await this.resolveAnswer(pendingQ, msg.content);
      }
      return;
    }

    // ask_user elicitation: if this agent has a pending structured form, a thread reply is
    // the per-field ANSWER(s), not a new prompt. Route it to the elicitation resolver.
    const pendingElicit = this.pendingElicitations.get(binding.agentId);
    if (pendingElicit) {
      if (!pendingElicit.resolved) {
        await this.resolveElicitation(pendingElicit, msg.content);
      }
      return;
    }

    tlog(`Dispatch: "${msg.senderName}" → @${binding.handle} (queued=${this.queue.pending(binding.officeId, binding.agentId)}): ${truncate(msg.content, 80)}`);
    // Keyword gate (spec 023): in a listener office a keyword-gated agent ignores messages in
    // its own thread that don't token-match its keywords. Applied AFTER the pending-interaction
    // resolvers above, so an in-thread answer (which needn't contain a keyword) is never
    // dropped. Agents with gating off answer every in-thread message (spec-011 behavior).
    if (binding.keywordGatingEnabled && !tokenMatch(msg.content, binding.keywords ?? [])) {
      tlog(`Keyword-gated: reply to @${binding.handle} ignored (no keyword match).`);
      return;
    }
    await this.dispatchPrompt(binding, msg);
  }

  /** Prepend a channel listener's configured `initialPrompt` once for a newly triggered root post. */
  private applyInitialPrompt(listener: OnlineAgentBinding, msg: InboundMessage): InboundMessage {
    const prefix = listener.initialPrompt?.trim();
    const body = msg.content.trim();
    if (!prefix || !body) return msg;
    return { ...msg, content: `${prefix}\n\n${msg.content}` };
  }

  /**
   * Channel-wide listener root-post dispatch: pick the next available inactive agent in the
   * same office (round-robin), activate its session with `requireInactive`, bind it to the
   * triggering root post as its dedicated thread inheriting the channel listener's settings,
   * and dispatch the triggering prompt (with optional `initialPrompt` prepended once). If no
   * inactive agent is available, reply "No agents available at this time." in the post's thread.
   */
  private async dispatchChannelListenerRoot(
    listener: OnlineAgentBinding,
    msg: InboundMessage,
  ): Promise<void> {
    const dispatcher = this.deps.channelDispatcher;
    const rootId = msg.threadRootId || msg.messageId;
    if (!dispatcher || !rootId) return;

    const replyUnavailable = async (): Promise<void> => {
      await this.safeReply({ ...listener, threadRootId: rootId }, 'No agents available at this time.');
    };

    let candidates: InactiveOfficeAgent[];
    try {
      candidates = await dispatcher.listInactiveAgents(listener.officeId);
    } catch (e) {
      twarn(`Channel listener pool lookup failed for ${listener.officeId}: ${(e as Error).message}`);
      await replyUnavailable();
      return;
    }

    const poolKey = `${listener.officeId}:${listener.channelId}`;
    const lastId = this.channelRoundRobinCursor.get(poolKey);
    let ordered = candidates;
    if (lastId && candidates.length > 1) {
      const idx = candidates.findIndex((c) => c.agentId === lastId);
      if (idx >= 0) {
        ordered = [...candidates.slice(idx + 1), ...candidates.slice(0, idx + 1)];
      }
    }

    const isEligibleNow = (c: InactiveOfficeAgent): boolean => {
      if (c.agentId === listener.agentId) return false;
      const assignKey = `${listener.officeId}:${c.agentId}`;
      if (this.pendingAssignments.has(assignKey)) return false;
      const regKey = JSON.stringify([listener.officeId, c.agentId]);
      if (this.registrations.has(regKey) || this.registrationThreads.has(regKey)) return false;
      if (this.findBinding(listener.officeId, c.agentId)) return false;
      return true;
    };

    const threadUrl = formatThreadLink({
      teamId: listener.teamId,
      channelId: listener.channelId,
      tenantId: listener.tenantId,
      threadRootId: rootId,
    });

    for (const candidate of ordered) {
      if (!isEligibleNow(candidate)) continue;
      const assignKey = `${listener.officeId}:${candidate.agentId}`;
      this.pendingAssignments.add(assignKey);
      this.channelRoundRobinCursor.set(poolKey, candidate.agentId);
      try {
        const activated = await dispatcher.activateInactiveAgent(listener.officeId, candidate.agentId);
        if (!activated.success || !activated.sessionId) {
          if (activated.alreadyActive) {
            tlog(`Channel spawn skipped ${listener.officeId}:${candidate.agentId} (already active); trying next.`);
          } else {
            twarn(`Channel spawn failed to activate ${listener.officeId}:${candidate.agentId}: ${activated.error ?? 'unknown error'}`);
          }
          continue;
        }
        const reg = await this.register({
          officeId: listener.officeId,
          agentId: candidate.agentId,
          displayName: candidate.displayName,
          workingDir: candidate.workingDir,
          readySessionId: activated.sessionId,
          officeMentionType: listener.mentionType,
          officeMentionValue: listener.mentionValue,
          listener: true,
          threadUrl,
          keywords: listener.keywords,
          keywordGatingEnabled: listener.keywordGatingEnabled,
          ackDisabled: listener.ackDisabled,
          initMessageDisabled: listener.initMessageDisabled,
          spawnedFromChannelListener: true,
        });
        if (!reg.success) {
          twarn(`Channel spawn failed to register ${listener.officeId}:${candidate.agentId}: ${reg.error ?? 'unknown error'}`);
          await (dispatcher.deactivateAgent
            ? dispatcher.deactivateAgent(listener.officeId, candidate.agentId)
            : this.deps.gateway.resetSession?.(listener.officeId, candidate.agentId)
          )?.catch((err: unknown) => {
            twarn(`Channel spawn rollback failed for ${listener.officeId}:${candidate.agentId}: ${(err as Error).message}`);
          });
          continue;
        }
        const spawnedBinding = this.findBinding(listener.officeId, candidate.agentId);
        if (!spawnedBinding) {
          await (dispatcher.deactivateAgent
            ? dispatcher.deactivateAgent(listener.officeId, candidate.agentId)
            : this.deps.gateway.resetSession?.(listener.officeId, candidate.agentId)
          )?.catch(() => {});
          continue;
        }
        tlog(`Channel listener @${listener.handle} spawned @${spawnedBinding.handle} for thread ${rootId}.`);
        const titleSource = msg.content.trim();
        const sessionTitle = titleSource.length > 80 ? `${titleSource.slice(0, 77)}...` : titleSource;
        let promptMessage = msg;
        if (sessionTitle && this.deps.gateway.setSessionTitle) {
          try {
            await this.deps.gateway.setSessionTitle(listener.officeId, candidate.agentId, sessionTitle);
            promptMessage = this.applyInitialPrompt(listener, msg);
          } catch (e) {
            twarn(`Could not title spawned Teams session ${listener.officeId}:${candidate.agentId}; dispatching without injected context to preserve the original request title: ${(e as Error).message}`);
          }
        } else if (sessionTitle && listener.initialPrompt?.trim()) {
          twarn(`Session title updates are unavailable for ${listener.officeId}:${candidate.agentId}; dispatching without injected context.`);
        }
        await this.dispatchPrompt(spawnedBinding, promptMessage);
        return;
      } finally {
        this.pendingAssignments.delete(assignKey);
      }
    }

    tlog(`Channel listener @${listener.handle}: no inactive agents available in ${listener.officeId} for thread ${rootId}.`);
    await replyUnavailable();
  }

  /**
   * Enqueue a Teams message as a model prompt for one agent (per-agent FIFO) and post the
   * optional "message received" acknowledgment. Shared by the single bound-thread dispatch
   * and the spec-023 root-message keyword fan-out so both behave identically.
   */
  private async dispatchPrompt(binding: OnlineAgentBinding, msg: InboundMessage): Promise<void> {
    const targetThreadRootId = binding.channelListener
      ? (msg.threadRootId || msg.messageId)
      : binding.threadRootId;
    if (!targetThreadRootId) {
      twarn(`Skipping dispatch to @${binding.handle}: no target thread id on inbound message.`);
      return;
    }
    this.queue.enqueue({
      officeId: binding.officeId,
      agentId: binding.agentId,
      sessionId: binding.sessionId,
      threadRootId: targetThreadRootId,
      prompt: msg.content,
      senderName: msg.senderName,
    });

    // Immediately acknowledge receipt so the sender knows the message landed, even
    // if a prior turn is still draining. Routed through safeReply so its own Teams
    // echo is recorded in postedMessageIds and never dispatched back (self-loop guard).
    // A per-agent `ackDisabled` override (spec 023 listener office) silences this for
    // just that agent regardless of the global ackEnabled setting.
    if (this.deps.getSettings().ackEnabled && !binding.ackDisabled) {
      const ackBinding = targetThreadRootId !== binding.threadRootId
        ? { ...binding, threadRootId: targetThreadRootId }
        : binding;
      const quip = isOrchestratorKey(binding.officeId, binding.agentId)
        ? pickOrchestratorAckQuip()
        : pickAckQuip();
      void this.safeReply(ackBinding, `${this.agentLabel(binding)} ⌛ ${escapeHtml(quip)} <i>(message received)</i>`);
    }
  }

  /**
   * Execute an allow-listed Teams slash command (see {@link resolveSlashCommand}).
   * Runs via the control plane and posts the result to the thread — never enqueues it
   * as a model prompt.
   */
  private async handleSlashCommand(cmd: SlashCommand, binding: OnlineAgentBinding): Promise<void> {
    const { officeId, agentId } = binding;
    const label = this.agentLabel(binding);

    switch (cmd.kind) {
      case 'offline':
        tlog(`/stop received in @${binding.handle}'s thread — taking offline.`);
        await this.goOffline(officeId, agentId, true);
        return;

      case 'help':
        await this.safeReply(binding, `${label}<br>${formatHelp()}`);
        return;

      case 'reset': {
        if (!this.deps.gateway.resetSession) {
          await this.safeReply(binding, `${label} ⚠️ This agent can't be reset from Teams.`);
          return;
        }
        try {
          const newId = await this.deps.gateway.resetSession(officeId, agentId);
          if (!newId) {
            await this.safeReply(binding, `${label} ⚠️ Couldn't ${cmd.resetMode === 'clear' ? 'clear' : 'start a new'} session.`);
            return;
          }
          // Keep the binding's sessionId in sync so subsequent replies target the fresh session.
          binding.sessionId = newId;
          await this.persist();
          const msg = cmd.resetMode === 'clear' ? '🧹 <b>Cleared history</b> — started a fresh session.' : '🔄 <b>Started a fresh session.</b>';
          await this.safeReply(binding, `${label}<br>${msg}`);
        } catch (e) {
          twarn('slash reset failed:', (e as Error).message);
          await this.safeReply(binding, `${label} ⚠️ Reset failed: ${escapeHtml((e as Error).message)}`);
        }
        return;
      }

      case 'control': {
        if (!cmd.control) return;
        if (!this.deps.gateway.runControl) {
          await this.safeReply(binding, `${label} ⚠️ <code>/${escapeHtml(cmd.name)}</code> isn't supported for this agent.`);
          return;
        }
        try {
          const res = await this.deps.gateway.runControl(officeId, agentId, cmd.control, cmd.args);
          if (!res.executed) {
            await this.safeReply(binding, `${label} ⚠️ <code>/${escapeHtml(cmd.name)}</code> couldn't run: ${escapeHtml(res.error)}`);
            return;
          }
          await this.safeReply(binding, `${label}<br>${formatControlData(res.data)}`);
        } catch (e) {
          twarn('slash control failed:', (e as Error).message);
          await this.safeReply(binding, `${label} ⚠️ <code>/${escapeHtml(cmd.name)}</code> failed: ${escapeHtml((e as Error).message)}`);
        }
        return;
      }

      default: {
        const never: never = cmd.kind;
        twarn('unhandled slash command kind:', String(never));
      }
    }
  }

  private async postOrphanedNotice(msg: InboundMessage): Promise<void> {
    const known = this.knownThreads.find((t) => t.threadRootId === msg.threadRootId);
    if (!known || known.noticePosted) return;
    known.noticePosted = true;
    await this.persist();
    // Reply into the orphaned thread using any resolvable channel coords.
    const coords = this.coordsForChannel(msg.channelId);
    if (!coords) return;
    try {
      const posted = await this.deps.graph.replyToThread({
        teamId: coords.teamId,
        channelId: msg.channelId,
        threadRootId: msg.threadRootId,
        html: 'ℹ️ This thread is no longer active and will not receive responses.',
      });
      if (posted?.messageId) this.rememberPosted(posted.messageId);
    } catch (e) {
      twarn('Failed to post orphaned-thread notice:', (e as Error).message);
    }
  }

  // ── Dispatch + response capture ──────────────────────────────

  private processDispatch(item: DispatchItem): Promise<void> {
    return new Promise<void>((resolve) => {
      const binding = this.findBinding(item.officeId, item.agentId);
      if (!this.started || !binding || !binding.online) {
        resolve();
        return;
      }
      const turnBinding = item.threadRootId && item.threadRootId !== binding.threadRootId
        ? { ...binding, threadRootId: item.threadRootId }
        : binding;
      const record: PendingTurn = {
        officeId: item.officeId,
        agentId: item.agentId,
        binding: turnBinding,
        chunks: [],
        resolve,
        startedAt: this.now(),
        lastCheckIn: this.now(),
        settleTimer: null,
      };
      this.pending.set(item.agentId, record);

      // Forwarding is already enabled for the agent's whole online lifetime (register/
      // reconnect); re-assert it here defensively in case a set message was dropped.
      this.deps.gateway.setForwarding(item.officeId, item.agentId, true);

      const label = item.senderName ? `Teams · ${item.senderName}` : 'Teams';
      this.deps.gateway.submitPrompt(item.officeId, item.agentId, item.prompt, label).catch((e) => {
        twarn('submitPrompt failed:', (e as Error).message);
        this.pending.delete(item.agentId);
        resolve();
      });

      // Safety timeout so the queue never wedges if turn-end is missed.
      setTimeout(() => {
        if (this.pending.get(item.agentId) === record) {
          void this.finalizeDispatch(item.agentId);
        }
      }, 10 * 60 * 1000);
    });
  }

  private onAgentEvent(e: AgentEvent): void {
    // spec 016 (Workstream B): an orchestrator tool-approval gate relayed into the
    // thread. Handle before the ask-user/dispatch split so it never streams as output.
    if (e.kind === 'permission-request') {
      void this.onPermissionRequestEvent(e);
      return;
    }
    // spec 015: an `ask-user` question is handled regardless of whether the current turn
    // was Teams- or locally-initiated (FR-013). Intercept before the dispatch/ambient
    // split so it never streams as ordinary output.
    if (e.kind === 'ask-user') {
      void this.onAskUserEvent(e);
      return;
    }
    // spec 015 hardening (h1): the SDK explicitly signalled that an ask_user interaction
    // resolved (user_input.completed). This is the PRECISE local-answer signal for the
    // SDK/native-bridge path — clear only the matching pending record by requestId. If a Teams
    // answer already resolved+deleted it, there's no record → no false notice.
    if (e.kind === 'ask-user-complete') {
      this.maybeLocalResolveByRequestId(e.agentId, e.requestId ?? '');
      return;
    }
    // Plan mode: an exit_plan_mode plan is intercepted before the dispatch/ambient split
    // (like ask-user) so the plan renders + presents its approval instead of streaming as
    // ordinary output. The blocked turn keeps any in-flight dispatch open until resolved.
    if (e.kind === 'plan') {
      const recForPlan = this.pending.get(e.agentId);
      if (recForPlan) this.cancelSettle(recForPlan);
      const ambForPlan = this.ambient.get(e.agentId);
      if (ambForPlan) this.cancelAmbientSettle(ambForPlan);
      void this.onPlanEvent(e);
      return;
    }
    // Plan mode: the runtime resolved an exit_plan_mode interaction (e.g. approved in the
    // local TUI). Precisely clear the matching pending plan by requestId (first-resolver-wins).
    if (e.kind === 'plan-complete') {
      this.maybeLocalResolvePlanByRequestId(e.agentId, e.planComplete?.requestId ?? '');
      return;
    }
    // ask_user elicitation: a structured multi-field form, intercepted before the
    // dispatch/ambient split (like ask-user/plan) so it renders + presents its fields
    // instead of streaming as ordinary output. The blocked turn stays open until resolved.
    if (e.kind === 'elicitation') {
      void this.onElicitationEvent(e);
      return;
    }
    // ask_user elicitation resolved (elicitation.completed) — the PRECISE local-answer
    // signal. Clear only the matching pending form by requestId.
    if (e.kind === 'elicitation-complete') {
      this.maybeLocalResolveElicitationByRequestId(e.agentId, e.elicitationComplete?.requestId ?? '');
      return;
    }
    const rec = this.pending.get(e.agentId);
    if (!rec) {
      // No in-flight Teams dispatch → this output was driven locally (app terminal).
      // Stream it into the thread if the agent is online.
      this.onAmbientEvent(e);
      return;
    }
    if (e.kind === 'message' && e.content) {
      // Agent produced more output — it hasn't gone idle. Cancel any pending
      // dispatch close-out and accumulate this chunk for the current turn.
      this.cancelSettle(rec);
      rec.chunks.push(e.content);
    } else if (e.kind === 'turn-start') {
      // A new turn began (e.g. resuming after a tool). Keep forwarding open.
      this.cancelSettle(rec);
    } else if (e.kind === 'user-message') {
      // The Teams prompt was accepted by the CLI. It already appears in the thread as
      // the sender's own message, so don't echo it back. (Only local user-messages,
      // handled in the ambient path, are mirrored.)
      return;
    } else if (e.kind === 'turn-end') {
      // Forward everything up to this turn-end NOW (as its own Teams message, like
      // long-session chunking) instead of holding it until the whole response ends.
      // Then arm the idle debounce: a tool-using response continues in a later turn,
      // so we keep pending + forwarding alive and only close out once the agent is
      // quiet. This guarantees no post-tool turn (e.g. one carrying an office-image
      // sentinel) is ever dropped.
      void this.flushTurn(rec);
      this.scheduleSettle(e.agentId, rec);
    } else if (e.kind === 'tool-start') {
      // A tool means more work is coming; don't let a stale close-out fire.
      this.cancelSettle(rec);
      void this.maybeCheckIn(rec, e.toolName);
    }
  }

  /** Clear the pending dispatch close-out timer, if armed. */
  private cancelSettle(rec: PendingTurn): void {
    if (rec.settleTimer) {
      clearTimeout(rec.settleTimer);
      rec.settleTimer = null;
    }
  }

  /**
   * Quiesce an agent's Teams dispatch state WITHOUT touching its binding/thread:
   * clears any queued-but-undelivered inbound prompts, discards an in-flight
   * ambient (locally-driven) turn accumulator, and resolves any in-flight
   * dispatch promise so the per-agent queue can't wedge. Shared by `goOffline`
   * (binding is then removed) and `pauseAgentConnections` (binding is KEPT,
   * just taken offline) — the in-flight-turn/queue/ambient cleanup is identical
   * in both cases; only what happens to the binding itself differs.
   */
  private quiesceDispatchState(officeId: string, agentId: string): void {
    this.queue.clear(officeId, agentId);
    const amb = this.ambient.get(agentId);
    if (amb) {
      if (amb.settleTimer) clearTimeout(amb.settleTimer);
      this.ambient.delete(agentId);
    }
    const inFlight = this.pending.get(agentId);
    if (inFlight) {
      this.cancelSettle(inFlight);
      this.pending.delete(agentId);
      inFlight.resolve();
    }
  }

  /** (Re)arm the debounce that closes out the dispatch once the agent goes idle. */
  private scheduleSettle(agentId: string, rec: PendingTurn): void {
    this.cancelSettle(rec);
    rec.settleTimer = setTimeout(() => {
      rec.settleTimer = null;
      void this.finalizeDispatch(agentId);
    }, this.settleMs);
  }

  /**
   * Post everything accumulated for the current turn as a Teams reply, then clear
   * the buffer. Does NOT stop forwarding or end the dispatch — a multi-turn
   * response keeps flushing per turn. No-op when the turn produced no text.
   */
  private async flushTurn(rec: PendingTurn): Promise<void> {
    const text = rec.chunks.join('\n\n').trim();
    rec.chunks = [];
    if (!text) return;
    const elapsed = Math.round((this.now() - rec.startedAt) / 1000);
    tlog(`Reply → @${rec.binding.handle} thread (${text.length} chars, ${elapsed}s): ${truncate(text, 80)}`);
    rec.lastReplyText = text;
    // Spec 018 (replace-with-fallback): if this reply qualifies for auto-render, post ONLY
    // the rendered image and skip the plain text. Any skip/failure returns false → post text.
    if (await this.tryRenderReplacingText(rec.binding, text)) return;
    await this.postReply(rec.binding, text);
  }

  // ── Ambient (locally-driven) turn streaming ──────────────────

  /**
   * Handle a copilot event for an online agent that has NO in-flight Teams dispatch —
   * i.e. the agent was driven from the app's own terminal. Streams the resulting
   * request + reply into the bound thread so the channel mirrors everything the online
   * agent does. Silently ignores agents that are offline / not bound.
   */
  private onAmbientEvent(e: AgentEvent): void {
    const binding = this.bindings.find((b) => b.agentId === e.agentId && b.online);
    if (!binding || !binding.threadRootId) return;

    if (e.kind === 'user-message') {
      // Mirror the locally-typed request into the thread (clean prompt text only —
      // empty when the CLI omitted content, in which case we skip silently).
      const text = (e.content ?? '').trim();
      if (text) {
        const origin = this.consumeOrchestratorOrigin(e.agentId) ? 'orchestrator' : 'human';
        void this.postLocalRequest(binding, text, origin);
      }
      return;
    }

    if (e.kind === 'message' && e.content) {
      const rec = this.ensureAmbient(e.agentId, binding);
      this.cancelAmbientSettle(rec);
      rec.chunks.push(e.content);
    } else if (e.kind === 'turn-start') {
      const rec = this.ensureAmbient(e.agentId, binding);
      this.cancelAmbientSettle(rec);
    } else if (e.kind === 'turn-end') {
      const rec = this.ambient.get(e.agentId);
      if (!rec) return;
      // Flush this turn now (per-turn posting, like Teams dispatches), then debounce
      // close-out so a tool-using multi-turn response streams whole.
      void this.flushAmbient(rec);
      this.scheduleAmbientSettle(e.agentId, rec);
    }
    // tool-start is intentionally not mirrored for ambient turns (no check-ins) — a
    // local operator is already watching the terminal.
  }

  private ensureAmbient(agentId: string, binding: OnlineAgentBinding): AmbientTurn {
    let rec = this.ambient.get(agentId);
    if (!rec) {
      rec = {
        officeId: binding.officeId,
        agentId,
        binding,
        chunks: [],
        startedAt: this.now(),
        settleTimer: null,
      };
      this.ambient.set(agentId, rec);
    }
    return rec;
  }

  private cancelAmbientSettle(rec: AmbientTurn): void {
    if (rec.settleTimer) {
      clearTimeout(rec.settleTimer);
      rec.settleTimer = null;
    }
  }

  private scheduleAmbientSettle(agentId: string, rec: AmbientTurn): void {
    this.cancelAmbientSettle(rec);
    rec.settleTimer = setTimeout(() => {
      rec.settleTimer = null;
      void this.finalizeAmbient(agentId);
    }, this.settleMs);
  }

  /** Post the current ambient turn's accumulated text; clears the buffer. No-op when empty. */
  private async flushAmbient(rec: AmbientTurn): Promise<void> {
    const text = rec.chunks.join('\n\n').trim();
    rec.chunks = [];
    if (!text) return;
    const elapsed = Math.round((this.now() - rec.startedAt) / 1000);
    tlog(`Local reply → @${rec.binding.handle} thread (${text.length} chars, ${elapsed}s): ${truncate(text, 80)}`);
    rec.lastReplyText = text;
    // Spec 018 (replace-with-fallback): image-only for qualifying replies; else post text.
    if (await this.tryRenderReplacingText(rec.binding, text)) return;
    await this.postReply(rec.binding, text);
  }

  /** Close out an ambient turn once the agent goes idle: flush residual text, drop record. */
  private async finalizeAmbient(agentId: string): Promise<void> {
    const rec = this.ambient.get(agentId);
    if (!rec) return;
    this.cancelAmbientSettle(rec);
    this.ambient.delete(agentId);
    // Flush anything that arrived without a trailing turn-end (defensive).
    await this.flushAmbient(rec);
    // Same distinct-identity completion ping as a Teams-driven dispatch, now that the
    // locally-driven agent is idle — so the operator gets notified in Teams even though
    // the reply content itself was posted under their own (un-notifying) identity.
    await this.maybeNotifyComplete(rec.binding, rec.lastReplyText);
    // Spec 018 auto-render happens per-turn in flushAmbient (replace-with-fallback), so the
    // defensive flush above already handled any qualifying residual text — nothing to do here.
  }

  /** Post a locally-typed user request into the thread, tagged so it's distinct from replies. */
  private async postLocalRequest(
    binding: OnlineAgentBinding,
    text: string,
    origin: 'human' | 'orchestrator' = 'human',
  ): Promise<void> {
    const label =
      origin === 'orchestrator'
        ? `🎩 <b>Orchestrator</b> 💬 <i>follow-up:</i>`
        : `👤 <b>Human</b> 💬 <i>local request:</i>`;
    const chunks = chunkReply(text, 3500);
    for (const chunk of chunks) {
      await this.safeReply(binding, `${label}<br>${escapeHtml(chunk).replace(/\n/g, '<br>')}`);
    }
  }

  /**
   * Close out a dispatch once the agent has gone idle: flush any residual text,
   * drop the pending record, and resolve the dispatch promise so the per-agent
   * queue advances. Event mirroring stays on for the agent's whole online lifetime
   * (it's toggled in register/reconnect ↔ goOffline), so it is NOT disabled here.
   */
  private async finalizeDispatch(agentId: string): Promise<void> {
    const rec = this.pending.get(agentId);
    if (!rec) return;
    this.cancelSettle(rec);
    this.pending.delete(agentId);
    // Flush anything that arrived without a trailing turn-end (defensive).
    await this.flushTurn(rec);
    // One distinct-identity completion ping per response (via the relay/Dump channel),
    // now that the agent is idle — so the operator gets notified even though the reply
    // content itself was posted under their own identity.
    await this.maybeNotifyComplete(rec.binding, rec.lastReplyText);
    // Spec 018 auto-render happens per-turn in flushTurn (replace-with-fallback); the
    // defensive flush above already covered any qualifying residual text.
    rec.resolve();
  }

  /**
   * Post a single end-of-response notification via the distinct-identity {@link
   * TeamsServiceDeps.notifier} (relay/Dump channel) so a Power Automate flow re-posts it
   * under the Flow-bot identity with an @mention. Active only when a notifier is wired and
   * {@link TeamsServiceDeps.isNotifyActive} is true. Skips silently when the response
   * produced no text. Never throws — a notification failure must not wedge the queue.
   * Shared by the Teams-dispatch ({@link finalizeDispatch}) and locally-driven ambient
   * ({@link finalizeAmbient}) idle-finalize paths.
   */
  private async maybeNotifyComplete(binding: OnlineAgentBinding, lastReplyText?: string): Promise<void> {
    const notifier = this.deps.notifier;
    if (!notifier || !(this.deps.isNotifyActive?.() ?? false)) return;
    if (!lastReplyText) return; // nothing was said this response → nothing to notify
    // The reply content itself already posted directly in the thread; this ping only
    // signals completion (a distinct-identity notification), so no preview is needed.
    // Include the session title when known so a notification for one of several agents
    // is self-identifying, e.g. "<b>Alice</b> has finished responding in "Bot in Teams"".
    const title = (binding.sessionTitle || '').trim();
    const where = title ? ` in “${escapeHtml(title)}”` : '';
    const html = `${this.agentLabel(binding)} has finished responding${where}`;
    try {
      const posted = await notifier.replyToThread({
        teamId: binding.teamId,
        channelId: binding.channelId,
        threadRootId: binding.threadRootId,
        html,
        // Per-office relay @mention override (frozen at register); empty ⇒ global mention.
        mentionOverride: { type: binding.mentionType ?? 'none', value: binding.mentionValue ?? '' },
      });
      if (posted?.messageId) this.rememberPosted(posted.messageId);
    } catch (e) {
      twarn('completion notify failed:', (e as Error).message);
    }
  }

  /**
   * Spec 018 (replace-with-fallback): when a turn's reply qualifies for auto-render,
   * post ONLY the rendered image and return `true` so the caller SUPPRESSES the plain-text
   * post. Returns `false` for every non-qualifying case AND every failure (render error,
   * image rejected, image send failed) so the caller falls back to posting the original
   * text — the reply is therefore never dropped. Non-throwing (VI-2/FR-008).
   *
   * Called from the per-turn flush path ({@link flushTurn}/{@link flushAmbient}) BEFORE the
   * text is posted, so a qualifying message shows up in Teams as the image alone. The
   * original text is posted by the caller only when this returns `false`.
   */
  private async tryRenderReplacingText(
    binding: OnlineAgentBinding,
    replyText?: string,
  ): Promise<boolean> {
    let outcome: AutoRenderOutcome = 'disabled';
    try {
      // 1. Opt-in gate (FR-010) — FIRST check; default OFF ⇒ fully inert (post text).
      if (!this.deps.getSettings().autoRenderMarkdownImages) return ((outcome = 'disabled'), false);

      // Nothing was said this turn → nothing to render (caller no-ops on empty anyway).
      const text = replyText ?? '';
      if (!text.trim()) return ((outcome = 'skipped-empty'), false);

      // 2. No-double-render guard (FR-009): the agent already attached its own image —
      // leave postReply's existing explicit-sentinel handling untouched (post text+image).
      if (hasExistingImageSentinel(text)) return ((outcome = 'skipped-existing-sentinel'), false);

      // 3. Structure + length predicate (FR-002).
      if (!shouldAutoRenderMarkdown(text)) return ((outcome = 'skipped-no-markdown'), false);

      // 4. Capability pre-check (FR-007/R1): renderer + playwright resolvable.
      if (!this.autoRenderer.isAvailable()) return ((outcome = 'skipped-no-renderer'), false);

      // 5. Render via the child process (never throws → {ok:false,reason}).
      const result = await this.autoRenderer.render(text, binding.workingDir);
      if (!result.ok || !result.sentinel) {
        twarn(`office-image auto-render: render failed for @${binding.handle}: ${result.reason ?? 'unknown'}`);
        return ((outcome = 'fallback-render-error'), false); // → caller posts text
      }

      // 6. Load the produced image via the EXISTING security-hardened path (FR-011):
      // sandbox confinement + magic-byte validation + per-file/count/aggregate caps.
      const { paths } = extractImageMarkers(result.sentinel);
      const images = await loadHostedImages(paths, {
        baseDir: binding.workingDir,
        warn: (m) => twarn(m),
      });
      if (images.length === 0) return ((outcome = 'fallback-image-rejected'), false); // → text

      // 7. Post the image IN PLACE OF the text. If the Graph send fails, safeReply returns
      // undefined — fall back to the text so the reply is never dropped ("only send the
      // original text if the render sending fails").
      const messageId = await this.safeReply(
        binding,
        `${this.agentLabel(binding)}<br>${hostedImagesHtml(images)}`,
        images,
      );
      if (!messageId) return ((outcome = 'fallback-send-failed'), false); // → caller posts text

      return ((outcome = 'rendered'), true); // image posted → suppress text
    } catch (e) {
      // Belt-and-suspenders: the hook must NEVER throw (VI-2/FR-008) → post text.
      twarn('office-image auto-render: unexpected error (falling back to plain text):', (e as Error).message);
      return ((outcome = 'fallback-error'), false);
    } finally {
      tlog(`office-image auto-render → @${binding.handle}: ${outcome}`);
    }
  }

  private async maybeCheckIn(rec: PendingTurn, toolName?: string): Promise<void> {
    const settings = this.deps.getSettings();
    if (!settings.checkInEnabled) return;
    const t = this.now();
    if (t - rec.startedAt < settings.checkInThresholdMs) return;
    if (t - rec.lastCheckIn < settings.checkInThrottleMs) return;
    rec.lastCheckIn = t;
    const label = toolName ? ` (running: ${escapeHtml(toolName)})` : '';
    await this.safeReply(rec.binding, `${this.agentLabel(rec.binding)} ⏳ Still working…${label}`);
  }

  /**
   * Bold agent-name prefix for every app-posted message. Since replies are posted
   * under the operator's own Teams identity, this makes automated agent output
   * visually distinct from messages the operator typed by hand.
   */
  // ── ask_user question / answer flow (spec 015) ───────────────

  /**
   * Handle an `ask-user` AgentEvent for an online agent (contract §A). Resolves the
   * binding, assigns stable selector labels (A, B, C…) to options in order, supersedes any
   * existing record for the agent, and posts one framed question message listing all
   * options (+ a freeform hint iff allowed). Ignored when the agent isn't online.
   * On the raw node-pty backend (empty requestId) there is no programmatic session to
   * deliver an answer to, so the question is render-only (mirrors plan mode): it is
   * posted with an answer-in-the-app hint and NOT tracked, so thread replies stay prompts.
   */
  private async onAskUserEvent(e: AgentEvent): Promise<void> {
    if (!e.askUser) return;
    const binding = this.activeReplyBinding(e.agentId);
    if (!binding) return;

    const options: AskUserOption[] = e.askUser.options.map((o, i) => ({
      label: selectorLabel(i),
      text: o.text,
    }));
    if (!e.askUser.requestId) {
      tlog(`ask_user → @${binding.handle}: render-only (node-pty, no requestId).`);
      const lines: string[] = [
        `${this.agentLabel(binding)} ❓ <b>is asking a question</b>`,
        `<br><br>${escapeHtml(e.askUser.question)}`,
      ];
      for (const opt of options) {
        lines.push(`<br><b>${escapeHtml(opt.label)}</b> — ${escapeHtml(opt.text)}`);
      }
      lines.push(`<br><br><i>Answer this in the app — it can't be answered from Teams for this agent.</i>`);
      for (const chunk of chunkReply(lines.join(''), 3500)) {
        await this.safeReply(binding, chunk);
      }
      return;
    }
    const record: PendingQuestion = {
      agentId: e.agentId,
      officeId: binding.officeId,
      binding,
      toolId: e.askUser.toolId,
      requestId: e.askUser.requestId,
      question: e.askUser.question,
      options,
      freeform: e.askUser.freeform,
      resolved: false,
      createdAt: this.now(),
    };
    // Supersede any prior pending question for this agent (keyed by agentId; the new
    // requestId/toolId replaces the old — data-model "one pending per agent" invariant).
    this.pendingQuestions.set(e.agentId, record);

    tlog(`ask_user → @${binding.handle}: "${truncate(record.question, 80)}" (${options.length} options, freeform=${record.freeform}, requestId=${record.requestId || '∅'})`);

    const html = this.composeQuestion(record);
    let firstId: string | undefined;
    for (const chunk of chunkReply(html, 3500)) {
      const id = await this.safeReply(binding, chunk);
      if (!firstId) firstId = id;
    }
    // Only stamp the posted id if this record is still the current pending one (it may
    // have been superseded/cleared while awaiting the post).
    if (this.pendingQuestions.get(e.agentId) === record) {
      record.postedMessageId = firstId;
    }
  }

  // ── plan mode (exit_plan_mode) approval flow ─────────────────

  /** Human-readable description for a raw exit-action id. */
  private planActionText(action: string): string {
    switch (action) {
      case 'interactive':
        return 'Accept & continue interactively';
      case 'autopilot':
        return 'Accept & run autonomously (autopilot)';
      case 'autopilot_fleet':
        return 'Accept & run as parallel workers (fleet)';
      case 'exit_only':
        return 'Accept the plan (exit plan mode)';
      default:
        return `Accept (${action})`;
    }
  }

  /**
   * Handle a `plan` AgentEvent: an agent presented a plan via `exit_plan_mode`. Post the
   * plan summary (auto-rendered as an image when long, per spec 018) then, on the
   * SDK/native-bridge backend (non-empty requestId), present the approval actions as A/B/C
   * selectors and track a {@link PendingPlan}. On the node-pty backend (empty requestId)
   * the plan is render-only — approval is resolved in the local TUI. Ignored when offline.
   */
  private async onPlanEvent(e: AgentEvent): Promise<void> {
    if (!e.plan) return;
    const binding = this.activeReplyBinding(e.agentId);
    if (!binding) return;

    // Ensure the (possibly locally-driven) plan turn's events keep reaching this consumer.
    this.deps.gateway.setForwarding(binding.officeId, binding.agentId, true);

    // 1. Post the plan body (summary preferred; fall back to full plan content). Route it
    //    through the auto-render-replacing path so a long markdown plan becomes an image.
    const body = (e.plan.summary || e.plan.planContent || '').trim();
    const heading = `${this.agentLabel(binding)} 📋 <b>shared a plan</b>`;
    if (body) {
      if (!(await this.tryRenderReplacingText(binding, body))) {
        await this.postReply(binding, body);
      }
    } else {
      await this.safeReply(binding, `${heading}<br><br>(no plan details provided)`);
    }

    // 2. SDK/native-bridge: present the approval actions and track the pending plan.
    const requestId = e.plan.requestId ?? '';
    if (requestId) {
      const actions = e.plan.actions.length ? e.plan.actions : ['exit_only'];
      // Recommended action first (rendered as option A), remaining actions in order.
      const ordered = [
        ...actions.filter((a) => a === e.plan!.recommendedAction),
        ...actions.filter((a) => a !== e.plan!.recommendedAction),
      ];
      const options: PlanOption[] = ordered.map((action, i) => ({
        label: selectorLabel(i),
        action,
        text:
          action === e.plan!.recommendedAction
            ? `${this.planActionText(action)} (recommended)`
            : this.planActionText(action),
      }));
      const record: PendingPlan = {
        agentId: e.agentId,
        officeId: binding.officeId,
        binding,
        toolId: e.plan.toolId,
        requestId,
        summary: e.plan.summary,
        planContent: e.plan.planContent,
        options,
        resolved: false,
        createdAt: this.now(),
      };
      // Supersede any prior pending plan for this agent (one pending per agent).
      this.pendingPlans.set(e.agentId, record);
      tlog(`plan → @${binding.handle}: ${options.length} action(s), requestId=${requestId}`);

      const html = this.composePlanDecision(record);
      let firstId: string | undefined;
      for (const chunk of chunkReply(html, 3500)) {
        const id = await this.safeReply(binding, chunk);
        if (!firstId) firstId = id;
      }
      if (this.pendingPlans.get(e.agentId) === record) {
        record.postedMessageId = firstId;
      }
    } else {
      // node-pty render-only: the plan cannot be approved from Teams.
      tlog(`plan → @${binding.handle}: render-only (node-pty, no requestId).`);
      await this.safeReply(binding, `${heading}<br><br><i>Review and approve this plan in the app — it can't be approved from Teams for this agent.</i>`);
    }
  }

  /** Compose the plan approval message: selector list + a request-changes hint. */
  private composePlanDecision(record: PendingPlan): string {
    const lines: string[] = [
      `${this.agentLabel(record.binding)} 📋 <b>needs your approval to proceed</b>`,
    ];
    for (const opt of record.options) {
      lines.push(`<br><b>${escapeHtml(opt.label)}</b> — ${escapeHtml(opt.text)}`);
    }
    lines.push(`<br><br><i>Reply with a letter (${record.options.map((o) => escapeHtml(o.label)).join(', ')}) to approve, or reply with feedback to request changes.</i>`);
    return lines.join('');
  }

  /**
   * Resolve a thread reply against a pending plan. A leading selector letter approves with
   * the chosen exit action; anything else is treated as change-request feedback (rejects
   * the plan with `approved:false`, feedback = the reply). Single-resolution latch.
   */
  private async resolvePlanDecision(record: PendingPlan, rawText: string): Promise<void> {
    const token = (rawText.trim().split(/\s+/)[0] ?? '').replace(/[).:]$/, '');
    const matched = token
      ? record.options.find((o) => o.label.toLowerCase() === token.toLowerCase())
      : undefined;

    if (matched) {
      if (record.resolved) return; // latch: already claimed
      record.resolved = true;
      tlog(`plan decision → @${record.binding.handle}: approve "${matched.label}" (${matched.action})`);
      const ok = await this.submitPlanDecisionSafe(record, { approved: true, selectedAction: matched.action });
      this.settlePlanResolution(record, ok);
      if (ok) await this.safeReply(record.binding, `${this.agentLabel(record.binding)} ✅ Plan approved — ${escapeHtml(this.planActionText(matched.action))}.`);
      return;
    }

    // Any non-selector reply is a change request (always allowed, like ask_user freeform).
    if (record.resolved) return;
    record.resolved = true;
    tlog(`plan decision → @${record.binding.handle}: request changes "${truncate(rawText, 60)}"`);
    const ok = await this.submitPlanDecisionSafe(record, { approved: false, feedback: rawText.trim() });
    this.settlePlanResolution(record, ok);
    if (ok) await this.safeReply(record.binding, `${this.agentLabel(record.binding)} ✏️ Sent your feedback — the agent will revise the plan.`);
  }

  /**
   * Finalize a plan resolution attempt. On success, delete the record. On transport
   * FAILURE, release the single-resolution latch and keep the record so the human can
   * reply again, and post a thread notice — never silently drop the decision.
   */
  private settlePlanResolution(record: PendingPlan, ok: boolean): void {
    if (ok) {
      this.pendingPlans.delete(record.agentId);
      return;
    }
    if (this.pendingPlans.get(record.agentId) === record) {
      record.resolved = false;
      void this.safeReply(
        record.binding,
        `${this.agentLabel(record.binding)} ⚠️ I couldn't deliver that decision — please reply again.`,
      );
    }
  }

  /** Submit a plan decision through the gateway. Returns true iff the transport reported
   *  success; a failure (thrown by the gateway, e.g. node-pty render-only or no pending
   *  interaction) returns false so the caller keeps the plan open. */
  private async submitPlanDecisionSafe(
    record: PendingPlan,
    decision: { approved: boolean; selectedAction?: string; feedback?: string },
  ): Promise<boolean> {
    try {
      await this.deps.gateway.respondPlan(record.officeId, record.agentId, {
        requestId: record.requestId || undefined,
        approved: decision.approved,
        selectedAction: decision.selectedAction,
        feedback: decision.feedback,
      });
      return true;
    } catch (e) {
      twarn('respondPlan failed:', (e as Error).message);
      return false;
    }
  }

  /**
   * Precise local-resolution for a plan (fired on `exit_plan_mode.completed`): clear the
   * pending plan ONLY when its requestId matches the resolved interaction. A Teams decision
   * clears the record synchronously before this fires, so a matching record here means the
   * plan was approved/rejected in the app → post the one-time notice.
   */
  private maybeLocalResolvePlanByRequestId(agentId: string, requestId: string): void {
    const record = this.pendingPlans.get(agentId);
    if (!record || record.resolved) return;
    if (!requestId || record.requestId !== requestId) return;
    record.resolved = true;
    this.pendingPlans.delete(agentId);
    tlog(`plan resolved locally (requestId=${requestId}) for @${record.binding.handle} — posting in-app notice.`);
    void this.safeReply(record.binding, `${this.agentLabel(record.binding)} ✅ Plan handled in the app.`);
  }

  // ── ask_user elicitation (structured multi-field form) flow ──────────────────

  /** Assign per-field Teams selector labels (A/B/C…) to each field's options (transport
   *  fields carry none). Order is preserved. */
  private buildElicitationFieldViews(
    fields: NonNullable<AgentEvent['elicitation']>['fields'],
  ): ElicitationFieldView[] {
    return fields.map((f) => ({
      name: f.name,
      title: f.title || f.name,
      description: f.description || '',
      kind: f.kind,
      required: f.required,
      options: f.options.map((o, i): ElicitationFieldOptionView => ({
        label: selectorLabel(i),
        value: o.value,
        text: o.label,
      })),
    }));
  }

  /**
   * Handle an `elicitation` AgentEvent: the structured, multi-field `ask_user` form. Posts the
   * message + each field (with per-field selector letters) and tracks the pending form. On the
   * degraded path (empty requestId), url mode, or a form with no parseable fields, it is
   * render-only (posted with an answer-in-the-app hint and NOT tracked).
   */
  private async onElicitationEvent(e: AgentEvent): Promise<void> {
    if (!e.elicitation) return;
    const binding = this.activeReplyBinding(e.agentId);
    if (!binding) return;

    // Keep the (possibly locally-driven) form turn's events reaching this consumer.
    this.deps.gateway.setForwarding(binding.officeId, binding.agentId, true);

    const requestId = e.elicitation.requestId ?? '';
    const message = (e.elicitation.message || '').trim();
    const fields = this.buildElicitationFieldViews(e.elicitation.fields);

    if (!requestId || e.elicitation.mode === 'url' || fields.length === 0) {
      tlog(`elicitation → @${binding.handle}: render-only (requestId=${requestId || '∅'}, mode=${e.elicitation.mode}, ${fields.length} field(s)).`);
      const lines: string[] = [`${this.agentLabel(binding)} ❓ <b>needs some information</b>`];
      if (message) lines.push(`<br><br>${escapeHtml(message)}`);
      lines.push(`<br><br><i>Answer this in the app — it can't be answered from Teams for this agent.</i>`);
      for (const chunk of chunkReply(lines.join(''), 3500)) {
        await this.safeReply(binding, chunk);
      }
      return;
    }

    const record: PendingElicitation = {
      agentId: e.agentId,
      officeId: binding.officeId,
      binding,
      toolId: e.elicitation.toolId,
      requestId,
      message,
      fields,
      resolved: false,
      createdAt: this.now(),
    };
    // Supersede any prior pending form for this agent (one pending per agent).
    this.pendingElicitations.set(e.agentId, record);
    tlog(`elicitation → @${binding.handle}: ${fields.length} field(s), requestId=${requestId}`);

    const html = this.composeElicitation(record);
    let firstId: string | undefined;
    for (const chunk of chunkReply(html, 3500)) {
      const id = await this.safeReply(binding, chunk);
      if (!firstId) firstId = id;
    }
    if (this.pendingElicitations.get(e.agentId) === record) {
      record.postedMessageId = firstId;
    }
  }

  /** Short per-kind hint shown after a field title. */
  private elicitationFieldHint(field: ElicitationFieldView): string {
    switch (field.kind) {
      case 'select':
        return 'choose a letter';
      case 'multiselect':
        return field.options.length === 0 ? 'comma-separated values' : 'choose letters, comma-separated';
      case 'boolean':
        return 'yes/no';
      case 'number':
        return 'enter a number';
      default:
        return 'type your answer';
    }
  }

  /** Compose the elicitation form message: the ask message, each numbered field with its
   *  options + per-kind hint, and an instruction on how to reply (one line per field). */
  private composeElicitation(record: PendingElicitation): string {
    const multi = record.fields.length > 1;
    const lines: string[] = [`${this.agentLabel(record.binding)} ❓ <b>needs some details</b>`];
    if (record.message) lines.push(`<br><br>${escapeHtml(record.message)}`);
    record.fields.forEach((field, idx) => {
      const num = multi ? `${idx + 1}. ` : '';
      const req = field.required ? ' <i>(required)</i>' : ' <i>(optional)</i>';
      lines.push(`<br><br><b>${escapeHtml(num)}${escapeHtml(field.title)}</b> <i>(${this.elicitationFieldHint(field)})</i>${req}`);
      if (field.description) lines.push(`<br>${escapeHtml(field.description)}`);
      for (const opt of field.options) {
        lines.push(`<br><b>${escapeHtml(opt.label)}</b> — ${escapeHtml(opt.text)}`);
      }
    });
    if (multi) {
      lines.push(`<br><br><i>Reply with one line per question, in order (question 1 on the first line). Reply "cancel" to dismiss.</i>`);
    } else {
      lines.push(`<br><br><i>Reply with your answer. Reply "cancel" to dismiss.</i>`);
    }
    return lines.join('');
  }

  /**
   * Interpret one reply line against a single field. Returns the typed value, `undefined`
   * (skip — an optional field left blank), or `null` (hard parse failure → nudge).
   */
  private interpretElicitationField(
    field: ElicitationFieldView,
    rawLine: string | undefined,
  ): string | number | boolean | string[] | undefined | null {
    const text = (rawLine ?? '').trim();
    if (!text) return field.required ? null : undefined;

    const matchOption = (token: string): string | null => {
      const t = token.trim().replace(/[).:,]+$/, '');
      if (!t) return null;
      const byLabel = field.options.find((o) => o.label.toLowerCase() === t.toLowerCase());
      if (byLabel) return byLabel.value;
      const byValue = field.options.find(
        (o) => o.value.toLowerCase() === t.toLowerCase() || o.text.toLowerCase() === t.toLowerCase(),
      );
      return byValue ? byValue.value : null;
    };

    switch (field.kind) {
      case 'select': {
        const token = text.split(/\s+/)[0] ?? '';
        return matchOption(token) ?? matchOption(text);
      }
      case 'multiselect': {
        // A multiselect with no enumerated options (e.g. an MCP free-form string array) is
        // answered as comma-separated freeform values rather than selector letters.
        if (field.options.length === 0) {
          const freeform = text.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
          if (freeform.length === 0) return field.required ? null : undefined;
          return freeform;
        }
        const tokens = text.split(/[,\s]+/).filter((s) => s.length > 0);
        const values: string[] = [];
        for (const tk of tokens) {
          const v = matchOption(tk);
          if (v === null) return null; // an unrecognized token is a hard failure
          if (!values.includes(v)) values.push(v);
        }
        if (values.length === 0) return field.required ? null : undefined;
        return values;
      }
      case 'boolean': {
        if (/^(y|yes|true|1|on)$/i.test(text)) return true;
        if (/^(n|no|false|0|off)$/i.test(text)) return false;
        return null;
      }
      case 'number': {
        const n = Number(text);
        return Number.isFinite(n) ? n : null;
      }
      default:
        return text;
    }
  }

  /**
   * Resolve a thread reply against a pending elicitation form. A leading "cancel"/"dismiss"
   * dismisses the form (action:'cancel'). Otherwise each reply line maps to the field at that
   * index (single-field forms consume the whole reply), interpreted per field type. Any hard
   * parse failure or missing required field posts a nudge and leaves the record pending; a
   * clean parse submits `action:'accept'` with the per-field `content` map. Single-resolution.
   */
  private async resolveElicitation(record: PendingElicitation, rawText: string): Promise<void> {
    const raw = rawText.trim();
    if (/^(cancel|dismiss|decline)\b/i.test(raw)) {
      if (record.resolved) return;
      record.resolved = true;
      tlog(`elicitation → @${record.binding.handle}: cancelled by reply`);
      const ok = await this.submitElicitationSafe(record, { action: 'cancel' });
      this.settleElicitationResolution(record, ok);
      if (ok) await this.safeReply(record.binding, `${this.agentLabel(record.binding)} ✖️ Form dismissed.`);
      return;
    }

    const single = record.fields.length === 1;
    // Positional mapping: the i-th reply LINE maps to the i-th field (keep blank lines so a
    // user can skip an optional field mid-form with an empty line — filtering them out would
    // shift every later answer onto the wrong field). Single-field forms consume the whole
    // reply (so multi-word freeform works).
    const rawLines = raw.split(/\r?\n/).map((s) => s.trim());

    const content: Record<string, string | number | boolean | string[]> = {};
    const problems: string[] = [];
    record.fields.forEach((field, idx) => {
      const lineText = single ? raw : rawLines[idx];
      const value = this.interpretElicitationField(field, lineText);
      if (value === null) {
        problems.push(`<b>${escapeHtml(single ? field.title : `${idx + 1}. ${field.title}`)}</b>`);
      } else if (value !== undefined) {
        content[field.name] = value;
      }
    });

    if (problems.length > 0) {
      // Keep the record pending so the human can simply reply again (FR-005 nudge analogue).
      await this.safeReply(record.binding, this.composeElicitationNudge(record, problems));
      return;
    }

    if (record.resolved) return; // latch: already claimed
    record.resolved = true;
    tlog(`elicitation answer → @${record.binding.handle}: ${Object.keys(content).length}/${record.fields.length} field(s) submitted`);
    const ok = await this.submitElicitationSafe(record, { action: 'accept', content });
    this.settleElicitationResolution(record, ok);
    if (ok) await this.safeReply(record.binding, `${this.agentLabel(record.binding)} ✅ Answered.`);
  }

  /** Compose the nudge re-asking the fields that couldn't be parsed. Leaves the record pending. */
  private composeElicitationNudge(record: PendingElicitation, problems: string[]): string {
    const lines: string[] = [
      `${this.agentLabel(record.binding)} 🤔 I couldn't read your answer for: ${problems.join(', ')}.`,
    ];
    lines.push(`<br>${record.fields.length > 1 ? 'Reply with one line per question, in order.' : 'Reply with your answer.'}`);
    return lines.join('');
  }

  /** Submit an elicitation decision through the gateway. Returns true iff the transport
   *  reported success; a failure returns false so the caller keeps the form open. */
  private async submitElicitationSafe(
    record: PendingElicitation,
    decision: { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, string | number | boolean | string[]> },
  ): Promise<boolean> {
    try {
      await this.deps.gateway.respondElicitation(record.officeId, record.agentId, {
        requestId: record.requestId || undefined,
        action: decision.action,
        content: decision.content,
      });
      return true;
    } catch (e) {
      twarn('respondElicitation failed:', (e as Error).message);
      return false;
    }
  }

  /**
   * Finalize an elicitation resolution. On success, delete the record. On transport FAILURE,
   * release the single-resolution latch and keep the record so the human can reply again, and
   * post a thread notice — never silently drop the answer.
   */
  private settleElicitationResolution(record: PendingElicitation, ok: boolean): void {
    if (ok) {
      this.pendingElicitations.delete(record.agentId);
      return;
    }
    if (this.pendingElicitations.get(record.agentId) === record) {
      record.resolved = false;
      void this.safeReply(
        record.binding,
        `${this.agentLabel(record.binding)} ⚠️ I couldn't deliver that answer — please reply again.`,
      );
    }
  }

  /**
   * Precise local-resolution for an elicitation (fired on `elicitation.completed`): clear the
   * pending form ONLY when its requestId matches the resolved interaction. A Teams answer
   * clears the record synchronously before this fires, so a matching record here means the
   * form was answered in the app → post the one-time notice.
   */
  private maybeLocalResolveElicitationByRequestId(agentId: string, requestId: string): void {
    const record = this.pendingElicitations.get(agentId);
    if (!record || record.resolved) return;
    if (!requestId || record.requestId !== requestId) return;
    record.resolved = true;
    this.pendingElicitations.delete(agentId);
    tlog(`elicitation answered locally (requestId=${requestId}) for @${record.binding.handle} — posting in-app notice.`);
    void this.safeReply(record.binding, `${this.agentLabel(record.binding)} ✅ Answered in the app.`);
  }

  /**
   * Handle a `permission-request` AgentEvent (spec 016 Workstream B): relay the
   * orchestrator's always-on approval gate into the thread as an Approve/Deny question.
   * Supersedes any prior pending approval for the agent, posts the prompt, and arms an
   * auto-deny timeout so the non-YOLO invariant holds even if nobody replies.
   */
  private async onPermissionRequestEvent(e: AgentEvent): Promise<void> {
    if (!e.permission) return;
    const binding = this.activeReplyBinding(e.agentId);
    if (!binding) return;

    // Supersede any prior pending approval for this agent (auto-deny the old one so the
    // orchestrator's earlier gate promise doesn't hang).
    const prior = this.pendingApprovals.get(e.agentId);
    if (prior && !prior.resolved) {
      prior.resolved = true;
      if (prior.timer) clearTimeout(prior.timer);
      void this.deps.gateway
        .respondPermission(prior.officeId, prior.agentId, prior.toolCallId, 'deny')
        .catch((err) => twarn('respondPermission (superseded) failed:', (err as Error).message));
    }

    const record: PendingApproval = {
      agentId: e.agentId,
      officeId: binding.officeId,
      binding,
      toolCallId: e.permission.toolCallId,
      toolName: e.permission.toolName,
      summary: e.permission.summary,
      resolved: false,
      createdAt: this.now(),
      timer: null,
    };
    record.timer = setTimeout(() => this.onApprovalTimeout(record), PERMISSION_TIMEOUT_MS);
    this.pendingApprovals.set(e.agentId, record);

    tlog(`permission-request → @${binding.handle}: ${record.toolName} — "${truncate(record.summary, 80)}"`);
    await this.safeReply(binding, this.composeApproval(record));
  }

  /** Compose the Approve/Deny prompt for a relayed orchestrator approval gate. */
  private composeApproval(record: PendingApproval): string {
    return [
      `${this.agentLabel(record.binding)} 🔐 <b>needs your approval</b>`,
      `<br><br>${escapeHtml(record.summary)}`,
      `<br><br><i>Reply <b>approve</b> (or <b>A</b>) to allow, or <b>deny</b> (or <b>D</b>) to reject.</i>`,
    ].join('');
  }

  /**
   * Resolve a thread reply against a pending orchestrator approval (spec 016 Workstream B).
   * Accepts approve/deny (or A/D, yes/no, y/n). An unrecognized reply nudges and leaves the
   * gate pending. First resolver wins (single-resolution); routes to `respondPermission`.
   */
  private async resolveApproval(record: PendingApproval, rawText: string): Promise<void> {
    const token = (rawText.trim().split(/\s+/)[0] ?? '').replace(/[).:]$/, '').toLowerCase();
    const approve = token === 'approve' || token === 'a' || token === 'yes' || token === 'y';
    const deny = token === 'deny' || token === 'd' || token === 'no' || token === 'n';
    if (!approve && !deny) {
      await this.safeReply(
        record.binding,
        `${this.agentLabel(record.binding)} 🤔 Reply <b>approve</b> (A) or <b>deny</b> (D).`,
      );
      return;
    }
    if (record.resolved) return; // latch: already claimed (or timed out)
    record.resolved = true;
    if (record.timer) clearTimeout(record.timer);
    const decision: 'approve' | 'deny' = approve ? 'approve' : 'deny';
    tlog(`approval → @${record.binding.handle}: ${decision} (${record.toolName})`);
    try {
      await this.deps.gateway.respondPermission(record.officeId, record.agentId, record.toolCallId, decision);
    } catch (err) {
      twarn('respondPermission failed:', (err as Error).message);
    }
    if (this.pendingApprovals.get(record.agentId) === record) {
      this.pendingApprovals.delete(record.agentId);
    }
    await this.safeReply(
      record.binding,
      `${this.agentLabel(record.binding)} ${approve ? '✅ Approved.' : '🚫 Denied.'}`,
    );
  }

  /** Auto-deny a relayed approval that went unanswered past {@link PERMISSION_TIMEOUT_MS}. */
  private onApprovalTimeout(record: PendingApproval): void {
    if (record.resolved) return;
    if (this.pendingApprovals.get(record.agentId) !== record) return;
    record.resolved = true;
    record.timer = null;
    this.pendingApprovals.delete(record.agentId);
    tlog(`approval timed out → @${record.binding.handle}: auto-deny (${record.toolName})`);
    void this.deps.gateway
      .respondPermission(record.officeId, record.agentId, record.toolCallId, 'deny')
      .catch((err) => twarn('respondPermission (timeout) failed:', (err as Error).message));
    void this.safeReply(
      record.binding,
      `${this.agentLabel(record.binding)} ⏱️ Approval timed out after ${Math.round(PERMISSION_TIMEOUT_MS / 60000)} min — the action was not executed. Ask again if you want to retry.`,
    );
  }

  /** Compose the HTML for a pending question: attention framing + question + labeled
   *  options + optional freeform hint (contract §A, FR-001/002/006; framing per FR-002/T031). */
  private composeQuestion(record: PendingQuestion): string {
    const lines: string[] = [
      `${this.agentLabel(record.binding)} ❓ <b>needs your answer</b>`,
      `<br><br>${escapeHtml(record.question)}`,
    ];
    for (const opt of record.options) {
      lines.push(`<br><b>${escapeHtml(opt.label)}</b> — ${escapeHtml(opt.text)}`);
    }
    lines.push(`<br><br><i>Reply with a letter (${record.options.map((o) => escapeHtml(o.label)).join(', ')}) to choose.</i>`);
    if (record.freeform) {
      lines.push(`<br><i>Or reply with your own answer.</i>`);
    }
    return lines.join('');
  }

  /** Compose the nudge re-listing options when a choices-only reply doesn't match a label
   *  (contract §B, FR-005/SC-005). Leaves the record pending. */
  private composeNudge(record: PendingQuestion): string {
    const lines: string[] = [
      `${this.agentLabel(record.binding)} 🤔 I didn't recognize that as one of the choices. Reply with a letter:`,
    ];
    for (const opt of record.options) {
      lines.push(`<br><b>${escapeHtml(opt.label)}</b> — ${escapeHtml(opt.text)}`);
    }
    return lines.join('');
  }

  /**
   * Resolve a thread reply against a pending question (contract §B). Selector-label-only
   * matching (FR-014). The `resolved` check-and-set is synchronous (main process is
   * single-threaded) so the first resolver wins — a near-simultaneous second reply finds
   * `resolved === true` and is dropped (single-resolution, FR-007/SC-004). The record is
   * deleted after the answer is submitted so genuine follow-up prompts dispatch normally.
   */
  private async resolveAnswer(record: PendingQuestion, rawText: string): Promise<void> {
    const token = (rawText.trim().split(/\s+/)[0] ?? '').replace(/[).:]$/, '');
    const matched = token
      ? record.options.find((o) => o.label.toLowerCase() === token.toLowerCase())
      : undefined;

    if (matched) {
      if (record.resolved) return; // latch: already claimed
      record.resolved = true;
      tlog(`answer → @${record.binding.handle}: label "${matched.label}" ⇒ "${truncate(matched.text, 60)}"`);
      const ok = await this.submitAnswerSafe(record, matched.text, false);
      this.settleResolution(record, ok);
      if (ok) await this.safeReply(record.binding, `${this.agentLabel(record.binding)} ✅ Answered.`);
      return;
    }

    if (record.freeform) {
      if (record.resolved) return;
      record.resolved = true;
      tlog(`answer → @${record.binding.handle}: freeform "${truncate(rawText, 60)}"`);
      const ok = await this.submitAnswerSafe(record, rawText.trim(), true);
      this.settleResolution(record, ok);
      if (ok) await this.safeReply(record.binding, `${this.agentLabel(record.binding)} ✅ Answered.`);
      return;
    }

    // Choices-only and no label match → nudge and leave the record pending (FR-005).
    await this.safeReply(record.binding, this.composeNudge(record));
  }

  /**
   * Finalize a resolution attempt (spec 015 hardening h2). On success, delete the record
   * so genuine follow-up prompts dispatch normally. On transport FAILURE, RELEASE the
   * single-resolution latch and KEEP the record so the human can simply reply again, and
   * post a thread notice — instead of silently dropping the answer and hanging the agent.
   */
  private settleResolution(record: PendingQuestion, ok: boolean): void {
    if (ok) {
      this.pendingQuestions.delete(record.agentId);
      return;
    }
    // Only roll back if this record is still the current pending one and still latched by
    // us (it may have been superseded by a newer question while awaiting the transport).
    if (this.pendingQuestions.get(record.agentId) === record) {
      record.resolved = false;
      void this.safeReply(
        record.binding,
        `${this.agentLabel(record.binding)} ⚠️ I couldn't deliver that answer — please reply again.`,
      );
    }
  }

  /** Submit an answer through the gateway. Returns true iff the transport reported success;
   *  a failure (thrown by the gateway when the runtime had no pending interaction to resolve,
   *  or a transient IPC error) returns false so the caller can keep the question open and
   *  re-prompt (FR hardening h2). The submitted value is the option TEXT (never the label)
   *  or the raw freeform text — identical to a local answer (FR-003/004/014). */
  private async submitAnswerSafe(record: PendingQuestion, answer: string, wasFreeform: boolean): Promise<boolean> {
    try {
      await this.deps.gateway.submitAnswer(record.officeId, record.agentId, {
        requestId: record.requestId || undefined,
        answer,
        wasFreeform,
      });
      return true;
    } catch (e) {
      twarn('submitAnswer failed:', (e as Error).message);
      return false;
    }
  }

  /**
   * Precise local-resolution for the SDK/native-bridge path (spec 015 hardening h1). Fired on
   * `user_input.completed`: clear the pending question ONLY when its requestId matches the
   * resolved interaction. A Teams answer clears the record synchronously before this fires,
   * so a matching record here means the answer came from the app → post the one-time notice.
   */
  private maybeLocalResolveByRequestId(agentId: string, requestId: string): void {
    const record = this.pendingQuestions.get(agentId);
    if (!record || record.resolved) return;
    // Only clear when the completed interaction is the one we're tracking. An empty
    // completed requestId can't be safely matched to a specific SDK question, so ignore it.
    if (!requestId || record.requestId !== requestId) return;
    record.resolved = true;
    this.pendingQuestions.delete(agentId);
    tlog(`ask_user answered locally (SDK requestId=${requestId}) for @${record.binding.handle} — posting in-app notice.`);
    void this.safeReply(record.binding, `${this.agentLabel(record.binding)} ✅ Answered in the app.`);
  }

  private agentLabel(binding: OnlineAgentBinding): string {
    // The Office Orchestrator wears a top hat 🎩 (matching its desktop panel/toolbar
    // icon); every other agent uses the 🤖 badge.
    const icon = isOrchestratorKey(binding.officeId, binding.agentId) ? '🎩' : '🤖';
    return `${icon} <b>${escapeHtml(binding.displayName)}</b>`;
  }

  private async postReply(binding: OnlineAgentBinding, text: string): Promise<void> {
    const prefix = this.agentLabel(binding);
    // Recognize `<!--office-image:PATH-->` sentinels: pull them out of the reply
    // text (before markdown→HTML conversion) and attach the referenced files as
    // inline Graph hosted-content images. Paths resolve against the agent's cwd.
    const { text: noImages, paths } = extractImageMarkers(text);
    // Recognize `<!--office-file:PATH-->` sentinels on the image-stripped text and
    // attach the referenced files as raw Graph reference attachments (not inline).
    const { text: cleaned, paths: filePaths } = extractFileMarkers(noImages);
    let images: HostedImage[] = [];
    if (paths.length) {
      tlog(`office-image: @${binding.handle} reply has ${paths.length} sentinel(s): ${paths.join(', ')} (baseDir=${binding.workingDir})`);
      images = await loadHostedImages(paths, { baseDir: binding.workingDir, warn: (m) => twarn(m) });
      if (images.length) {
        tlog(`office-image: loaded ${images.length}/${paths.length} image(s) for @${binding.handle} — will attach inline.`);
      } else {
        twarn(`office-image: no images loaded for @${binding.handle} despite ${paths.length} sentinel(s) — all paths rejected (see warnings above).`);
      }
    }

    let attachments: AttachmentFile[] = [];
    if (filePaths.length) {
      tlog(`office-file: @${binding.handle} reply has ${filePaths.length} sentinel(s): ${filePaths.join(', ')} (baseDir=${binding.workingDir})`);
      attachments = await loadAttachmentFiles(filePaths, { baseDir: binding.workingDir, warn: (m) => twarn(m) });
      if (attachments.length) {
        tlog(`office-file: loaded ${attachments.length}/${filePaths.length} file(s) for @${binding.handle} — will attach as raw upload(s).`);
      } else {
        twarn(`office-file: no files loaded for @${binding.handle} despite ${filePaths.length} sentinel(s) — all paths rejected (see warnings above).`);
      }
    }

    if (cleaned) {
      const chunks = chunkReply(cleaned, 3500);
      for (const chunk of chunks) {
        const bodyHtml = linkifyHtml(escapeHtml(chunk).replace(/\n/g, '<br>'));
        await this.safeReply(binding, `${prefix}<br>${bodyHtml}`);
      }
    }

    if (images.length) {
      tlog(`office-image: posting ${images.length} inline image reply to @${binding.handle} thread.`);
      await this.safeReply(binding, `${prefix}<br>${hostedImagesHtml(images)}`, images);
    }

    if (attachments.length) {
      const names = attachments.map((a) => a.name).join(', ');
      tlog(`office-file: posting ${attachments.length} attachment(s) to @${binding.handle} thread: ${names}`);
      await this.safeReply(binding, `${prefix}<br>📎 ${escapeHtml(names)}`, undefined, attachments);
    }
  }

  /** Reply to a thread, swallowing errors (logs only) so the queue keeps moving.
   *  Returns the posted messageId when Graph reports one (used to record the ask_user
   *  question's message id — spec 015 T021), or undefined on failure. */
  private async safeReply(
    binding: OnlineAgentBinding,
    html: string,
    hostedImages?: HostedImage[],
    attachments?: AttachmentFile[],
  ): Promise<string | undefined> {
    if (!binding.threadRootId) return undefined;
    try {
      const posted = await this.deps.graph.replyToThread({
        teamId: binding.teamId,
        channelId: binding.channelId,
        threadRootId: binding.threadRootId,
        html,
        hostedImages,
        attachments,
      });
      // Record our own reply id so its Trouter echo is dropped (self-loop guard).
      if (posted?.messageId) this.rememberPosted(posted.messageId);
      return posted?.messageId;
    } catch (e) {
      twarn('replyToThread failed:', (e as Error).message);
      return undefined;
    }
  }

  // ── Reconnect / teardown reconcile (FR-022/024) ──────────────

  // ── Credential / connection health (auth + transport) ────────

  /** True when at least one agent is bound (online or persisted); gates health noise. */
  private hasBoundAgents(): boolean {
    return this.bindings.length > 0;
  }

  /**
   * Called by the token provider (wired in main.ts) on every acquisition outcome.
   * Owns the actionable credential toast and its throttle, and clears the warning once a
   * token is acquired again. Only surfaces while an agent is bound (avoid noise when Teams
   * isn't in use). A soft failure (cached-token fallback) is not user-facing — the agent is
   * still working — so only hard failures raise the prompt. `err` is used only to tailor the
   * message (az-login vs generic connectivity); it is never logged or shown verbatim.
   */
  onTokenOutcome(kind: 'acquire' | 'fail', _resource: string, usedCache: boolean, err?: Error): void {
    if (kind === 'acquire') {
      if (this.authBroken) {
        const hadToast = this.lastAuthToastAt > 0; // only announce recovery if we warned
        this.authBroken = false;
        this.lastAuthToastAt = 0;
        if (hadToast && this.hasBoundAgents()) {
          this.deps.emitToast({ level: 'info', message: 'Teams: Azure credential restored — reconnected.' });
          // Suppress the redundant transport "reconnected" toast for this same recovery.
          this.lastTransportHealth = 'unknown';
        }
      }
      return;
    }
    // kind === 'fail'
    if (usedCache) return; // soft degradation — still have a usable token, stay quiet
    if (!this.hasBoundAgents()) {
      // Remember it's broken so recovery still fires later, but don't toast when idle.
      this.authBroken = true;
      return;
    }
    const now = this.now();
    const dueForRepeat = now - this.lastAuthToastAt >= AUTH_TOAST_REPEAT_MS;
    if (!this.authBroken || dueForRepeat) {
      this.authBroken = true;
      this.lastAuthToastAt = now;
      // Any hard failure is actionable, but only an actual expired/missing login should
      // tell the user to run `az login`; a network/DNS blip gets a generic message.
      const looksLikeLogin = !err || isAzLoginError(err);
      this.deps.emitToast({
        level: 'error',
        message: looksLikeLogin
          ? 'Teams: Azure credential expired. Run "az login" in a new terminal to reconnect.'
          : 'Teams: can\u2019t reach Azure to authenticate (network issue?). Retrying automatically.',
        durationMs: AUTH_TOAST_DURATION_MS,
      });
    }
  }

  /**
   * Emit a one-shot notice when the receive transport (re)connects. Called each reconcile
   * tick. The az-login prompt is owned by {@link onTokenOutcome}; a transport drop that is
   * NOT an auth failure (e.g. a network blip) stays quiet — only its eventual recovery is
   * announced. Gated on bound agents to avoid noise when Teams isn't in use.
   */
  private checkTransportHealth(): void {
    const health = this.deps.source.health;
    const prev = this.lastTransportHealth;
    this.lastTransportHealth = health;
    if (!this.hasBoundAgents()) return;
    if (health !== prev) {
      for (const binding of this.bindings) {
        if (binding.online) this.deps.emitStatus(this.toStatus(binding));
      }
    }
    if (health === 'connected' && prev !== 'connected' && prev !== 'unknown') {
      this.deps.emitToast({ level: 'info', message: 'Teams: reconnected.' });
    }
  }

  /**
   * One-shot access check run when the feature is enabled + saved in Settings. Confirms the
   * signed-in user can actually reach the configured default + relay/Dump channels. Acquiring
   * the graph token here exercises `az`, so a broken credential trips the token observer →
   * az-login toast automatically. Purely reports via toast; never throws.
   */
  async verifyAccess(settings: TeamsSettings): Promise<void> {
    const targets: Array<{ label: string; url: string }> = [];
    if (settings.defaultChannelUrl?.trim()) targets.push({ label: 'default', url: settings.defaultChannelUrl });
    if (settings.relayChannelUrl?.trim()) targets.push({ label: 'Dump', url: settings.relayChannelUrl });
    if (targets.length === 0) return; // nothing configured to verify

    const getChannel = this.deps.graph.getChannel?.bind(this.deps.graph);
    if (!getChannel) return; // sender can't probe — skip silently

    const ok: string[] = [];
    const failed: string[] = []; // membership / wrong-link problems (403/404/unparseable)
    const authFailed: string[] = []; // 401 — token rejected (expired / wrong tenant)
    let unknownFailure = false; // token-acquisition / transient error — don't claim success
    for (const t of targets) {
      const coords = parseChannelLink(t.url);
      if (!coords) {
        failed.push(`${t.label} (unparseable link)`);
        continue;
      }
      try {
        await getChannel(coords.teamId, coords.channelId);
        ok.push(t.label);
      } catch (e) {
        const msg = (e as Error).message || '';
        if (/\b401\b/.test(msg)) {
          authFailed.push(t.label);
        } else if (/\b(403|404)\b/.test(msg)) {
          failed.push(t.label);
        } else {
          // Likely a token acquisition failure — the token observer owns that az-login
          // prompt; just make sure a partial success here isn't reported as all-clear.
          unknownFailure = true;
        }
      }
    }

    if (authFailed.length > 0) {
      this.deps.emitToast({
        level: 'error',
        message: `Teams: Azure sign-in was rejected for the ${authFailed.join(' + ')} channel${authFailed.length > 1 ? 's' : ''}. Run "az login" (correct tenant) and re-enable.`,
        durationMs: AUTH_TOAST_DURATION_MS,
      });
    }
    if (failed.length > 0) {
      this.deps.emitToast({
        level: 'warn',
        message: `Teams: can't access the ${failed.join(' + ')} channel${failed.length > 1 ? 's' : ''}. Check the link and your Teams membership.`,
      });
    }
    // Only claim success when EVERY configured target was confirmed reachable.
    if (authFailed.length === 0 && failed.length === 0 && !unknownFailure && ok.length > 0) {
      this.deps.emitToast({
        level: 'info',
        message: `Teams: verified access to the ${ok.join(' + ')} channel${ok.length > 1 ? 's' : ''}.`,
      });
    }
  }

  /**
   * Run a reconcile pass on demand (e.g. right after the renderer re-attaches
   * terminal sessions on startup / office switch), so Teams bindings re-online
   * immediately instead of waiting for the next periodic tick. No-op until started.
   */
  async reconcileNow(): Promise<void> {
    if (!this.started) return;
    await this.reconcile();
  }

  /**
   * Re-online a PERSISTED (offline) binding to its EXISTING thread using the agent's
   * CURRENT session id (spec 017). Unlike {@link reconcile}, this does NOT require the
   * new session id to match the stored one — it adopts the current session. Used to
   * restore the orchestrator's Teams presence on app startup: the orchestrator mints a
   * fresh session id every launch, so the session-id-match reconnect never fires for it.
   * No new thread is created; the prior thread is reused. No-op if there is no persisted
   * binding, no current session, or the agent isn't ready yet (caller may retry).
   */
  async reonlineToCurrentSession(
    officeId: string,
    agentId: string,
  ): Promise<{ success: boolean; error?: string }> {
    if (!this.started) return { success: false, error: 'not-started' };
    const b = this.findBinding(officeId, agentId);
    if (!b) return { success: false, error: 'no-binding' };
    if (b.online) return { success: true };
    let current: string | null = null;
    try {
      current = await this.deps.gateway.getSessionId(officeId, agentId);
    } catch {
      return { success: false, error: 'no-session' };
    }
    if (!current) return { success: false, error: 'no-session' };
    const ready = await this.deps.gateway.isAgentReady(officeId, agentId).catch(() => false);
    if (!ready) return { success: false, error: 'not-ready' };
    if (!this.started) return { success: false, error: 'not-started' };
    b.sessionId = current;
    b.online = true;
    b.lastConnected = this.now();
    this.deps.gateway.setForwarding(officeId, agentId, true);
    this.deps.emitStatus(this.toStatus(b));
    await this.persist();
    this.updateSourceChannels();
    tlog(`Re-onlined @${b.handle} to its persisted thread (adopted session ${current}).`);
    void this.safeReply(b, `${this.agentLabel(b)} 🔄 Reconnected — back online and ready. Reply here to continue.`);
    return { success: true };
  }

  private async reconcile(): Promise<void> {
    this.checkTransportHealth();
    let changed = false;
    for (const b of [...this.bindings]) {
      // Abort cleanly if the service is stopping — a reconnect below would otherwise
      // re-enable forwarding / post a "Reconnected" notice after shutdown began.
      if (!this.started) return;
      const key = JSON.stringify([b.officeId, b.agentId]);
      if (this.registrations.has(key) || this.registrationThreads.has(key)) continue;
      let current: string | null = null;
      try {
        current = await this.deps.gateway.getSessionId(b.officeId, b.agentId);
      } catch {
        continue;
      }
      if (!this.started) return; // re-check after the await
      if (this.findBinding(b.officeId, b.agentId) !== b ||
          this.registrations.has(key) || this.registrationThreads.has(key)) continue;
      if (b.online) {
        if (current !== b.sessionId) {
          // Session was replaced or ended → tear down Teams (FR-022).
          tlog(`Session changed for @${b.handle} (${b.sessionId} → ${current ?? 'none'}) — taking offline (FR-022).`);
          await this.goOffline(b.officeId, b.agentId, true);
          changed = true;
        } else {
          b.lastConnected = this.now();
        }
      } else {
        // An explicit user/orchestrator-tool pause (pauseAgentConnections) must
        // stay paused until resumeAgentConnections() explicitly clears the tag —
        // otherwise this same event-driven reconnect would silently re-online it
        // on the very next tick, defeating the pause.
        if (b.pausedByUser) continue;
        // Event-driven reconnect (FR-024): the stored session reappeared. Only
        // re-online (and post the "reconnected" notice) once the agent's PTY is
        // actually alive AND the CLI has signalled ready — get-session-id returns
        // the disk-persisted id even before the PTY is running, so a bare id match
        // would prematurely notify the thread for a session that can't yet answer.
        if (current && current === b.sessionId) {
          const ready = await this.deps.gateway.isAgentReady(b.officeId, b.agentId).catch(() => false);
          if (!ready) continue; // session exists but not ready yet — wait for a later pass
          if (!this.started) return; // service stopped during the await — don't reconnect
          if (this.findBinding(b.officeId, b.agentId) !== b ||
              this.registrations.has(key) || this.registrationThreads.has(key)) continue;
          // Re-check: a pause could have landed WHILE this await was in flight
          // (pauseAgentConnections runs synchronously once invoked, but this
          // loop yields at every `await`) — don't resurrect a binding that was
          // just paused out from under this in-progress reconnect.
          if (b.pausedByUser || b.online) continue;
          b.online = true;
          b.lastConnected = this.now();
          // Re-enable online-lifetime event mirroring (see register).
          this.deps.gateway.setForwarding(b.officeId, b.agentId, true);
          this.deps.emitStatus(this.toStatus(b));
          tlog(`Reconnected @${b.handle} to its persisted thread (session ${b.sessionId}).`);
          void this.safeReply(b, `${this.agentLabel(b)} 🔄 Reconnected — back online and ready. Reply here to continue.`);
          changed = true;
        }
      }
    }
    if (changed) {
      await this.persist();
      this.updateSourceChannels();
    }
  }

  private async onSessionExit(agentId: string): Promise<void> {
    const b = this.bindings.find((x) => x.agentId === agentId && x.online);
    if (b) {
      tlog(`Session exited for @${b.handle} — taking offline.`);
      await this.goOffline(b.officeId, b.agentId, true);
    }
  }

  // ── Helpers ──────────────────────────────────────────────────

  private buildIntro(info: AgentInfo, handle: string, sessionTitle: string, sessionId: string): string {
    const lines = [
      `<p>🟢 <b>${escapeHtml(info.displayName)}</b> is now online via Copilot Office.</p>`,
      `<p>Reply in this thread to talk to the agent. Send <code>/stop</code> to take it offline.</p>`,
      `<ul>`,
      `<li><b>Handle:</b> ${escapeHtml(handle)}</li>`,
      `<li><b>Folder:</b> ${escapeHtml(info.workingDir)}</li>`,
    ];
    if (sessionTitle) lines.push(`<li><b>Session:</b> ${escapeHtml(sessionTitle)}</li>`);
    lines.push(`</ul>`);
    if (sessionId) lines.push(`<p><i>Session ID:</i> <code>${escapeHtml(sessionId)}</code></p>`);
    return lines.join('');
  }

  private toStatus(b: OnlineAgentBinding): OnlineAgentStatus {
    return {
      agentId: b.agentId,
      officeId: b.officeId,
      online: b.online,
      handle: b.handle,
      threadWebUrl: b.threadWebUrl,
      health: b.online ? this.deps.source.health : 'disconnected',
      workingDir: b.workingDir,
      ...(b.channelListener ? { channelListener: true } : {}),
      ...(b.spawnedFromChannelListener && b.online ? {
        listenerConfig: {
          threadUrl: b.threadWebUrl || formatThreadLink(b),
          keywords: [...(b.keywords ?? [])],
          keywordGatingEnabled: b.keywordGatingEnabled === true,
          ackDisabled: b.ackDisabled === true,
          initMessageDisabled: b.initMessageDisabled === true,
          spawnedFromChannelListener: true,
        },
      } : {}),
    };
  }

  /**
   * Resolve the binding (with concrete `threadRootId`) that interactive agent events
   * (ask_user, plan, elicitation, permission) should reply into. For channel-wide
   * listeners, prefers the active Teams turn's per-message thread; returns undefined
   * if there is no thread to post to (e.g. a purely local terminal turn).
   */
  private activeReplyBinding(agentId: string): OnlineAgentBinding | undefined {
    const activeTurn = this.pending.get(agentId);
    if (activeTurn?.binding.threadRootId) return activeTurn.binding;
    const b = this.bindings.find((x) => x.agentId === agentId && x.online);
    return b?.threadRootId ? b : undefined;
  }

  /**
   * Return the threadRootId of any unresolved pending interactive prompt for `agentId`,
   * used to route in-thread replies back to a channel-wide listener without requiring
   * a keyword match.
   */
  private pendingInteractionThread(agentId: string): string | undefined {
    const app = this.pendingApprovals.get(agentId);
    if (app && !app.resolved && app.binding.threadRootId) return app.binding.threadRootId;
    const plan = this.pendingPlans.get(agentId);
    if (plan && !plan.resolved && plan.binding.threadRootId) return plan.binding.threadRootId;
    const q = this.pendingQuestions.get(agentId);
    if (q && !q.resolved && q.binding.threadRootId) return q.binding.threadRootId;
    const elicit = this.pendingElicitations.get(agentId);
    if (elicit && !elicit.resolved && elicit.binding.threadRootId) return elicit.binding.threadRootId;
    return undefined;
  }

  private findBinding(officeId: string, agentId: string): OnlineAgentBinding | undefined {
    return this.bindings.find((b) => b.officeId === officeId && b.agentId === agentId);
  }

  private onlineHandles(): Set<string> {
    return new Set(this.bindings.filter((b) => b.online).map((b) => b.handle));
  }

  private rememberThread(threadRootId: string): void {
    if (!threadRootId) return;
    if (!this.knownThreads.some((t) => t.threadRootId === threadRootId)) {
      this.knownThreads.push({ threadRootId, noticePosted: false });
    }
  }

  /** Record a message id the app posted, so its Trouter echo is dropped (D9). Capped FIFO. */
  private rememberPosted(messageId: string): void {
    if (!messageId || this.postedMessageIds.has(messageId)) return;
    this.postedMessageIds.add(messageId);
    this.postedOrder.push(messageId);
    if (this.postedOrder.length > TeamsService.MAX_POSTED_IDS) {
      const old = this.postedOrder.shift();
      if (old) this.postedMessageIds.delete(old);
    }
  }

  private coordsForChannel(channelId: string): { teamId: string; tenantId: string } | null {
    const b = this.bindings.find((x) => x.channelId === channelId);
    if (b) return { teamId: b.teamId, tenantId: b.tenantId };
    return null;
  }

  /** Keep paused channels subscribed so a reply can wake their agents. */
  private updateSourceChannels(): void {
    const src = this.deps.source as MessageSource & { setChannels?: (c: string[]) => void };
    if (typeof src.setChannels === 'function') {
      src.setChannels([...new Set(this.bindings.filter((b) => b.online || b.pausedByUser).map((b) => b.channelId).filter(Boolean))]);
    }
  }

  private async persist(): Promise<void> {
    await this.deps.store.save({ bindings: this.bindings, knownThreads: this.knownThreads });
  }
}

/** Single-line, length-capped preview of message text for logs (never a secret). */
function truncate(text: string, max: number): string {
  const oneLine = (text ?? '').replace(/\s+/g, ' ').trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max)}…`;
}

/**
 * Generate a stable selector label for an option at `index` (spec 015 FR-014):
 * A, B, …, Z, AA, AB, … (Excel-style) so very long option lists still get unique labels.
 */
function selectorLabel(index: number): string {
  let n = index;
  let s = '';
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}
