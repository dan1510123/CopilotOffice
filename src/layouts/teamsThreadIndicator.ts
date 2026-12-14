import type { DashboardRenderContext } from './types';

export type TeamsListenerVisualState = 'connected' | 'reconnecting' | null;

export function isAgentConfiguredListener(
  officeConfig: { teamsListener?: boolean; teamsAgents?: Record<string, { threadUrl?: string }> } | undefined,
  agentId: string | null | undefined,
): boolean {
  if (!officeConfig?.teamsListener || !agentId) return false;
  return !!officeConfig.teamsAgents?.[agentId]?.threadUrl?.trim();
}

export function resolveTeamsListenerVisualState(
  params: {
    teamsEnabled?: boolean;
    officeConfig?: { teamsListener?: boolean };
    teamsOnlineAgentIds?: ReadonlySet<string>;
    teamsHealthByAgent?: ReadonlyMap<string, 'connected' | 'disconnected' | 'error'>;
  },
  agentId: string,
): TeamsListenerVisualState {
  if (!params.teamsEnabled || !params.officeConfig?.teamsListener) return null;
  if (!(params.teamsOnlineAgentIds?.has(agentId) ?? false)) return null;
  const health = params.teamsHealthByAgent?.get(agentId);
  return health !== undefined && health !== 'connected' ? 'reconnecting' : 'connected';
}

export function teamsListenerAvatarPip(ctx: DashboardRenderContext, agentId: string): string {
  const state = resolveTeamsListenerVisualState(
    {
      teamsEnabled: ctx.teamsEnabled,
      officeConfig: ctx.office?.config,
      teamsOnlineAgentIds: ctx.teamsOnlineAgentIds,
      teamsHealthByAgent: ctx.teamsHealthByAgent,
    },
    agentId,
  );
  if (!state) return '';
  const reconnecting = state === 'reconnecting';
  const title = reconnecting ? 'Teams Listening (reconnecting)' : 'Teams Listening';
  const bg = reconnecting ? '#b45309' : '#5b5fc7';
  const glow = reconnecting ? 'rgba(245, 158, 11, 0.5)' : 'rgba(91, 95, 199, 0.7)';
  const ring = reconnecting ? '#f59e0b' : '#2dd4bf';
  return `<div class="teams-listener-pip" data-listener-state="${state}" title="${title}" aria-label="${title}" style="background:${bg};box-shadow:0 0 8px ${glow};--listener-pip-ring:${ring};">
    <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M4 14v-2a8 8 0 0 1 16 0v2" />
      <rect x="3" y="13" width="4" height="6" rx="1.5" fill="#ffffff" stroke="none" />
      <rect x="17" y="13" width="4" height="6" rx="1.5" fill="#ffffff" stroke="none" />
    </svg>
  </div>`;
}

export function drawPixelHeadsetOverlay(
  ctx: CanvasRenderingContext2D | null,
  state: TeamsListenerVisualState,
): void {
  if (!ctx || !state) return;
  const led = state === 'reconnecting' ? '#f59e0b' : '#2dd4bf';
  // Headband arch over top of hair
  ctx.fillStyle = '#6264a7';
  ctx.fillRect(10, 1, 12, 2);
  ctx.fillStyle = '#8b8dff';
  ctx.fillRect(12, 1, 8, 1);
  // Side arms
  ctx.fillStyle = '#6264a7';
  ctx.fillRect(8, 2, 2, 6);
  ctx.fillRect(22, 2, 2, 6);
  // Earcups
  ctx.fillStyle = '#3b3d73';
  ctx.fillRect(7, 7, 3, 6);
  ctx.fillRect(22, 7, 3, 6);
  // Glowing earcup LEDs
  ctx.fillStyle = led;
  ctx.fillRect(7, 9, 1, 2);
  ctx.fillRect(24, 9, 1, 2);
  // Subtle mic boom
  ctx.fillStyle = '#475569';
  ctx.fillRect(19, 13, 4, 1);
  ctx.fillStyle = led;
  ctx.fillRect(18, 13, 1, 1);
}

export function teamsThreadIndicator(ctx: DashboardRenderContext, agentId: string): string {
  if (!ctx.teamsEnabled) return '';
  const online = ctx.teamsOnlineAgentIds?.has(agentId) ?? false;
  const paused = !ctx.office?.config.teamsListener && !!ctx.teamsPaused && (online || !!ctx.teamsBoundAgentIds?.has(agentId));
  if (!online && !paused) return '';
  const health = ctx.teamsHealthByAgent?.get(agentId);
  const reconnecting = !paused && health !== undefined && health !== 'connected';
  const configuredUrl = ctx.office?.config.teamsListener
    ? ctx.office.config.teamsAgents?.[agentId]?.threadUrl?.trim()
    : '';
  const target = /\/l\/channel\//i.test(configuredUrl ?? '') ? 'channel' : 'thread';
  const label = paused
    ? 'Teams thread paused'
    : reconnecting
      ? `Teams ${target} reconnecting`
      : `Teams ${target} connected`;
  const color = paused || reconnecting ? '#d99b42' : '#54bd83';
  return `<span class="teams-thread-indicator" title="${label}" style="display:inline-flex;align-items:center;gap:4px;color:var(--co-text-secondary);font-size:10px;line-height:1.3;">
    <span aria-hidden="true" style="width:7px;height:7px;border-radius:50%;background:${color};flex-shrink:0;"></span>${label}
  </span>`;
}
