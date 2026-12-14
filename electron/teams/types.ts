// Shared Teams-domain types for the main-process Teams Remote Agents service.
// Types only — no runtime code. See specs/011-teams-remote-agents/data-model.md.

/** Global Teams settings (feature flag + default channel + check-in prefs). */
export interface TeamsSettings {
  /** Feature flag — gates whether the "Teams remote" control renders at all. */
  enabled: boolean;
  /** Default channel deep-link URL (parsed → team/channel/tenant). */
  defaultChannelUrl: string;
  /**
   * Optional relay/trigger channel deep-link (a dedicated "Dump" Teams channel watched by
   * a Power Automate "When a new channel message is added" flow). When non-empty it gates
   * the completion-notification feature: at each turn-end the app posts ONE notification to
   * this Dump channel carrying routing metadata, and the flow re-posts it under a distinct
   * bot identity — replying inside the agent's own thread with an @mention (so YOU get
   * notified, since Teams never notifies you about your own messages). Reply content itself
   * always posts directly as the signed-in user. Empty ⇒ completion notifications are off.
   */
  relayChannelUrl: string;
  /** Mention target kind for the relay flow: 'user' (person), 'tag' (Teams tag), or 'none'. */
  relayMentionType: 'user' | 'tag' | 'none';
  /** Mention target value — a UPN/oid/display-name (user) or tag display-name/tagId (tag). */
  relayMentionValue: string;
  /**
   * Optional per-orchestrator channel override deep-link. When non-empty, the Office
   * Orchestrator's Teams thread is created in this channel instead of {@link defaultChannelUrl}
   * — the orchestrator analogue of a per-office `OfficeConfig.teamsChannelUrl`. Empty ⇒ the
   * orchestrator uses the default channel.
   */
  orchestratorChannelUrl: string;
  /** @mention kind for the orchestrator's own thread: 'user', 'tag', or 'none' (empty/none ⇒ global relay mention). */
  orchestratorMentionType: 'user' | 'tag' | 'none';
  /** @mention value for the orchestrator's own thread (UPN/oid/display-name or tag name). */
  orchestratorMentionValue: string;
  /**
   * When true (and a relay Dump channel is configured), post ONE distinct-identity
   * @mention notification via the relay flow each time an agent finishes replying to a
   * Teams message — once per response, when the agent goes idle. The reply content itself
   * always posts directly as the signed-in user; this only controls the end-of-response
   * ping. No effect when {@link relayChannelUrl} is empty.
   */
  notifyOnCompleteEnabled: boolean;
  /** Post an immediate "message received" acknowledgment when a turn is dispatched. */
  ackEnabled: boolean;
  /** Long-running check-ins on/off. */
  checkInEnabled: boolean;
  /** Turn duration (ms) before the first check-in is posted. */
  checkInThresholdMs: number;
  /** Minimum interval (ms) between check-ins. */
  checkInThrottleMs: number;
  /**
   * Gate for the spec-018 auto-render feature (FR-010): when ON, a qualifying markdown
   * reply is posted as an inline Teams image IN PLACE OF its plain text (replace-with-
   * fallback — the original text is posted only if the render or its send fails). When
   * false the whole auto-render path is inert and replies post as plain text. Defaults ON;
   * absent in older settings files ⇒ inherits the default (true).
   */
  autoRenderMarkdownImages: boolean;
}

/** Parsed channel coordinates from a Teams deep-link. */
export interface ChannelCoords {
  teamId: string;
  channelId: string;
  tenantId: string;
}

/** One online agent bound to one channel thread. */
export interface OnlineAgentBinding {
  agentId: string;
  officeId: string;
  sessionId: string;
  handle: string;
  displayName: string;
  workingDir: string;
  sessionTitle: string;
  teamId: string;
  channelId: string;
  tenantId: string;
  /**
   * Per-office relay @mention override for the completion notification, frozen at register
   * time (mirrors how the channel is resolved once at register). When absent / 'none' /
   * empty value, the global {@link TeamsSettings.relayMentionType}/relayMentionValue apply.
   */
  mentionType?: 'user' | 'tag' | 'none';
  mentionValue?: string;
  /** Root message id of the agent's thread (routing target). Empty while pending. */
  threadRootId: string;
  /** Thread web URL (for surfacing in the UI). */
  threadWebUrl?: string;
  online: boolean;
  /** Unix ms; drives 30-day GC. */
  lastConnected: number;
  /**
   * True while this binding is deliberately paused by the top-bar "Teams:
   * Connection Paused" toggle (or the orchestrator's set_teams_agents_connection
   * tool) — distinct from a binding that went offline for any other reason
   * (session replaced/exited). `online` is also false while paused, but this
   * flag additionally tells `reconcile()`'s periodic auto-reconnect pass to
   * SKIP it, so a paused agent stays paused until an explicit or in-thread resume (instead
   * of silently reconnecting on the next tick). Never set for the orchestrator's
   * synthetic binding — pausing agent connections never touches it.
   */
  pausedByUser?: boolean;
  /**
   * Listener office (spec 023): when true, this agent responds ONLY to messages whose text
   * token-matches {@link keywords} — even inside its own bound thread. When false/absent the
   * agent answers every message in its thread (the spec-011 behavior). Optional for
   * back-compat: an older persisted binding (no field) reads as "not gated".
   */
  keywordGatingEnabled?: boolean;
  /** Listener office (spec 023): tracked keywords (token match, case-insensitive). */
  keywords?: string[];
  /**
   * Listener office (spec 023): true when this binding was attached to a PRE-EXISTING thread
   * (bound, not app-created). Absent ⇒ an app-created thread (spec-011 default).
   */
  boundExistingThread?: boolean;
  /**
   * Listener office (spec 023): when true, suppress the "message received" acknowledgment
   * reply for THIS agent regardless of the global {@link TeamsSettings.ackEnabled} setting.
   * Absent/false ⇒ follow the global setting (unchanged default behavior).
   */
  ackDisabled?: boolean;
  /**
   * Listener office (spec 023): when true, do not post the initial "is now online" (or
   * reconnect) announcement message when binding to an existing thread.
   */
  initMessageDisabled?: boolean;
  /**
   * Listener office (spec 023): true when bound to a whole channel (`/l/channel/...`)
   * rather than a single thread. `threadRootId` is empty on the stored binding, and each
   * inbound post/reply dispatches with a per-turn reply thread (`msg.threadRootId || msg.messageId`).
   */
  channelListener?: boolean;
  /**
   * Listener office (spec 023): optional context prompt configured on a channel listener
   * and prepended once to the first message of each newly triggered channel thread.
   */
  initialPrompt?: string;
  /**
   * Listener office (spec 023): true when this dedicated-thread binding was auto-spawned
   * by a channel-wide listener. Spawned bindings still enforce their inherited keyword gate
   * inside their own thread, but are excluded from future channel root-post fan-out.
   */
  spawnedFromChannelListener?: boolean;
}

/**
 * Parsed coordinates of a specific channel thread (spec 023 listener office). Produced by
 * {@link parseThreadLink}; the `threadRootId` lines up with the Trouter conversation-link
 * `;messageid=` routing key.
 */
export interface ThreadCoords {
  teamId: string;
  channelId: string;
  tenantId: string;
  threadRootId: string;
}

/**
 * Durable per-agent listener configuration (spec 023), stored on the office config at
 * `teamsAgents[agentId]`. This is the "definition" that must exist before an agent can be
 * brought online in a listener office, and it seeds the runtime {@link OnlineAgentBinding}.
 */
export interface TeamsAgentConfig {
  /** Teams message/thread deep-link the agent binds to. Required before enabling. */
  threadUrl: string;
  /** Tracked keywords (token match, case-insensitive). */
  keywords: string[];
  /** When true, responses are keyword-gated; when false, all in-thread messages dispatch. */
  keywordGatingEnabled: boolean;
  /** When true, this agent never posts the "message received" ack, regardless of the global setting. */
  ackDisabled: boolean;
  /** When true, joining an existing thread does not post the initial online/reconnect announcement. */
  initMessageDisabled?: boolean;
  /** Optional context prompt prepended to the first message of each new channel thread. */
  initialPrompt?: string;
  /** Dedicated thread assigned by a channel listener; never receives root-post fan-out. */
  spawnedFromChannelListener?: boolean;
}

/** A thread the app has ever created (retained beyond binding removal). */
export interface KnownThread {
  threadRootId: string;
  /** Whether the one-time "no longer active" notice was already posted. */
  noticePosted: boolean;
}

/** Persisted store shape. */
export interface TeamsStoreState {
  bindings: OnlineAgentBinding[];
  knownThreads: KnownThread[];
}

/**
 * A single selectable answer within a {@link PendingQuestion} (spec 015).
 * `label` is the system-generated Teams selector (matching key); `text` is the
 * original option display text submitted to the agent when chosen.
 */
export interface AskUserOption {
  /** Generated selector shown in Teams (e.g. `A`, `B`, `C`). Case-insensitive match key (FR-014). */
  label: string;
  /** Original option display text from the ask_user payload; the value submitted to the agent. */
  text: string;
}

/**
 * The record that an online agent currently awaits an `ask_user` answer (spec 015).
 * At most one per online agent; transient, in-memory, main-process only (never persisted).
 */
export interface PendingQuestion {
  agentId: string;
  officeId: string;
  binding: OnlineAgentBinding;
  /** The ask_user tool-call id (toolCallId); informational / diagnostics. */
  toolId: string;
  /** SDK `user_input.requested` request id — the single-resolution key. Always non-empty:
   *  node-pty questions (no requestId) are render-only and never tracked. */
  requestId: string;
  /** The question text (preserved from payload, FR-015). */
  question: string;
  /** Ordered options; order = presentation order and label-assignment order. */
  options: AskUserOption[];
  /** Whether a non-listed (freeform) answer is accepted (FR-002/FR-006). */
  freeform: boolean;
  /** Single-resolution latch (FR-007). Set true by the first resolver (Teams or local). */
  resolved: boolean;
  /** Message id of the posted question (self-loop bookkeeping / nudge reference). */
  postedMessageId?: string;
  /** Unix ms; diagnostics / stale-guard. */
  createdAt: number;
}

/**
 * A single selectable approval action within a {@link PendingPlan}. `label` is the
 * system-generated Teams selector (matching key); `action` is the raw exit-action id
 * (e.g. `interactive`, `autopilot`) submitted to the runtime when chosen; `text` is the
 * human-readable description shown in the thread.
 */
export interface PlanOption {
  /** Generated selector shown in Teams (e.g. `A`, `B`, `C`). Case-insensitive match key. */
  label: string;
  /** Raw exit-action id (e.g. `interactive`, `autopilot`, `exit_only`). */
  action: string;
  /** Human-readable description shown in the thread. */
  text: string;
}

/**
 * The record that an online agent currently awaits an `exit_plan_mode` approval. At most
 * one per online agent; transient, in-memory, main-process only (never persisted). Only
 * tracked on the SDK/native-bridge backend (non-empty `requestId`); the node-pty backend is
 * render-only (approval resolved in the local TUI).
 */
export interface PendingPlan {
  agentId: string;
  officeId: string;
  binding: OnlineAgentBinding;
  /** The exit_plan_mode tool-call id; informational / diagnostics. */
  toolId: string;
  /** SDK `exit_plan_mode.requested` request id — the single-resolution key. */
  requestId: string;
  /** Concise bullet-point plan summary (markdown), preserved from the payload. */
  summary: string;
  /** Full plan content (markdown), when available. */
  planContent: string;
  /** Ordered approval actions; order = presentation and label-assignment order. */
  options: PlanOption[];
  /** Single-resolution latch. Set true by the first resolver (Teams or local). */
  resolved: boolean;
  /** Message id of the posted decision message (self-loop bookkeeping / reference). */
  postedMessageId?: string;
  /** Unix ms; diagnostics / stale-guard. */
  createdAt: number;
}

/** Interpreted shape of one `ask_user` elicitation field (drives presentation + parsing). */
export type ElicitationFieldKind = 'select' | 'multiselect' | 'boolean' | 'string' | 'number';

/** One selectable option within a {@link ElicitationFieldView}. */
export interface ElicitationFieldOptionView {
  /** Generated per-field selector shown in Teams (e.g. `A`, `B`). Case-insensitive match key. */
  label: string;
  /** Submitted value for this option (goes into the answer `content` map). */
  value: string;
  /** Human-readable display text. */
  text: string;
}

/** A single field of a {@link PendingElicitation}, with Teams selector labels assigned. */
export interface ElicitationFieldView {
  /** Schema property key — the key used in the answer `content` map. */
  name: string;
  /** Human-readable label. */
  title: string;
  /** Help text ('' when absent). */
  description: string;
  kind: ElicitationFieldKind;
  /** Options with assigned selector labels (empty for free-text/boolean/number). */
  options: ElicitationFieldOptionView[];
  required: boolean;
}

/**
 * The record that an online agent currently awaits an `ask_user` **elicitation** (structured,
 * multi-field form) answer for. At most one per online agent; transient, in-memory, main-process
 * only (never persisted). Only tracked on the SDK/native-bridge backend (non-empty `requestId`);
 * node-pty / url-mode / field-less forms are render-only (answered in the local TUI).
 */
export interface PendingElicitation {
  agentId: string;
  officeId: string;
  binding: OnlineAgentBinding;
  /** The ask_user tool-call id; informational / diagnostics. */
  toolId: string;
  /** SDK `elicitation.requested` request id — the single-resolution key. */
  requestId: string;
  /** Message describing what information is needed. */
  message: string;
  /** Ordered form fields (order = presentation and answer-line order). */
  fields: ElicitationFieldView[];
  /** Single-resolution latch. Set true by the first resolver (Teams or local). */
  resolved: boolean;
  /** Message id of the posted form message (self-loop bookkeeping / reference). */
  postedMessageId?: string;
  /** Unix ms; diagnostics / stale-guard. */
  createdAt: number;
}

/** Per-agent online status surfaced to the renderer. */
export interface OnlineAgentStatus {
  agentId: string;
  officeId: string;
  online: boolean;
  handle: string;
  threadWebUrl?: string;
  health: 'connected' | 'disconnected' | 'error';
  /** Working dir captured at register time. Lets the renderer warm a binding's
   *  session even when the agent belongs to a non-current office (whose roster
   *  is not in the active global AGENTS list). */
  workingDir: string;
  /** True when bound to a whole channel rather than a single thread (spec 023). */
  channelListener?: boolean;
  /** Current settings of an automatically assigned thread, for office-config synchronization. */
  listenerConfig?: TeamsAgentConfig;
}

/** Normalized inbound message under evaluation (not persisted). */
export interface InboundMessage {
  messageId: string;
  channelId: string;
  /** Thread root id; root posts may omit it or report their own messageId. */
  threadRootId: string;
  senderName: string;
  /**
   * Sender identity (MRI) when available, e.g. `8:orgid:{oid}` for a user or `28:{appId}`
   * for a bot/app. Used to drop bot-authored messages (e.g. the relay Flow bot's re-posts)
   * so they never route back into an agent. Absent when the transport didn't supply it.
   */
  senderId?: string;
  content: string;
  composeTime: string;
  hasMarker: boolean;
}

/** Filter classification for an inbound message's thread. */
export type ThreadClassification = 'bound' | 'orphaned' | 'foreign';

export type FilterAction = 'dispatch' | 'orphaned-notice' | 'ignore';

export interface FilterResult {
  action: FilterAction;
  classification?: ThreadClassification;
  /** Single-target dispatch (a reply in one agent's bound thread). */
  binding?: OnlineAgentBinding;
  /**
   * Multi-target dispatch (spec 023): a root/channel message that keyword-matched one or more
   * gated agents. Each receives the same prompt and replies in its own thread. Present only
   * for the root-message fan-out path; the bound-thread path uses {@link binding}.
   */
  bindings?: OnlineAgentBinding[];
  /** Keywords that matched on the fan-out path (diagnostics/logging). */
  matchedKeywords?: string[];
  reason?: string;
}
