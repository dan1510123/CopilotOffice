import { describe, expect, it, vi } from 'vitest';
import { defaultDashboard } from '../../../src/layouts/default/DefaultDashboard';
import { drawPixelHeadsetOverlay } from '../../../src/layouts/teamsThreadIndicator';
import { fleetDashboard } from '../../../src/layouts/fleet/FleetDashboard';
import { defaultClickHandler } from '../../../src/layouts/default/DefaultClickHandler';
import { AgentConfig } from '../../../src/config/agents';
import { OfficeManager, type AgentStatus, type OfficeData } from '../../../src/office/officeManager';
import { createNoopPersistencePort } from '../../../src/office/officePersistence';
import { STATUS_PRESENTATION } from '../../../src/config/agentStatusPresentation';
import { DashboardRenderContext } from '../../../src/layouts/types';

// Minimal AgentConfig stub. The dashboard renderer reads `color` and a handful
// of other fields; everything else defaults safely on undefined casts.
function agent(id: string, name = id): AgentConfig {
  return {
    id,
    name,
    description: 'desc',
    color: 0x6677ff,
    tilePosition: { x: 0, y: 0 },
    workingDir: '.',
    spriteOptions: { skinTone: '#fff', shirtColor: '#000', pantsColor: '#000', hairColor: '#000', hairStyle: 'short' as any },
  } as AgentConfig;
}

function office(): OfficeData {
  const agents = new Map<string, any>();
  agents.set('a1', { state: 'active', startedAt: Date.now(), reason: '' });
  return {
    config: { id: 'office-0', name: 'O', workingDirectory: '.', createdAt: 1, layout: 'default' as const, seatedAgents: [] },
    agents,
    agentTools: new Map(),
  } as unknown as OfficeData;
}

function ctx(meta: Record<string, { title: string; sessionId?: string }>): DashboardRenderContext {
  return {
    agents: [agent('a1', 'Alice')],
    office: office(),
    selectedAgentId: 'a1',
    cachedSessionMeta: meta,
    agentTools: new Map(),
    formatElapsed: () => '0s',
    formatRelativeTime: () => 'now',
  };
}

describe('DefaultDashboard — partial refresh (renderDynamicRegions)', () => {
  it('shows thread connection and pause state consistently in full and partial renders', () => {
    const context = ctx({});
    context.teamsEnabled = true;
    context.teamsOnlineAgentIds = new Set(['a1']);
    context.teamsBoundAgentIds = new Set(['a1']);
    document.body.innerHTML = defaultDashboard.renderCards(context);
    expect(document.querySelector('[data-teams-thread-agent="a1"]')?.textContent).toContain('Teams thread connected');

    context.teamsHealthByAgent = new Map([['a1', 'error']]);
    expect(defaultDashboard.renderCards(context)).toContain('Teams thread reconnecting');
    expect(defaultDashboard.renderDynamicRegions!(context)!.find((r) => r.selector === '[data-teams-thread-agent="a1"]')?.html).toContain('Teams thread reconnecting');
    context.teamsHealthByAgent.clear();
    context.teamsOnlineAgentIds.clear();
    context.teamsPaused = true;
    const region = defaultDashboard.renderDynamicRegions!(context)!.find((r) => r.selector === '[data-teams-thread-agent="a1"]');
    expect(region?.html).toContain('Teams thread paused');
    expect(defaultDashboard.renderCards(context)).toContain(region!.html);

    context.teamsPaused = false;
    expect(defaultDashboard.renderDynamicRegions!(context)!.find((r) => r.selector === '[data-teams-thread-agent="a1"]')?.html).toBe('');
    context.teamsOnlineAgentIds.add('a1');
    context.teamsPaused = true;
    context.office!.config.teamsListener = true;
    expect(defaultDashboard.renderCards(context)).toContain('Teams thread connected');
    expect(defaultDashboard.renderCards(context)).not.toContain('Teams thread paused');
    expect(fleetDashboard.renderCards(context)).toContain('Teams thread connected');
    context.teamsEnabled = false;
    expect(defaultDashboard.renderCards(context)).not.toContain('Teams thread connected');
  });
  it('keeps compact voice controls outside the session action row and gates inactive agents', () => {
    const context = ctx({});
    document.body.innerHTML = defaultDashboard.renderCards(context);
    const voice = document.querySelector<HTMLButtonElement>('[data-voice-agent="a1"]')!;
    expect(voice.disabled).toBe(false);
    expect(voice.closest('.session-meta-panel')).toBeNull();
    expect(document.querySelector('[data-agent="pc-terminal"] [data-voice-agent]')).toBeNull();
    context.office!.agents.get('a1')!.state = 'slacking';
    document.body.innerHTML = defaultDashboard.renderCards(context);
    expect(document.querySelector<HTMLButtonElement>('[data-voice-agent="a1"]')!.disabled).toBe(true);
  });
  it('exposes stable data-* wrappers for each dynamic region and the session panel', () => {
    const html = defaultDashboard.renderCards(ctx({ a1: { title: 'My session' } }));
    expect(html).toContain('data-badge-slot-agent="a1"');
    expect(html).toContain('data-status-panel-agent="a1"');
    expect(html).toContain('data-activity-detail-agent="a1"');
    expect(html).toContain('data-dynamic-agent="a1"');
    // The Session Info panel remains a distinct region (never patched).
    expect(html).toContain('class="session-meta-panel"');
  });

  it('describes dynamic regions without ever targeting the Session Info panel', () => {
    const regions = defaultDashboard.renderDynamicRegions!(ctx({ a1: { title: 'My session' } }));
    expect(regions).toBeTruthy();
    const selectors = regions!.map((r) => r.selector);
    expect(selectors).toContain('[data-status-panel-agent="a1"]');
    expect(selectors).toContain('[data-activity-detail-agent="a1"]');
    expect(selectors).toContain('[data-dynamic-agent="a1"]');
    expect(selectors).toContain('[data-badge-slot-agent="a1"]');
    // Critical: nothing touches the session-title editor or its panel.
    for (const sel of selectors) {
      expect(sel).not.toContain('session-meta-panel');
      expect(sel).not.toContain('session-title-display');
    }
  });

  it('patched regions match the full-render markup (parity, no drift)', () => {
    const context = ctx({ a1: { title: 'My session' } });
    const full = defaultDashboard.renderCards(context);
    const regions = defaultDashboard.renderDynamicRegions!(context)!;
    const statusRegion = regions.find((r) => r.selector === '[data-status-panel-agent="a1"]');
    // The status-panel inner html emitted for patching must appear verbatim in
    // the full render, so a partial refresh cannot diverge from a full one.
    expect(statusRegion?.html).toBeTruthy();
    expect(full).toContain(statusRegion!.html!.trim().slice(0, 40));
  });

  it('applying regions to a rendered card preserves a focused edit input', () => {
    const context = ctx({ a1: { title: 'My session' } });
    document.body.innerHTML = `<div id="content">${defaultDashboard.renderCards(context)}</div>`;
    const content = document.getElementById('content')!;

    // Simulate an active inline title edit: swap the display for a live input.
    const titleEl = content.querySelector('.session-title-display') as HTMLElement;
    titleEl.innerHTML = '';
    const input = document.createElement('input');
    input.value = 'typing in progress';
    titleEl.appendChild(input);
    const originalInput = titleEl.querySelector('input');

    // Apply the same patch main.ts would apply.
    const regions = defaultDashboard.renderDynamicRegions!(context)!;
    for (const region of regions) {
      const el = content.querySelector(region.selector) as HTMLElement | null;
      if (!el) continue;
      if (region.html !== undefined) el.innerHTML = region.html;
      if (region.attrs) for (const [k, v] of Object.entries(region.attrs)) el.setAttribute(k, v);
    }

    // The edit input must survive the refresh untouched.
    const afterInput = content.querySelector('.session-title-display input') as HTMLInputElement | null;
    expect(afterInput).toBe(originalInput);
    expect(afterInput?.value).toBe('typing in progress');
  });
});

describe('DefaultDashboard — session info panel enhancements', () => {
  it('renders the Close Session button alongside New Session for an active agent', () => {
    const html = defaultDashboard.renderCards(ctx({ a1: { title: 'My session' } }));
    expect(html).toContain('class="session-new-btn ');
    expect(html).toContain('class="session-close-btn ');
    // Close button must carry the same data-agent attribute for delegation.
    expect(html).toMatch(/class="session-close-btn [^"]*"[^>]*data-agent="a1"/);
    // Close button visually distinct (red-ish) and labeled.
    expect(html).toMatch(/class="session-close-btn [\s\S]*Close Session/);
  });

  it('renders a disabled loading state while Teams registration is pending', () => {
    const context = ctx({ a1: { title: 'My session' } });
    context.teamsEnabled = true;
    context.teamsOnlineAgentIds = new Set(['a1']);
    context.teamsPendingActions = new Map([['a1', 'connecting']]);
    const html = defaultDashboard.renderCards(context);

    expect(html).toContain('class="session-teams-btn ');
    expect(html).toContain('disabled aria-busy="true"');
    expect(html).toContain('class="ui-btn__spinner"');
    expect(html).toContain('Connecting…');
    expect(html).not.toContain('Disconnecting…');
  });

  it('renders a disabled disconnecting state for an online pending agent', () => {
    const context = ctx({ a1: { title: 'My session' } });
    context.teamsEnabled = true;
    context.teamsPendingActions = new Map([['a1', 'disconnecting']]);
    const html = defaultDashboard.renderCards(context);

    expect(html).toContain('disabled aria-busy="true"');
    expect(html).toContain('Disconnecting…');
    expect(html).not.toContain('Connecting…');
  });

  it('renders a session-id badge with the full id when sessionId is present', () => {
    const fullId = 'abcdef12-3456-7890-abcd-ef1234567890';
    const html = defaultDashboard.renderCards(
      ctx({ a1: { title: 'titled', sessionId: fullId } }),
    );
    expect(html).toContain('class="session-id-badge"');
    // Full id rendered verbatim (no truncation).
    expect(html).toContain(`>${fullId}</div>`);
    // Full id also exposed via data attribute for robust click-to-copy.
    expect(html).toContain(`data-session-id="${fullId}"`);
    // Tooltip surfaces the id too.
    expect(html).toContain(`title="Click to copy: ${fullId}"`);
  });

  it('omits the session-id badge when no sessionId is in the cache (back-compat)', () => {
    const html = defaultDashboard.renderCards(ctx({ a1: { title: 'titled' } }));
    expect(html).not.toContain('class="session-id-badge"');
    // Other session-info chrome must still render.
    expect(html).toContain('Now doing');
    expect(html).toContain('class="session-title-display"');
  });

  it('shows "Untitled session" with full sessionId badge when title is empty but sessionId exists', () => {
    const fullId = '11111111-1111-1111-1111-111111111111';
    const html = defaultDashboard.renderCards(
      ctx({ a1: { title: '', sessionId: fullId } }),
    );
    expect(html).toContain('Untitled session');
    expect(html).toContain('class="session-id-badge"');
    expect(html).toContain(`>${fullId}</div>`);
  });

  it('keeps the session-title chip after completion (slacking) when meta is cached', () => {
    // Regression: the chip used to be gated on live state === 'active', so when a
    // task completed and the PTY exited (agent -> slacking) the title flashed out
    // and vanished. It must now persist on cached meta until the user reopens the
    // terminal / starts a new session.
    const slackingOffice = () => {
      const agents = new Map<string, any>();
      agents.set('a1', { state: 'slacking', subState: null });
      return {
        config: { id: 'office-0', name: 'O', workingDirectory: '.', createdAt: 1, layout: 'default' as const, seatedAgents: [] },
        agents,
        agentTools: new Map(),
      } as unknown as OfficeData;
    };
    const html = defaultDashboard.renderCards({
      agents: [agent('a1', 'Alice')],
      office: slackingOffice(),
      selectedAgentId: 'a1',
      cachedSessionMeta: { a1: { title: 'My completed task', sessionId: 'abcdef12-3456-7890-abcd-ef1234567890' } },
      agentTools: new Map(),
      formatElapsed: () => '0s',
      formatRelativeTime: () => 'now',
    });
    expect(html).toContain('class="session-title-display"');
    expect(html).toContain('My completed task');
  });
});

describe('DefaultClickHandler — Close Session routing', () => {
  it('routes a .session-close-btn click to context.closeSession', () => {
    const startSessionMetaEdit = vi.fn();
    const startNewSession = vi.fn();
    const closeSession = vi.fn();
    // Build a DOM-ish target chain: target is the button itself, .closest()
    // honors the selector via jsdom.
    document.body.innerHTML = `
      <div class="session-meta-panel" data-agent="a1">
        <button class="session-close-btn" data-agent="a1">Close</button>
      </div>`;
    const target = document.querySelector('.session-close-btn') as HTMLElement;
    defaultClickHandler.handleMetaPanelClick(target, 'a1', {
      startSessionMetaEdit,
      startNewSession,
      closeSession,
    });
    expect(closeSession).toHaveBeenCalledWith('a1');
    expect(startNewSession).not.toHaveBeenCalled();
    expect(startSessionMetaEdit).not.toHaveBeenCalled();
  });

  it('still routes .session-new-btn to startNewSession (no regression)', () => {
    const startSessionMetaEdit = vi.fn();
    const startNewSession = vi.fn();
    const closeSession = vi.fn();
    document.body.innerHTML = `
      <div class="session-meta-panel" data-agent="a1">
        <button class="session-new-btn" data-agent="a1">New</button>
      </div>`;
    const target = document.querySelector('.session-new-btn') as HTMLElement;
    defaultClickHandler.handleMetaPanelClick(target, 'a1', {
      startSessionMetaEdit,
      startNewSession,
      closeSession,
    });
    expect(startNewSession).toHaveBeenCalledWith('a1');
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('still routes .session-edit-btn to startSessionMetaEdit (no regression)', () => {
    const startSessionMetaEdit = vi.fn();
    const startNewSession = vi.fn();
    const closeSession = vi.fn();
    document.body.innerHTML = `
      <div class="session-meta-panel" data-agent="a1">
        <button class="session-edit-btn" data-agent="a1">Edit</button>
      </div>`;
    const target = document.querySelector('.session-edit-btn') as HTMLElement;
    defaultClickHandler.handleMetaPanelClick(target, 'a1', {
      startSessionMetaEdit,
      startNewSession,
      closeSession,
    });
    expect(startSessionMetaEdit).toHaveBeenCalledWith('a1');
    expect(closeSession).not.toHaveBeenCalled();
    expect(startNewSession).not.toHaveBeenCalled();
  });
});

describe('DefaultDashboard — user flag (Needs attention) marker', () => {
  function slackingOffice(): OfficeData {
    const agents = new Map<string, any>();
    agents.set('a1', { state: 'slacking', subState: null });
    return {
      config: { id: 'office-0', name: 'O', workingDirectory: '.', createdAt: 1, layout: 'default' as const, seatedAgents: [] },
      agents,
      agentTools: new Map(),
    } as unknown as OfficeData;
  }
  function flagCtx(flagged: boolean, useSlacking = false): DashboardRenderContext {
    return {
      agents: [agent('a1', 'Alice')],
      office: useSlacking ? slackingOffice() : office(),
      selectedAgentId: 'a1',
      cachedSessionMeta: { a1: { title: 'My session' } },
      agentTools: new Map(),
      formatElapsed: () => '0s',
      formatRelativeTime: () => 'now',
      flaggedAgentIds: flagged ? new Set(['a1']) : new Set<string>(),
    };
  }

  it('renders a "🚩 Flag" toggle button (off state) for an active agent', () => {
    const html = defaultDashboard.renderCards(flagCtx(false));
    expect(html).toContain('class="session-flag-btn ');
    expect(html).toMatch(/class="session-flag-btn [^"]*ui-btn--flag"/);
    expect(html).toContain('🚩 Flag');
    expect(html).toMatch(/class="session-flag-btn [^"]*"[^>]*data-agent="a1"/);
  });

  it('shows the filled "✓ Resolve" button, flag pill, and banner when flagged', () => {
    const html = defaultDashboard.renderCards(flagCtx(true));
    // Button flips to the filled ui-btn--flagged variant and an action-oriented
    // "Resolve" label (the pill/banner already announce the "Flagged" state).
    expect(html).toMatch(/class="session-flag-btn [^"]*ui-btn--flagged"/);
    expect(html).toContain('✓ Resolve');
    // Flag pill beside the status pill.
    expect(html).toContain('>Flagged</span>');
    // Amber-gold attention banner takes over.
    expect(html).toContain('FLAGGED · NEEDS ATTENTION');
    // Flag chrome paints the border/bg from the dedicated flag var.
    expect(html).toContain('var(--co-flag)');
  });

  it('does not render flag chrome (banner/pill) when not flagged', () => {
    const html = defaultDashboard.renderCards(flagCtx(false));
    expect(html).not.toContain('FLAGGED · NEEDS ATTENTION');
    expect(html).not.toContain('>Flagged</span>');
  });

  // Adaptive chip emphasis: exactly one pill leads. When the status is itself an
  // attention state (Done/Waiting) the status pill leads; when the status is quiet
  // (e.g. Ready after acknowledging Done) the flag pill leads instead.
  function statusFlagCtx(st: Partial<AgentStatus>): DashboardRenderContext {
    const agents = new Map<string, AgentStatus>();
    agents.set('a1', {
      agentId: 'a1', state: 'active', subState: 'ready',
      thinkingDetail: null, currentTool: null, completionPendingAck: false,
      unreadCount: 0, lastEvent: null, activityStartTime: null,
      lastCompletedAction: null, recentActions: [], taskSummary: null,
      ...st,
    });
    const off = {
      config: { id: 'office-0', name: 'O', workingDirectory: '.', createdAt: 1, layout: 'default' as const, seatedAgents: [] },
      agents,
      agentTools: new Map(),
    } as unknown as OfficeData;
    return {
      agents: [agent('a1', 'Alice')],
      office: off,
      selectedAgentId: 'a1',
      cachedSessionMeta: { a1: { title: 'My session' } },
      agentTools: new Map(),
      formatElapsed: () => '0s',
      formatRelativeTime: () => 'now',
      flaggedAgentIds: new Set(['a1']),
    };
  }

  it('leads with the status chip (Done) when flagged AND done — Done before Flagged', () => {
    // Done = ready + completionPendingAck (resolveStatusKey folds to "done").
    const html = defaultDashboard.renderCards(
      statusFlagCtx({ state: 'active', subState: 'ready', completionPendingAck: true }),
    );
    const donePillIdx = html.indexOf('Done');
    const flagPillIdx = html.indexOf('>Flagged</span>');
    expect(donePillIdx).toBeGreaterThan(-1);
    expect(flagPillIdx).toBeGreaterThan(-1);
    // Status pill appears before the flag pill (it leads).
    expect(donePillIdx).toBeLessThan(flagPillIdx);
    // The lead flag pill's big pulse/glow is NOT applied to the trailing flag here.
  });

  it('leads with the flag chip when flagged AND the status is quiet (Ready)', () => {
    // Ready (acknowledged) is a quiet status — the flag should take the lead.
    const html = defaultDashboard.renderCards(
      statusFlagCtx({ state: 'active', subState: 'ready', completionPendingAck: false }),
    );
    const flagPillIdx = html.indexOf('>Flagged</span>');
    const statusPillIdx = html.indexOf('Ready');
    expect(flagPillIdx).toBeGreaterThan(-1);
    expect(statusPillIdx).toBeGreaterThan(-1);
    // Flag pill appears before the status pill (it leads).
    expect(flagPillIdx).toBeLessThan(statusPillIdx);
    // The leading flag pill carries the emphasis glow (box-shadow on the flag var).
    expect(html).toContain('box-shadow: 0 0 14px -2px var(--co-flag)');
  });

  it.each([
    { key: 'done', selected: false },
    { key: 'done', selected: true },
    { key: 'waiting', selected: false },
    { key: 'waiting', selected: true },
  ] as const)('prioritizes $key over Flagged in full and partial cards (selected=$selected)', ({ key, selected }) => {
    const context = statusFlagCtx({
      subState: key === 'done' ? 'ready' : 'waiting',
      completionPendingAck: key === 'done',
    });
    context.selectedAgentId = selected ? 'a1' : null;
    document.body.innerHTML = defaultDashboard.renderCards(context);
    const card = document.querySelector<HTMLElement>('.agent-card[data-agent="a1"]')!;
    const banner = card.querySelector<HTMLElement>('[data-attn-banner-agent="a1"]')!;
    const statusPanel = card.querySelector<HTMLElement>('[data-status-panel-agent="a1"]')!;
    const color = STATUS_PRESENTATION[key].colorHex;
    const bannerText = key === 'done' ? 'DONE' : 'NEEDS YOU';

    expect(banner.textContent).toContain(bannerText);
    expect(banner.textContent).not.toContain('FLAGGED');
    expect(card.getAttribute('style')).toContain(`border: 1.5px solid ${color}`);
    expect(card.getAttribute('style')).toContain(`linear-gradient(115deg, ${color}18`);
    expect(statusPanel.textContent!.indexOf(STATUS_PRESENTATION[key].label))
      .toBeLessThan(statusPanel.textContent!.indexOf('Flagged'));
    expect(card.querySelector('.session-flag-btn')?.textContent).toContain('Resolve');

    const regions = defaultDashboard.renderDynamicRegions!(context)!;
    const cardRegion = regions.find(r => r.selector === '.agent-card[data-agent="a1"]')!;
    const bannerRegion = regions.find(r => r.selector === '[data-attn-banner-agent="a1"]')!;
    expect(cardRegion.style?.borderColor).toBe(color);
    expect(cardRegion.style?.background).toContain(`linear-gradient(115deg, ${color}18`);
    expect(bannerRegion.html).toBe(banner.innerHTML);
    expect(bannerRegion.html).not.toContain('FLAGGED');
  });

  it.each(['done', 'waiting'] as const)('preserves the flag and live session when opening a %s card', (key) => {
    localStorage.clear();
    const manager = new OfficeManager(createNoopPersistencePort());
    manager.ensureDefaultOffice();
    const officeId = manager.currentOfficeId!;
    const agentId = 'generalist';
    manager.setAgentReady(officeId, agentId);
    manager.toggleAgentFlag(officeId, agentId);
    manager.assignSessionToOffice('flagged-session', officeId);
    if (key === 'done') manager.setAgentDonePendingAck(officeId, agentId);
    else manager.setAgentWaiting(officeId, agentId, 'ask_user');
    const context: DashboardRenderContext = {
      ...statusFlagCtx({}),
      agents: [agent(agentId)],
      office: manager.getOffice(officeId)!,
      flaggedAgentIds: manager.getFlaggedAgentIds(officeId),
      selectedAgentId: null,
    };
    const renderBanner = () => {
      document.body.innerHTML = defaultDashboard.renderCards(context);
      return document.querySelector(`[data-attn-banner-agent="${agentId}"]`)!.textContent;
    };
    expect(renderBanner()).toContain(key === 'done' ? 'DONE' : 'NEEDS YOU');

    defaultClickHandler.handleCardClick(agentId, {
      setSelectedAgent: id => { context.selectedAgentId = id; },
      clearUnread: id => manager.clearUnread(officeId, id),
      updateContent: () => {},
      emitOpenTerminal: id => { manager.acknowledgeAgentCompletion(officeId, id); },
    });

    expect(manager.isAgentFlagged(officeId, agentId)).toBe(true);
    expect(manager.getAgentStatus(officeId, agentId)).toMatchObject({
      state: 'active', subState: key === 'done' ? 'ready' : 'waiting',
      completionPendingAck: false,
    });
    expect(manager.getOfficeForSession('flagged-session')).toBe(officeId);
    expect(renderBanner()).toContain(key === 'done' ? 'FLAGGED' : 'NEEDS YOU');
    const regions = defaultDashboard.renderDynamicRegions!(context)!;
    const cardRegion = regions.find(r => r.selector === `.agent-card[data-agent="${agentId}"]`)!;
    expect(cardRegion.style?.borderColor).toBe(key === 'done' ? 'var(--co-flag)' : STATUS_PRESENTATION.waiting.colorHex);
  });

  it('offers the flag button even for a slacking (no-session) agent', () => {
    const html = defaultDashboard.renderCards(flagCtx(false, true));
    // No active session, but the flag toggle is still present so the user can
    // mark it to come back to.
    expect(html).not.toContain('class="session-meta-panel"');
    expect(html).toContain('class="session-flag-btn ');
    expect(html).toContain('🚩 Flag');
  });

  it('keeps flag chrome in the partial-refresh dynamic regions (banner + status panel)', () => {
    const regions = defaultDashboard.renderDynamicRegions!(flagCtx(true))!;
    const banner = regions.find((r) => r.selector === '[data-attn-banner-agent="a1"]');
    const statusPanel = regions.find((r) => r.selector === '[data-status-panel-agent="a1"]');
    expect(banner?.html).toContain('FLAGGED · NEEDS ATTENTION');
    expect(statusPanel?.html).toContain('>Flagged</span>');
  });

  it('labels offline Teams button "Teams Listen" only for agents configured with a listener thread', () => {
    const configured = flagCtx(false);
    configured.teamsEnabled = true;
    configured.office = {
      ...configured.office,
      config: {
        ...configured.office!.config,
        teamsListener: true,
        teamsAgents: {
          a1: {
            threadUrl: 'https://teams.microsoft.com/l/message/19%3Aabc%40thread.tacv2/root?groupId=team-1',
            keywords: [],
            keywordGatingEnabled: false,
            ackDisabled: false,
          },
        },
      },
    } as unknown as OfficeData;
    expect(defaultDashboard.renderCards(configured)).toContain('Teams Listen');
    expect(defaultDashboard.renderCards(configured)).not.toContain('Teams Remote');

    configured.teamsOnlineAgentIds = new Set(['a1']);
    expect(defaultDashboard.renderCards(configured)).toContain('Teams Listening');
    expect(defaultDashboard.renderCards(configured)).not.toContain('Teams Online');
    expect(defaultDashboard.renderCards(configured)).toContain('Teams thread connected');

    // Channel-wide listener shows "Teams channel connected" / "Teams channel reconnecting".
    configured.office!.config.teamsAgents!.a1.threadUrl =
      'https://teams.microsoft.com/l/channel/19%3Aabc%40thread.tacv2/General?groupId=team-1';
    expect(defaultDashboard.renderCards(configured)).toContain('Teams channel connected');
    configured.teamsHealthByAgent = new Map([['a1', 'disconnected']]);
    expect(defaultDashboard.renderCards(configured)).toContain('Teams channel reconnecting');
    configured.teamsHealthByAgent = undefined;

    const unconfigured = flagCtx(false);
    unconfigured.teamsEnabled = true;
    unconfigured.office = {
      ...unconfigured.office,
      config: { ...unconfigured.office!.config, teamsListener: true, teamsAgents: {} },
    } as unknown as OfficeData;
    expect(defaultDashboard.renderCards(unconfigured)).toContain('Teams Remote');
    expect(defaultDashboard.renderCards(unconfigured)).not.toContain('Teams Listen');
  });

  it('renders the listening avatar pip + dynamic region only for online listener-office agents and draws the pixel headset overlay', () => {
    const ctx = flagCtx(false);
    ctx.teamsEnabled = true;
    ctx.office = {
      ...ctx.office,
      config: { ...ctx.office!.config, teamsListener: true },
    } as unknown as OfficeData;

    // Offline listener agent -> no pip
    expect(defaultDashboard.renderCards(ctx)).not.toContain('class="teams-listener-pip"');

    // Online connected listener agent -> connected pip
    ctx.teamsOnlineAgentIds = new Set(['a1']);
    ctx.teamsHealthByAgent = new Map([['a1', 'connected']]);
    const connectedHtml = defaultDashboard.renderCards(ctx);
    expect(connectedHtml).toContain('class="teams-listener-pip"');
    expect(connectedHtml).toContain('data-listener-state="connected"');

    // Reconnecting -> dynamic region updates pip to reconnecting
    ctx.teamsHealthByAgent = new Map([['a1', 'error']]);
    const regions = defaultDashboard.renderDynamicRegions!(ctx)!;
    const pipRegion = regions.find((r) => r.selector === '[data-teams-listener-pip-agent="a1"]');
    expect(pipRegion?.html).toContain('data-listener-state="reconnecting"');

    // Non-listener office -> no pip even when online
    ctx.office = {
      ...ctx.office,
      config: { ...ctx.office!.config, teamsListener: false },
    } as unknown as OfficeData;
    expect(defaultDashboard.renderCards(ctx)).not.toContain('class="teams-listener-pip"');

    // Pixel headset overlay draws headband/cups + state LED color
    const fills: string[] = [];
    const fakeCtx = {
      set fillStyle(v: string) { fills.push(v); },
      fillRect: vi.fn(),
    } as unknown as CanvasRenderingContext2D;
    drawPixelHeadsetOverlay(fakeCtx, null);
    expect(fakeCtx.fillRect).not.toHaveBeenCalled();
    drawPixelHeadsetOverlay(fakeCtx, 'connected');
    expect(fills).toContain('#2dd4bf');
    expect(fakeCtx.fillRect).toHaveBeenCalled();
    fills.length = 0;
    drawPixelHeadsetOverlay(fakeCtx, 'reconnecting');
    expect(fills).toContain('#f59e0b');
  });
});
