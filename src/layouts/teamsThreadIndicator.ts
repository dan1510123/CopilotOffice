import type { DashboardRenderContext } from './types';

export function isAgentConfiguredListener(
  officeConfig: { teamsListener?: boolean; teamsAgents?: Record<string, { threadUrl?: string }> } | undefined,
  agentId: string | null | undefined,
): boolean {
  if (!officeConfig?.teamsListener || !agentId) return false;
  return !!officeConfig.teamsAgents?.[agentId]?.threadUrl?.trim();
}

export function teamsThreadIndicator(ctx: DashboardRenderContext, agentId: string): string {
  if (!ctx.teamsEnabled) return '';
  const online = ctx.teamsOnlineAgentIds?.has(agentId) ?? false;
  const paused = !ctx.office?.config.teamsListener && !!ctx.teamsPaused && (online || !!ctx.teamsBoundAgentIds?.has(agentId));
  if (!online && !paused) return '';
  const health = ctx.teamsHealthByAgent?.get(agentId);
  const reconnecting = !paused && health !== undefined && health !== 'connected';
  const label = paused ? 'Teams thread paused' : reconnecting ? 'Teams thread reconnecting' : 'Teams thread connected';
  const color = paused || reconnecting ? '#d99b42' : '#54bd83';
  return `<span class="teams-thread-indicator" title="${label}" style="display:inline-flex;align-items:center;gap:4px;color:var(--co-text-secondary);font-size:10px;line-height:1.3;">
    <span aria-hidden="true" style="width:7px;height:7px;border-radius:50%;background:${color};flex-shrink:0;"></span>${label}
  </span>`;
}
