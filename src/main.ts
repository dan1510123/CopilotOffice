// CopilotOffice - Main Entry Point
// Phaser 3 office visualization with split terminal view

import Phaser from 'phaser';
import { BootScene } from './scenes/BootScene';
import { OfficeScene } from './scenes/OfficeScene';
import { MeetingScene } from './scenes/MeetingScene';
import { OfficeShortcutListener } from './input/OfficeShortcutListener';
import { officeManager, OfficeLayout, OfficeData, type TeamsAgentConfig } from './office/officeManager';
import { buildAgentCatalog } from './office/agentCatalog';
import { listenerRegistration, mergeListenerEdits, syncedSpawnedListenerConfig } from './office/teamsListenerConfig';
import { resolveOfficeAgentWorkingDir } from './office/launchWorkingDir';
import { SessionMetaRefresh } from './office/sessionMetaRefresh';
import { AGENTS, AgentConfig, swapActiveAgents, restoreSeatedReserveAgents, ARCHITECT_AGENT_ID } from './config/agents';
import { ResponsiveLayoutKey, computeResponsiveLayout } from './config/responsiveLayout';
import { ZIndex } from './config/zIndex';
import { getLayout } from './layouts/index';
import { SessionMetaSnapshot, DynamicCardRegion } from './layouts/types';
import { ToastNotificationManager } from './ui/ToastNotification';
import { showClipboardToast } from './ui/clipboardToast';
import { beginOtherTitleEditOnPointerDown, replaceWithSessionTitleInput } from './ui/sessionTitleEditor';
import { NotificationService } from './ui/NotificationService';
import { NotificationNavigator } from './ui/NotificationNavigator';
import type { NotificationTarget } from './util/notificationTarget';
import { SettingsPanel } from './ui/SettingsPanel';
import { TeamsSettingsOverlay } from './ui/TeamsSettingsOverlay';
import { OfficeListenerOverlay } from './ui/OfficeListenerOverlay';
import { drawPixelHeadsetOverlay, resolveTeamsListenerVisualState } from './layouts/teamsThreadIndicator';
import { SpriteCustomizerPanel } from './ui/SpriteCustomizerPanel';
import { OrchestratorPanel } from './ui/OrchestratorPanel';
import { computeOfficeSummaries, resolveSwitchOffice } from './office/orchestratorOffices';
import { computeActiveAgents, computeAwaitingAgents, computeAgentStatusLookup, resolveAgentIdByNameOrId } from './office/orchestratorStatus';
import { computeAgentRecentOutput } from './office/orchestratorPeek';
import {
  setPendingAskUser,
  clearPendingAskUser,
  classifyAnswer,
} from './office/askUserRegistry';
import {
  answerAgent,
  sendPromptToAgent,
  stopAgent,
  restartAgent,
  setAgentTeamsPresence,
  setAgentTitle,
  type ActOnDeps,
} from './office/orchestratorActOn';
import { SeriousTerminalController } from './ui/SeriousTerminalController';
import { regeneratePlayerSprite } from './sprites/SpriteGenerator';
import { isAskUserTool, nextSubStateAfterToolComplete, addActiveTool, removeCompletedTool, ToolEntry } from './util/toolStatus';
import { formatElapsedMmSs, computeStall } from './config/agentStatusPresentation';
import { decideStartupTimeoutTransition } from './util/startupTimeoutGuard';
import { AutoStartCoordinator, setAutoStartCoordinator } from './agents/AutoStartCoordinator';
import { getAgentAutoStartSettings, setAgentAutoStartSettings } from './config/agentAutoStart';
import { isYoloEnabled } from './config/yoloMode';
import { getActiveAdditionalParams } from './config/additionalParams';
import { injectUiKit } from './ui/uiKit';
import { initTheme, toggleTheme, getTheme } from './ui/theme';
import { VoiceController } from './voice/VoiceController';
import { TranscriptionClient } from './voice/transcriptionClient';
import { startMicrophone } from './voice/microphone';
import { LocalSpeech } from './voice/speech';
import { bindVoiceControls } from './ui/voiceControls';

// ── State ────────────────────────────────────────────────────

officeManager.ensureDefaultOffice();
recordOfficeAccess(officeManager.currentOfficeId);

/** Get the current office layout type. */
function getCurrentLayout(): OfficeLayout {
  return officeManager.currentOffice?.config.layout ?? 'default';
}

/** Return the agent list for the current office layout */
function getCurrentAgents() {
  return getLayout(getCurrentLayout()).agents;
}

/**
 * Order agent cards for the overview according to the active sort mode.
 * - 'default': the layout's configured order (unchanged).
 * - 'recent': most recently active first. Recency is the latest of the agent's
 *   in-memory activity (`activityStartTime` / `recentActions` timestamps) and
 *   the persisted last-activity timestamp for this office+agent, so the order
 *   survives an app restart. Agents with no recorded activity score 0. Stable,
 *   so equal-score agents keep config order.
 *
 * Regardless of recency, agents whose session is inactive (not in the 'active'
 * state) OR has a blank title are ALWAYS ordered below live, titled sessions —
 * these "empty" cards sink to the bottom so the meaningful sessions stay on top.
 */
function sortAgentsByMode(
  agents: AgentConfig[],
  office: OfficeData | null,
  sessionMeta: Record<string, SessionMetaSnapshot>,
): AgentConfig[] {
  if (agentSortMode !== 'recent' || !office) return agents;
  const persisted = getOfficeAgentActivityTimes(office.config.id);
  const recency = (id: string): number => {
    let t = persisted[id] ?? 0;
    const status = office.agents.get(id);
    if (status) {
      if ((status.activityStartTime ?? 0) > t) t = status.activityStartTime!;
      for (const action of status.recentActions) {
        if (action.timestamp > t) t = action.timestamp;
      }
    }
    return t;
  };
  // True for sessions that should sink to the bottom: inactive OR blank-title.
  const sinksToBottom = (id: string): boolean => {
    const isActive = office.agents.get(id)?.state === 'active';
    const hasTitle = !!sessionMeta[id]?.title?.trim();
    return !isActive || !hasTitle;
  };
  return [...agents].sort((a, b) => {
    const aBottom = sinksToBottom(a.id);
    const bBottom = sinksToBottom(b.id);
    if (aBottom !== bBottom) return aBottom ? 1 : -1;
    return recency(b.id) - recency(a.id);
  });
}

function getCurrentAgentTools(officeId = officeManager.currentOfficeId): Map<string, ToolEntry[]> {
  return (officeId ? officeManager.getOffice(officeId)?.agentTools : undefined) || new Map();
}

function syncActiveRosterForCurrentOffice(): void {
  const office = officeManager.currentOffice;
  if (!office) return;

  swapActiveAgents(office.config);
  if (office.config.layout === 'default') {
    restoreSeatedReserveAgents(officeManager.getSeatedAgents(office.config.id));
  }
}

function isDonePendingAck(status: { completionPendingAck?: boolean } | null | undefined): boolean {
  return !!status?.completionPendingAck;
}

let selectedAgentId: string | null = null;
let phaserGameRef: Phaser.Game | undefined;
let debugMode = false;
let currentZoom = parseFloat(localStorage.getItem('agencyOffice:zoomLevel') ?? '0.8');
currentZoom = (isNaN(currentZoom) || currentZoom < 0.5 || currentZoom > 2.0) ? 0.8 : currentZoom;
// Teams top-bar connection-pause pill state — declared here (not down by the
// rest of the Teams dashboard-state block) because renderOfficeTabs() runs
// synchronously at module init, before that block's `let`s would be
// initialized (TDZ).
let teamsFeatureEnabled = false;
let teamsChannelConfigured = false;
/** True while non-orchestrator agent Teams connections are paused (the top-bar
 *  pill's actual on/off state) — distinct from teamsFeatureEnabled (the full
 *  feature kill switch). Sourced from teamsStatus().agentsPaused, NOT
 *  TeamsSettings.enabled, so toggling this pill never affects the
 *  orchestrator's separate Teams presence. */
let teamsAgentsPaused = false;
let teamsConnectionTogglePending = false;
const RESIZE_DEBOUNCE_MS = 200;
type AppMode = 'game' | 'serious';
const APP_MODE_STORAGE_KEY = 'agencyOffice:appMode';
const SESSION_META_CACHE_STORAGE_KEY = 'agencyOffice:sessionMetaCacheByOffice';
const OVERVIEW_SPRITE_CACHE_STORAGE_KEY = 'agencyOffice:overviewSpriteCache';
const PC_TERMINAL_ID = 'pc-terminal';

// Agent card sort state (orders agent cards within the current office view)
type AgentSortMode = 'default' | 'recent';
const AGENT_SORT_STORAGE_KEY = 'agencyOffice:agentSortMode';
const OFFICE_ACCESS_TIMES_KEY = 'agencyOffice:officeAccessTimes';
// Persisted last-activity (tool/turn) timestamps so the 'recent' agent sort
// survives an app restart, when the in-memory AgentStatus map is empty.
// Shape: { [officeId]: { [agentId]: epochMs } }.
const AGENT_ACTIVITY_TIMES_KEY = 'agencyOffice:agentActivityTimes';
let agentSortMode: AgentSortMode = (localStorage.getItem(AGENT_SORT_STORAGE_KEY) as AgentSortMode) || 'default';

function getAgentActivityTimes(): Record<string, Record<string, number>> {
  try {
    const raw = localStorage.getItem(AGENT_ACTIVITY_TIMES_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}

function getOfficeAgentActivityTimes(officeId: string): Record<string, number> {
  return getAgentActivityTimes()[officeId] ?? {};
}

function recordAgentActivity(officeId: string | null, agentId: string): void {
  if (!officeId) return;
  const all = getAgentActivityTimes();
  const office = all[officeId] ?? {};
  office[agentId] = Date.now();
  all[officeId] = office;
  try { localStorage.setItem(AGENT_ACTIVITY_TIMES_KEY, JSON.stringify(all)); } catch { /* ignore */ }
}

function getOfficeAccessTimes(): Record<string, number> {
  try {
    const raw = localStorage.getItem(OFFICE_ACCESS_TIMES_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}

function recordOfficeAccess(officeId: string | null): void {
  if (!officeId) return;
  const times = getOfficeAccessTimes();
  times[officeId] = Date.now();
  try { localStorage.setItem(OFFICE_ACCESS_TIMES_KEY, JSON.stringify(times)); } catch { /* ignore */ }
}

function sanitizeAppMode(value: string | null | undefined): AppMode {
  return value === 'serious' ? 'serious' : 'game';
}

let appMode: AppMode = sanitizeAppMode(localStorage.getItem(APP_MODE_STORAGE_KEY));

function persistAppMode(mode: AppMode): void {
  try {
    localStorage.setItem(APP_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore storage failures
  }
}

type SessionMetaCacheByOffice = Record<string, Record<string, SessionMetaSnapshot>>;

function loadSessionMetaCacheByOffice(): SessionMetaCacheByOffice {
  try {
    const raw = localStorage.getItem(SESSION_META_CACHE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as SessionMetaCacheByOffice;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveSessionMetaCacheByOffice(cache: SessionMetaCacheByOffice): void {
  try {
    localStorage.setItem(SESSION_META_CACHE_STORAGE_KEY, JSON.stringify(cache));
  } catch {
    // ignore storage failures
  }
}

function getSessionMetaCacheForOffice(officeId: string): Record<string, SessionMetaSnapshot> {
  const all = loadSessionMetaCacheByOffice();
  return all[officeId] || {};
}

function setSessionMetaCacheForOffice(officeId: string, meta: Record<string, SessionMetaSnapshot>): void {
  const all = loadSessionMetaCacheByOffice();
  all[officeId] = meta;
  saveSessionMetaCacheByOffice(all);
}

function removeSessionMetaCacheForOffice(officeId: string): void {
  const all = loadSessionMetaCacheByOffice();
  delete all[officeId];
  saveSessionMetaCacheByOffice(all);
}

type OverviewSpriteCache = Record<string, string>;

function loadOverviewSpriteCache(): OverviewSpriteCache {
  try {
    const raw = localStorage.getItem(OVERVIEW_SPRITE_CACHE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as OverviewSpriteCache;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveOverviewSpriteCache(cache: OverviewSpriteCache): void {
  try {
    localStorage.setItem(OVERVIEW_SPRITE_CACHE_STORAGE_KEY, JSON.stringify(cache));
  } catch {
    // ignore storage failures
  }
}

/** Log only when debug mode is active */
function debugLog(...args: unknown[]): void {
  if (debugMode) console.log('[Debug]', ...args);
}

// ── Agent Preload Status ────────────────────────────────────────
const agentPreloadStatus: Map<string, 'preloading' | 'ready' | 'failed'> = new Map();

// ── Debounced Updates ────────────────────────────────────────────
let pendingStatusBarUpdate = false;
let pendingTerminalContentUpdate = false;
const OVERVIEW_SPRITE_MAX_RETRY_ATTEMPTS = 5;
const OVERVIEW_SPRITE_RETRY_DELAY_MS = 120;
let overviewSpriteRetryTimer: ReturnType<typeof setTimeout> | null = null;
let overviewSpriteCache = loadOverviewSpriteCache();
const overviewSpriteImageCache: Map<string, HTMLImageElement> = new Map();

function scheduleUiUpdateWithFallback(callback: () => void): void {
  let done = false;
  const runOnce = () => {
    if (done) return;
    done = true;
    callback();
  };

  requestAnimationFrame(runOnce);
  // In background/unfocused states requestAnimationFrame may be throttled heavily.
  // Keep a timeout fallback so status updates continue to flow.
  const fallbackDelayMs = document.hidden ? 80 : 200;
  setTimeout(runOnce, fallbackDelayMs);
}

function scheduleStatusBarUpdate() {
  if (pendingStatusBarUpdate) return;
  pendingStatusBarUpdate = true;
  scheduleUiUpdateWithFallback(() => {
    pendingStatusBarUpdate = false;
    updateStatusBarNow();
  });
}

function scheduleTerminalContentUpdate() {
  if (pendingTerminalContentUpdate) return;
  pendingTerminalContentUpdate = true;
  scheduleUiUpdateWithFallback(() => {
    pendingTerminalContentUpdate = false;
    updateTerminalContentNow();
  });
}

// ── DOM Setup ────────────────────────────────────────────────────

const container = document.getElementById('game-container')!;
// Clear stale DOM on soft reload — prevents duplicate elements when main.ts re-executes
container.innerHTML = '';
container.style.cssText = 'display: flex; flex-direction: column; width: 100%; height: calc(100% - 58px);';

// Office tabs bar
const tabsBar = document.createElement('div');
tabsBar.id = 'office-tabs';
tabsBar.style.cssText = `
  display: flex;
  align-items: center;
  gap: 6px;
  background: var(--co-bg-app);
  border-bottom: 1px solid var(--co-border-header);
  padding: 0 12px;
  height: 60px;
  flex-shrink: 0;
  overflow: hidden;
  font-family: var(--co-font-ui);
  box-shadow: 0 2px 12px rgba(0,0,0,.28);
`;
container.appendChild(tabsBar);
injectTopBarStyles();
injectUiKit();
initTheme();

// Main content area (split view)
const mainContent = document.createElement('div');
mainContent.style.cssText = 'display: flex; flex: 1; min-height: 0;';
container.appendChild(mainContent);

// Left panel: Phaser renders here
const officePanel = document.createElement('div');
officePanel.id = 'office-panel';
officePanel.style.cssText = 'width: 50%; height: 100%; position: relative;';
mainContent.appendChild(officePanel);

// Right panel: dashboard by default, xterm when interacting
const terminalPanel = document.createElement('div');
terminalPanel.id = 'terminal-panel';
terminalPanel.style.cssText = `
  width: 50%;
  height: 100%;
  background: var(--co-bg-panel);
  border-left: 2px solid var(--co-border-strong);
  display: flex;
  flex-direction: column;
  position: relative;
`;
mainContent.appendChild(terminalPanel);

const voiceStatus = document.createElement('div');
voiceStatus.setAttribute('role', 'status');
voiceStatus.setAttribute('aria-live', 'polite');
voiceStatus.style.cssText = 'display: none; padding: 8px 12px; flex-shrink: 0; color: var(--co-text); overflow-wrap: anywhere;';
terminalPanel.appendChild(voiceStatus);
const transcription = new TranscriptionClient();
const voiceSpeech = new LocalSpeech();
let voiceOwnsInput = false;
const voiceController = new VoiceController({
  async resolveTarget(agentId) {
    const officeId = officeManager.currentOfficeId;
    const status = officeId ? officeManager.getAgentStatus(officeId, agentId) : undefined;
    if (!officeId || status?.state !== 'active') throw new Error('Start an agent session before using voice.');
    if (status.subState === 'thinking' || status.subState === 'waiting') {
      throw new Error('Wait for the agent to finish, or answer its question in the terminal.');
    }
    const sessionId = await window.copilotBridge.getSessionId(officeId, agentId);
    if (!sessionId) throw new Error('Agent session is not ready for voice.');
    return { officeId, agentId, sessionId };
  },
  isCurrent(target) {
    return officeManager.currentOfficeId === target.officeId &&
      officeManager.getAgentStatus(target.officeId, target.agentId)?.state === 'active' &&
      (!cachedSessionMeta[target.agentId]?.sessionId || cachedSessionMeta[target.agentId].sessionId === target.sessionId);
  },
  load: (progress) => transcription.load(progress),
  record: startMicrophone,
  transcribe: (audio) => transcription.transcribe(audio),
  submit: (target, text) => window.copilotBridge.terminalSubmitPrompt(target.officeId, target.agentId, text, 'Voice'),
  speak: (text, done, failed) => voiceSpeech.speak(text, done, failed),
  stopSpeaking: () => voiceSpeech.stop(),
  changed(state) {
    voiceStatus.textContent = state.detail;
    voiceStatus.style.display = state.detail ? 'block' : 'none';
    const ownsInput = state.phase === 'loading' || state.phase === 'recording';
    if (ownsInput !== voiceOwnsInput) {
      voiceOwnsInput = ownsInput;
      phaserGameRef?.events.emit(ownsInput ? 'settings:open' : 'settings:close', 'voice');
    }
    document.querySelectorAll<HTMLButtonElement>('[data-voice-agent]').forEach((button) => {
      button.setAttribute('aria-pressed', String(state.phase === 'recording' && button.dataset.voiceAgent === state.target?.agentId));
    });
  },
});
const unbindVoiceControls = bindVoiceControls(voiceController);
const unbindVoiceEvents = window.copilotBridge?.onVoiceEvent?.((agentId, event, officeId, sessionId) => {
  if (officeId && sessionId) voiceController.event({ agentId, officeId, sessionId }, event);
});
window.addEventListener('beforeunload', () => {
  unbindVoiceControls();
  unbindVoiceEvents?.();
  transcription.destroy();
}, { once: true });

// Draggable split divider (serious desktop only). Lets the left agent-card panel
// grow from 1/4 to 1/2 of the window; the agent cards reflow to the new width
// (their fixed heights never change). Visual-only: no backend/session wiring.
const SERIOUS_SPLIT_KEY = 'agencyOffice:seriousSplitLeftPct';
const SERIOUS_SPLIT_MIN = 25;
const SERIOUS_SPLIT_MAX = 50;
const SERIOUS_SPLIT_DEFAULT = 50;
const SERIOUS_SPLIT_STEP = 2;

function clampSplitPct(pct: number): number {
  return Math.min(SERIOUS_SPLIT_MAX, Math.max(SERIOUS_SPLIT_MIN, pct));
}

function loadSeriousSplitPct(): number {
  const stored = localStorage.getItem(SERIOUS_SPLIT_KEY);
  if (stored === null || stored.trim() === '') return SERIOUS_SPLIT_DEFAULT;
  const raw = Number(stored);
  return Number.isFinite(raw) ? clampSplitPct(raw) : SERIOUS_SPLIT_DEFAULT;
}

let seriousSplitLeftPct = loadSeriousSplitPct();

const splitDivider = document.createElement('div');
splitDivider.id = 'split-divider';
splitDivider.setAttribute('role', 'separator');
splitDivider.setAttribute('aria-orientation', 'vertical');
splitDivider.setAttribute('aria-label', 'Resize office and terminal panels');
splitDivider.setAttribute('aria-valuemin', String(SERIOUS_SPLIT_MIN));
splitDivider.setAttribute('aria-valuemax', String(SERIOUS_SPLIT_MAX));
splitDivider.tabIndex = 0;
splitDivider.style.display = 'none';
mainContent.insertBefore(splitDivider, terminalPanel);

function isSeriousDesktopSplit(): boolean {
  return appMode === 'serious' && currentResponsiveLayout === 'default';
}

function applySeriousSplitSizing(): void {
  if (isSeriousDesktopSplit()) {
    officePanel.style.flex = `0 0 ${seriousSplitLeftPct}%`;
    officePanel.style.width = `${seriousSplitLeftPct}%`;
    terminalPanel.style.flex = '1 1 0%';
    terminalPanel.style.width = 'auto';
    splitDivider.style.display = 'block';
    splitDivider.setAttribute('aria-valuenow', String(Math.round(seriousSplitLeftPct)));
  } else {
    officePanel.style.flex = '';
    officePanel.style.width = '50%';
    terminalPanel.style.flex = '';
    splitDivider.style.display = 'none';
  }
}

function setSeriousSplitPct(pct: number, persist = true): void {
  seriousSplitLeftPct = clampSplitPct(pct);
  applySeriousSplitSizing();
  if (persist) {
    try { localStorage.setItem(SERIOUS_SPLIT_KEY, String(Math.round(seriousSplitLeftPct))); } catch { /* ignore */ }
  }
}

let splitDragPointerId: number | null = null;

function onSplitPointerMove(ev: PointerEvent): void {
  if (splitDragPointerId === null) return;
  const rect = mainContent.getBoundingClientRect();
  if (rect.width <= 0) return;
  const pct = ((ev.clientX - rect.left) / rect.width) * 100;
  setSeriousSplitPct(pct, false);
}

function endSplitDrag(ev: PointerEvent): void {
  if (splitDragPointerId === null) return;
  splitDragPointerId = null;
  document.body.style.userSelect = '';
  document.body.style.cursor = '';
  splitDivider.classList.remove('dragging');
  try { splitDivider.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
  try { localStorage.setItem(SERIOUS_SPLIT_KEY, String(Math.round(seriousSplitLeftPct))); } catch { /* ignore */ }
}

splitDivider.addEventListener('pointerdown', (ev: PointerEvent) => {
  if (!isSeriousDesktopSplit()) return;
  splitDragPointerId = ev.pointerId;
  document.body.style.userSelect = 'none';
  document.body.style.cursor = 'col-resize';
  splitDivider.classList.add('dragging');
  try { splitDivider.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
  ev.preventDefault();
});
splitDivider.addEventListener('pointermove', onSplitPointerMove);
splitDivider.addEventListener('pointerup', endSplitDrag);
splitDivider.addEventListener('pointercancel', endSplitDrag);
splitDivider.addEventListener('dblclick', () => {
  if (isSeriousDesktopSplit()) setSeriousSplitPct(SERIOUS_SPLIT_DEFAULT);
});
splitDivider.addEventListener('keydown', (ev: KeyboardEvent) => {
  if (!isSeriousDesktopSplit()) return;
  if (ev.key === 'ArrowLeft') { setSeriousSplitPct(seriousSplitLeftPct - SERIOUS_SPLIT_STEP); ev.preventDefault(); }
  else if (ev.key === 'ArrowRight') { setSeriousSplitPct(seriousSplitLeftPct + SERIOUS_SPLIT_STEP); ev.preventDefault(); }
  else if (ev.key === 'Home') { setSeriousSplitPct(SERIOUS_SPLIT_MIN); ev.preventDefault(); }
  else if (ev.key === 'End') { setSeriousSplitPct(SERIOUS_SPLIT_MAX); ev.preventDefault(); }
});

// Explicit hosts inside the right panel (mode-dependent composition)
const overviewHost = document.createElement('div');
overviewHost.id = 'overview-host';
overviewHost.style.cssText = `
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  position: relative;
`;
terminalPanel.appendChild(overviewHost);

const terminalHost = document.createElement('div');
terminalHost.id = 'terminal-host';
terminalHost.style.cssText = 'display: none; flex: 1; min-height: 0;';
terminalPanel.appendChild(terminalHost);

const seriousPlaceholder = document.createElement('div');
seriousPlaceholder.id = 'serious-terminal-placeholder';
seriousPlaceholder.style.cssText = `
  display: none;
  flex: 1;
  min-height: 0;
  align-items: center;
  justify-content: center;
  padding: 24px;
  font-family: 'Cascadia Code', Consolas, monospace;
  text-align: center;
  color: var(--co-text-secondary);
  background: var(--co-bg-panel);
`;
seriousPlaceholder.innerHTML = `
  <div style="max-width: 380px;">
    <div style="font-size: 34px; margin-bottom: 10px;">💻</div>
    <div style="font-size: 18px; color: var(--co-heading); font-weight: 700; margin-bottom: 8px;">No terminal selected</div>
    <div style="font-size: 12px; line-height: 1.45; color: var(--co-text-secondary);">
      Select an agent or office PC from the overview on the left to open a command line session.
    </div>
  </div>
`;
terminalHost.appendChild(seriousPlaceholder);

let currentResponsiveLayout: ResponsiveLayoutKey = 'default';
let resizeDebounceTimer: number | null = null;

function isMobileModeActive(): boolean {
  return currentResponsiveLayout === 'portrait-dashboard';
}

function applyMobileTopBarVisibility(): void {
  const hidden = isMobileModeActive();
  const ids = ['zoom-bar', 'sprite-customizer-btn', 'debug-toggle-btn'];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.style.display = hidden ? 'none' : '';
  }
}

function syncMainPanelLayout(): void {
  const hideOfficePanel = currentResponsiveLayout === 'portrait-dashboard';
  if (hideOfficePanel) {
    officePanel.style.display = 'none';
    officePanel.style.flexDirection = '';
    terminalPanel.style.width = '100%';
    terminalPanel.style.borderLeft = 'none';
    applySeriousSplitSizing();
    return;
  }

  officePanel.style.display = appMode === 'serious' ? 'flex' : '';
  officePanel.style.flexDirection = appMode === 'serious' ? 'column' : '';
  terminalPanel.style.width = '50%';
  terminalPanel.style.borderLeft = '2px solid #333';
  applySeriousSplitSizing();
}

function applyResponsiveLayout(layoutKey: ResponsiveLayoutKey): void {
  if (layoutKey === currentResponsiveLayout) return;
  currentResponsiveLayout = layoutKey;

  syncMainPanelLayout();
  refreshRightPanelMode();

  if (phaserGameRef && appMode === 'game') {
    phaserGameRef.events.emit('layout:change', { layoutKey });

    if (layoutKey === 'default') {
      const width = officePanel.clientWidth || window.innerWidth / 2;
      const height = officePanel.clientHeight || window.innerHeight;
      phaserGameRef.scale.resize(width, height);
    }
  }

  applyMobileTopBarVisibility();
}

function onWindowResize(): void {
  if (resizeDebounceTimer !== null) {
    window.clearTimeout(resizeDebounceTimer);
  }
  resizeDebounceTimer = window.setTimeout(() => {
    const next = computeResponsiveLayout(window.innerWidth, window.innerHeight);
    applyResponsiveLayout(next);
    if (phaserGameRef && appMode === 'game' && currentResponsiveLayout === 'default') {
      const width = officePanel.clientWidth || window.innerWidth / 2;
      const height = officePanel.clientHeight || window.innerHeight;
      phaserGameRef.scale.resize(width, height);
    }
  }, RESIZE_DEBOUNCE_MS);
}

type ApplyAppModeOptions = {
  persist?: boolean;
  refreshTabs?: boolean;
  force?: boolean;
};

function applyAppMode(nextMode: AppMode, options: ApplyAppModeOptions = {}): void {
  const { persist = false, refreshTabs = true, force = false } = options;
  if (!force && nextMode === appMode) return;

  const previousMode = appMode;
  appMode = nextMode;
  const selectedAgentBeforeModeSwitch = selectedAgentId;

  if (previousMode === 'serious' && appMode === 'game') {
    void seriousTerminalController?.closeView({ detach: true, silent: true });
  }
  if (previousMode === 'game' && appMode === 'serious') {
    // User-reported 2026-06-12: a game-mode terminal that was open at flip
    // time stayed parented in terminalPanel (the overlay DOM is created by
    // OfficeScene.TerminalOverlay; teardownPhaserGame() destroys the scene
    // but does NOT touch the overlay's DOM container or its IPC viewer
    // attach). Hide it first so the serious panel gets a clean slate and
    // the server stops streaming PTY data to a detached viewer. hide() is
    // intentionally non-destructive — the PTY session stays alive.
    try {
      const scene = phaserGameRef?.scene.getScene('OfficeScene') as
        | { getTerminalOverlay?: () => { hide?: () => void; getIsVisible?: () => boolean } }
        | undefined;
      const overlay = scene?.getTerminalOverlay?.();
      if (overlay?.getIsVisible?.()) {
        overlay.hide?.();
      }
    } catch (err) {
      console.warn('[main] failed to hide game-mode terminal overlay on mode flip', err);
    }
  }
  if (appMode === 'serious') {
    prewarmOverviewSpriteCacheFromTextures();
    teardownPhaserGame();
  } else {
    ensurePhaserGame();
  }

  container.dataset.appMode = appMode;
  tabsBar.dataset.appMode = appMode;
  mainContent.dataset.appMode = appMode;
  officePanel.dataset.appMode = appMode;
  terminalPanel.dataset.appMode = appMode;
  overviewHost.dataset.appMode = appMode;
  terminalHost.dataset.appMode = appMode;
  syncMainPanelLayout();
  if (phaserGameRef && appMode === 'game' && currentResponsiveLayout === 'default') {
    const width = officePanel.clientWidth || window.innerWidth / 2;
    const height = officePanel.clientHeight || window.innerHeight;
    phaserGameRef.scale.resize(width, height);
  }

  if (persist) persistAppMode(appMode);
  if (refreshTabs) renderOfficeTabs();
  refreshRightPanelMode();

  updateTerminalContent();
  updateStatusBar();
  phaserGameRef?.events.emit('app:mode:changed', { mode: appMode, previousMode });

  if (appMode === 'serious' && selectedAgentBeforeModeSwitch && getSeriousLaunchConfig(selectedAgentBeforeModeSwitch)) {
    void openAgentTerminal(selectedAgentBeforeModeSwitch);
  }
}

function toggleAppMode(): void {
  const nextMode: AppMode = appMode === 'game' ? 'serious' : 'game';
  applyAppMode(nextMode, { persist: true, refreshTabs: true });
}

applyResponsiveLayout(computeResponsiveLayout(window.innerWidth, window.innerHeight));
window.addEventListener('resize', onWindowResize);
if (typeof window !== 'undefined') {
  window.__copilotOfficeMobileModeActive = isMobileModeActive;
}

// Spec 008-smoke: e2e debug hook. Only installed when the renderer was
// launched under the e2e harness (preload exposes window.__copilotOfficeE2E
// when process.env.COPILOT_E2E === '1'). Production launches leave
// window.__copilotOfficeDebug === undefined.
if (typeof window !== 'undefined' && window.__copilotOfficeE2E === true) {
  installE2eDebugHook();
}

function installE2eDebugHook(): void {
  const debugApi: CopilotOfficeDebugApi = {
    getActiveMode: () => appMode,
    setMode: (mode: 'game' | 'serious') => {
      if (mode === appMode) return;
      applyAppMode(mode, { persist: true, refreshTabs: true });
    },
    getCurrentOfficeId: () => officeManager.currentOfficeId,
    listAgents: () => {
      return getCurrentAgents().map((a) => ({
        id: a.id,
        name: a.name,
        tileX: a.position.x,
        tileY: a.position.y,
      }));
    },
    getActiveTerminalAgentId: () => {
      if (appMode === 'serious') {
        return seriousTerminalController?.getActiveAgentId?.() ?? null;
      }
      const scene = phaserGameRef?.scene.getScene('OfficeScene') as
        | { getTerminalOverlay?: () => { getActiveAgentId(): string | null; getIsVisible(): boolean } }
        | undefined;
      const overlay = scene?.getTerminalOverlay?.();
      if (!overlay || !overlay.getIsVisible()) return null;
      return overlay.getActiveAgentId();
    },
    openAgentTerminal: async (agentId: string) => {
      await openAgentTerminal(agentId);
    },
    closeActiveTerminal: async () => {
      if (appMode === 'serious') {
        await seriousTerminalController?.closeView({ detach: true });
        return;
      }
      const scene = phaserGameRef?.scene.getScene('OfficeScene') as
        | { getTerminalOverlay?: () => { hide(): void } }
        | undefined;
      scene?.getTerminalOverlay?.()?.hide();
    },
    switchOffice: (officeId: string) => {
      // Spec 008-smoke T12 diag: programmatically switch offices without
      // relying on tab DOM rendering, which may not have fired yet during
      // boot if onOfficesUpdated isn't wired.
    switchToOffice(officeId);
    },
    getCachedSessionMetaForRender: () => {
      // Returns the cachedSessionMeta the dashboard renderer is currently
      // using. Diagnostic for the "Untitled session" bug.
      return { ...cachedSessionMeta };
    },
    getSeriousPanelSnapshot: () => {
      if (appMode !== 'serious') return null;
      const snap = seriousTerminalController?.getPanelSnapshot?.();
      return snap ?? null;
    },
    getWarmedOfficeIds: () => autoStartCoordinator.warmedOffices.snapshot(),
    getAutoStartTerminalStartCount: () => autoStartTerminalStartCount,
    triggerAutoStartForCurrentOffice: () => autoStartCoordinator.tryWarmCurrentOffice(),
    replaceAgentSession: (officeId: string, agentId: string) =>
      autoStartCoordinator.replaceSession(officeId, agentId).then(() => {}),
    setAutoStartEnabled: (enabled: boolean) => {
      setAgentAutoStartSettings({ autoStartKnownAgents: enabled });
    },
    getAutoStartEnabled: () => getAgentAutoStartSettings().autoStartKnownAgents,
    clearWarmedOfficeRegistry: () => {
      autoStartCoordinator.warmedOffices.clearAll();
    },
    getCurrentSessionIdForAgent: async (officeId: string, agentId: string) => {
      if (!window.copilotBridge?.getSessionId) return null;
      try {
        return await window.copilotBridge.getSessionId(officeId, agentId);
      } catch {
        return null;
      }
    },
  };
  window.__copilotOfficeDebug = debugApi;
  console.log('[main] Spec 008-smoke: __copilotOfficeDebug installed');
}

// ── Office Tabs ─────────────────────────────────────────────────

// Offices whose SDK control plane has come online (per `backend-online`).
// node-pty offices never emit that event, so getOfficeIndicator() also treats
// an office with any active agent session as online.
const onlineOffices = new Set<string>();
let officeTabContextMenu: HTMLDivElement | null = null;
let officeTabContextMenuDismiss: ((event: Event) => void) | null = null;

type OfficeIndicator = 'offline' | 'online' | 'working';

// Derive an office's top-bar indicator from its SDK-online flag + agent statuses.
// working = any agent actively thinking; online = SDK runtime up OR any agent
// session running (covers node-pty); otherwise offline.
function getOfficeIndicator(officeId: string): OfficeIndicator {
  const office = officeManager.getOffice(officeId);
  let anyActive = false;
  if (office) {
    for (const status of office.agents.values()) {
      if (status.subState === 'thinking') return 'working';
      if (status.state === 'active') anyActive = true;
    }
  }
  return onlineOffices.has(officeId) || anyActive ? 'online' : 'offline';
}

// Resolve the per-indicator visuals for a tab. `isActive` keeps the blue accent
// for the selected-but-offline office; green wins whenever the office is online.
function officeIndicatorStyles(indicator: OfficeIndicator, isActive: boolean): {
  dotColor: string; dotGlow: string; working: boolean; border: string; tabGlow: string;
} {
  if (indicator === 'working') {
    return { dotColor: '#46d17f', dotGlow: 'box-shadow: 0 0 8px #46d17f;', working: true, border: '#2f7a52', tabGlow: 'box-shadow: 0 0 10px rgba(70,209,127,.25);' };
  }
  if (indicator === 'online') {
    return { dotColor: '#46d17f', dotGlow: 'box-shadow: 0 0 6px #46d17f88;', working: false, border: '#2f7a52', tabGlow: '' };
  }
  // offline
  return {
    dotColor: isActive ? '#6d8bff' : '#4a4a68',
    dotGlow: isActive ? 'box-shadow: 0 0 8px #6d8bff;' : '',
    working: false,
    border: isActive ? '#3a3a6a' : 'transparent',
    tabGlow: '',
  };
}

// One-time injection of hover/active styles the inline CSS can't express.
// Guarded so hot-reload re-execution doesn't stack duplicate <style> tags.
function injectTopBarStyles() {
  if (document.getElementById('topbar-styles')) return;
  const style = document.createElement('style');
  style.id = 'topbar-styles';
  style.textContent = `
    #office-tabs .tabs-region {
      display: flex; align-items: center; gap: 4px;
      flex: 1; min-width: 0; overflow-x: auto; overflow-y: hidden;
      scrollbar-width: none; height: 100%;
    }
    #office-tabs .tabs-region::-webkit-scrollbar { display: none; }
    #office-tabs .ctrls-region {
      display: flex; align-items: center; gap: 6px; flex-shrink: 0;
    }
    #office-tabs .tb-divider {
      width: 1px; height: 26px; background: var(--co-border); margin: 0 4px; flex-shrink: 0;
    }
    #office-tabs .office-tab { transition: background .15s ease, border-color .15s ease, color .15s ease, transform .06s ease; }
    #office-tabs .office-tab:hover { background: var(--co-bg-raised-hover); color: var(--co-text-strong); }
    #office-tabs .office-tab:active { transform: translateY(1px); }
    #office-tabs .office-tab .edit-office-btn {
      opacity: .85;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 20px; height: 20px;
      border-radius: 5px;
      transition: opacity .15s, background .15s, color .15s;
    }
    #office-tabs .office-tab:hover .edit-office-btn,
    #office-tabs .office-tab.active .edit-office-btn { opacity: 1; }
    #office-tabs .office-tab .edit-office-btn:hover { background: var(--co-bg-raised-hover); color: var(--co-text-strong); }
    #office-tabs[data-app-mode="serious"] #zoom-bar { display: none !important; }
    #split-divider {
      flex: 0 0 auto; width: 7px; align-self: stretch; cursor: col-resize;
      background: var(--co-border-strong);
      position: relative; z-index: 5;
      transition: background .15s ease;
    }
    #split-divider::before {
      content: ''; position: absolute; top: 50%; left: 50%;
      width: 2px; height: 34px; transform: translate(-50%, -50%);
      border-radius: 2px; background: var(--co-text-faint); opacity: .5;
      transition: opacity .15s ease, background .15s ease;
    }
    @media (hover: hover) and (pointer: fine) {
      #split-divider:hover { background: var(--co-accent-strong); }
      #split-divider:hover::before { opacity: 1; background: var(--co-accent); }
    }
    #split-divider.dragging { background: var(--co-accent-strong); }
    #split-divider.dragging::before { opacity: 1; background: var(--co-accent); }
    #split-divider:focus-visible { outline: 2px solid var(--co-accent); outline-offset: -2px; }
    #office-tabs .office-tab .status-dot { transition: background .2s, box-shadow .2s; }
    #office-tabs .office-tab .status-dot.working { animation: office-dot-pulse 1.15s ease-in-out infinite; }
    @keyframes office-dot-pulse {
      0%, 100% { box-shadow: 0 0 4px #46d17f88; opacity: .85; }
      50%      { box-shadow: 0 0 11px #46d17f, 0 0 3px #46d17f; opacity: 1; }
    }
    #office-tabs .tb-pill { display: flex; align-items: center; transition: background .15s ease, border-color .15s ease, color .15s ease, transform .06s ease; }
    #office-tabs .tb-pill:hover { background: var(--co-bg-raised-hover); color: var(--co-text-strong); }
    #office-tabs .tb-pill:active { transform: translateY(1px); }
    #office-tabs #new-office-btn:hover { background: var(--co-bg-raised-hover); }
    .office-tab-context-menu {
      position: fixed;
      z-index: ${ZIndex.OFFICE_TAB_CONTEXT_MENU};
      min-width: 150px;
      padding: 5px;
      border: 1px solid var(--co-border);
      border-radius: 8px;
      background: var(--co-bg-raised);
      box-shadow: 0 10px 30px rgba(0,0,0,.32);
    }
    .office-tab-context-menu button {
      width: 100%;
      padding: 8px 10px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--co-text-strong);
      font: inherit;
      text-align: left;
      cursor: pointer;
    }
    .office-tab-context-menu button:hover { background: var(--co-bg-raised-hover); }
  `;
  document.head.appendChild(style);
}

function hideOfficeTabContextMenu(): void {
  officeTabContextMenu?.remove();
  officeTabContextMenu = null;
  if (officeTabContextMenuDismiss) {
    document.removeEventListener('mousedown', officeTabContextMenuDismiss, true);
    document.removeEventListener('keydown', officeTabContextMenuDismiss, true);
    officeTabContextMenuDismiss = null;
  }
}

function showOfficeTabContextMenu(officeId: string, x: number, y: number): void {
  hideOfficeTabContextMenu();
  const office = officeManager.getOffice(officeId);
  if (!office) return;

  const menu = document.createElement('div');
  menu.className = 'office-tab-context-menu';
  menu.setAttribute('role', 'menu');
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - 170))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - 60))}px`;

  const refresh = document.createElement('button');
  refresh.type = 'button';
  refresh.textContent = 'Refresh';
  refresh.setAttribute('role', 'menuitem');
  refresh.title = 'Restart this office\'s Copilot SDK host';
  refresh.addEventListener('click', async () => {
    hideOfficeTabContextMenu();
    onlineOffices.delete(officeId);
    updateOfficeTabIndicators();
    showClipboardToast(`Refreshing Copilot SDK server for ${office.config.name}...`, 'info');
    try {
      const result = await window.copilotBridge.refreshOfficeBackend(officeId);
      if (!result.success) {
        throw new Error(result.error || 'Office refresh failed');
      }
      if (result.restartedAgentIds.length === 0) {
        showClipboardToast(`No active Copilot sessions to refresh in ${office.config.name}`, 'info');
      } else {
        showClipboardToast(`Refreshed ${office.config.name} through the Copilot SDK host`, 'success');
      }
    } catch (error) {
      showClipboardToast(
        `Could not refresh ${office.config.name}: ${String((error as Error)?.message ?? error)}`,
        'error',
        10_000,
      );
    }
  });
  menu.appendChild(refresh);
  document.body.appendChild(menu);
  officeTabContextMenu = menu;

  officeTabContextMenuDismiss = (event: Event) => {
    if (event.type === 'keydown' && (event as KeyboardEvent).key !== 'Escape') return;
    if (event.type === 'mousedown' && menu.contains(event.target as Node)) return;
    hideOfficeTabContextMenu();
  };
  document.addEventListener('mousedown', officeTabContextMenuDismiss, true);
  document.addEventListener('keydown', officeTabContextMenuDismiss, true);
}

function renderOfficeTabs() {
  const offices = officeManager.getAllOffices();
  const currentId = officeManager.currentOfficeId;

  let tabsHtml = '';

  for (const office of offices) {
    const isActive = office.id === currentId;
    const bgColor = isActive ? 'var(--co-bg-tab-active)' : 'transparent';
    const ind = getOfficeIndicator(office.id);
    const iv = officeIndicatorStyles(ind, isActive);

    tabsHtml += `
      <div class="office-tab${isActive ? ' active' : ''}" data-office-id="${office.id}" style="
        padding: 8px 14px;
        background: ${bgColor};
        border: 1px solid ${iv.border};
        border-radius: 8px;
        cursor: pointer;
        color: ${isActive ? 'var(--co-text-strong)' : 'var(--co-text-secondary)'};
        font-size: 15.5px;
        font-weight: 500;
        white-space: nowrap;
        flex-shrink: 0;
        display: flex;
        align-items: center;
        gap: 9px;
        ${iv.tabGlow}
      ">
        <span class="status-dot${iv.working ? ' working' : ''}" style="width: 7px; height: 7px; border-radius: 50%; background: ${iv.dotColor}; ${iv.dotGlow} flex-shrink: 0;"></span>
        <span>${office.name}</span>
        <span class="edit-office-btn" data-office-id="${office.id}" style="
          color: var(--co-text-secondary);
          font-size: 14px;
        ">⚙</span>
      </div>
    `;
  }

  tabsHtml += `
    <div id="new-office-btn" style="
      padding: 8px 12px;
      margin-left: 2px;
      background: transparent;
      border: 1px dashed var(--co-success);
      border-radius: 8px;
      cursor: pointer;
      color: var(--co-success);
      font-size: 13px;
      font-weight: 500;
      white-space: nowrap;
      flex-shrink: 0;
    ">＋ New Office</div>
  `;

  const ctrlsHtml = `
    ${teamsChannelConfigured && teamsFeatureEnabled ? `
    <div id="teams-connection-toggle-btn" class="tb-pill" style="
      height: 36px;
      padding: 0 14px;
      gap: 6px;
      background: ${teamsAgentsPaused ? 'rgba(255,184,108,0.14)' : 'rgba(140,216,179,0.12)'};
      border: 1px solid ${teamsAgentsPaused ? 'var(--co-amber)' : 'var(--co-success)'};
      border-radius: 9px;
      cursor: ${teamsConnectionTogglePending ? 'default' : 'pointer'};
      opacity: ${teamsConnectionTogglePending ? '0.6' : '1'};
      color: ${teamsAgentsPaused ? 'var(--co-amber)' : 'var(--co-success)'};
      font-size: 13px;
      font-weight: 500;
      user-select: none;
    " title="${teamsAgentsPaused ? 'Resume Teams connection (reconnects all bound agent channels — orchestrator unaffected either way)' : 'Pause Teams connection (stops streaming while you are at the app — orchestrator stays online)'}"${teamsConnectionTogglePending ? ' data-pending="true"' : ''}>
      ${teamsAgentsPaused ? '🟠 Teams: Connection Paused' : '🟢 Teams: Connection Active'}
    </div>
    ` : ''}
    <div id="app-mode-toggle-btn" class="tb-pill" style="
      height: 36px;
      padding: 0 14px;
      gap: 6px;
      background: ${appMode === 'serious' ? '#241d33' : 'var(--co-bg-raised)'};
      border: 1px solid ${appMode === 'serious' ? '#5a3d8a' : 'var(--co-border)'};
      border-radius: 9px;
      cursor: pointer;
      color: ${appMode === 'serious' ? '#c9a6ff' : 'var(--co-accent)'};
      font-size: 13px;
      font-weight: 500;
      user-select: none;
    " title="Toggle app mode (game/serious)">
      ${appMode === 'serious' ? '🧠 Serious' : '🎮 Game'}
    </div>
    <div id="theme-toggle-btn" class="tb-pill" style="
      height: 36px;
      min-width: 36px;
      justify-content: center;
      background: var(--co-bg-raised);
      border: 1px solid var(--co-border);
      border-radius: 9px;
      cursor: pointer;
      color: var(--co-text-secondary);
      font-size: 16px;
      user-select: none;
    " title="Toggle light / dark theme">${getTheme() === 'light' ? '☀️' : '🌙'}</div>
    <div id="sprite-customizer-btn" class="tb-pill" style="
      height: 36px;
      min-width: 36px;
      justify-content: center;
      background: var(--co-bg-raised);
      border: 1px solid var(--co-border);
      border-radius: 9px;
      cursor: pointer;
      color: var(--co-text-secondary);
      font-size: 16px;
      user-select: none;
    " title="Customize Player">🎨</div>
    <div id="zoom-bar" class="tb-pill" style="
      height: 36px;
      gap: 8px;
      padding: 0 12px;
      background: var(--co-bg-raised);
      border: 1px solid var(--co-border);
      border-radius: 9px;
      user-select: none;
    ">
      <button id="zoom-minus-btn" style="
        background: none;
        border: none;
        cursor: pointer;
        font-size: 15px;
        padding: 0 2px;
        color: var(--co-text-secondary);
      ">\u2212</button>
      <input id="zoom-slider" type="range" min="50" max="200"
        value="${Math.round(currentZoom * 100)}"
        title="Zoom"
        style="width: 74px; cursor: pointer; accent-color: var(--co-accent-strong);" />
      <button id="zoom-plus-btn" style="
        background: none;
        border: none;
        cursor: pointer;
        font-size: 15px;
        padding: 0 2px;
        color: var(--co-text-secondary);
      ">+</button>
      <span id="zoom-label" style="color: var(--co-text-muted); font-size: 12px; min-width: 32px; text-align: center;">${Math.round(currentZoom * 100)}%</span>
    </div>
    <div id="debug-toggle-btn" class="tb-pill" style="
      height: 36px;
      min-width: 36px;
      justify-content: center;
      background: ${debugMode ? '#3a2a1a' : 'var(--co-bg-raised)'};
      border: 1px solid ${debugMode ? '#ff8800' : 'var(--co-border)'};
      border-radius: 9px;
      cursor: pointer;
      color: ${debugMode ? '#ff8800' : 'var(--co-text-secondary)'};
      font-size: 16px;
      user-select: none;
      ${debugMode ? 'box-shadow: 0 0 8px #ff880044;' : ''}
    " title="Toggle debug mode">🐛</div>
    <div id="settings-btn" class="tb-pill" style="
      height: 36px;
      min-width: 36px;
      justify-content: center;
      background: var(--co-bg-raised);
      border: 1px solid var(--co-border);
      border-radius: 9px;
      cursor: pointer;
      color: var(--co-text-secondary);
      font-size: 16px;
      user-select: none;
    " title="Settings">⚙</div>
    <div id="orchestrator-btn" class="tb-pill" style="
      height: 36px;
      min-width: 36px;
      justify-content: center;
      background: var(--co-bg-raised);
      border: 1px solid var(--co-border);
      border-radius: 9px;
      cursor: pointer;
      color: var(--co-text-secondary);
      font-size: 16px;
      user-select: none;
    " title="Office Orchestrator">🎩</div>
  `;

  const html = `
    <div class="tabs-region">${tabsHtml}</div>
    <div class="tb-divider"></div>
    <div class="ctrls-region">${ctrlsHtml}</div>
  `;

  tabsBar.innerHTML = html;

  // Keep the active office tab visible when the tab strip overflows.
  const activeTab = tabsBar.querySelector('.office-tab.active') as HTMLElement | null;
  if (typeof activeTab?.scrollIntoView === 'function') {
    activeTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  tabsBar.querySelectorAll('.office-tab').forEach(tab => {
    tab.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      if (target.classList.contains('edit-office-btn')) return;

      const officeId = (e.currentTarget as HTMLElement).dataset.officeId;
      if (officeId && officeId !== officeManager.currentOfficeId) {
        switchToOffice(officeId);
      }
    });
    tab.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const mouseEvent = e as MouseEvent;
      const officeId = (e.currentTarget as HTMLElement).dataset.officeId;
      if (officeId) showOfficeTabContextMenu(officeId, mouseEvent.clientX, mouseEvent.clientY);
    });
  });

  tabsBar.querySelectorAll('.edit-office-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = e.target as HTMLElement;
      const officeId = target.dataset.officeId;
      if (officeId) showOfficeSettingsPopover(officeId, target);
    });
  });

  document.getElementById('new-office-btn')?.addEventListener('click', showNewOfficeDialog);
  document.getElementById('teams-connection-toggle-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    void toggleTeamsConnection();
  });
  document.getElementById('app-mode-toggle-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleAppMode();
  });

  document.getElementById('debug-toggle-btn')?.addEventListener('click', () => {
    debugMode = !debugMode;
    phaserGameRef?.events.emit('debug:toggle', debugMode);
    renderOfficeTabs();
    // Return focus to the game so player movement isn't interrupted
    if (!isMobileModeActive()) {
      phaserGameRef?.events.emit('game:panel:clicked');
    }
    console.log(`[Debug] Debug mode ${debugMode ? 'ON' : 'OFF'}`);
  });

  // Zoom bar controls
  const zoomSlider = document.getElementById('zoom-slider') as HTMLInputElement | null;
  const zoomLabel = document.getElementById('zoom-label');
  const setZoom = (val: number) => {
    currentZoom = Math.round(Math.max(0.5, Math.min(2.0, val)) * 10) / 10;
    if (zoomSlider) zoomSlider.value = String(Math.round(currentZoom * 100));
    if (zoomLabel) zoomLabel.textContent = `${Math.round(currentZoom * 100)}%`;
    try { localStorage.setItem('agencyOffice:zoomLevel', currentZoom.toFixed(2)); } catch { /* ignore */ }
    phaserGameRef?.events.emit('zoom:change', currentZoom);
  };

  zoomSlider?.addEventListener('input', (e) => {
    setZoom(parseInt((e.target as HTMLInputElement).value, 10) / 100);
  });
  document.getElementById('zoom-minus-btn')?.addEventListener('click', () => { setZoom(currentZoom - 0.1); });
  document.getElementById('zoom-plus-btn')?.addEventListener('click', () => { setZoom(currentZoom + 0.1); });

  document.getElementById('theme-toggle-btn')?.addEventListener('click', () => {
    toggleTheme();
    renderOfficeTabs();
    // Return focus to the game so player movement isn't interrupted
    if (!isMobileModeActive()) {
      phaserGameRef?.events.emit('game:panel:clicked');
    }
  });

  document.getElementById('settings-btn')?.addEventListener('click', () => {
    settingsPanel.toggle();
  });

  document.getElementById('orchestrator-btn')?.addEventListener('click', () => {
    toggleOrchestratorPanel();
  });

  document.getElementById('sprite-customizer-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const btn = document.getElementById('sprite-customizer-btn')!;
    spriteCustomizerPanel.toggle(btn);
    // Provide initial preview if panel just opened
    if (spriteCustomizerPanel.isOpen() && phaserGameRef) {
      const base64 = phaserGameRef.textures.getBase64('player');
      spriteCustomizerPanel.updatePreview(base64);
    }
  });

  applyMobileTopBarVisibility();
}

// Lightweight refresh of just the per-office online/working indicators. Avoids a
// full renderOfficeTabs() rebuild so it won't interrupt an in-progress zoom-slider
// drag or hover state when agent statuses change frequently.
function updateOfficeTabIndicators(): void {
  const currentId = officeManager.currentOfficeId;
  tabsBar.querySelectorAll<HTMLElement>('.office-tab').forEach(tab => {
    const officeId = tab.dataset.officeId;
    if (!officeId) return;
    const isActive = officeId === currentId;
    const iv = officeIndicatorStyles(getOfficeIndicator(officeId), isActive);
    tab.style.borderColor = iv.border;
    tab.style.boxShadow = iv.tabGlow ? iv.tabGlow.replace('box-shadow:', '').replace(';', '').trim() : '';
    const dot = tab.querySelector<HTMLElement>('.status-dot');
    if (dot) {
      dot.style.background = iv.dotColor;
      dot.style.boxShadow = iv.dotGlow ? iv.dotGlow.replace('box-shadow:', '').replace(';', '').trim() : '';
      dot.classList.toggle('working', iv.working);
    }
  });
}

function switchToOffice(officeId: string) {
  // Block switching while scene animations are in progress
  if (phaserGameRef?.registry.get('animating')) {
    console.log('[Office] Blocked: animation in progress');
    return;
  }

  voiceController.cancel();
  selectedAgentId = null;
  void seriousTerminalController?.closeView({ detach: true });

  officeManager.switchOffice(officeId);
  recordOfficeAccess(officeId);
  cachedSessionMeta = getSessionMetaCacheForOffice(officeId);

  // Swap global agent roster before rendering dashboard
  syncActiveRosterForCurrentOffice();

  phaserGameRef?.events.emit('office:switch', officeId, officeManager.currentOffice?.config.workingDirectory);

  renderOfficeTabs();
  updateTerminalContent();
  updateStatusBar();

  // Re-link active viewers and re-sync statuses for the new office.
  // This recovers event flow if the previous office switch detached viewers.
  void reconnectAgentStatuses();
  fetchSessionMeta();
  // Teams channel configuration can be per-office (config.teamsChannelUrl
  // override) — recompute the cached "configured" flag (and the top-bar
  // pill's visibility) for the office we just switched into.
  void refreshTeamsDashboardState();

  // Spec 009 (US2): trigger auto-startup for the newly-selected office.
  // Non-blocking — fire-and-forget so the office switch stays snappy.
  // Coordinator's per-office WarmedOfficeRegistry guarantees no-double-spawn
  // if this office was already warmed earlier this session (FR-008).
  void autoStartCoordinator.tryWarmCurrentOffice();

  console.log(`[Office] Switched to office: ${officeManager.currentOffice?.config.name}`);
}

function showNewOfficeDialog() {
  // DOM-based dialog — prompt() is blocked in Electron
  phaserGameRef?.events.emit('settings:open');

  const overlay = document.createElement('div');
  overlay.style.cssText = `
    position: fixed; top: 0; left: 0; width: 100%; height: 100%;
    background: var(--co-bg-overlay-scrim); z-index: ${ZIndex.MODAL_DIALOG};
    display: flex; align-items: center; justify-content: center;
  `;

  const dialog = document.createElement('div');
  dialog.style.cssText = `
    background: var(--co-bg-panel); border: 1px solid var(--co-border); border-radius: 14px;
    padding: 24px 32px; min-width: 360px;
    font-family: 'Cascadia Code', Consolas, monospace; color: var(--co-text);
    box-shadow: 0 18px 50px rgba(0,0,0,0.55);
  `;
  dialog.innerHTML = `
    <h3 style="margin: 0 0 16px; color: var(--co-accent);">+ New Office</h3>
    <label style="display: block; margin-bottom: 4px; color: var(--co-text-secondary); font-size: 12px;">Office Name</label>
    <input id="nod-name" type="text" value="New Office" style="
      width: 100%; padding: 8px; margin-bottom: 12px; background: var(--co-bg-inset); border: 1px solid var(--co-border);
      border-radius: 8px; color: var(--co-text-strong); font-family: inherit; box-sizing: border-box;
    " />
    <label style="display: block; margin-bottom: 4px; color: var(--co-text-secondary); font-size: 12px;">Working Directory</label>
    <input id="nod-path" type="text" value="." style="
      width: 100%; padding: 8px; margin-bottom: 12px; background: var(--co-bg-inset); border: 1px solid var(--co-border);
      border-radius: 8px; color: var(--co-text-strong); font-family: inherit; box-sizing: border-box;
    " />
    <label style="display: block; margin-bottom: 4px; color: var(--co-text-secondary); font-size: 12px;">Layout</label>
    <div style="display: flex; gap: 8px; margin-bottom: 20px;">
      <button id="nod-layout-default" class="ui-btn ui-btn--primary" style="flex: 1; padding: 11px;">🏢 Default</button>
      <button id="nod-layout-fleet" class="ui-btn ui-btn--ghost" style="flex: 1; padding: 11px;">🚀 Fleet V-Team</button>
    </div>
    <div style="display: flex; gap: 8px; justify-content: flex-end;">
      <button id="nod-cancel" class="ui-btn ui-btn--ghost" style="padding: 8px 20px;">Cancel</button>
      <button id="nod-create" class="ui-btn ui-btn--primary" style="padding: 8px 20px;">Create</button>
    </div>
  `;
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);

  let selectedLayout: 'default' | 'fleet-vteam' = 'default';
  const defaultBtn = document.getElementById('nod-layout-default')!;
  const fleetBtn = document.getElementById('nod-layout-fleet')!;
  const nameInput = document.getElementById('nod-name') as HTMLInputElement;

  const selectLayout = (layout: 'default' | 'fleet-vteam') => {
    selectedLayout = layout;
    const active = layout === 'default' ? defaultBtn : fleetBtn;
    const inactive = layout === 'default' ? fleetBtn : defaultBtn;
    active.className = 'ui-btn ui-btn--primary';
    inactive.className = 'ui-btn ui-btn--ghost';
    active.style.flex = '1';
    active.style.padding = '11px';
    inactive.style.flex = '1';
    inactive.style.padding = '11px';
    if (layout === 'fleet-vteam' && nameInput.value === 'New Office') {
      nameInput.value = 'Fleet V-Team #1';
    } else if (layout === 'default' && nameInput.value === 'Fleet V-Team #1') {
      nameInput.value = 'New Office';
    }
  };

  defaultBtn.addEventListener('click', () => selectLayout('default'));
  fleetBtn.addEventListener('click', () => selectLayout('fleet-vteam'));

  const close = () => {
    overlay.remove();
    phaserGameRef?.events.emit('settings:close');
  };
  document.getElementById('nod-cancel')!.addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  document.getElementById('nod-create')!.addEventListener('click', () => {
    const name = nameInput.value.trim() || 'New Office';
    const dir = (document.getElementById('nod-path') as HTMLInputElement).value.trim() || '.';
    const newOffice = officeManager.createOffice(name, dir, selectedLayout);
    close();
    renderOfficeTabs();
    updateTerminalContent();
    switchToOffice(newOffice.config.id);
    console.log(`[Office] Created new office: ${name} at ${dir} (layout: ${selectedLayout})`);
  });

  nameInput.focus();
  nameInput.select();
}

// ── Per-Office Settings Popover ────────────────────────────────
let activeOfficePopover: HTMLDivElement | null = null;

function closeOfficePopover(handoffToModal = false) {
  if (activeOfficePopover) {
    activeOfficePopover.remove();
    activeOfficePopover = null;
    phaserGameRef?.events.emit('settings:close');
    // Ensure game canvas regains DOM focus unless handing off to another modal
    if (!handoffToModal) {
      phaserGameRef?.events.emit('game:panel:clicked');
    }
  }
}

function showOfficeSettingsPopover(officeId: string, anchorEl: HTMLElement) {
  // Close any existing popover (with proper cleanup)
  closeOfficePopover();

  const office = officeManager.getOffice(officeId);
  if (!office) return;

  phaserGameRef?.events.emit('settings:open');

  const canDelete = office.config.id !== 'office-0';
  const popover = document.createElement('div');
  popover.className = 'office-settings-popover';
  popover.style.cssText = `
    position: absolute;
    background: var(--co-bg-panel);
    border: 1px solid var(--co-border);
    border-radius: 12px;
    padding: 16px 20px;
    min-width: 280px;
    font-family: 'Cascadia Code', Consolas, monospace;
    color: var(--co-text);
    z-index: ${ZIndex.TOP_MODAL};
    box-shadow: 0 12px 32px rgba(0,0,0,0.55);
  `;

  const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // Listener office (spec 023): count configured agents for compact summary in popover.
  const existingTeamsAgents = office.config.teamsAgents ?? {};
  const agentCatalog = buildAgentCatalog([office.config]);
  const seatedIds = agentCatalog
    .filter((agent) => agent.source === 'idle-seated')
    .map((agent) => agent.agentId);
  const listenerAgentIds = Array.from(new Set([...seatedIds, ...Object.keys(existingTeamsAgents)]));
  const configuredListenerCount = listenerAgentIds.filter((aid) => !!existingTeamsAgents[aid]?.threadUrl?.trim()).length;

  popover.innerHTML = `
    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px;">
      <span style="font-size: 13px; font-weight: bold; color: var(--co-accent);">⚙ Office Settings</span>
      <button class="osp-close" style="background: none; border: none; color: var(--co-text-muted); font-size: 16px; cursor: pointer; padding: 2px 6px;">✕</button>
    </div>
    <label style="display: block; margin-bottom: 3px; color: var(--co-text-secondary); font-size: 11px;">Name</label>
    <input class="osp-name" type="text" value="${escapeHtml(office.config.name)}" style="
      width: 100%; padding: 6px 8px; margin-bottom: 10px; background: var(--co-bg-inset); border: 1px solid var(--co-border);
      border-radius: 6px; color: var(--co-text-strong); font-family: inherit; font-size: 12px; box-sizing: border-box;
    " />
    <label style="display: block; margin-bottom: 3px; color: var(--co-text-secondary); font-size: 11px;">Working Directory</label>
    <input class="osp-path" type="text" value="${escapeHtml(office.config.workingDirectory)}" style="
      width: 100%; padding: 6px 8px; margin-bottom: 14px; background: var(--co-bg-inset); border: 1px solid var(--co-border);
      border-radius: 6px; color: var(--co-text-secondary); font-family: inherit; font-size: 11px; box-sizing: border-box;
    " />
    <label style="display: block; margin-bottom: 3px; color: var(--co-text-secondary); font-size: 11px;">Teams Channel Override <span style="color:var(--co-text-muted);">(optional)</span></label>
    <input class="osp-teams" type="text" value="${escapeHtml(office.config.teamsChannelUrl ?? '')}" placeholder="Leave empty to use the default channel" style="
      width: 100%; padding: 6px 8px; margin-bottom: 14px; background: var(--co-bg-inset); border: 1px solid var(--co-border);
      border-radius: 6px; color: var(--co-text-secondary); font-family: inherit; font-size: 11px; box-sizing: border-box;
    " />
    <label style="display: block; margin-bottom: 3px; color: var(--co-text-secondary); font-size: 11px;">Teams Mention Override <span style="color:var(--co-text-muted);">(optional)</span></label>
    <div style="display: flex; gap: 6px; margin-bottom: 14px;">
      <select class="osp-teams-mention-type" style="
        padding: 6px 8px; background: var(--co-bg-inset); border: 1px solid var(--co-border); border-radius: 6px;
        color: var(--co-text-secondary); font-family: inherit; font-size: 11px; box-sizing: border-box;
      ">
        <option value="none"${(office.config.teamsMentionType ?? 'none') === 'none' ? ' selected' : ''}>Default</option>
        <option value="tag"${office.config.teamsMentionType === 'tag' ? ' selected' : ''}>Tag</option>
        <option value="user"${office.config.teamsMentionType === 'user' ? ' selected' : ''}>User</option>
      </select>
      <input class="osp-teams-mention-value" type="text" value="${escapeHtml(office.config.teamsMentionValue ?? '')}" placeholder="Tag name / user (empty = use default)" style="
        flex: 1; padding: 6px 8px; background: var(--co-bg-inset); border: 1px solid var(--co-border); border-radius: 6px;
        color: var(--co-text-secondary); font-family: inherit; font-size: 11px; box-sizing: border-box;
      " />
    </div>
    <label style="display: flex; align-items: center; gap: 6px; margin-bottom: 8px; color: var(--co-text-secondary); font-size: 11px; cursor: pointer;">
      <input class="osp-teams-listener" type="checkbox"${office.config.teamsListener ? ' checked' : ''} />
      Teams listener office <span style="color:var(--co-text-muted);">(existing threads + keyword routing)</span>
    </label>
    <div class="osp-listener-actions" style="display: ${office.config.teamsListener ? 'flex' : 'none'}; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 14px; padding: 8px 10px; background: var(--co-bg-raised); border: 1px solid var(--co-border); border-radius: 6px;">
      <span style="font-size: 11px; color: var(--co-text-muted);">${configuredListenerCount} of ${listenerAgentIds.length} agent${listenerAgentIds.length === 1 ? '' : 's'} configured</span>
      <button type="button" class="osp-open-listeners ui-btn ui-btn--teams">Configure Listeners…</button>
    </div>
    <div style="display: flex; gap: 8px; justify-content: flex-end;">
      ${canDelete ? `<button class="osp-delete ui-btn ui-btn--danger" style="margin-right: auto;">Delete</button>` : ''}
      <button class="osp-save ui-btn ui-btn--primary">💾 Save</button>
    </div>
  `;

  document.body.appendChild(popover);
  activeOfficePopover = popover;

  // Position below the anchor element
  const rect = anchorEl.getBoundingClientRect();
  popover.style.top = `${rect.bottom + 4}px`;
  popover.style.left = `${Math.max(4, rect.left - 80)}px`;

  // Bind events
  const nameInput = popover.querySelector('.osp-name') as HTMLInputElement;
  const pathInput = popover.querySelector('.osp-path') as HTMLInputElement;
  const teamsInput = popover.querySelector('.osp-teams') as HTMLInputElement;
  const teamsMentionTypeInput = popover.querySelector('.osp-teams-mention-type') as HTMLSelectElement;
  const teamsMentionValueInput = popover.querySelector('.osp-teams-mention-value') as HTMLInputElement;

  const listenerCheckbox = popover.querySelector('.osp-teams-listener') as HTMLInputElement | null;
  const listenerActions = popover.querySelector('.osp-listener-actions') as HTMLElement | null;
  listenerCheckbox?.addEventListener('change', () => {
    if (listenerActions) listenerActions.style.display = listenerCheckbox.checked ? 'flex' : 'none';
  });
  popover.querySelector('.osp-open-listeners')?.addEventListener('click', () => {
    const latest = officeManager.getOffice(officeId)?.config;
    closeOfficePopover(true);
    if (latest) officeListenerOverlay.open(latest);
  });

  popover.querySelector('.osp-close')?.addEventListener('click', () => closeOfficePopover());

  popover.querySelector('.osp-save')?.addEventListener('click', () => {
    const newName = nameInput.value.trim();
    const newPath = pathInput.value.trim();
    if (newName) officeManager.updateOffice(officeId, { name: newName });
    if (newPath) officeManager.updateOffice(officeId, { workingDirectory: newPath });
    // Per-office Teams channel override (empty string clears it).
    officeManager.updateOffice(officeId, { teamsChannelUrl: teamsInput.value.trim() });
    // Per-office Teams relay @mention override (empty value falls back to the global mention).
    officeManager.updateOffice(officeId, {
      teamsMentionType: teamsMentionTypeInput.value as 'user' | 'tag' | 'none',
      teamsMentionValue: teamsMentionValueInput.value.trim(),
    });
    // Listener office (spec 023): persist the listener flag (per-agent rows are edited in OfficeListenerOverlay).
    const listenerChecked = listenerCheckbox?.checked ?? false;
    officeManager.updateOffice(officeId, { teamsListener: listenerChecked });
    renderOfficeTabs();
    updateTerminalContent();
    closeOfficePopover();
  });

  popover.querySelector('.osp-delete')?.addEventListener('click', () => {
    if (!canDelete) return;
    if (confirm(`Delete office "${office.config.name}"? This cannot be undone.`)) {
      if (officeManager.deleteOffice(officeId)) removeSessionMetaCacheForOffice(officeId);
      closeOfficePopover();
      switchToOffice('office-0');
    }
  });

  // Close on click outside
  const outsideClickHandler = (e: MouseEvent) => {
    if (activeOfficePopover && !activeOfficePopover.contains(e.target as Node)) {
      document.removeEventListener('click', outsideClickHandler, true);
      closeOfficePopover();
    }
  };
  // Delay to avoid the triggering click from closing immediately
  setTimeout(() => document.addEventListener('click', outsideClickHandler, true), 0);

  // Close on Escape
  const escHandler = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      document.removeEventListener('keydown', escHandler);
      closeOfficePopover();
    }
  };
  document.addEventListener('keydown', escHandler);

  nameInput.focus();
  nameInput.select();
}

renderOfficeTabs();

// Overview header
const overviewHeader = document.createElement('div');
overviewHeader.style.cssText = `
  padding: 14px 20px;
  background: var(--co-bg-header);
  border-bottom: 2px solid var(--co-border-header);
  font-family: 'Cascadia Code', Consolas, monospace;
  flex-shrink: 0;
  display: flex;
  justify-content: space-between;
  align-items: center;
`;
overviewHeader.innerHTML = `
  <div>
    <div id="terminal-title" style="font-size: 18px; font-weight: bold; color: var(--co-heading); margin-bottom: 4px;">🏢 Office Overview</div>
    <div id="terminal-subtitle" style="font-size: 12px; color: var(--co-text-faint);"></div>
  </div>
  <div style="display: flex; align-items: center; gap: 8px;">
    <button id="agent-sort-btn" class="ui-btn ${agentSortMode === 'recent' ? 'ui-btn--primary' : 'ui-btn--ghost'}"
      title="Sort agents in this office">⇅ ${agentSortMode === 'recent' ? 'Recent' : 'Default'}</button>
    <button id="close-office-btn" class="ui-btn ui-btn--danger" style="display: none;">✕ Close Office</button>
  </div>
`;
overviewHost.appendChild(overviewHeader);

// Sort button handler — reorders agent cards in the current office
document.getElementById('agent-sort-btn')!.addEventListener('click', () => {
  agentSortMode = agentSortMode === 'default' ? 'recent' : 'default';
  try { localStorage.setItem(AGENT_SORT_STORAGE_KEY, agentSortMode); } catch { /* ignore */ }
  updateTerminalContent();
  // Re-render the sort button to reflect new state
  const sortBtn = document.getElementById('agent-sort-btn');
  if (sortBtn) {
    sortBtn.textContent = `⇅ ${agentSortMode === 'recent' ? 'Recent' : 'Default'}`;
    sortBtn.className = `ui-btn ${agentSortMode === 'recent' ? 'ui-btn--primary' : 'ui-btn--ghost'}`;
  }
});

// Close Office button handler
document.getElementById('close-office-btn')!.addEventListener('click', () => {
  const currentId = officeManager.currentOfficeId;
  const office = officeManager.currentOffice;
  if (!currentId || !office) return;
  if (confirm(`Close office "${office.config.name}"? This cannot be undone.`)) {
    if (officeManager.deleteOffice(currentId)) removeSessionMetaCacheForOffice(currentId);
    switchToOffice('office-0');
  }
});

// Overview content area
const overviewContent = document.createElement('div');
overviewContent.id = 'terminal-content';
overviewContent.style.cssText = `
  flex: 1;
  padding: 16px;
  overflow-y: auto;
  font-family: 'Cascadia Code', Consolas, monospace;
  font-size: 13px;
  color: var(--co-text);
  position: relative;
`;
overviewHost.appendChild(overviewContent);

// Status bar
const statusBar = document.createElement('div');
statusBar.id = 'status-bar';
statusBar.style.cssText = `
  position: fixed;
  bottom: 0;
  left: 0;
  right: 0;
  height: 58px;
  background: var(--co-bg-statusbar);
  backdrop-filter: blur(6px);
  border-top: 1px solid var(--co-border);
  display: flex;
  align-items: center;
  padding: 0 22px;
  font-family: 'Cascadia Code', Consolas, monospace;
  font-size: 13px;
  color: var(--co-text-secondary);
  z-index: ${ZIndex.STATUS_BAR};
`;
document.body.appendChild(statusBar);

// ── Background Music State ───────────────────────────────────────
let bgmMuted = localStorage.getItem('copilot-office-bgm-muted') !== 'false';

function updateSpeakerIcon(_vol: number, _muted: boolean): void {
  // BGM controls moved to SettingsPanel — no top-bar DOM elements to update
}

// Sync state when music starts (in case OfficeScene restores saved state)
function onBgmStarted(state: { volume: number; muted: boolean }): void {
  bgmMuted = state.muted;
}

// ── Notifications ────────────────────────────────────────────────
const toastManager = new ToastNotificationManager(document.body);

function formatElapsed(startTime: number | null): string {
  if (!startTime) return '';
  // FR-012: live elapsed is always mm:ss (e.g. 0:07, 1:05, 12:05) so the timer
  // width is stable and the card never reflows as the value ticks.
  // formatElapsedMmSs does the (now - startTime) subtraction itself — pass the
  // raw start timestamp, not a pre-computed delta.
  return formatElapsedMmSs(startTime);
}

function formatRelativeTime(timestamp: number): string {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

// Helper to find agent config by id
function getAgentConfig(agentId: string) {
  return getCurrentAgents().find(a => a.id === agentId) || AGENTS.find(a => a.id === agentId);
}

let seriousTerminalController: SeriousTerminalController | null = null;

function resolveAgentLaunchConfig(
  officeId: string,
  agentId: string,
): { workingDir: string; hostWorkingDir: string; launchMode: 'copilot' | 'shell' } | null {
  const office = officeManager.getOffice(officeId)?.config;
  const session = resolveOfficeAgentWorkingDir(office, agentId);
  if (!office || !session) return null;
  return { ...session, hostWorkingDir: office.workingDirectory };
}

function getSeriousLaunchConfig(agentId: string): {
  name: string;
  description: string;
  color?: number;
  workingDir?: string;
  hostWorkingDir?: string;
  launchMode?: 'copilot' | 'shell';
} | null {
  const officeId = officeManager.currentOfficeId;
  if (!officeId) return null;
  const launch = resolveAgentLaunchConfig(officeId, agentId);
  if (!launch) return null;
  if (agentId === PC_TERMINAL_ID) {
    return {
      name: 'PC TERMINAL',
      description: 'Local Shell',
      color: 0x6f8ed8,
      ...launch,
    };
  }
  const agent = getAgentConfig(agentId);
  if (!agent) return null;
  return {
    name: agent.name,
    description: agent.description,
    color: agent.color,
    ...launch,
  };
}

function refreshRightPanelMode(): void {
  const seriousDesktop = appMode === 'serious' && currentResponsiveLayout === 'default';
  const desiredOverviewParent = seriousDesktop ? officePanel : terminalPanel;
  if (overviewHost.parentElement !== desiredOverviewParent) {
    desiredOverviewParent.appendChild(overviewHost);
  }

  if (appMode === 'serious') {
    const seriousVisible = !!seriousTerminalController?.isVisible();
    if (seriousDesktop) {
      overviewHost.style.display = 'flex';
      terminalHost.style.display = 'flex';
      seriousPlaceholder.style.display = seriousVisible ? 'none' : 'flex';
      return;
    }

    if (seriousVisible) {
      overviewHost.style.display = 'none';
      terminalHost.style.display = 'flex';
      seriousPlaceholder.style.display = 'none';
      return;
    }

    overviewHost.style.display = 'flex';
    terminalHost.style.display = 'none';
    seriousPlaceholder.style.display = 'none';
    return;
  }

  overviewHost.style.display = 'flex';
  terminalHost.style.display = 'none';
  seriousPlaceholder.style.display = 'none';
}

/**
 * FR-010: single Done-clear entry point. Acknowledging completion only flips the
 * `completionPendingAck` flag off — it NEVER detaches or kills the session
 * (Constitution Principle III). Wired to every focus path: terminal open
 * (serious + game via `openAgentTerminal`), dashboard card select (through
 * `emitOpenTerminal`), notification click, and the in-world E interact (which
 * routes through `TerminalOverlay.show` → `acknowledgeCompletedWork`).
 */
function clearCompletionAck(agentId: string): void {
  const officeId = officeManager.currentOfficeId;
  if (!officeId) return;
  if (officeManager.acknowledgeAgentCompletion(officeId, agentId)) {
    phaserGameRef?.events.emit('agent:status:changed', agentId);
    updateStatusBar();
    updateTerminalContent();
  }
}

async function openAgentTerminal(agentId: string): Promise<void> {
  // Spec 008-smoke T10: unify "currently selected agent" across modes. Without
  // this, game-mode opens never touch selectedAgentId, so a game -> serious
  // flip loses the agent context and the serious panel never auto-attaches
  // (user-reported "locked to one agent" after flipping modes).
  selectedAgentId = agentId;

  // FR-010: focusing an agent's terminal clears its Done completion badge. This
  // covers serious-mode opens, dashboard card selects (via emitOpenTerminal),
  // and notification clicks. The in-world E interact clears via TerminalOverlay.
  clearCompletionAck(agentId);

  if (appMode === 'game') {
    phaserGameRef?.events.emit('open:agent:terminal', agentId);
    return;
  }

  const launchConfig = getSeriousLaunchConfig(agentId);
  if (!launchConfig || !window.copilotBridge) return;

  const officeId = officeManager.currentOfficeId || 'office-0';
  const officeStatus = officeManager.getAgentStatus(officeId, agentId);
  if (officeStatus?.state === 'slacking') {
    officeManager.setAgentStarting(officeId, agentId);
    phaserGameRef?.events.emit('agent:status:changed', agentId);
    updateStatusBar();
    updateTerminalContent();
  }

  await seriousTerminalController?.openAgentTerminal({
    officeId,
    agentId,
    ...launchConfig,
  });
  refreshRightPanelMode();
}

seriousTerminalController = new SeriousTerminalController(terminalHost, {
  onClose: () => {
    selectedAgentId = null;
    refreshRightPanelMode();
    updateStatusBar();
    updateTerminalContent();
  },
  onOverlayOpen: () => { phaserGameRef?.events.emit('settings:open'); },
  onOverlayClose: () => { phaserGameRef?.events.emit('settings:close'); },
});

const officeShortcuts = new OfficeShortcutListener({
  getFocus: () => {
    if (settingsPanel.isOpen() || teamsSettingsOverlay.isOpen() || spriteCustomizerPanel.isOpen()) return null;
    if (appMode === 'serious') {
      return document.activeElement?.closest('.xterm, .copilot-conversation') ? 'terminal' : 'game';
    }
    const scene = phaserGameRef?.scene.getScene('OfficeScene');
    return scene instanceof OfficeScene ? scene.getOfficeShortcutFocus() : null;
  },
  getAgentIds: () => {
    const roster = new Set(getCurrentAgents().map(agent => agent.id));
    return Array.from(overviewContent.querySelectorAll<HTMLElement>('.agent-card[data-agent]'))
      .map(card => card.dataset.agent!)
      .filter(id => id !== PC_TERMINAL_ID && roster.has(id));
  },
  canSelectAgent: (agentId) =>
    !getLayout(getCurrentLayout()).behaviors.restrictsInteractionToArchitect || agentId === ARCHITECT_AGENT_ID,
  selectAgent: (agentId) => {
    selectedAgentId = agentId;
    clearCompletionAck(agentId);
    const officeId = officeManager.currentOfficeId;
    if (officeId) officeManager.clearUnread(officeId, agentId);
    updateTerminalContent();
    updateStatusBar();
  },
  openTerminal: (agentId) => {
    void openAgentTerminal(agentId).catch(error => {
      console.error('[OfficeShortcuts] Failed to open terminal:', error);
      showClipboardToast('Failed to open terminal', 'error');
    });
  },
  hasPcTerminal: () => getLayout(getCurrentLayout()).behaviors.hasPlayerPcTerminal,
});
window.addEventListener('beforeunload', () => officeShortcuts.destroy(), { once: true });

// Spec 009 e2e diag: count how many times the auto-start headless warm
// helper invoked terminalStart. Used by tests/e2e/auto-startup.e2e.ts
// scenarios A3 (second-visit no respawn) and A7 (double-click coalescing).
let autoStartTerminalStartCount = 0;

// ── Spec 009: auto-startup of known agents ──────────────────────
// Headless PTY warm helper — spawns/reattaches the agent's PTY via the
// existing terminalStart bridge WITHOUT mutating selectedAgentId, emitting
// open:agent:terminal (which would pop the overlay in game mode), or
// routing through seriousTerminalController.openAgentTerminal. The
// status-badge transitions still flow through the existing per-agent
// status event channel which the dashboard subscribes to regardless of
// overlay state. (research.md §R5)
/** Warm (spawn/reattach) an agent's terminal session. Returns true only if a
 *  session was actually requested and the server reported success — callers
 *  that gate one-shot/retry logic (warmAllTeamsBoundAgents) rely on this so a
 *  no-op early-return or a soft `success:false` isn't mistaken for a real warm. */
async function warmAgentSession(
  officeId: string,
  agentId: string,
): Promise<boolean> {
  if (!window.copilotBridge) return false;
  const launchConfig = resolveAgentLaunchConfig(officeId, agentId);
  if (!launchConfig) return false;
  console.log(
    `[workingDir] warmAgentSession office=${officeId} agent=${agentId} ` +
    `session="${launchConfig.workingDir}" host="${launchConfig.hostWorkingDir}" source=office-config`,
  );
  // Surface the "starting" transition on the badge (FR-004). Same call the
  // manual openAgentTerminal path makes; safe to repeat — the office status
  // map tolerates idempotent transitions.
  const officeStatus = officeManager.getAgentStatus(officeId, agentId);
  if (officeStatus?.state === 'slacking') {
    officeManager.setAgentStarting(officeId, agentId);
    phaserGameRef?.events.emit('agent:status:changed', agentId);
    updateStatusBar();
    updateTerminalContent();
  }
  autoStartTerminalStartCount += 1;
  const res = await window.copilotBridge.terminalStart(
    officeId,
    agentId,
    launchConfig.workingDir,
    undefined,
    undefined,
    undefined,
    launchConfig.launchMode,
    launchConfig.hostWorkingDir,
  );
  return res?.success !== false;
}

async function bringAgentFullyOnline(officeId: string, agentId: string): Promise<boolean> {
  const result = await window.copilotBridge.activateAgent(officeId, agentId);
  return result.outcome === 'started' || result.outcome === 'already-active';
}

/** Cold-warm one-shot state — see warmAllTeamsBoundAgents. */
let teamsColdWarmDone = false;
let teamsColdWarmInFlight = false;
let teamsColdWarmAttempts = 0;
const TEAMS_COLD_WARM_MAX_ATTEMPTS = 5;
const TEAMS_COLD_WARM_RETRY_MS = 1500;

/** Re-arm a bounded cold-warm retry (used when the Teams service isn't ready
 *  yet, so an empty/failed status fetch doesn't permanently skip cold warm). */
function scheduleTeamsColdWarmRetry(): void {
  if (teamsColdWarmDone) return;
  if (teamsColdWarmAttempts >= TEAMS_COLD_WARM_MAX_ATTEMPTS) return;
  setTimeout(() => { void warmAllTeamsBoundAgents(); }, TEAMS_COLD_WARM_RETRY_MS);
}

/**
 * Cold-launch: warm the terminal session for EVERY persisted Teams-bound agent,
 * regardless of which office is currently in view. The per-office reconnect
 * (reconnectAgentStatuses) only warms bindings in the current office, so bound
 * agents in other offices would otherwise stay offline until the user manually
 * switched to their tab — defeating the office-agnostic Teams "online agents"
 * list. Warming spawns (or reattaches to) each binding's PTY so the main-process
 * TeamsService.reconcile() can re-online it and post its thread "reconnected"
 * notice. Server-side dedup guarantees no second PTY if one is already alive.
 *
 * Runs at most once successfully per app session (teamsColdWarmDone). The flag
 * is committed ONLY after at least one binding actually warms — because the
 * renderer's cold-boot trigger (onOfficesUpdated) can race the async
 * TeamsService.start() bindings load, neither an empty result nor an all-failed
 * warm pass may lock out cold warm. Empty/failed passes leave the flag false and
 * re-arm a bounded retry so a slow or transiently-down service is still caught,
 * while a genuinely empty binding list simply exhausts the retry budget cheaply.
 * teamsColdWarmInFlight prevents overlapping passes.
 */
const coldWarmChains = new Map<string, Promise<unknown>>();

/** Serializes cold-launch warms per office (one ui-server host each); offices run in parallel. */
function warmQueuedForOffice<R>(officeId: string, fn: () => Promise<R>): Promise<R> {
  const prev = coldWarmChains.get(officeId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  coldWarmChains.set(officeId, next.catch(() => undefined));
  return next;
}

async function warmAllTeamsBoundAgents(): Promise<void> {
  if (teamsColdWarmDone || teamsColdWarmInFlight) return;
  if (!window.copilotBridge?.teamsStatus) return;
  teamsColdWarmInFlight = true;
  teamsColdWarmAttempts += 1;
  try {
    const teamsRes = await window.copilotBridge.teamsStatus();
    if (!teamsRes?.success || !Array.isArray(teamsRes.bindings)) {
      scheduleTeamsColdWarmRetry();
      return;
    }
    const bindings = teamsRes.bindings as Array<{
      officeId: string;
      agentId: string;
    }>;
    if (bindings.length === 0) {
      // Could be genuinely empty OR the service hasn't finished loading its
      // persisted bindings yet — retry (bounded) before giving up.
      scheduleTeamsColdWarmRetry();
      return;
    }
    const results = await Promise.all(
      bindings.map((b) => warmQueuedForOffice(b.officeId, async () => {
        try {
          return await warmAgentSession(b.officeId, b.agentId);
        } catch (err) {
          console.warn(
            `[Teams] cold-launch warm failed for ${b.officeId}/${b.agentId}:`,
            err,
          );
          return false;
        }
      })),
    );
    if (!results.some(Boolean)) {
      // No binding actually warmed — a soft `success:false`, a missing
      // workingDir, or a transiently-down terminal server. Do NOT burn the
      // one-shot; re-arm a bounded retry so a recovered server is caught.
      scheduleTeamsColdWarmRetry();
      return;
    }
    // At least one binding warmed — commit the one-shot so a later trigger
    // can't warm again this session.
    teamsColdWarmDone = true;
    // Poke the Teams service to reconcile now so re-onlined bindings and their
    // thread "reconnected" notices surface promptly instead of on the next tick.
    try {
      await window.copilotBridge.teamsReconcile?.();
    } catch { /* best-effort */ }
    void refreshTeamsDashboardState();
  } catch (e) {
    console.warn('[Teams] warmAllTeamsBoundAgents failed:', e);
    scheduleTeamsColdWarmRetry();
  } finally {
    teamsColdWarmInFlight = false;
  }
}

let flaggedColdWarmDone = false;
let flaggedColdWarmInFlight = false;

/** Cold-launch: warm every user-flagged agent across ALL offices, a few at a time. */
async function warmAllFlaggedAgents(): Promise<void> {
  if (flaggedColdWarmDone || flaggedColdWarmInFlight) return;
  if (!window.copilotBridge) return;
  flaggedColdWarmInFlight = true;
  try {
    const targets: Array<{ officeId: string; agentId: string }> = [];
    for (const office of officeManager.getAllOffices()) {
      for (const agentId of officeManager.getFlaggedAgentIds(office.id)) {
        targets.push({ officeId: office.id, agentId });
      }
    }
    // Leave the one-shot unarmed if offices are still loading.
    if (targets.length === 0) return;
    await Promise.all(targets.map(({ officeId, agentId }) => warmQueuedForOffice(officeId, async () => {
      try {
        await warmAgentSession(officeId, agentId);
      } catch (err) {
        console.warn(`[Flagged] cold-launch warm failed for ${officeId}/${agentId}:`, err);
      }
    })));
    flaggedColdWarmDone = true;
  } finally {
    flaggedColdWarmInFlight = false;
  }
}

function buildCanonicalAgentIdsForOffice(officeId: string): string[] {
  // For the current office the synced roster is the source of truth (it
  // reflects swapActiveAgents + customAgents + customReserveAgents). For
  // other offices we fall back to the layout's agent list + customAgents.
  // Fleet sub-agents are not part of any office's agent list (they are
  // tracked separately by FleetTracker), so this naturally satisfies
  // FR-020. PC_TERMINAL_ID is a shell — exclude it because it has no
  // persisted copilot session uuid we'd want to resume.
  const office = officeManager.currentOfficeId === officeId
    ? officeManager.currentOffice
    : null;
  if (office && officeManager.currentOfficeId === officeId) {
    return getCurrentAgents().map((a) => a.id);
  }
  // Fallback: read the office's configured roster directly.
  const layoutKey = officeManager.currentOffice?.config.layout ?? 'default';
  const layoutAgents = getLayout(layoutKey).agents.map((a) => a.id);
  const customIds = (officeManager.currentOffice?.config.customAgents ?? []).map(
    (a) => a.id,
  );
  return Array.from(new Set([...layoutAgents, ...customIds]));
}

const autoStartCoordinator = new AutoStartCoordinator({
  getCurrentOfficeId: () => officeManager.currentOfficeId,
  getCanonicalAgentIds: (oid) => buildCanonicalAgentIdsForOffice(oid),
  getSessionMeta: async (oid) => {
    // Always fetch fresh from the bridge — cachedSessionMeta in main.ts
    // is hydrated by an unawaited fetchSessionMeta() so it races our
    // cold-launch trigger.
    if (!window.copilotBridge?.getAllSessionMeta) {
      return officeManager.currentOfficeId === oid
        ? cachedSessionMeta
        : getSessionMetaCacheForOffice(oid);
    }
    try {
      const fresh = await window.copilotBridge.getAllSessionMeta(oid);
      return fresh || {};
    } catch {
      return officeManager.currentOfficeId === oid
        ? cachedSessionMeta
        : getSessionMetaCacheForOffice(oid);
    }
  },
  getCurrentSessionId: async (oid, aid) => {
    if (!window.copilotBridge?.getSessionId) return null;
    try {
      return await window.copilotBridge.getSessionId(oid, aid);
    } catch {
      return null;
    }
  },
  resetSession: async (oid, aid) => {
    if (!window.copilotBridge) return null;
    const r = await window.copilotBridge.resetSession(oid, aid);
    return r?.sessionId ?? null;
  },
  warmAgentSession: async (oid, aid) => {
    await warmAgentSession(oid, aid);
  },
  getSettings: () => getAgentAutoStartSettings(),
});

// T503/T504: expose for UI handleNewSession delegation.
setAutoStartCoordinator(autoStartCoordinator);

function getNotificationAgent(officeId: string, agentId: string) {
  const office = officeManager.getOffice(officeId);
  return office && buildAgentCatalog([office.config])
    .find(agent => agent.agentId === agentId && agent.source !== 'reserve')?.config;
}

const notificationNavigator = new NotificationNavigator({
  validate: ({ officeId, agentId }) => {
    const office = officeManager.getOffice(officeId);
    if (!office) throw new Error('The notification office no longer exists.');
    if (!getNotificationAgent(officeId, agentId)) throw new Error('The notification agent no longer exists in that office.');
    if (appMode === 'game' && getLayout(office.config.layout).behaviors.restrictsInteractionToArchitect &&
        agentId !== ARCHITECT_AGENT_ID) {
      throw new Error('This agent terminal is not available in the current game layout.');
    }
  },
  canNavigate: () => {
    if (settingsPanel.isOpen() || teamsSettingsOverlay.isOpen() || spriteCustomizerPanel.isOpen()) return false;
    if (appMode === 'serious') return true;
    if (!phaserGameRef || phaserGameRef.registry.get('animating')) return false;
    const scene = phaserGameRef.scene.getScene('OfficeScene');
    return scene instanceof OfficeScene && scene.getOfficeShortcutFocus() !== null;
  },
  currentOfficeId: () => officeManager.currentOfficeId,
  switchOffice: switchToOffice,
  openTerminal: openAgentTerminal,
  acknowledge: ({ officeId, agentId }) => {
    officeManager.clearUnread(officeId, agentId);
    updateTerminalContent();
  },
  onError: error => {
    console.error('[Notifications] Could not open notification target:', error);
    showClipboardToast(error instanceof Error ? error.message : 'Could not open notification terminal', 'error');
  },
});

const notificationService = new NotificationService(
  toastManager,
  (agentId, officeId) => {
    const agent = getNotificationAgent(officeId, agentId);
    if (!agent) return undefined;
    return { name: agent.name, color: agent.color };
  },
  target => { void notificationNavigator.activate(target); },
);

const removeNativeNotificationClick = window.copilotBridge?.onNativeNotificationClick?.(
  target => { void notificationNavigator.activate(target); },
);
window.addEventListener('beforeunload', () => removeNativeNotificationClick?.(), { once: true });

/** Send a notification (also increments unread count). */
function notifyAgent(officeId: string, agentId: string, eventType: import('./config/notifications').NotificationEventType, context?: { toolName?: string }) {
  const agent = getNotificationAgent(officeId, agentId);
  if (!agent) {
    console.warn('[Notifications] Ignoring event for missing office agent', { officeId, agentId });
    return;
  }
  officeManager.incrementUnread(officeId, agentId, agent.name);
  const selectedTarget: NotificationTarget | null = selectedAgentId && officeManager.currentOfficeId
    ? { officeId: officeManager.currentOfficeId, agentId: selectedAgentId } : null;
  notificationService.notify({ officeId, agentId }, eventType, context, selectedTarget);
}


const teamsSettingsOverlay = new TeamsSettingsOverlay({
  onOpen: () => { phaserGameRef?.events.emit('settings:open'); },
  onClose: () => { phaserGameRef?.events.emit('settings:close'); },
  onSaved: () => { void refreshTeamsDashboardState(); },
});

const officeListenerOverlay = new OfficeListenerOverlay({
  onOpen: () => { phaserGameRef?.events.emit('settings:open'); },
  onClose: () => { phaserGameRef?.events.emit('settings:close'); },
  onSaved: (officeId, edited, editedAgentIds, original) => {
    const office = officeManager.getOffice(officeId)?.config;
    if (!office) return;
    let teamsAgents: Record<string, TeamsAgentConfig>;
    try {
      teamsAgents = mergeListenerEdits(office.teamsAgents ?? {}, edited, editedAgentIds, original);
    } catch (error) {
      showClipboardToast((error as Error).message, 'error');
      return;
    }
    officeManager.updateOffice(officeId, { teamsListener: true, teamsAgents });
    renderOfficeTabs();
    updateTerminalContent();
  },
});

const settingsPanel = new SettingsPanel(
  notificationService,
  {
    onBgmVolumeChange: (vol) => {
      updateSpeakerIcon(vol, bgmMuted);
      phaserGameRef?.events.emit('bgm:volume', vol);
    },
    onBgmMuteChange: (muted) => {
      updateSpeakerIcon(parseFloat(localStorage.getItem('copilot-office-bgm-volume') ?? '0.5'), muted);
      phaserGameRef?.events.emit('bgm:mute', muted);
    },
    getBgmMuted: () => bgmMuted,
    setBgmMuted: (muted) => { bgmMuted = muted; },
    onOpen: () => {
      phaserGameRef?.events.emit('settings:open');
    },
    onClose: () => {
      phaserGameRef?.events.emit('settings:close');
    },
    onOpenTeamsSettings: () => { void teamsSettingsOverlay.open(); },
  },
);

// ── Sprite Customizer ────────────────────────────────────────────
const spriteCustomizerPanel = new SpriteCustomizerPanel({
  onColorsChanged: (colors) => {
    const scene = phaserGameRef?.scene.getScene('OfficeScene');
    if (scene) {
      regeneratePlayerSprite(scene, colors);
      const base64 = scene.textures.getBase64('player');
      spriteCustomizerPanel.updatePreview(base64);
    }
  },
  // Route focus through InputManager: reuse the settings:open / settings:close
  // bus that OfficeScene already wires to suspendGameInput / resumeGameInput.
  onOpen: () => {
    phaserGameRef?.events.emit('settings:open');
  },
  onClose: () => {
    phaserGameRef?.events.emit('settings:close');
  },
});

// ── Office Orchestrator (spec 016) ───────────────────────────────
// A dedicated conversational agent (own non-YOLO SDK session in the main
// process) that brings other office agents online via a permission-gated tool.
// The panel is the TUI; this file owns the renderer round-trips because they
// need OfficeManager (candidate compute + execute) and the scene delegate for
// reserve activation.
let orchestratorPanel: OrchestratorPanel | null = null;

window.copilotBridge?.onOrchestratorSeatRequest?.(({ requestId, officeId, agentId, deskId, deadline }) => {
  void (async () => {
    try {
      await officeManager.ensureAgentSeat(officeId, agentId, deskId, deadline);
      phaserGameRef?.events.emit('office:seat:persisted', { officeId, deskId });
      updateTerminalContent();
      await window.copilotBridge.orchestratorRespondSeat(requestId, { success: true });
    } catch (error) {
      console.warn('[Ringleader] Seat synchronization failed:', error);
      await window.copilotBridge.orchestratorRespondSeat(requestId, {
        success: false, error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
});

function getOrchestratorPanel(): OrchestratorPanel {
  if (!orchestratorPanel) {
    orchestratorPanel = new OrchestratorPanel({
      onOpen: () => { phaserGameRef?.events.emit('settings:open'); },
      onClose: () => { phaserGameRef?.events.emit('settings:close'); },
    });
  }
  return orchestratorPanel;
}

function toggleOrchestratorPanel(): void {
  const panel = getOrchestratorPanel();
  if (panel.isOpen()) panel.minimize();
  else void panel.show();
}

if (window.copilotBridge?.onOrchestratorCandidatesRequest) {
  window.copilotBridge.onOrchestratorCandidatesRequest(({ requestId, officeId }) => {
    void window.copilotBridge.orchestratorListCandidates(officeId).then((candidates) =>
      window.copilotBridge.orchestratorRespondCandidates(requestId, candidates)).catch((error) =>
      console.warn('[Ringleader] Candidate request failed:', error));
  });
  window.copilotBridge.onOrchestratorExecuteRequest(({ requestId, agentId, officeId }) => {
    void (async () => {
      const result = await window.copilotBridge.activateAgent(officeId ?? '', agentId);
      void window.copilotBridge.orchestratorRespondExecute(requestId, result);
    })();
  });
  if (window.copilotBridge.onOrchestratorOfficesRequest) {
    window.copilotBridge.onOrchestratorOfficesRequest(({ requestId }) => {
      const offices = computeOfficeSummaries();
      void window.copilotBridge.orchestratorRespondOffices(requestId, offices);
    });
  }
  if (window.copilotBridge.onOrchestratorSwitchRequest) {
    window.copilotBridge.onOrchestratorSwitchRequest(({ requestId, officeId }) => {
      const result = resolveSwitchOffice(officeId, (id) => switchToOffice(id));
      void window.copilotBridge.orchestratorRespondSwitch(requestId, result);
    });
  }
  registerOrchestratorSpec017Resolvers();
}

/**
 * spec 017 — overlay each active agent's session title onto its `activity` field.
 * Session titles are the durable per-agent task label; the live `activity` derived
 * from status often resets to empty after an app restart. Titles are fetched once
 * per distinct office via `getAllSessionMeta`; agents with no title keep whatever
 * activity was computed. Failures are swallowed (best-effort enrichment).
 */
async function overlaySessionTitlesOntoActivity(
  snapshots: Array<{ agentId: string; officeId: string; activity: string }>,
): Promise<void> {
  if (snapshots.length === 0 || !window.copilotBridge?.getAllSessionMeta) return;
  const officeIds = [...new Set(snapshots.map((s) => s.officeId))];
  const metaByOffice = new Map<string, Record<string, { title: string }>>();
  await Promise.all(
    officeIds.map(async (officeId) => {
      try {
        const meta = await window.copilotBridge!.getAllSessionMeta(officeId);
        if (meta) metaByOffice.set(officeId, meta);
      } catch {
        /* best-effort — leave computed activity in place */
      }
    }),
  );
  for (const snapshot of snapshots) {
    const title = metaByOffice.get(snapshot.officeId)?.[snapshot.agentId]?.title?.trim();
    if (title) snapshot.activity = title;
  }
}

/**
 * spec 017 — renderer resolvers for the new situational-awareness (US2/US3/US7)
 * and act-on (US4/US5/US6/US8) round-trips. Runs late in the renderer where
 * OfficeManager, the per-agent session ops (warmAgentSession/terminalWrite/
 * terminalKill), and the Teams bridge are all in scope. Guarded so it is a no-op
 * on an older preload that lacks the channels.
 */
function registerOrchestratorSpec017Resolvers(): void {
  const bridge = window.copilotBridge;
  if (!bridge?.onOrchestratorActiveAgentsRequest) return;

  // ── US2: get_active_agents (read-only, all offices) ────────────────────────
  // Session titles are the durable "what is this agent doing" signal (activity is
  // frequently empty after an app restart because live status fields reset). Overlay
  // each agent's session title onto `activity` so the roll-up stays meaningful.
  bridge.onOrchestratorActiveAgentsRequest(({ requestId, officeId }) => {
    void (async () => {
      const snapshots = computeActiveAgents(Date.now(), officeId);
      await overlaySessionTitlesOntoActivity(snapshots);
      await bridge.orchestratorRespondActiveAgents(requestId, snapshots);
    })();
  });

  // ── US3: list_agents_awaiting_input (read-only, longest-first) ─────────────
  bridge.onOrchestratorAwaitingAgentsRequest(({ requestId, officeId }) => {
    void bridge.orchestratorRespondAwaitingAgents(requestId, computeAwaitingAgents(Date.now(), officeId));
  });

  // ── US7: get_agent_transcript (read-only, bounded peek) ────────────────────
  bridge.onOrchestratorAgentOutputRequest(({ requestId, agentId, officeId }) => {
    void bridge.orchestratorRespondAgentOutput(requestId, computeAgentRecentOutput(agentId, officeId));
  });

  // ── get_agent_status: cheap single-agent lookup + Teams presence ───────────
  bridge.onOrchestratorAgentStatusRequest(({ requestId, agent, officeId }) => {
    void (async () => {
      const lookup = computeAgentStatusLookup(agent, officeId);
      if (lookup.outcome === 'found' && lookup.agent) {
        try {
          const settings = await window.copilotBridge.teamsGetSettings?.();
          const enabled = !!(settings?.success && (settings.settings as { enabled?: boolean })?.enabled);
          let online = false;
          let threadWebUrl: string | undefined;
          if (enabled) {
            const status = await window.copilotBridge.teamsStatus({
              officeId: lookup.agent.officeId,
              agentId: lookup.agent.agentId,
            });
            const binding = status?.bindings?.find(
              (b) => b.agentId === lookup.agent!.agentId && b.officeId === lookup.agent!.officeId,
            );
            online = !!binding?.online;
            threadWebUrl = binding?.threadWebUrl;
          }
          lookup.teams = { enabled, online, ...(threadWebUrl ? { threadWebUrl } : {}) };
        } catch {
          lookup.teams = { enabled: false, online: false };
        }
      }
      await bridge.orchestratorRespondAgentStatus(requestId, lookup);
    })();
  });

  // ── Shared act-on deps (reuse sanctioned per-agent session ops) ────────────
  const actOnDeps: ActOnDeps = {
    ensureOnline: (officeId, agentId) => warmAgentSession(officeId, agentId),
    bringOnline: (officeId, agentId) => bringAgentFullyOnline(officeId, agentId),
    deliverText: async (officeId, agentId, text) => {
      // Send a follow-up prompt via the sanctioned submit-prompt channel (SDK
      // session.send / native bridge), targeted by agentId — never raw
      // terminalWrite (spec 017 US5 mis-delivery fix).
      const res = await window.copilotBridge.terminalSubmitPrompt(officeId, agentId, text);
      return res?.success !== false;
    },
    submitAnswer: async (officeId, agentId, answer) => {
      // Answer a pending ask_user through the sanctioned submit-answer channel so
      // freeform text is delivered verbatim (SDK/native-bridge) instead of selecting a
      // choice prompt's highlighted option. Classify wasFreeform from the captured
      // options, mirroring the Teams reply path.
      const { wasFreeform, requestId } = classifyAnswer(agentId, answer);
      const res = await window.copilotBridge.terminalSubmitAnswer(officeId, agentId, {
        requestId,
        answer,
        wasFreeform,
      });
      const ok = res?.success !== false;
      if (ok) clearPendingAskUser(agentId);
      return ok;
    },
    stopSession: async (officeId, agentId) => {
      const res = await window.copilotBridge.terminalKill(officeId, agentId);
      const ok = res?.success !== false;
      if (ok) {
        officeManager.setAgentSlacking(officeId, agentId, 'orchestrator_stop');
        phaserGameRef?.events.emit('agent:status:changed', agentId);
        updateStatusBar();
        updateTerminalContent();
      }
      return ok;
    },
    restartSession: async (officeId, agentId) => {
      await window.copilotBridge.terminalKill(officeId, agentId).catch(() => {});
      return warmAgentSession(officeId, agentId);
    },
    teamsEnabled: async () => {
      try {
        const res = await window.copilotBridge.teamsGetSettings?.();
        return !!(res?.success && (res.settings as { enabled?: boolean })?.enabled);
      } catch {
        return false;
      }
    },
    teamsRegister: async (officeId, agentId) => {
      const office = officeManager.getOffice(officeId)?.config;
      const launch = officeId === officeManager.currentOfficeId ? getSeriousLaunchConfig(agentId) : null;
      const displayName = launch?.name ?? agentId;
      const workingDir = resolveAgentLaunchConfig(officeId, agentId)?.workingDir;
      if (!workingDir) return { success: false, error: `No working directory configured for ${officeId}/${agentId}` };
      const res = await window.copilotBridge.teamsRegister({
        officeId,
        agentId,
        displayName,
        workingDir,
        officeChannelUrl: office?.teamsChannelUrl,
        officeMentionType: office?.teamsMentionType,
        officeMentionValue: office?.teamsMentionValue,
        ...listenerRegistration(office, agentId),
      });
      return { success: !!res?.success, threadWebUrl: res?.threadWebUrl, error: res?.error };
    },
    teamsStop: async (officeId, agentId) => {
      const res = await window.copilotBridge.teamsStop({ officeId, agentId });
      return res?.success !== false;
    },
    setTitle: async (officeId, agentId, title) => {
      const res = await window.copilotBridge.setSessionMeta(officeId, agentId, { title });
      return res?.success !== false;
    },
  };

  // ── US4: answer_agent (gated — emitted only after approval) ────────────────
  // The orchestrator LLM often passes an agent's display NAME (e.g. "Rhys") rather
  // than its agentId (e.g. "office-6-reserve-4"). The act-on functions match by
  // exact id, so normalize name→canonical id here (scoped to the office hint / the
  // current office) before dispatch; on no match we pass the raw value through so
  // the function still returns its typed invalid-target.
  const normalizeTarget = (
    agentId: string,
    officeId?: string,
  ): { agentId: string; officeId?: string } => {
    const resolved = resolveAgentIdByNameOrId(agentId, officeId);
    return { agentId: resolved?.agentId ?? agentId, officeId: officeId ?? resolved?.officeId };
  };

  bridge.onOrchestratorAnswerAgentRequest(({ requestId, agentId, officeId, answer }) => {
    void (async () => {
      const t = normalizeTarget(agentId, officeId);
      const result = await answerAgent({ agentId: t.agentId, officeId: t.officeId, answer }, actOnDeps);
      void bridge.orchestratorRespondAnswerAgent(requestId, result);
    })();
  });

  // ── US5: send_prompt_to_agent (gated) ──────────────────────────────────────
  bridge.onOrchestratorSendPromptRequest(({ requestId, agentId, officeId, prompt }) => {
    void (async () => {
      const t = normalizeTarget(agentId, officeId);
      const result = await sendPromptToAgent({ agentId: t.agentId, officeId: t.officeId, prompt }, actOnDeps);
      void bridge.orchestratorRespondSendPrompt(requestId, result);
    })();
  });

  // ── US6: stop_agent / restart_agent (gated) ────────────────────────────────
  bridge.onOrchestratorStopAgentRequest(({ requestId, agentId, officeId }) => {
    void (async () => {
      const t = normalizeTarget(agentId, officeId);
      const result = await stopAgent({ agentId: t.agentId, officeId: t.officeId }, actOnDeps);
      void bridge.orchestratorRespondStopAgent(requestId, result);
    })();
  });
  bridge.onOrchestratorRestartAgentRequest(({ requestId, agentId, officeId }) => {
    void (async () => {
      const t = normalizeTarget(agentId, officeId);
      const result = await restartAgent({ agentId: t.agentId, officeId: t.officeId }, actOnDeps);
      void bridge.orchestratorRespondRestartAgent(requestId, result);
    })();
  });

  // ── US8: set_agent_teams_presence (gated) ──────────────────────────────────
  bridge.onOrchestratorTeamsPresenceRequest(({ requestId, agentId, officeId, online }) => {
    void (async () => {
      const t = normalizeTarget(agentId, officeId);
      const result = await setAgentTeamsPresence({ agentId: t.agentId, officeId: t.officeId, online }, actOnDeps);
      void bridge.orchestratorRespondTeamsPresence(requestId, result);
    })();
  });

  // ── set_agent_title (gated) ────────────────────────────────────────────────
  bridge.onOrchestratorSetTitleRequest(({ requestId, agentId, officeId, title }) => {
    void (async () => {
      const t = normalizeTarget(agentId, officeId);
      const result = await setAgentTitle({ agentId: t.agentId, officeId: t.officeId, title }, actOnDeps);
      void bridge.orchestratorRespondSetTitle(requestId, result);
    })();
  });

  // ── set_teams_agents_connection (gated) — pauses/resumes non-orchestrator
  // agent Teams connections via the SAME mechanism the top-bar pill uses
  // (teamsPauseAgents/teamsResumeAgents). Never touches the orchestrator's own
  // Teams presence (teamsRegisterOrchestrator/teamsStopOrchestrator) — those are
  // a separate round-trip entirely. Refreshes the top-bar pill afterward so it
  // reflects the orchestrator's own action live.
  bridge.onOrchestratorTeamsAgentsPauseRequest(({ requestId, paused }) => {
    void (async () => {
      let result: { outcome: string; count: number; message: string };
      try {
        result = paused
          ? await window.copilotBridge.teamsPauseAgents()
          : await window.copilotBridge.teamsResumeAgents();
      } catch (err) {
        result = { outcome: 'failed', count: 0, message: (err as Error)?.message ?? 'Failed to toggle Teams agent connections.' };
      }
      void bridge.orchestratorRespondTeamsAgentsPause(requestId, result as OrchestratorTeamsAgentsPauseResult);
      void refreshTeamsDashboardState();
    })();
  });
}



let lastTerminalContentHtml = '';
let overviewHasPartialUpdates = false;
let lastStatusBarHtml = '';
let cachedSessionMeta: Record<string, SessionMetaSnapshot> = {};
const sessionMetaRefresh = new SessionMetaRefresh<Record<string, SessionMetaSnapshot>>();
const pendingTitleSaves = new Set<string>();
const titleEditRevisions = new Map<string, number>();
// Agent id whose Session Info title is currently being edited inline (or null).
// While set, dashboard refreshes must NOT rebuild the panel innerHTML — that
// would destroy the live edit input and interrupt typing. Instead we patch only
// the activity-driven regions via the layout's renderDynamicRegions().
let activeSessionTitleEditAgentId: string | null = null;

// ── Teams Remote (011) dashboard state ──────────────────────────
// Cached so the synchronous dashboard renderer can gate the per-tile
// "Teams Remote" button on the feature flag + per-agent online state.
// (teamsFeatureEnabled / teamsChannelConfigured / teamsConnectionTogglePending
// are declared earlier, near the other top-of-module render state — see the
// comment there for why.)
const teamsOnlineAgentIds = new Set<string>();
const teamsHealthByAgent = new Map<string, 'connected' | 'disconnected' | 'error'>();
const teamsPendingActions = new Map<string, 'connecting' | 'disconnecting'>();
/** All agent ids with a Teams binding (online or pending reconnect) for the current office. */
const teamsBoundAgentIds = new Set<string>();

/** Refresh the cached Teams feature flag + online set, then re-render if changed. */
async function refreshTeamsDashboardState(): Promise<void> {
  if (!window.copilotBridge?.teamsGetSettings) return;
  await officeManager.whenLoaded();
  try {
    const settingsRes = await window.copilotBridge.teamsGetSettings();
    const settings = settingsRes?.success ? (settingsRes.settings as { enabled?: boolean; defaultChannelUrl?: string }) : undefined;
    teamsFeatureEnabled = !!settings?.enabled;
    // Effective channel = current office's override ?? the global default
    // (mirrors electron/teams/channelResolver.ts's resolveChannel — the same
    // precedence the backend uses to pick which channel an agent registers
    // into). An office-only override with no global default must still show
    // the pill.
    const officeOverride = officeManager.currentOfficeId
      ? officeManager.getOffice(officeManager.currentOfficeId)?.config?.teamsChannelUrl?.trim()
      : undefined;
    teamsChannelConfigured = !!(officeOverride || settings?.defaultChannelUrl?.trim());
    const statusRes = await window.copilotBridge.teamsStatus();
    teamsAgentsPaused = !!(statusRes?.success && (statusRes as { agentsPaused?: boolean }).agentsPaused);
    teamsOnlineAgentIds.clear();
    teamsBoundAgentIds.clear();
    teamsHealthByAgent.clear();
    if (statusRes?.success) {
      for (const b of statusRes.bindings) {
        const office = officeManager.getOffice(b.officeId)?.config;
        const teamsAgents = office ? syncedSpawnedListenerConfig(office, b) : null;
        if (teamsAgents && b.listenerConfig) officeManager.updateOffice(b.officeId, {
          teamsAgents,
          teamsListenerAssignments: { ...office?.teamsListenerAssignments, [b.agentId]: b.listenerConfig.threadUrl },
        });
        if (b.officeId !== officeManager.currentOfficeId) continue;
        teamsBoundAgentIds.add(b.agentId);
        teamsHealthByAgent.set(b.agentId, b.health);
        if (b.online) teamsOnlineAgentIds.add(b.agentId);
      }
    }
  } catch { /* leave caches as-is */ }
  updateTerminalContent();
  renderOfficeTabs();
  window.dispatchEvent(new CustomEvent('teams:paused-changed'));
}

/**
 * Pause/resume non-orchestrator agent Teams connections from the top-bar
 * quick-access pill. Calls TeamsService.pauseAgentConnections() /
 * resumeAgentConnections() — a mechanism deliberately SEPARATE from
 * TeamsSettings.enabled (the full feature kill switch) and from the
 * orchestrator's own Teams presence (teamsRegisterOrchestrator /
 * teamsStopOrchestrator). The orchestrator's Teams thread is never affected
 * by this toggle, in either direction.
 */
async function toggleTeamsConnection(): Promise<void> {
  if (teamsConnectionTogglePending) return;
  if (!window.copilotBridge?.teamsPauseAgents || !window.copilotBridge?.teamsResumeAgents) return;
  teamsConnectionTogglePending = true;
  renderOfficeTabs();
  try {
    const res = teamsAgentsPaused
      ? await window.copilotBridge.teamsResumeAgents()
      : await window.copilotBridge.teamsPauseAgents();
    if (res?.outcome === 'failed' || res?.outcome === 'unavailable') {
      throw new Error(res.message || 'Failed to toggle the Teams connection');
    }
  } catch (error) {
    showClipboardToast(`Teams: ${(error as Error)?.message ?? 'Failed to toggle connection'}`, 'error');
    console.error('[Teams] Failed to toggle connection:', error);
  } finally {
    teamsConnectionTogglePending = false;
    await refreshTeamsDashboardState();
  }
}

/**
 * Ask the Teams service to reconcile, debounced. Called when a Teams-bound agent
 * finishes starting (becomes ready) so the service re-onlines it — and posts its
 * thread "reconnected" notice — promptly, instead of waiting for the periodic tick.
 */
let teamsReconcileTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleTeamsReconcile(): void {
  if (teamsReconcileTimer) return;
  teamsReconcileTimer = setTimeout(() => {
    teamsReconcileTimer = null;
    void (async () => {
      try {
        await window.copilotBridge.teamsReconcile?.();
      } catch { /* best-effort */ }
      void refreshTeamsDashboardState();
    })();
  }, 300);
}

/** Toggle an agent online/offline in Teams from an overview dashboard tile. */
async function toggleTeamsRemoteFromOverview(agentId: string): Promise<void> {
  if (!window.copilotBridge?.teamsRegister) return;
  if (teamsPendingActions.has(agentId)) return;
  const officeId = officeManager.currentOfficeId || 'office-0';
  const disconnect = teamsOnlineAgentIds.has(agentId)
    || (!officeManager.getOffice(officeId)?.config.teamsListener && teamsAgentsPaused && teamsBoundAgentIds.has(agentId));
  teamsPendingActions.set(agentId, disconnect ? 'disconnecting' : 'connecting');
  updateTerminalContent();
  try {
    if (disconnect) {
      const res = await window.copilotBridge.teamsStop({ officeId, agentId });
      if (!res?.success) {
        showClipboardToast('Teams: Failed to disconnect agent', 'error');
        return;
      }
      teamsOnlineAgentIds.delete(agentId);
      teamsBoundAgentIds.delete(agentId);
      return;
    }
    const agent = getSeriousLaunchConfig(agentId);
    if (!agent) return;
    const launch = resolveAgentLaunchConfig(officeId, agentId);
    if (!launch) return;
    const office = officeManager.getOffice(officeId)?.config;
    const officeChannelUrl = office?.teamsChannelUrl;
    const res = await window.copilotBridge.teamsRegister({
      officeId,
      agentId,
      displayName: agent.name,
      workingDir: launch.workingDir,
      officeChannelUrl,
      officeMentionType: office?.teamsMentionType,
      officeMentionValue: office?.teamsMentionValue,
      ...listenerRegistration(office, agentId),
    });
    if (res?.success) {
      teamsBoundAgentIds.add(agentId);
    } else if (res?.error === 'no-channel') {
      void teamsSettingsOverlay.open('No Teams channel is configured. Add a default channel link to bring agents online.');
    } else if (res?.error) {
      showClipboardToast(`Teams: ${res.error}`, 'error');
    }
  } catch (error) {
    showClipboardToast(`Teams: ${(error as Error).message}`, 'error');
  } finally {
    teamsPendingActions.delete(agentId);
    await refreshTeamsDashboardState();
  }
}


// Fetch session meta from backend (fire-and-forget, updates cache + UI)
function fetchSessionMeta() {
  const officeId = officeManager.currentOfficeId || 'office-0';
  const office = officeManager.getOffice(officeId);
  const cached = getSessionMetaCacheForOffice(officeId);
  cachedSessionMeta = cached;
  updateTerminalContent();
  if (!window.copilotBridge?.getAllSessionMeta) return;
  void sessionMetaRefresh.load(
    officeId,
    () => officeManager.getOffice(officeId) === office ? officeManager.currentOfficeId : null,
    () => window.copilotBridge.getAllSessionMeta(officeId),
    (meta) => {
      cachedSessionMeta = meta;
      updateTerminalContent();
    },
    (meta) => setSessionMetaCacheForOffice(officeId, meta),
  ).catch((error: unknown) => console.warn(`[Office] Failed to load session metadata for ${officeId}:`, error));
}

function updateTerminalContent() {
  scheduleTerminalContentUpdate();
}

function updateTerminalContentNow() {
  syncActiveRosterForCurrentOffice();
  const agentTools = getCurrentAgentTools();
  const office = officeManager.currentOffice;
  document.querySelectorAll<HTMLButtonElement>('[data-voice-agent]').forEach((button) => {
    const status = office?.agents.get(button.dataset.voiceAgent ?? '');
    button.disabled = status?.state !== 'active';
  });

  // Show/hide Close Office button (hidden for Main Office at index 0)
  const closeBtn = document.getElementById('close-office-btn') as HTMLButtonElement | null;
  if (closeBtn) {
    const allOffices = officeManager.getAllOffices();
    const isMainOffice = office && allOffices.length > 0 && allOffices[0].id === office.config.id;
    closeBtn.style.display = (!office || isMainOffice) ? 'none' : 'inline-block';
  }

  // Update subtitle
  const subtitle = document.getElementById('terminal-subtitle');
  if (subtitle) {
    subtitle.textContent = office
      ? `${office.config.name}  ·  ${office.config.workingDirectory}`
      : 'No office selected';
  }

  // Delegate card rendering to the layout-specific dashboard renderer
  const layout = getLayout(getCurrentLayout());
  const flaggedAgentIds = office
    ? officeManager.getFlaggedAgentIds(office.config.id)
    : new Set<string>();
  const html = layout.dashboard.renderCards({
    agents: sortAgentsByMode(layout.agents, office || null, cachedSessionMeta),
    office: office || null,
    selectedAgentId,
    cachedSessionMeta,
    agentTools,
    formatElapsed,
    formatRelativeTime,
    teamsEnabled: teamsFeatureEnabled,
    teamsOnlineAgentIds,
    teamsHealthByAgent,
    teamsPaused: teamsAgentsPaused,
    teamsBoundAgentIds,
    teamsPendingActions,
    flaggedAgentIds,
  });

  if (html !== lastTerminalContentHtml || overviewHasPartialUpdates) {
    // While a session-title edit is active, avoid the destructive innerHTML swap
    // (it would kill the focused input). Patch only the activity-driven regions
    // in place, leaving the Session Info panel — and its live input — untouched.
    // Keep track of partial updates so later changes that return to the cached
    // HTML still patch the DOM and a full render follows once editing ends.
    if (
      activeSessionTitleEditAgentId &&
      overviewContent.querySelector('.session-title-display input') &&
      typeof layout.dashboard.renderDynamicRegions === 'function' &&
      canPatchOverviewInPlace(layout.agents)
    ) {
      const regions = layout.dashboard.renderDynamicRegions({
        agents: sortAgentsByMode(layout.agents, office || null, cachedSessionMeta),
        office: office || null,
        selectedAgentId,
        cachedSessionMeta,
        agentTools,
        formatElapsed,
        formatRelativeTime,
        teamsEnabled: teamsFeatureEnabled,
        teamsOnlineAgentIds,
        teamsHealthByAgent,
        teamsPaused: teamsAgentsPaused,
        teamsBoundAgentIds,
        teamsPendingActions,
        flaggedAgentIds,
      });
      if (regions) {
        patchOverviewDynamicRegions(regions);
        overviewHasPartialUpdates = true;
        drawOverviewSprites();
        if (appMode === 'serious') {
          seriousTerminalController?.refreshCardFromOverview();
        }
        return;
      }
    }
    lastTerminalContentHtml = html;
    overviewContent.innerHTML = html;
    overviewHasPartialUpdates = false;
  }
  drawOverviewSprites();
  if (appMode === 'serious') {
    seriousTerminalController?.refreshCardFromOverview();
  }
}

/**
 * True when the overview DOM already contains a card for every agent in the
 * current roster (and vice-versa). If the roster changed while editing (agent
 * seated/dismissed), we fall back to a full render so no card is left stale.
 */
function canPatchOverviewInPlace(agents: { id: string }[]): boolean {
  for (const agent of agents) {
    if (!overviewContent.querySelector(`.agent-card[data-agent="${agent.id}"]`)) {
      return false;
    }
  }
  return true;
}

/**
 * Applies surgical, in-place updates described by the layout's dynamic regions.
 * Only sets innerHTML/style/attributes on the matched elements — never rebuilds
 * whole cards — so a focused element elsewhere (the session-title input) is
 * preserved.
 */
function patchOverviewDynamicRegions(regions: DynamicCardRegion[]): void {
  for (const region of regions) {
    const el = overviewContent.querySelector(region.selector) as HTMLElement | null;
    if (!el) continue;
    if (region.html !== undefined) el.innerHTML = region.html;
    if (region.style) {
      for (const [prop, value] of Object.entries(region.style)) {
        el.style.setProperty(
          prop.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase()),
          value,
        );
      }
    }
    if (region.attrs) {
      for (const [name, value] of Object.entries(region.attrs)) {
        el.setAttribute(name, value);
      }
    }
  }
}

function updateStatusBar() {
  scheduleStatusBarUpdate();
}

function clearOverviewSpriteRetry(): void {
  if (overviewSpriteRetryTimer) {
    clearTimeout(overviewSpriteRetryTimer);
    overviewSpriteRetryTimer = null;
  }
}

function drawCachedOverviewSprite(
  canvas: HTMLCanvasElement,
  textureKey: string,
  afterDraw?: (ctx: CanvasRenderingContext2D) => void,
): boolean {
  const dataUrl = overviewSpriteCache[textureKey];
  if (!dataUrl) return false;

  let img = overviewSpriteImageCache.get(textureKey);
  if (!img || img.src !== dataUrl) {
    img = new Image();
    img.src = dataUrl;
    overviewSpriteImageCache.set(textureKey, img);
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return true;

  const drawNow = () => {
    if (!img) return;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    afterDraw?.(ctx);
  };

  if (!img.complete || img.naturalWidth === 0) {
    img.addEventListener('load', () => drawNow(), { once: true });
    return true;
  }

  drawNow();
  return true;
}

function updateOverviewSpriteCacheFromCanvas(canvas: HTMLCanvasElement, textureKey: string): void {
  try {
    const dataUrl = canvas.toDataURL('image/png');
    if (overviewSpriteCache[textureKey] !== dataUrl) {
      overviewSpriteCache = { ...overviewSpriteCache, [textureKey]: dataUrl };
      saveOverviewSpriteCache(overviewSpriteCache);
      const img = new Image();
      img.src = dataUrl;
      overviewSpriteImageCache.set(textureKey, img);
    }
  } catch {
    // ignore cache write failures
  }
}

function drawTextureToOverviewCanvas(
  canvas: HTMLCanvasElement,
  textureKey: string,
  afterDraw?: (ctx: CanvasRenderingContext2D) => void,
): boolean {
  if (!phaserGameRef) {
    return drawCachedOverviewSprite(canvas, textureKey, afterDraw);
  }
  const texture = phaserGameRef.textures.get(textureKey);
  if (!texture || texture.key === '__MISSING') {
    return drawCachedOverviewSprite(canvas, textureKey, afterDraw);
  }
  const source = texture.getSourceImage() as HTMLImageElement | HTMLCanvasElement | undefined;
  if (!source) {
    return drawCachedOverviewSprite(canvas, textureKey, afterDraw);
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return true;

  const sourceWidth = source instanceof HTMLImageElement
    ? (source.naturalWidth || source.width)
    : source.width;
  const sourceHeight = source instanceof HTMLImageElement
    ? (source.naturalHeight || source.height)
    : source.height;

  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (sourceWidth > canvas.width || sourceHeight > canvas.height) {
    // Sprite textures are sheets; crop the top-left frame to avoid tiny full-sheet downscales.
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
  } else {
    ctx.drawImage(source, 0, 0);
  }
  updateOverviewSpriteCacheFromCanvas(canvas, textureKey);
  afterDraw?.(ctx);
  return true;
}

function prewarmOverviewSpriteCacheFromTextures(): void {
  if (!phaserGameRef) return;

  const textureKeys = getCurrentAgents().map(agent => agent.sprite);
  if (!textureKeys.includes('desktop_pc')) textureKeys.push('desktop_pc');

  for (const textureKey of textureKeys) {
    const texture = phaserGameRef.textures.get(textureKey);
    if (!texture || texture.key === '__MISSING') continue;
    const source = texture.getSourceImage() as HTMLImageElement | HTMLCanvasElement | undefined;
    if (!source) continue;

    const scratch = document.createElement('canvas');
    scratch.width = textureKey === 'desktop_pc' ? 32 : 32;
    scratch.height = textureKey === 'desktop_pc' ? 32 : 34;
    const ctx = scratch.getContext('2d');
    if (!ctx) continue;

    const sourceWidth = source instanceof HTMLImageElement
      ? (source.naturalWidth || source.width)
      : source.width;
    const sourceHeight = source instanceof HTMLImageElement
      ? (source.naturalHeight || source.height)
      : source.height;

    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, scratch.width, scratch.height);
    if (sourceWidth > scratch.width || sourceHeight > scratch.height) {
      ctx.drawImage(source, 0, 0, scratch.width, scratch.height, 0, 0, scratch.width, scratch.height);
    } else {
      ctx.drawImage(source, 0, 0);
    }
    updateOverviewSpriteCacheFromCanvas(scratch, textureKey);
  }
}

function drawOverviewSprites(attempt = 0): void {
  clearOverviewSpriteRetry();

  requestAnimationFrame(() => {
    let missingTexture = false;
    const currentOffice = officeManager.currentOffice;

    for (const agent of getCurrentAgents()) {
      const canvas = document.getElementById(`overview-sprite-${agent.id}`) as HTMLCanvasElement | null;
      if (!canvas) continue;
      const listenerState = resolveTeamsListenerVisualState(
        {
          teamsEnabled: teamsFeatureEnabled,
          officeConfig: currentOffice?.config,
          teamsOnlineAgentIds,
          teamsHealthByAgent,
        },
        agent.id,
      );
      const drawn = drawTextureToOverviewCanvas(
        canvas,
        agent.sprite,
        listenerState ? (ctx) => drawPixelHeadsetOverlay(ctx, listenerState) : undefined,
      );
      if (listenerState) {
        canvas.dataset.teamsListenerHeadset = listenerState;
      } else {
        delete canvas.dataset.teamsListenerHeadset;
      }
      if (!drawn) missingTexture = true;
    }

    const pcCanvas = document.getElementById('overview-sprite-pc-terminal') as HTMLCanvasElement | null;
    if (pcCanvas) {
      const drawn = drawTextureToOverviewCanvas(pcCanvas, 'desktop_pc');
      if (!drawn) missingTexture = true;
    }

    if (missingTexture && phaserGameRef && attempt < OVERVIEW_SPRITE_MAX_RETRY_ATTEMPTS) {
      overviewSpriteRetryTimer = setTimeout(() => {
        drawOverviewSprites(attempt + 1);
      }, OVERVIEW_SPRITE_RETRY_DELAY_MS);
    }
  });
}

function setupTerminalClickHandler() {
  overviewHost.addEventListener('pointerdown', (event) => {
    beginOtherTitleEditOnPointerDown(event, activeSessionTitleEditAgentId, startSessionMetaEdit);
  });
  overviewHost.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const layout = getLayout(getCurrentLayout());

    // Flag toggle lives in both the active-session action row and the no-session
    // footer (which is NOT a .session-meta-panel), so route it first — before the
    // meta-panel / card-open handlers — with stopPropagation so it never opens the
    // terminal.
    const flagBtn = target.closest('.session-flag-btn');
    if (flagBtn) {
      e.stopPropagation();
      const agentId = (flagBtn as HTMLElement).dataset.agent;
      if (agentId) toggleAgentFlagFromOverview(agentId);
      return;
    }

    // Session title now lives in the card header (outside .session-meta-panel),
    // so route its clicks to inline edit before the card-open handler.
    const titleDisplay = target.closest('.session-title-display');
    if (titleDisplay) {
      e.stopPropagation();
      const agentId = (titleDisplay as HTMLElement).dataset.agent;
      if (agentId) startSessionMetaEdit(agentId);
      return;
    }

    // Teams Remote toggle can appear in both the active-session meta panel and
    // the no-session status row (which is not a .session-meta-panel), so route it
    // at the top level before the card-open handler. Works for slacking agents —
    // bringing an agent online in Teams registers it (no live session required).
    const teamsBtn = target.closest('.session-teams-btn');
    if (teamsBtn) {
      e.stopPropagation();
      const agentId = (teamsBtn as HTMLElement).dataset.agent;
      if (agentId) void toggleTeamsRemoteFromOverview(agentId);
      return;
    }

    const listenerResetAllBtn = target.closest('.listener-reset-all-btn');
    if (listenerResetAllBtn) {
      e.stopPropagation();
      void resetAllListenerAgentsFromOverview();
      return;
    }

    const listenerResetBtn = target.closest('.session-listener-reset-btn');
    if (listenerResetBtn) {
      e.stopPropagation();
      const agentId = (listenerResetBtn as HTMLElement).dataset.agent;
      if (agentId) void resetListenerAgentFromOverview(agentId);
      return;
    }

    // Handle session meta panel interactions (prevent card open)
    const metaPanel = target.closest('.session-meta-panel');
    if (metaPanel) {
      e.stopPropagation();
      const agentId = (metaPanel as HTMLElement).dataset.agent;
      if (!agentId) return;
      // Session-id badge: click-to-copy short-circuits before delegating to
      // the layout handler so we never accidentally route copy clicks into
      // edit/new-session/close-session.
      const idBadge = target.closest('.session-id-badge') as HTMLElement | null;
      if (idBadge) {
        const fullId = idBadge.dataset.sessionId ?? idBadge.textContent?.trim() ?? '';
        if (fullId) {
          void navigator.clipboard?.writeText(fullId).catch(() => {});
          // Brief visual ack: swap text → "copied!" → restore after 700ms.
          const original = idBadge.textContent;
          idBadge.textContent = '✓ copied';
          setTimeout(() => { if (idBadge) idBadge.textContent = original; }, 700);
        }
        return;
      }
      layout.clickHandler.handleMetaPanelClick(target, agentId, {
        startSessionMetaEdit,
        startNewSession: (id) => { void startSessionFromOverview(id); },
        closeSession: (id) => { void closeSessionFromOverview(id); },
        toggleTeamsRemote: (id) => { void toggleTeamsRemoteFromOverview(id); },
      });
      return;
    }

    const card = target.closest('.agent-card');
    if (card) {
      const agentId = (card as HTMLElement).dataset.agent ?? null;
      if (!agentId) return;
      layout.clickHandler.handleCardClick(agentId, {
        setSelectedAgent: (id) => { selectedAgentId = id; },
        clearUnread: (id) => {
          const officeId = officeManager.currentOfficeId;
          if (officeId) officeManager.clearUnread(officeId, id);
        },
        updateContent: updateTerminalContent,
        emitOpenTerminal: (id) => { void openAgentTerminal(id); },
      });
    }
  });
}

function clearAgentListenerConfig(officeId: string, agentId: string): void {
  const office = officeManager.getOffice(officeId)?.config;
  if (!office?.teamsAgents || !(agentId in office.teamsAgents)) return;
  const nextAgents = { ...office.teamsAgents };
  delete nextAgents[agentId];
  officeManager.updateOffice(officeId, { teamsAgents: nextAgents });
}

async function disconnectAndClearListenerIfListening(officeId: string, agentId: string): Promise<void> {
  const isListening = teamsOnlineAgentIds.has(agentId) || teamsBoundAgentIds.has(agentId);
  if (!isListening) return;
  try {
    await window.copilotBridge?.teamsStop?.({ officeId, agentId });
  } catch (error) {
    console.warn(`[Office] Failed to stop Teams listener for ${agentId}:`, error);
  }
  clearAgentListenerConfig(officeId, agentId);
}

async function resetListenerAgentFromOverview(agentId: string): Promise<void> {
  if (!window.copilotBridge) return;
  const officeId = officeManager.currentOfficeId || 'office-0';
  const office = officeManager.getOffice(officeId);
  if (teamsOnlineAgentIds.has(agentId) || teamsBoundAgentIds.has(agentId)) {
    try {
      await window.copilotBridge.teamsStop?.({ officeId, agentId });
    } catch (error) {
      console.warn(`[Office] Failed to stop Teams listener for ${agentId}:`, error);
    }
  }
  clearAgentListenerConfig(officeId, agentId);
  if (office?.agents.get(agentId)?.state === 'active') {
    await closeSessionFromOverview(agentId);
  } else {
    updateStatusBar();
    updateTerminalContent();
  }
  phaserGameRef?.events.emit('agent:status:changed', agentId);
}

async function resetAllListenerAgentsFromOverview(): Promise<void> {
  if (!window.copilotBridge) return;
  const officeId = officeManager.currentOfficeId || 'office-0';
  const office = officeManager.getOffice(officeId);
  if (!office?.config.teamsListener) return;
  const agentIds = new Set<string>([
    ...AGENTS.map((a) => a.id),
    ...Object.keys(office.config.teamsAgents ?? {}),
    ...teamsOnlineAgentIds,
    ...teamsBoundAgentIds,
  ]);
  const toReset = Array.from(agentIds).filter((aid) =>
    office.agents.get(aid)?.state === 'active'
    || teamsOnlineAgentIds.has(aid)
    || teamsBoundAgentIds.has(aid)
    || !!(office.config.teamsAgents && aid in office.config.teamsAgents),
  );
  if (toReset.length === 0) return;
  for (const aid of toReset) {
    await resetListenerAgentFromOverview(aid);
  }
}

async function startSessionFromOverview(agentId: string): Promise<void> {
  if (!window.copilotBridge) return;
  const officeId = officeManager.currentOfficeId || 'office-0';
  const launchConfig = getSeriousLaunchConfig(agentId);
  if (!launchConfig) return;

  await disconnectAndClearListenerIfListening(officeId, agentId);

  cachedSessionMeta[agentId] = { title: '' };
  setSessionMetaCacheForOffice(officeId, cachedSessionMeta);
  updateTerminalContent();

  try {
    if (appMode === 'serious' && seriousTerminalController) {
      await seriousTerminalController.startNewSession({
        officeId,
        agentId,
        ...launchConfig,
      });
    } else {
      await window.copilotBridge.resetSession(officeId, agentId);
      await window.copilotBridge.terminalStart(
        officeId,
        agentId,
        launchConfig.workingDir,
        undefined,
        undefined,
        undefined,
        launchConfig.launchMode,
        launchConfig.hostWorkingDir,
      );
    }
  } catch (error) {
    console.warn(`[Office] Failed to start new session from overview for ${agentId}:`, error);
  }

  officeManager.setAgentStarting(officeId, agentId);
  phaserGameRef?.events.emit('agent:status:changed', agentId);
  updateStatusBar();
  updateTerminalContent();

  // Focus the freshly started session. Without this, starting a new session for
  // a non-focused agent leaves the terminal panel on the previously-clicked
  // agent (startNewSession only re-attaches when the agent is already the active
  // view), forcing the user to click the card a second time. Route through
  // openAgentTerminal so the agent is selected and foregrounded consistently.
  if (appMode === 'serious') {
    await openAgentTerminal(agentId);
  }
}

/** Dashboard "Close Session" button: deliberate close, no auto-restart
 * (FR-013). Distinct from "New Session" which closes+restarts. */
async function closeSessionFromOverview(agentId: string): Promise<void> {
  if (!window.copilotBridge) return;
  const officeId = officeManager.currentOfficeId || 'office-0';
  await disconnectAndClearListenerIfListening(officeId, agentId);
  try {
    const result = await window.copilotBridge.resetSession(officeId, agentId);
    if (!result.success) throw new Error('Session close was unsuccessful');
  } catch (error) {
    console.warn(`[Office] Failed to close session from overview for ${agentId}:`, error);
    return;
  }
  officeManager.clearAgentFlag(officeId, agentId);
  // Optimistic local state — the server's status event will reconcile.
  const meta = cachedSessionMeta[agentId];
  if (meta) {
    cachedSessionMeta[agentId] = { ...meta, sessionId: undefined };
    setSessionMetaCacheForOffice(officeId, cachedSessionMeta);
  }
  officeManager.setAgentSlacking(officeId, agentId);
  phaserGameRef?.events.emit('agent:status:changed', agentId);
  updateStatusBar();
  updateTerminalContent();

  // If the just-closed agent is the currently visible serious terminal, hide the
  // stale terminal so the panel returns to the overview/placeholder instead of
  // continuing to show the closed session until another agent is clicked.
  // closeView() fires onClose, which clears selectedAgentId and refreshes the panel.
  if (
    appMode === 'serious' &&
    seriousTerminalController?.isVisible() &&
    seriousTerminalController.getActiveAgentId() === agentId
  ) {
    await seriousTerminalController.closeView();
  }
}

/** Toggle the user "Flagged / Needs attention" marker for an agent and refresh
 * the dashboard. Persisted per-office via officeManager (survives restart). */
function toggleAgentFlagFromOverview(agentId: string): void {
  const officeId = officeManager.currentOfficeId || 'office-0';
  officeManager.toggleAgentFlag(officeId, agentId);
  updateTerminalContent();
}

function startSessionMetaEdit(agentId: string) {
  // The editable title lives in the card header now (outside .session-meta-panel),
  // so locate it directly by agent id rather than through the panel.
  const meta = cachedSessionMeta[agentId] || { title: '' };
  const officeId = officeManager.currentOfficeId;
  if (!officeId) return;
  const office = officeManager.getOffice(officeId);
  if (!office) return;
  const saveKey = `${officeId}:${agentId}`;
  const editRevision = titleEditRevisions.get(saveKey) ?? 0;
  if (pendingTitleSaves.has(saveKey)) {
    showClipboardToast('Session title is still saving.', 'error');
    return;
  }
  const titleEl = overviewHost.querySelector(`.session-title-display[data-agent="${agentId}"]`) as HTMLElement | null;
  if (!titleEl) return;

  // The title chip is normally content-sized (inline-flex, flex: 0 1 auto) so it
  // hugs the text. During editing we want the input to span the full width of the
  // tile, so widen the chip container itself — the input inside is width: 100%.
  // A full rebuild on edit-end restores the content-sized chip, so no explicit
  // revert is required, but we clear these on edit-end anyway to avoid a flash.
  titleEl.style.display = 'flex';
  titleEl.style.width = '100%';
  titleEl.style.maxWidth = '100%';
  titleEl.style.flex = '1 1 auto';

  {
    activeSessionTitleEditAgentId = agentId;
    replaceWithSessionTitleInput(titleEl, meta.title, async (value) => {
      if (officeManager.getOffice(officeId) !== office) {
        throw new Error('The original office no longer exists.');
      }
      if ((titleEditRevisions.get(saveKey) ?? 0) !== editRevision) {
        throw new Error('The session changed while its title was being edited.');
      }
      const currentMeta = officeManager.currentOfficeId === officeId
        ? cachedSessionMeta[agentId]
        : getSessionMetaCacheForOffice(officeId)[agentId];
      if (meta.sessionId && meta.sessionId !== currentMeta?.sessionId) {
        throw new Error('The session changed while its title was being edited.');
      }
      pendingTitleSaves.add(saveKey);
      sessionMetaRefresh.invalidate();
      try {
        const result = await window.copilotBridge.setSessionMeta(officeId, agentId, { title: value });
        if (!result.success) throw new Error('The session title could not be saved.');
        if (officeManager.getOffice(officeId) !== office || (titleEditRevisions.get(saveKey) ?? 0) !== editRevision) return;
        const officeMeta = officeManager.currentOfficeId === officeId
          ? cachedSessionMeta
          : getSessionMetaCacheForOffice(officeId);
        if (meta.sessionId && meta.sessionId !== officeMeta[agentId]?.sessionId) return;
        officeMeta[agentId] = { ...officeMeta[agentId], title: value };
        setSessionMetaCacheForOffice(officeId, officeMeta);
        if (officeManager.currentOfficeId === officeId) {
          updateTerminalContent();
          fetchSessionMeta();
        }
      } finally {
        pendingTitleSaves.delete(saveKey);
      }
    }, () => {
      // Fires on every edit-exit path (save, revert, escape). Clear the guard so
      // dashboard refreshes resume rebuilding the panel normally, then reconcile
      // to a clean full render.
      titleEl.style.display = '';
      titleEl.style.width = '';
      titleEl.style.maxWidth = '';
      titleEl.style.flex = '';
      if (activeSessionTitleEditAgentId === agentId) {
        activeSessionTitleEditAgentId = null;
        updateTerminalContent();
      }
    }, (error) => {
      console.error(`[Office] Failed to save session title for ${officeId}/${agentId}:`, error);
      showClipboardToast(`Could not save session title: ${error instanceof Error ? error.message : String(error)}`, 'error');
    });
  }
}

function stopInteraction() {
  updateTerminalContent();
  updateStatusBar();
}

// ── Copilot Event Handlers ────────────────────────────────────────

if (window.copilotBridge) {

  // Sync the persisted YOLO flag to the PTY server before any terminal launches,
  // so new copilot sessions reflect the saved setting from cold boot.
  void window.copilotBridge.setYolo?.(isYoloEnabled()).then((result) => {
    if (!result.success) console.error('[Office] Failed to synchronize YOLO mode:', result.error);
  }).catch((error) => console.error('[Office] Failed to synchronize YOLO mode:', error));

  // Sync the persisted additional-parameters string for the same reason.
  window.copilotBridge.setAdditionalParams?.(getActiveAdditionalParams());

  window.copilotBridge.onCopilotToolStart((agentId, toolName, toolId, status, eventOfficeId) => {
    console.log(`[Office] Tool start: ${agentId} - ${toolName} - ${status}`);

    const officeId = eventOfficeId;
    if (!officeId) console.warn('[Notifications] Tool start missing office identity', { agentId });
    if (!officeId) return;

    // Guard: ignore events while agent is still starting (stale events from startup)
    const current = officeManager.getAgentStatus(officeId, agentId);
    if (current?.subState === 'starting') {
      console.log(`[Office] Ignoring tool_start for ${agentId} — still in starting state`);
      return;
    }

    const agentTools = getCurrentAgentTools(officeId);

    if (!agentTools.has(agentId)) {
      agentTools.set(agentId, []);
    }
    // FR-004: idempotent tool set — a duplicate/replayed tool_start for the same
    // toolId must not stack a second entry, or the resolved status would never
    // clear once its single completion arrives.
    const startResult = addActiveTool(agentTools.get(agentId)!, { toolId, name: toolName, status });
    if (!startResult.added) {
      console.log(`[Office] Ignoring duplicate tool_start for ${agentId} — toolId ${toolId} already active`);
      return;
    }
    agentTools.set(agentId, startResult.tools);

    // Track in recent actions history
    officeManager.pushRecentAction(officeId, agentId, toolName, 'started');
    // Persist last-activity time so the 'recent' agent sort survives restarts.
    recordAgentActivity(officeId, agentId);
    // Use tool status as task summary context
    if (status) {
      officeManager.setTaskSummary(officeId, agentId, status);
    }

    // Update agent status based on tool type
    if (isAskUserTool(toolName, status)) {
      officeManager.setAgentWaiting(officeId, agentId, 'ask_user');
      console.log(`[Office] Status: ${agentId} → waiting (ask_user)`);
      notifyAgent(officeId, agentId, 'askUser');
    } else {
      officeManager.setAgentThinking(officeId, agentId, `${toolName}`, 'tool_start');
      console.log(`[Office] Status: ${agentId} → thinking (${toolName})`);
      notifyAgent(officeId, agentId, 'toolStart', { toolName });
    }

    phaserGameRef?.events.emit('agent:tool:start', agentId, toolName, status);

    updateTerminalContent();
    updateStatusBar();
  });

  window.copilotBridge.onCopilotToolComplete((agentId, toolId, _success, eventOfficeId) => {
    console.log(`[Office] Tool complete: ${agentId} - ${toolId}`);
    // Drop any captured ask_user for this agent once its interaction resolves
    // (toolId-guarded so a stale completion can't wipe a newer question).
    clearPendingAskUser(agentId, toolId);

    const officeId = eventOfficeId;
    if (!officeId) console.warn('[Notifications] Tool completion missing office identity', { agentId });
    if (!officeId) return;
    const agentTools = getCurrentAgentTools(officeId);

    const tools = agentTools.get(agentId);
    if (tools) {
      // FR-004: ignore completions for a toolId we never tracked (stale, replayed,
      // or out-of-order event). Acting on it would fire a phantom completion
      // notification and recompute status off a tool set that never changed.
      const completeResult = removeCompletedTool(tools, toolId);
      if (!completeResult.completed) {
        console.log(`[Office] Ignoring tool_complete for ${agentId} — unknown toolId ${toolId}`);
        return;
      }
      const completedToolName = completeResult.completed.name || 'tool';
      const remaining = completeResult.tools;
      agentTools.set(agentId, remaining);

      // Track last completed action + recent actions history
      officeManager.setLastCompletedAction(officeId, agentId, completedToolName);
      officeManager.pushRecentAction(officeId, agentId, completedToolName, 'completed');
      notifyAgent(officeId, agentId, 'toolComplete', { toolName: completedToolName });

      // Update status based on remaining tools. Uses `nextSubStateAfterToolComplete`
      // to centralize the ask_user race-guard — see src/util/toolStatus.ts.
      const next = nextSubStateAfterToolComplete(remaining, completeResult.completed);
      if (next.kind === 'idle') {
        // Keep thinking while a turn is still settling; turn_end/sync will mark ready.
        const currentStatus = officeManager.getAgentStatus(officeId, agentId);
        if (currentStatus?.subState === 'thinking') {
          officeManager.setAgentThinking(officeId, agentId, currentStatus.thinkingDetail ?? 'Processing...', 'tool_complete_settling');
        } else {
          officeManager.setAgentReady(officeId, agentId, 'tool_complete');
        }
      } else if (next.kind === 'waiting') {
        // ask_user is still active — preserve waiting state even if other tools completed
        officeManager.setAgentWaiting(officeId, agentId, 'ask_user_race_guard');
      } else {
        officeManager.setAgentThinking(officeId, agentId, next.detail, 'tool_complete');
      }
    }

    phaserGameRef?.events.emit('agent:status:changed', agentId);
    updateTerminalContent();
    updateStatusBar();
  });

  // spec 017: capture the REAL ask_user question + options so the orchestrator can
  // report the actual question (US3) and answer it via the submit-answer channel
  // with the correct wasFreeform flag (US4). Fires for both node-pty and SDK backends.
  window.copilotBridge.onCopilotAskUser((agentId, toolId, requestId, question, options, freeform, officeId) => {
    if (!officeId) {
      console.warn('[Notifications] Question missing office identity', { agentId });
      return;
    }
    setPendingAskUser(agentId, {
      toolId,
      requestId,
      question,
      options: (options ?? []).map((o) => o.text),
      freeform,
    });
    // Also seed the captured question into the status task-summary so any surface
    // reading status (dashboards, awaiting list) shows the real question text.
    if (question?.trim()) {
      officeManager.setTaskSummary(officeId, agentId, question.trim());
    }
  });

  window.copilotBridge.onCopilotTurnEnd((agentId, eventOfficeId) => {
    console.log(`[Office] Turn end: ${agentId}`);
    const officeId = eventOfficeId;
    if (!officeId) console.warn('[Notifications] Turn end missing office identity', { agentId });
    if (officeId) {
      // FR-002 guard: a stray turn_end while the agent is still initializing must
      // not settle it to "done" — it hasn't produced a response yet. Startup
      // completion is owned by the ready signal / sweeper, not turn_end.
      const current = officeManager.getAgentStatus(officeId, agentId);
      if (current?.subState === 'starting') {
        console.log(`[Office] Ignoring turn_end for ${agentId} — still in starting state`);
        return;
      }
      const agentTools = getCurrentAgentTools(officeId);
      const activeTools = agentTools.get(agentId) || [];
      const waitingToolActive = activeTools.some(t => isAskUserTool(t.name, t.status));
      // Keep unresolved questions correlated until their matching completion arrives.
      officeManager.setTaskSummary(officeId, agentId, null);
      if (agentTools.has(agentId)) {
        agentTools.set(agentId, activeTools.filter(t => isAskUserTool(t.name, t.status)));
      }
      if (waitingToolActive) {
        officeManager.setAgentWaiting(officeId, agentId, 'turn_end_ask_user_active');
      } else {
        // Turn finished and no wait tool active: mark response done until user acknowledges.
        officeManager.setAgentDonePendingAck(officeId, agentId, 'turn_end');
      }
      notifyAgent(officeId, agentId, 'turnEnd');
    }
    phaserGameRef?.events.emit('agent:status:changed', agentId);
    updateTerminalContent();
    updateStatusBar();
  });

  window.copilotBridge.onCopilotTurnStart((agentId, eventOfficeId) => {
    console.log(`[Office] Turn start: ${agentId}`);
    const officeId = eventOfficeId;
    if (!officeId) console.warn('[Notifications] Turn start missing office identity', { agentId });
    if (!officeId) return;
    // Guard: ignore events while agent is still starting
    const current = officeManager.getAgentStatus(officeId, agentId);
    if (current?.subState === 'starting') {
      console.log(`[Office] Ignoring turn_start for ${agentId} — still in starting state`);
      return;
    }
    // Set task summary on turn start
    officeManager.setTaskSummary(officeId, agentId, 'Processing...');
    // Persist last-activity time so the 'recent' agent sort survives restarts.
    recordAgentActivity(officeId, agentId);
    officeManager.setAgentThinking(officeId, agentId, 'Processing...');
    console.log(`[Office] Status: ${agentId} → thinking (turn start)`);
    notifyAgent(officeId, agentId, 'turnStart');
    phaserGameRef?.events.emit('agent:status:changed', agentId);
    updateTerminalContent();
    updateStatusBar();
  });

  window.copilotBridge.onCopilotUserMessage((agentId) => {
    console.log(`[Office] User message: ${agentId}`);
    const officeId = officeManager.currentOfficeId;
    if (!officeId) return;
    // Guard: ignore events while agent is still starting
    const current = officeManager.getAgentStatus(officeId, agentId);
    if (current?.subState === 'starting') {
      console.log(`[Office] Ignoring user_message for ${agentId} — still in starting state`);
      return;
    }
    officeManager.setAgentThinking(officeId, agentId, 'Processing...');
    console.log(`[Office] Status: ${agentId} → thinking (user message)`);
    phaserGameRef?.events.emit('agent:status:changed', agentId);
    updateTerminalContent();
  });

  window.copilotBridge.onSessionMetaUpdated((agentId, meta, eventOfficeId) => {
    console.log(`[Office] Session meta updated for ${agentId}: "${meta.title}"${meta.sessionId ? ` (session ${meta.sessionId})` : ''}`);
    const officeId = officeManager.currentOfficeId || 'office-0';
    if (eventOfficeId && !officeManager.getOffice(eventOfficeId)) return;
    const revisionKey = `${eventOfficeId ?? officeId}:${agentId}`;
    titleEditRevisions.set(revisionKey, (titleEditRevisions.get(revisionKey) ?? 0) + 1);
    const voiceTarget = voiceController.state.target;
    if (voiceTarget?.agentId === agentId && voiceTarget.officeId === (eventOfficeId ?? officeId) &&
        meta.sessionId && meta.sessionId !== voiceTarget.sessionId) voiceController.cancel();
    if (eventOfficeId && eventOfficeId !== officeId) {
      // Another office's agent (e.g. native bridge /clear in a background office):
      // update that office's persisted cache without touching the current view.
      const otherOfficeMeta = getSessionMetaCacheForOffice(eventOfficeId);
      otherOfficeMeta[agentId] = meta;
      setSessionMetaCacheForOffice(eventOfficeId, otherOfficeMeta);
      return;
    }
    cachedSessionMeta[agentId] = meta;
    setSessionMetaCacheForOffice(officeId, cachedSessionMeta);
    fetchSessionMeta();
  });

  // Keep renderer status in sync with the real PTY lifecycle across ALL offices.
  // When a session exits, clear any stale 'active'/'Done' state so bring-online
  // and Teams no longer mistake a dead session for a live one (the desync that
  // stranded cross-office agents). The overlay/controller exit handlers only cover
  // the visible terminal's current office; this catches every office (e.g. a
  // Teams-bound agent in a non-current office whose session drops).
  window.copilotBridge.onTerminalExit((agentId, _exitCode, officeId) => {
    const oid = officeId ?? officeManager.currentOfficeId;
    if (voiceController.state.target?.officeId === oid && voiceController.state.target.agentId === agentId) {
      voiceController.cancel();
    }
    if (!oid) return;
    const status = officeManager.getAgentStatus(oid, agentId);
    if (status && status.state !== 'slacking') {
      officeManager.setAgentSlacking(oid, agentId, 'session_exit');
      phaserGameRef?.events.emit('agent:status:changed', agentId);
      updateStatusBar();
      updateTerminalContent();
    }
  });

  // Teams Remote Agents (011): surface service toasts (GC cleanup, auth/online).
  window.copilotBridge.onTeamsToast?.((toast: { level?: string; message?: string; durationMs?: number }) => {
    if (!toast?.message) return;
    const kind = toast.level === 'error' ? 'error' : toast.level === 'warn' ? 'error' : 'info';
    if (typeof toast.durationMs === 'number' && toast.durationMs > 0) {
      showClipboardToast(toast.message, kind, toast.durationMs);
    } else {
      showClipboardToast(toast.message, kind);
    }
  });

  // Terminal backend fallback notice (013): if a requested backend (default
  // native-bridge) couldn't load and we fell back to sdk, surface a toast.
  // Pull once on init (race-free: the server is ready before the window loads)
  // and also listen for a push (covers server respawn after a crash). Dedupe so
  // the two paths never double-toast for the same startup.
  let backendFallbackToastShown = false;
  const showBackendFallbackToast = (info: { name: string; requested: string; fellBack: boolean; reason?: string } | null) => {
    if (!info || !info.fellBack || backendFallbackToastShown) return;
    backendFallbackToastShown = true;
    const detail = info.reason ? ` (${info.reason})` : '';
    showClipboardToast(`Terminal: ${info.requested} unavailable — using ${info.name}${detail}`, 'error', 10_000);
  };
  window.copilotBridge.onBackendFallback?.((info) => showBackendFallbackToast(info));
  void window.copilotBridge.getBackendInfo?.().then((info) => showBackendFallbackToast(info));

  // Success notice (013): when the SDK control plane comes online for an office
  // (sdk host up + client attached, or native bridge connected), confirm it with
  // a toast. Emitted at most once per office by the server.
  window.copilotBridge.onBackendOnline?.((officeId: string, _backend: string) => {
    const officeName = officeManager.getOffice(officeId)?.config.name ?? officeId;
    onlineOffices.add(officeId);
    updateOfficeTabIndicators();
    showClipboardToast(`GitHub Copilot SDK server online for ${officeName}`, 'success', 10_000);
  });

  // Per-agent fallback notice (013): a specific agent was requested on ui-server
  // but its start failed and fell back to node-pty. Surface it so a broken SDK
  // attach is never silent.
  window.copilotBridge.onBackendSessionFallback?.((_officeId: string, agentId: string, reason: string) => {
    const agentName = getAgentConfig(agentId)?.name ?? agentId;
    const detail = reason ? ` (${reason})` : '';
    showClipboardToast(`${agentName}: UI-server unavailable — using node-pty${detail}`, 'error', 10_000);
  });

  // Teams Remote Agents (011): keep the dashboard tile buttons in sync with
  // the service's per-agent online state.
  window.copilotBridge.onTeamsStatusChanged?.(async (status) => {
    if (!status?.agentId) return;
    await officeManager.whenLoaded();
    const office = officeManager.getOffice(status.officeId)?.config;
    const teamsAgents = office ? syncedSpawnedListenerConfig(office, status) : null;
    if (teamsAgents && status.listenerConfig) officeManager.updateOffice(status.officeId, {
      teamsAgents,
      teamsListenerAssignments: { ...office?.teamsListenerAssignments, [status.agentId]: status.listenerConfig.threadUrl },
    });
    if (status.officeId !== officeManager.currentOfficeId) return;
    void refreshTeamsDashboardState();
  });

  // Initial load of the Teams feature flag + online set for the dashboard.
  void refreshTeamsDashboardState();

  window.copilotBridge.onTerminalPreloadStatus((agentId, status, eventOfficeId) => {
    console.log(`[Office] Preload status for ${agentId}: ${status}`);
    if (eventOfficeId === officeManager.currentOfficeId) agentPreloadStatus.set(agentId, status);

    const officeId = eventOfficeId;
    if (!officeId) console.warn('[Notifications] Preload event missing office identity', { agentId });
    if (officeId) {
      const current = officeManager.getAgentStatus(officeId, agentId);
      if (status === 'preloading') {
        if (!current || current.state === 'slacking') {
          officeManager.setAgentStarting(officeId, agentId, 'preload');
        }
      } else if (status === 'ready') {
        // This is the ONLY path allowed to transition out of starting state
        officeManager.setAgentReady(officeId, agentId, 'preload_ready');
        // A Teams-bound agent that just became ready can now be re-onlined — poke
        // the service so it posts the thread "reconnected" notice only once the
        // agent is actually up (not merely because its session id was persisted).
        if (officeId === officeManager.currentOfficeId && teamsFeatureEnabled && teamsBoundAgentIds.has(agentId)) {
          scheduleTeamsReconcile();
        }
        // Clear any stale tool state accumulated from historical events during startup
        const agentTools = getCurrentAgentTools(officeId);
        if (agentTools.has(agentId)) {
          agentTools.set(agentId, []);
        }
        notifyAgent(officeId, agentId, 'sessionReady');
      } else if (status === 'failed') {
        console.warn(`[Office] Preload FAILED for ${agentId}`);
        officeManager.setAgentError(officeId, agentId, 'Preload failed', 'preload_failed');
        notifyAgent(officeId, agentId, 'sessionError');
      }
    }

    phaserGameRef?.events.emit('agent:status:changed', agentId);
    updateStatusBar();
    updateTerminalContent();
  });

}

// ── Agent Status Sync ─────────────────────────────────────────────

/** Reconcile officeManager state with actual terminal server state. */
let syncInProgress = false;
let syncStartedAt = 0;
const SYNC_LOCK_TIMEOUT_MS = 15_000;
const STALE_IN_TURN_THINKING_TIMEOUT_MS = 90_000;
const THINKING_TO_READY_GRACE_MS = 7_000;
const SYNC_WAIT_POLL_MS = 50;

async function waitForSyncIdle(timeoutMs: number = SYNC_LOCK_TIMEOUT_MS): Promise<void> {
  const startedAt = Date.now();
  while (syncInProgress && (Date.now() - startedAt) < timeoutMs) {
    await new Promise<void>((resolve) => setTimeout(resolve, SYNC_WAIT_POLL_MS));
  }
}

async function syncAgentStatuses(force = false): Promise<void> {
  if (!window.copilotBridge) return;
  if (syncInProgress) {
    if (force) {
      await waitForSyncIdle();
      if (syncInProgress) {
        console.warn(`[Office] syncAgentStatuses lock held for >${SYNC_LOCK_TIMEOUT_MS / 1000}s during forced sync — force-releasing`);
        syncInProgress = false;
      }
    } else {
      // Safety net: if the lock has been held too long, force-release it.
      if (syncStartedAt && (Date.now() - syncStartedAt) > SYNC_LOCK_TIMEOUT_MS) {
        console.warn(`[Office] syncAgentStatuses lock held for >${SYNC_LOCK_TIMEOUT_MS / 1000}s — force-releasing`);
        syncInProgress = false;
      } else {
        return;
      }
    }
  }
  const officeId = officeManager.currentOfficeId;
  if (!officeId) return;
  syncInProgress = true;
  syncStartedAt = Date.now();
  try {
    const statuses = await window.copilotBridge.queryAgentStatuses(officeId);

    let changed = false;
    const STARTING_TIMEOUT_MS = 60_000; // 1 minute timeout for stuck starting state
    const now = Date.now();

    for (const agent of getCurrentAgents()) {
      const serverStatus = statuses[agent.id];
      const current = officeManager.getAgentStatus(officeId, agent.id);
      const activeTools = getCurrentAgentTools().get(agent.id) || [];
      const waitingToolActive = activeTools.some(t => isAskUserTool(t.name, t.status));
      const thinkingSince = current?.subState === 'thinking' ? current.activityStartTime : null;
      const thinkingAgeMs = thinkingSince ? (now - thinkingSince) : null;
      const staleInTurnThinking = Boolean(
        current?.subState === 'thinking'
        && thinkingSince
        && (now - thinkingSince) > STALE_IN_TURN_THINKING_TIMEOUT_MS
        && activeTools.length === 0
      );

      // Feature 002 (US2, C4/V4): only flip to error: 'Startup timed out' when
      // the underlying PTY is actually dead. If the PTY is alive the ready
      // signal just hasn't landed yet — recover to ready and log it.
      const decision = decideStartupTimeoutTransition({
        subState: current?.subState,
        activityStartTime: current?.activityStartTime,
        now,
        timeoutMs: STARTING_TIMEOUT_MS,
        serverAlive: serverStatus?.alive,
      });
      if (decision.kind === 'recover-to-ready') {
        console.warn(
          `[Office] Agent ${agent.id} stuck in starting past timeout but PTY alive — recovering to ready`,
        );
        officeManager.setAgentReady(officeId, agent.id);
        changed = true;
        continue;
      }
      if (decision.kind === 'transition-to-error') {
        console.warn(`[Office] Agent ${agent.id} stuck in starting for >${STARTING_TIMEOUT_MS / 1000}s — transitioning to error`);
        officeManager.setAgentError(officeId, agent.id, decision.reason);
        changed = true;
        continue;
      }

      if (serverStatus?.alive) {
        if (serverStatus.ready) {
          if (waitingToolActive) {
            // ask_user is active: always prefer waiting over thinking.
            if (!current || current.subState !== 'waiting') {
              officeManager.setAgentWaiting(officeId, agent.id);
              changed = true;
            }
          } else if (serverStatus.inTurn) {
            // Catch-up path for missed turn_start events while unfocused/backgrounded.
            // Preserve waiting state while a turn is open; don't force it back to thinking.
            if (staleInTurnThinking) {
              // Recovery path: if server inTurn is stale and there are no active tools for a long time,
              // clear the stuck thinking state so dashboard/status bar can recover.
              console.warn(`[Office] Agent ${agent.id} stale inTurn for >${STALE_IN_TURN_THINKING_TIMEOUT_MS / 1000}s — resetting to ready`);
              officeManager.setAgentReady(officeId, agent.id);
              changed = true;
            } else if (!current || (current.subState !== 'thinking' && current.subState !== 'waiting')) {
              officeManager.setTaskSummary(officeId, agent.id, 'Processing...');
              officeManager.setAgentThinking(officeId, agent.id, 'Processing...');
              changed = true;
            }
          // Agent is alive and ready — if we think it's slacking/starting/error, fix it
          } else if (!current || current.state === 'slacking' || current.subState === 'error') {
            changed = true;
            officeManager.setAgentReady(officeId, agent.id);
          } else if (current.subState === 'starting') {
            officeManager.setAgentReady(officeId, agent.id);
            changed = true;
          } else if (current.subState === 'waiting') {
            // A "Waiting on you" review persists STRICTLY until the user focuses
            // the terminal (acknowledges) — even if the session resurfaces as
            // alive+idle after a restart. Only clear it here when there's no
            // persisted review to honor. Real new activity still supersedes it
            // via setAgentThinking; focus still clears it via acknowledgement.
            if (!officeManager.getAgentReview(officeId, agent.id)) {
              officeManager.setAgentReady(officeId, agent.id);
              changed = true;
            }
          } else if (current.subState === 'thinking' && !serverStatus.inTurn) {
            // Avoid brief ready↔thinking flapping while turn/inTurn state propagates.
            if (thinkingAgeMs !== null && thinkingAgeMs < THINKING_TO_READY_GRACE_MS) {
              continue;
            }
            // Server says agent is idle (not in a turn) and grace elapsed:
            // recover from stuck thinking state (e.g. missed turn_end event).
            console.warn(`[Office] Agent ${agent.id} stuck in thinking but server reports idle — resetting to ready`);
            const agentTools = getCurrentAgentTools();
            if (agentTools.has(agent.id)) {
              agentTools.set(agent.id, []);
            }
            officeManager.setAgentReady(officeId, agent.id);
            changed = true;
          }
        } else {
          // Agent is alive but not yet ready — should be starting
          if (!current || current.state === 'slacking') {
            officeManager.setAgentStarting(officeId, agent.id);
            changed = true;
          }
        }
      } else {
        // Agent has no running PTY — should be slacking, UNLESS it carries an
        // unacknowledged persisted review (Done/Waiting restored from a prior
        // session). Keep the review visible until the user focuses the terminal;
        // live in-session exits still slack via the onTerminalExit handler.
        if (current && current.state === 'active' && !officeManager.getAgentReview(officeId, agent.id)) {
          officeManager.setAgentSlacking(officeId, agent.id);
          changed = true;
        }
      }
    }

    if (changed) {
      for (const agent of getCurrentAgents()) {
        phaserGameRef?.events.emit('agent:status:changed', agent.id);
      }
      updateTerminalContent();
      updateStatusBar();
    }
  } catch (e) {
    console.warn('[Office] Failed to sync agent statuses:', e);
  } finally {
    syncInProgress = false;
  }
}

// Initial sync on startup (replaces the old listActiveTerminals approach)
syncAgentStatuses();

// Periodic sync every 10 seconds to catch missed events and dead sessions
const STATUS_SYNC_INTERVAL_MS = 10_000;
setInterval(syncAgentStatuses, STATUS_SYNC_INTERVAL_MS);

function catchUpStatusViews(reason: string): void {
  console.log(`[Office] Status catch-up: ${reason}`);
  pendingStatusBarUpdate = false;
  pendingTerminalContentUpdate = false;
  updateStatusBarNow();
  updateTerminalContentNow();
  drawOverviewSprites();
  phaserGameRef?.events.emit('agent:status:changed');
  void reconnectAgentStatuses();
}

/**
 * Re-register all alive agents with the server so events flow again,
 * then reconcile renderer state. Call this after sleep/hibernate or
 * when statuses appear stale.
 */
async function reconnectAgentStatuses(): Promise<void> {
  if (!window.copilotBridge) return;
  const officeId = officeManager.currentOfficeId;
  if (!officeId) return;
  await waitForSyncIdle();
  try {
    const statuses = await window.copilotBridge.queryAgentStatuses(officeId);
    // Requirement: auto-start agents that have Teams remote on BEFORE reconnecting,
    // so their sessions are coming up and the Teams service can re-online them.
    // get-session-id alone returns the disk-persisted id, so we key off live
    // aliveness (queryAgentStatuses) and warm any bound agent that isn't running.
    try {
      const teamsRes = await window.copilotBridge.teamsStatus?.();
      if (teamsRes?.success && Array.isArray(teamsRes.bindings)) {
        for (const b of teamsRes.bindings as Array<{ officeId: string; agentId: string }>) {
          if (b.officeId !== officeId) continue;
          if (!statuses[b.agentId]?.alive) {
            await warmAgentSession(officeId, b.agentId).catch(() => {});
          }
        }
      }
    } catch { /* best-effort — Teams may be disabled */ }
    for (const [agentId, info] of Object.entries(statuses)) {
      if (info.alive) {
        await window.copilotBridge.terminalAttach(officeId, agentId).catch(() => {});
      }
    }
  } catch (e) {
    console.warn('[Office] Failed to reconnect agent viewers:', e);
  }
  // Sessions are back — poke the Teams service to reconcile now (instead of waiting
  // for its periodic tick) so per-agent Teams remote buttons reflect re-onlined
  // bindings promptly, then refresh the renderer's cached online set.
  try {
    await window.copilotBridge.teamsReconcile?.();
  } catch { /* best-effort */ }
  void refreshTeamsDashboardState();
  await syncAgentStatuses(true);
}

// ── Elapsed Time Ticker ─────────────────────────────────────────────
// Updates elapsed time displays on dashboard cards every second (DOM-only, no full re-render)
const ELAPSED_TICK_MS = 1000;
// Tracks the last emitted stall state per agent so the Phaser badge is only
// re-tweened when the stall state actually flips (FR-013).
const lastStalledState = new Map<string, boolean>();
setInterval(() => {
  const office = officeManager.currentOffice;
  if (!office) return;
  const now = Date.now();
  for (const agent of getCurrentAgents()) {
    const status = office.agents.get(agent.id);
    // Update elapsed time badge
    if (status?.activityStartTime) {
      if (status.subState === 'thinking' || status.subState === 'waiting' || status.subState === 'starting') {
        const el = document.querySelector(`[data-elapsed-agent="${agent.id}"]`) as HTMLElement | null;
        if (el) {
          el.textContent = `⏱ ${formatElapsed(status.activityStartTime)}`;
        }
      }
    }

    // ── Stall detection (FR-013) ──
    // computeStall is a pure read over status; it never mutates the state model.
    const stalled = computeStall(status, now).isStalled;
    // Dashboard card: toggle a data flag + class so the card can show the amber
    // treatment without a full re-render (and so tests can assert it).
    const card = document.querySelector(`.agent-card[data-agent="${agent.id}"]`) as HTMLElement | null;
    if (card) {
      card.classList.toggle('agent-stalled', stalled);
      card.dataset.stalled = stalled ? 'true' : 'false';
    }
    // Phaser badge: only signal on state change to avoid restarting the tween.
    if ((lastStalledState.get(agent.id) ?? false) !== stalled) {
      lastStalledState.set(agent.id, stalled);
      phaserGameRef?.events.emit('agent:stall', agent.id, stalled);
    }

    // Update relative timestamps in recent activity log
    const actionEls = document.querySelectorAll(`.agent-card[data-agent="${agent.id}"] [data-action-ts]`);
    actionEls.forEach(el => {
      const ts = parseInt((el as HTMLElement).dataset.actionTs || '0', 10);
      if (ts) {
        const timeSpan = el.querySelector('span:first-child') as HTMLElement | null;
        if (timeSpan) {
          timeSpan.textContent = formatRelativeTime(ts);
        }
      }
    });
  }
}, ELAPSED_TICK_MS);

// ── Status Bar ────────────────────────────────────────────────────

function updateStatusBarNow() {
  syncActiveRosterForCurrentOffice();
  const office = officeManager.currentOffice;
  // Count only agents on the current office roster. `office.agents` is a lazily
  // populated map that also retains entries for fleet subagents, unseated
  // reserves and prior rosters, so counting it directly inflates the totals.
  // Roster agents with no status entry yet are slacking.
  const agents = office
    ? getCurrentAgents().map(agent => office.agents.get(agent.id) ?? null)
    : [];
  const officeName = officeManager.currentOffice?.config.name || 'No Office';

  // Count per state
  const slackingCount = agents.filter(a => a?.state !== 'active').length;
  const startingCount = agents.filter(a => a?.subState === 'starting').length;
  const doneCount = agents.filter(a => a?.subState === 'ready' && isDonePendingAck(a)).length;
  const readyCount = agents.filter(a => a?.subState === 'ready' && !isDonePendingAck(a)).length;
  const waitingCount = agents.filter(a => a?.subState === 'waiting').length;
  const thinkingCount = agents.filter(a => a?.subState === 'thinking').length;
  const errorCount = agents.filter(a => a?.subState === 'error').length;

  const chip = (color: string, label: string) =>
    `<span style="display:inline-flex;align-items:center;margin-right:10px;padding:4px 11px;border-radius:999px;background:${color}1a;border:1px solid ${color}44;color:${color};font-weight:500;white-space:nowrap;">${label}</span>`;

  const html = `
    <span style="margin-right: 16px; color: #8fb7ff; font-weight: 600; letter-spacing: .3px;">🏢 ${officeName}</span>
    ${chip('#7a7a99', `💤 Slacking ${slackingCount}`)}
    ${chip('#ff9944', `🚀 Starting ${startingCount}`)}
    ${readyCount > 0 ? chip('#e6ebff', `📭 Ready ${readyCount}`) : ''}
    ${doneCount > 0 ? chip('#6d8bff', `📬 Done ${doneCount}`) : ''}
    ${chip('#50fa7b', `⚡ Thinking ${thinkingCount}`)}
    ${chip('#ffb86c', `⏳ Waiting ${waitingCount}`)}
    ${errorCount > 0 ? chip('#f4556a', `❌ Error ${errorCount}`) : ''}
    <span style="flex: 1;"></span>
    <button id="reset-sessions-btn" class="ui-btn ui-btn--danger" style="margin-right: 12px;">⟳ Reset All Sessions</button>
    <button id="reconnect-statuses-btn" class="ui-btn ui-btn--success" style="margin-right: 18px;">🔌 Re-connect Statuses</button>
    <span style="color: #5b5b78; font-size: 11px;">WASD: Walk | Shift: Run | Space: Talk | F10: Close terminal</span>
  `;

  if (html !== lastStatusBarHtml) {
    lastStatusBarHtml = html;
    statusBar.innerHTML = html;
    document.getElementById('reset-sessions-btn')?.addEventListener('click', async () => {
      const btn = document.getElementById('reset-sessions-btn') as HTMLButtonElement;
      if (btn) { btn.disabled = true; btn.textContent = '⟳ Resetting...'; }
      if (window.copilotBridge) {
        await window.copilotBridge.resetAllSessions(officeManager.currentOfficeId || 'office-0');
      }
      if (btn) { btn.disabled = false; btn.textContent = '⟳ Reset All Sessions'; }
    });
    document.getElementById('reconnect-statuses-btn')?.addEventListener('click', async () => {
      const btn = document.getElementById('reconnect-statuses-btn') as HTMLButtonElement;
      if (btn) { btn.disabled = true; btn.textContent = '🔌 Reconnecting...'; }
      await reconnectAgentStatuses();
      if (btn) { btn.disabled = false; btn.textContent = '🔌 Re-connect Statuses'; }
    });
  }
}

setupTerminalClickHandler();

type FleetDeployRequest = { officeName: string; prompt: string; sourceOfficeId: string; resolve?: () => void };
type FleetStatusSummary = { total: number; completed: number; failed: number; active: number };

function onAgentSessionClosed(agentId: string): void {
  const officeId = officeManager.currentOfficeId;
  if (officeId) officeManager.setAgentSlacking(officeId, agentId, 'session_closed');
  phaserGameRef?.events.emit('agent:status:changed', agentId);
  updateTerminalContent();
  updateStatusBar();
}

function onAgentStatusChanged(): void {
  updateTerminalContent();
  updateStatusBar();
  updateOfficeTabIndicators();
}

function onAgentReattached(agentId: string): void {
  console.log(`[Office] Agent reattached: ${agentId}`);
  void syncAgentStatuses();
}

async function onFleetOfficeCreated(officeId: string, sourceOfficeId?: string): Promise<void> {
  console.log(`[Office] Fleet V-Team office created: ${officeId} (source: ${sourceOfficeId ?? 'none'})`);

  // Transfer Arthur's meeting session to the fleet office so it's accessible there
  if (sourceOfficeId && window.copilotBridge?.transferSession) {
    try {
      const result = await window.copilotBridge.transferSession(sourceOfficeId, officeId, ARCHITECT_AGENT_ID);
      console.log(`[Office] Arthur session transfer: ${result.success ? 'OK' : result.error ?? 'failed'}`);
    } catch (e) {
      console.warn('[Office] Failed to transfer Arthur session:', e);
    }
  }

  // Tell OfficeScene the source office for FleetTracker attach
  if (sourceOfficeId) {
    phaserGameRef?.events.emit('fleet:source-office', { sourceOfficeId });
  }

  switchToOffice(officeId);
}

async function onFleetDeployRequested(data: FleetDeployRequest): Promise<void> {
  console.log(`[Fleet] Deploy requested: "${data.officeName}" from office ${data.sourceOfficeId}`);

  // 1. Create a new fleet-vteam office
  const fleetOffice = officeManager.createOffice(data.officeName, '.', 'fleet-vteam');
  const officeId = fleetOffice.config.id;
  console.log(`[Fleet] Created fleet office: ${officeId}`);

  // 2. Transfer Arthur's session from the source office to the fleet office
  if (window.copilotBridge?.transferSession) {
    try {
      const result = await window.copilotBridge.transferSession(data.sourceOfficeId, officeId, ARCHITECT_AGENT_ID);
      console.log(`[Fleet] Arthur session transfer: ${result.success ? 'OK' : 'failed'}`, result);
    } catch (e) {
      console.warn('[Fleet] Failed to transfer Arthur session:', e);
    }
  } else {
    console.warn('[Fleet] copilotBridge.transferSession not available');
  }

  // 3. Signal MeetingScene that transfer is done (so it can safely exitMeeting)
  data.resolve?.();

  // 4. Tell OfficeScene the source office and fleet prompt.
  //    The /fleet command will be sent from OfficeScene.initFleetPipeline() AFTER
  //    the terminal viewer is attached — avoids the race with session transfer.
  phaserGameRef?.events.emit('fleet:source-office', { sourceOfficeId: data.sourceOfficeId, prompt: data.prompt });

  // 5. Switch to the new fleet office (triggers OfficeScene rebuildLayout)
  switchToOffice(officeId);
}

function onFleetStatus(status: FleetStatusSummary): void {
  const subtitle = document.getElementById('terminal-subtitle');
  if (subtitle && officeManager.currentOffice?.config.layout === 'fleet-vteam') {
    subtitle.textContent = `Fleet: ${status.active} active · ${status.completed} done · ${status.failed} failed / ${status.total} total`;
  }
  updateTerminalContent();
}

function onFleetComplete(): void {
  console.log('[Fleet] All sub-agents complete');
  const subtitle = document.getElementById('terminal-subtitle');
  if (subtitle) {
    subtitle.textContent = '✅ Fleet complete!';
  }
  updateTerminalContent();
}

let officePanelListenersBound = false;

function bindOfficePanelListeners(): void {
  if (officePanelListenersBound) return;
  officePanelListenersBound = true;

  // Focus the Phaser canvas when clicking the game pane so keyboard input works
  officePanel.addEventListener('click', () => {
    const canvas = officePanel.querySelector('canvas');
    canvas?.focus();
  });

  // Clicking the game panel should blur the terminal (DOM-level, bypasses Phaser input)
  officePanel.addEventListener('mousedown', () => {
    if (isMobileModeActive()) return;
    console.log('[main] game panel mousedown — emitting game:panel:clicked');
    phaserGameRef?.events.emit('game:panel:clicked');
  });
}

function getPhaserDimensions(): { width: number; height: number } {
  return {
    width: officePanel.clientWidth || window.innerWidth / 2,
    height: officePanel.clientHeight || window.innerHeight,
  };
}

function bindPhaserEventListeners(game: Phaser.Game): void {
  // Once Phaser boots and textures are ready, draw sprites for the overview cards
  game.events.once('ready', () => {
    drawOverviewSprites();
    game.events.emit('layout:change', { layoutKey: currentResponsiveLayout });
  });

  game.events.on('agent:session:closed', onAgentSessionClosed);
  game.events.on('agent:status:changed', onAgentStatusChanged);
  game.events.on('agent:reattached', onAgentReattached);
  game.events.on('bgm:started', onBgmStarted);
  game.events.on('fleet:office:created', onFleetOfficeCreated);
  game.events.on('fleet:deploy-requested', onFleetDeployRequested);
  game.events.on('fleet:status', onFleetStatus);
  game.events.on('fleet:complete', onFleetComplete);
}

function ensurePhaserGame(): void {
  if (phaserGameRef) return;

  const { width, height } = getPhaserDimensions();
  const game = new Phaser.Game({
    type: Phaser.AUTO,
    parent: officePanel,
    width,
    height,
    backgroundColor: '#1a1a2e',
    physics: { default: 'arcade', arcade: { debug: false } },
    scene: [BootScene, OfficeScene, MeetingScene],
  });
  phaserGameRef = game;
  // Diagnostic / e2e handle: exposes the Phaser.Game instance under a stable
  // window key so Playwright specs (and devtools sessions) can dispatch
  // `game.events` without screen coordinate scripting. Read-only consumer
  // convention — never assigned to from inside the app.
  (window as unknown as { __phaserGame?: Phaser.Game }).__phaserGame = game;
  bindPhaserEventListeners(game);
}

function teardownPhaserGame(): void {
  if (!phaserGameRef) return;
  const game = phaserGameRef;
  phaserGameRef = undefined;
  try {
    game.destroy(true);
  } catch (error) {
    console.warn('[main] Failed to destroy Phaser game cleanly:', error);
  }
  delete (window as unknown as { __phaserGame?: Phaser.Game }).__phaserGame;
  officePanel.innerHTML = '';
}

bindOfficePanelListeners();

// User-reported 2026-06-12: when durable persistence load completes AFTER
// the initial fetchSessionMeta() call (the common case on cold boot because
// localStorage hydrates synchronously but the file load is async), the
// renderer is left with cachedSessionMeta keyed for the WRONG office.
// Clicking the tab for the newly-current office is a no-op (id already
// matches), so the cache never refills and the dashboard shows
// "Untitled session" for every agent even though the metadata is on disk
// and the bridge returns it correctly.
//
// Wire officeManager.onOfficesUpdated to re-render tabs and re-fetch the
// session meta cache for whatever currentOfficeId became after the durable
// load applied. Defensive: also run a roster sync + status bar update so
// any other UI bound to office state catches up in one go.
officeManager.onOfficesUpdated = () => {
  syncActiveRosterForCurrentOffice();
  renderOfficeTabs();
  fetchSessionMeta();
  updateTerminalContent();
  updateStatusBar();
  // Spec 009 (US1): cold-launch trigger for auto-startup. Runs as the LAST
  // step in this callback so cachedSessionMeta is fresh-ish (fetchSessionMeta
  // is fire-and-forget but the cached-meta synchronous path above already
  // hydrated the renderer for the current office). The coordinator
  // re-checks per-agent session IDs via the async getSessionId bridge, so
  // even if cachedSessionMeta is briefly stale the qualifying filter is
  // correct.
  void autoStartCoordinator.tryWarmCurrentOffice();
  // Warm every persisted Teams-bound agent across ALL offices (once per app
  // session), so bound agents in non-current offices come online at launch
  // instead of only when their tab is visited.
  void warmAllTeamsBoundAgents();
  // Flagged ("Needs attention") agents are warmed too, throttled to a few at a time.
  void warmAllFlaggedAgents();
};

// Foreground catch-up: ensure dashboard + scene badges refresh immediately after backgrounding.
window.addEventListener('focus', () => {
  catchUpStatusViews('window focus');
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    catchUpStatusViews('document visible');
  }
});

syncActiveRosterForCurrentOffice();
applyAppMode(appMode, { force: true, refreshTabs: false });
fetchSessionMeta();
