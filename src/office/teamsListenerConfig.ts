import type { OfficeConfig } from './officeManager';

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
  };
}
