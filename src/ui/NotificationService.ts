// NotificationService — central dispatch for all agent notifications
// Handles settings lookup, deduplication, message formatting, and routing

import {
  type NotificationEventType,
  type NotificationSettings,
  loadNotificationSettings,
  saveNotificationSettings,
} from '../config/notifications';
import { STATUS_PRESENTATION, type StatusKey } from '../config/agentStatusPresentation';
import { ToastNotificationManager } from './ToastNotification';
import type { NotificationTarget } from '../util/notificationTarget';

/**
 * Maps status-bearing notification events to their canonical status key so the toast
 * and OS notification use the same icon/color as the sprite badge and dashboards
 * (spec 014 FR-007). Events that don't correspond to a status state map to null.
 */
const EVENT_STATUS_KEY: Record<NotificationEventType, StatusKey | null> = {
  turnEnd: 'done',
  askUser: 'waiting',
  turnStart: 'thinking',
  toolStart: 'thinking',
  toolComplete: null,
  sessionReady: 'ready',
  sessionError: 'error',
};

export interface NotifyContext {
  toolName?: string;
}

interface AgentInfo {
  name: string;
  color: number; // hex like 0x4488cc
}

type AgentResolver = (agentId: string, officeId: string) => AgentInfo | undefined;

export class NotificationService {
  private settings: NotificationSettings;
  private dedupeMap = new Map<string, number>(); // key → last-notified timestamp
  private toastManager: ToastNotificationManager;
  private resolveAgent: AgentResolver;
  private onClickAgent?: (target: NotificationTarget) => void;

  constructor(
    toastManager: ToastNotificationManager,
    resolveAgent: AgentResolver,
    onClickAgent?: (target: NotificationTarget) => void,
  ) {
    this.settings = loadNotificationSettings();
    this.toastManager = toastManager;
    this.resolveAgent = resolveAgent;
    this.onClickAgent = onClickAgent;
  }

  /** Reload settings from localStorage (call after settings UI saves). */
  reloadSettings(): void {
    this.settings = loadNotificationSettings();
  }

  /** Get current settings (for the settings UI). */
  getSettings(): NotificationSettings {
    return this.settings;
  }

  /** Update and persist settings. */
  updateSettings(settings: NotificationSettings): void {
    this.settings = settings;
    saveNotificationSettings(settings);
  }

  /** Settings previews have no agent destination and must not navigate. */
  preview(): void {
    this.toastManager.show({
      agentId: 'notification-preview',
      agentName: 'Notifications',
      agentColor: STATUS_PRESENTATION.done.colorHex,
      message: 'Notification preview',
    });
  }

  /**
   * Send a notification for an agent event.
   * @param target - The office and agent that triggered the event
   * @param eventType - Which event occurred
   * @param context - Optional context (e.g., toolName)
   * @param selectedTarget - Currently selected office and agent (skip if same)
   */
  notify(
    target: NotificationTarget,
    eventType: NotificationEventType,
    context?: NotifyContext,
    selectedTarget?: NotificationTarget | null,
  ): void {
    const { officeId, agentId } = target;
    // Skip if this agent is currently selected (user is already looking at it)
    if (agentId === selectedTarget?.agentId && officeId === selectedTarget.officeId) return;

    const eventConfig = this.settings.events[eventType];
    if (!eventConfig || !eventConfig.enabled) return;

    // Deduplication check
    const dedupeKey = JSON.stringify([officeId, agentId, eventType]);
    const now = Date.now();
    const lastNotified = this.dedupeMap.get(dedupeKey);
    if (lastNotified && now - lastNotified < this.settings.dedupeWindowMs) {
      return;
    }
    this.dedupeMap.set(dedupeKey, now);

    // Resolve agent info
    const agent = this.resolveAgent(agentId, officeId);
    if (!agent) return;

    // Format message
    const message = this.formatMessage(eventConfig.message, agent.name, context);
    const colorHex = '#' + agent.color.toString(16).padStart(6, '0');

    // Canonical status presentation for this event (shared with badge/dashboards).
    const statusKey = EVENT_STATUS_KEY[eventType];
    const statusPres = statusKey ? STATUS_PRESENTATION[statusKey] : undefined;

    // Toast notification
    if (eventConfig.toast) {
      this.toastManager.show({
        agentId,
        agentName: agent.name,
        agentColor: colorHex,
        message,
        onClick: () => this.onClickAgent?.({ officeId, agentId }),
        statusIcon: statusPres?.icon,
        statusColorHex: statusPres?.colorHex,
      });
    }

    // Native OS notification — lead with the canonical status icon when available.
    if (eventConfig.osNotification) {
      const titlePrefix = statusPres?.icon ?? '🏢';
      void window.copilotBridge?.showNativeNotification(
        `${titlePrefix} ${agent.name}`,
        message,
        { officeId, agentId },
      ).then(result => {
        if (!result.success) console.warn('[Notifications] Native notification unavailable', { officeId, agentId });
      }).catch(error => console.error('[Notifications] Native notification failed', { officeId, agentId }, error));
    }
  }

  private formatMessage(template: string, agentName: string, context?: NotifyContext): string {
    let msg = template.replace(/\{agent\}/g, agentName);
    if (context?.toolName) {
      msg = msg.replace(/\{tool\}/g, context.toolName);
    } else {
      // Remove unreplaced {tool} placeholders gracefully
      msg = msg.replace(/\{tool\}/g, 'a tool');
    }
    return msg;
  }

  /** Periodically clean stale dedup entries (call sparingly). */
  cleanDedupeMap(): void {
    const now = Date.now();
    const cutoff = this.settings.dedupeWindowMs * 2;
    for (const [key, ts] of this.dedupeMap) {
      if (now - ts > cutoff) {
        this.dedupeMap.delete(key);
      }
    }
  }

  destroy(): void {
    this.dedupeMap.clear();
  }
}
