// OfficeListenerOverlay — dedicated DOM-modal panel for per-agent Teams listener
// settings (spec 023). Opens from Office Settings so listener configuration has
// room for all agents without cramped scrolling.
//
// Focus contract: wires onOpen / onClose to InputManager via settings:open /
// settings:close and uses ZIndex.TEAMS_SETTINGS.

import { ZIndex } from '../config/zIndex';
import type { OfficeConfig, TeamsAgentConfig } from '../office/officeManager';
import { buildAgentCatalog } from '../office/agentCatalog';
import { injectUiKit, uiButtonClass } from './uiKit';

export interface OfficeListenerOverlayCallbacks {
  onOpen?: () => void;
  onClose?: () => void;
  onSaved?: (officeId: string, teamsAgents: Record<string, TeamsAgentConfig>) => void;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export class OfficeListenerOverlay {
  private overlay: HTMLDivElement | null = null;
  private keydownHandler: ((e: KeyboardEvent) => void) | null = null;

  constructor(private readonly callbacks: OfficeListenerOverlayCallbacks = {}) {}

  isOpen(): boolean {
    return this.overlay !== null;
  }

  open(office: OfficeConfig): void {
    if (this.overlay) this.close();

    this.callbacks.onOpen?.();
    injectUiKit();

    this.overlay = document.createElement('div');
    this.overlay.id = 'office-listener-overlay';
    this.overlay.style.cssText = `
      position: fixed; inset: 0; background: var(--co-bg-overlay-scrim);
      z-index: ${ZIndex.TEAMS_SETTINGS};
      display: flex; align-items: center; justify-content: center;
      font-family: 'Cascadia Code', Consolas, monospace;
    `;
    this.overlay.addEventListener('mousedown', (e) => {
      if (e.target === this.overlay) this.close();
    });

    const panel = document.createElement('div');
    panel.style.cssText = `
      background: var(--co-bg-panel); border: 2px solid var(--co-border); border-radius: 12px;
      width: min(820px, 92vw); max-height: 85vh; color: var(--co-text);
      display: flex; flex-direction: column; overflow: hidden;
      box-shadow: 0 16px 48px rgba(0,0,0,0.6);
    `;
    panel.addEventListener('mousedown', (e) => e.stopPropagation());

    const existingTeamsAgents = office.teamsAgents ?? {};
    const agentCatalog = buildAgentCatalog([office]);
    const agentNames = new Map(agentCatalog.map((agent) => [agent.agentId, agent.name]));
    const seatedIds = agentCatalog
      .filter((agent) => agent.source === 'idle-seated')
      .map((agent) => agent.agentId);
    const listenerAgentIds = Array.from(new Set([...seatedIds, ...Object.keys(existingTeamsAgents)]));

    const rowsHtml = listenerAgentIds.length > 0
      ? listenerAgentIds.map((aid) => {
          const cfg = existingTeamsAgents[aid];
          const threadVal = escapeHtml(cfg?.threadUrl ?? '');
          const kwVal = escapeHtml((cfg?.keywords ?? []).join(', '));
          const gating = cfg?.keywordGatingEnabled ?? false;
          const ackDisabled = cfg?.ackDisabled ?? false;
          const initMessageDisabled = cfg?.initMessageDisabled ?? false;
          const rawUrl = cfg?.threadUrl?.trim() ?? '';
          const configured = !!rawUrl;
          const isChannelUrl = /\/l\/channel\//i.test(rawUrl);
          const statusBadge = configured
            ? `<span style="font-size: 10px; color: #54bd83; white-space: nowrap;">● ${isChannelUrl ? 'Channel set' : 'Thread set'}</span>`
            : '<span style="font-size: 10px; color: var(--co-text-muted); white-space: nowrap;">Not set</span>';
          const name = agentNames.get(aid);
          return `
            <div class="osp-ta-row" data-agent="${escapeHtml(aid)}" style="
              background: var(--co-bg-raised); border: 1px solid var(--co-border);
              border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 8px;
            ">
              <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
                <div style="font-size: 12px; font-weight: 600; color: var(--co-text-strong); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                  ${name ? `${escapeHtml(name)} <span style="font-weight: 400; color: var(--co-text-muted);">(${escapeHtml(aid)})</span>` : escapeHtml(aid)}
                </div>
                ${statusBadge}
              </div>
              <div>
                <div style="font-size: 10px; color: var(--co-text-muted); margin-bottom: 3px;">Teams thread or channel link</div>
                <input class="osp-ta-thread" type="text" value="${threadVal}" placeholder="https://teams.microsoft.com/l/message/... or .../l/channel/..." style="
                  width: 100%; padding: 6px 8px; background: var(--co-bg-inset); border: 1px solid var(--co-border);
                  border-radius: 6px; color: var(--co-text-strong); font-family: inherit; font-size: 11px; box-sizing: border-box;
                " />
              </div>
              <div>
                <div style="font-size: 10px; color: var(--co-text-muted); margin-bottom: 3px;">Keywords (comma-separated)</div>
                <input class="osp-ta-keywords" type="text" value="${kwVal}" placeholder="bug, help, deploy" style="
                  width: 100%; padding: 6px 8px; background: var(--co-bg-inset); border: 1px solid var(--co-border);
                  border-radius: 6px; color: var(--co-text-secondary); font-family: inherit; font-size: 11px; box-sizing: border-box;
                " />
              </div>
              <div style="display: flex; gap: 14px; align-items: center; flex-wrap: wrap; padding-top: 2px;">
                <label title="Only respond when a message matches one of the keywords" style="font-size: 11px; color: var(--co-text-secondary); display: flex; gap: 5px; align-items: center; cursor: pointer;">
                  <input class="osp-ta-gating" type="checkbox"${gating ? ' checked' : ''} /> gate
                </label>
                <label title="Skip posting the plain 'ack' reply when a message is received" style="font-size: 11px; color: var(--co-text-secondary); display: flex; gap: 5px; align-items: center; cursor: pointer;">
                  <input class="osp-ta-ack-disabled" type="checkbox"${ackDisabled ? ' checked' : ''} /> no ack
                </label>
                <label title="Skip posting the initial 'is now online' announcement when connecting" style="font-size: 11px; color: var(--co-text-secondary); display: flex; gap: 5px; align-items: center; cursor: pointer;">
                  <input class="osp-ta-init-disabled" type="checkbox"${initMessageDisabled ? ' checked' : ''} /> no init
                </label>
              </div>
            </div>`;
        }).join('')
      : '<div style="font-size: 12px; color: var(--co-text-muted); padding: 12px 0;">No agents seated in this office yet.</div>';

    panel.innerHTML = `
      <div style="padding: 18px 22px 14px; border-bottom: 1px solid var(--co-border); display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;">
        <div>
          <h2 style="margin: 0 0 4px; font-size: 16px; color: var(--co-heading);">Teams Office Listeners — ${escapeHtml(office.name)}</h2>
          <p style="margin: 0; font-size: 11px; color: var(--co-text-secondary);">
            Assign a Teams thread link (<code>/l/message/...</code>) or channel link (<code>/l/channel/...</code>) per agent. <b>gate</b> = keyword-only · <b>no ack</b> = skip ack · <b>no init</b> = join silently.
          </p>
        </div>
        <button class="olo-close" style="background: none; border: none; color: var(--co-text-muted); font-size: 18px; cursor: pointer; padding: 2px 6px;">✕</button>
      </div>
      <div class="olo-grid" style="
        padding: 16px 22px; overflow-y: auto; flex: 1 1 auto; min-height: 0;
        display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: 12px; align-content: start;
      ">
        ${rowsHtml}
      </div>
      <div style="padding: 14px 22px; border-top: 1px solid var(--co-border); display: flex; justify-content: flex-end; gap: 10px;">
        <button class="olo-cancel ${uiButtonClass('ghost')}">Cancel</button>
        <button class="olo-save ${uiButtonClass('primary')}">💾 Save Listeners</button>
      </div>
    `;

    panel.querySelector('.olo-close')?.addEventListener('click', () => this.close());
    panel.querySelector('.olo-cancel')?.addEventListener('click', () => this.close());
    panel.querySelector('.olo-save')?.addEventListener('click', () => {
      const teamsAgents: Record<string, TeamsAgentConfig> = {};
      for (const row of Array.from(panel.querySelectorAll('.osp-ta-row')) as HTMLElement[]) {
        const aid = row.getAttribute('data-agent');
        if (!aid) continue;
        const threadUrl = (row.querySelector('.osp-ta-thread') as HTMLInputElement | null)?.value.trim() ?? '';
        const kwRaw = (row.querySelector('.osp-ta-keywords') as HTMLInputElement | null)?.value ?? '';
        const keywords = kwRaw.split(',').map((k) => k.trim()).filter(Boolean);
        const keywordGatingEnabled = (row.querySelector('.osp-ta-gating') as HTMLInputElement | null)?.checked ?? false;
        const ackDisabled = (row.querySelector('.osp-ta-ack-disabled') as HTMLInputElement | null)?.checked ?? false;
        const initMessageDisabled = (row.querySelector('.osp-ta-init-disabled') as HTMLInputElement | null)?.checked ?? false;
        if (threadUrl || keywords.length > 0 || keywordGatingEnabled || ackDisabled || initMessageDisabled) {
          teamsAgents[aid] = { threadUrl, keywords, keywordGatingEnabled, ackDisabled, initMessageDisabled };
        }
      }
      this.callbacks.onSaved?.(office.id, teamsAgents);
      this.close();
    });

    this.overlay.appendChild(panel);
    document.body.appendChild(this.overlay);

    this.keydownHandler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    };
    document.addEventListener('keydown', this.keydownHandler, true);
  }

  close(): void {
    if (!this.overlay) return;
    if (this.keydownHandler) {
      document.removeEventListener('keydown', this.keydownHandler, true);
      this.keydownHandler = null;
    }
    this.overlay.remove();
    this.overlay = null;
    this.callbacks.onClose?.();
  }
}
