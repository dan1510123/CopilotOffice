export interface NotificationTarget {
  officeId: string;
  agentId: string;
}

export function isNotificationTarget(value: unknown): value is NotificationTarget {
  if (!value || typeof value !== 'object') return false;
  return 'officeId' in value && typeof value.officeId === 'string' && value.officeId.trim().length > 0 &&
    'agentId' in value && typeof value.agentId === 'string' && value.agentId.trim().length > 0;
}
