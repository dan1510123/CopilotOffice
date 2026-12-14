import type { OfficeConfig, TeamsAgentConfig } from './officeManager';
import type { OnlineAgentStatus } from '../../electron/teams/types';

export function syncedSpawnedListenerConfig(
  office: OfficeConfig,
  status: Pick<OnlineAgentStatus, 'officeId' | 'agentId' | 'online' | 'listenerConfig'>,
): Record<string, TeamsAgentConfig> | null {
  const config = status.listenerConfig;
  if (office.id !== status.officeId || !office.teamsListener || !status.online
    || !config?.spawnedFromChannelListener || !config.threadUrl) return null;
  if (office.teamsListenerAssignments?.[status.agentId] === config.threadUrl) return null;
  const updated = { ...config, keywords: [...config.keywords] };
  return { ...office.teamsAgents, [status.agentId]: updated };
}

export function mergeListenerEdits(
  latest: Record<string, TeamsAgentConfig>,
  edited: Record<string, TeamsAgentConfig>,
  editedAgentIds: ReadonlySet<string>,
  original: Record<string, TeamsAgentConfig> = latest,
): Record<string, TeamsAgentConfig> {
  const merged = { ...latest };
  for (const agentId of editedAgentIds) {
    if (latest[agentId]?.threadUrl !== original[agentId]?.threadUrl) {
      throw new Error('Listener assignments changed while settings were open. Reopen Configure Listeners and try again.');
    }
    const config = edited[agentId];
    if (config) {
      merged[agentId] = {
        ...config,
        spawnedFromChannelListener: latest[agentId]?.spawnedFromChannelListener
          && latest[agentId].threadUrl === config.threadUrl ? true : undefined,
      };
    } else {
      delete merged[agentId];
    }
  }
  return merged;
}

export function listenerRegistration(
  office: Pick<OfficeConfig, 'teamsListener' | 'teamsAgents'> | null | undefined,
  agentId: string,
): {
  listener?: boolean;
  threadUrl?: string;
  keywords?: string[];
  keywordGatingEnabled?: boolean;
  ackDisabled?: boolean;
  initMessageDisabled?: boolean;
  initialPrompt?: string;
  spawnedFromChannelListener?: boolean;
} {
  if (!office?.teamsListener) return {};
  const config = office.teamsAgents?.[agentId];
  return {
    listener: true,
    threadUrl: config?.threadUrl,
    keywords: config?.keywords,
    keywordGatingEnabled: config?.keywordGatingEnabled,
    ackDisabled: config?.ackDisabled,
    initMessageDisabled: config?.initMessageDisabled,
    initialPrompt: config?.initialPrompt,
    ...(config?.spawnedFromChannelListener ? { spawnedFromChannelListener: true } : {}),
  };
}
