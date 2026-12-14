import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMockCopilotBridge } from '../../setup/copilot-bridge-mock';

interface BridgeCallbacks {
  preloadStatus?: (agentId: string, status: 'preloading' | 'ready' | 'failed', officeId?: string) => void;
  nativeClick?: (target: { officeId: string; agentId: string }) => void;
}

let officeScene: unknown;
const terminalOpens: string[] = [];
const seriousOpen = vi.fn(async (_options: { officeId: string; agentId: string }) => {});

class MockPhaserEventEmitter {
  private handlers = new Map<string, Array<(...args: unknown[]) => void>>();

  on(event: string, cb: (...args: unknown[]) => void): this {
    const list = this.handlers.get(event) ?? [];
    list.push(cb);
    this.handlers.set(event, list);
    return this;
  }

  once(event: string, cb: (...args: unknown[]) => void): this {
    const wrapped = (...args: unknown[]) => {
      this.off(event, wrapped);
      cb(...args);
    };
    return this.on(event, wrapped);
  }

  off(event: string, cb: (...args: unknown[]) => void): this {
    const list = this.handlers.get(event) ?? [];
    this.handlers.set(
      event,
      list.filter((fn) => fn !== cb)
    );
    return this;
  }

  emit(event: string, ...args: unknown[]): boolean {
    if (event === 'open:agent:terminal') terminalOpens.push(String(args[0]));
    const list = this.handlers.get(event) ?? [];
    for (const cb of list) cb(...args);
    return list.length > 0;
  }
}

function setupPhaserMock(): void {
  class MockGame {
    events = new MockPhaserEventEmitter();
    registry = { get: vi.fn(() => false) };
    scale = { resize: vi.fn() };
    textures = {
      get: vi.fn(() => ({ key: '__MISSING' })),
      getBase64: vi.fn(() => 'data:image/png;base64,'),
    };
    scene = { getScene: vi.fn(() => officeScene) };

    constructor(_config: unknown) {}
  }

  vi.doMock('phaser', () => {
    const phaser = { AUTO: 0, Game: MockGame };
    return {
      default: phaser,
      AUTO: phaser.AUTO,
      Game: phaser.Game,
    };
  });
}

function setupMainDependencyMocks(): void {
  vi.doMock('../../../src/scenes/BootScene', () => ({ BootScene: class MockBootScene {} }));
  vi.doMock('../../../src/scenes/OfficeScene', () => {
    class MockOfficeScene {
      getOfficeShortcutFocus() { return 'game'; }
    }
    officeScene = new MockOfficeScene();
    return { OfficeScene: MockOfficeScene };
  });
  vi.doMock('../../../src/ui/SeriousTerminalController', () => ({
    SeriousTerminalController: class {
      closeView = vi.fn(async () => {});
      openAgentTerminal = seriousOpen;
      isVisible = () => false;
      refreshCardFromOverview = vi.fn();
    },
  }));
  vi.doMock('../../../src/scenes/MeetingScene', () => ({ MeetingScene: class MockMeetingScene {} }));
  vi.doMock('../../../src/ui/SettingsPanel', () => ({
    SettingsPanel: class MockSettingsPanel {
      toggle = vi.fn();
      isOpen = () => false;
      constructor(_notificationService: unknown, _callbacks: unknown) {}
    },
  }));
  vi.doMock('../../../src/ui/SpriteCustomizerPanel', () => ({
    SpriteCustomizerPanel: class MockSpriteCustomizerPanel {
      toggle = vi.fn();
      isOpen = vi.fn(() => false);
      updatePreview = vi.fn();
      constructor(_opts: unknown) {}
    },
  }));
  vi.doMock('../../../src/sprites/SpriteGenerator', () => ({
    regeneratePlayerSprite: vi.fn(),
  }));
}

async function flushUi(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 25));
}

function findOfficeTab(name: string): HTMLElement | undefined {
  return Array.from(document.querySelectorAll('.office-tab'))
    .find((tab) => tab.textContent?.includes(name)) as HTMLElement | undefined;
}

describe('integration/main bootstrap and wiring', () => {
  let callbacks: BridgeCallbacks;
  let setIntervalSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    document.body.innerHTML = '<div id="game-container"></div>';
    callbacks = {};
    terminalOpens.length = 0;
    seriousOpen.mockClear();
    setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
      .mockReturnValue(1 as unknown as ReturnType<typeof setInterval>);
  });

  afterEach(() => {
    setIntervalSpy.mockRestore();
  });

  async function bootstrapMain() {
    vi.resetModules();
    setupPhaserMock();
    setupMainDependencyMocks();

    const bridge = installMockCopilotBridge({
      onTerminalPreloadStatus: vi.fn((cb) => { callbacks.preloadStatus = cb; }),
      onNativeNotificationClick: vi.fn((cb) => { callbacks.nativeClick = cb; return () => {}; }),
      queryAgentStatuses: vi.fn().mockResolvedValue({}),
      getAllSessionMeta: vi.fn().mockResolvedValue({}),
    });

    await import('../../../src/main');
    await flushUi();
    return { bridge };
  }

  // Full-suite runs can be slower due to jsdom/timer contention during app bootstrap.
  it('renders base split layout and registers bridge listeners', async () => {
    const { bridge } = await bootstrapMain();

    expect(document.getElementById('office-tabs')).toBeTruthy();
    expect(document.getElementById('office-panel')).toBeTruthy();
    expect(document.getElementById('terminal-panel')).toBeTruthy();
    expect(document.getElementById('status-bar')).toBeTruthy();
    expect(findOfficeTab('Main Office')).toBeTruthy();
    expect(document.getElementById('terminal-title')?.textContent).toContain('Office Overview');

    expect(bridge.onCopilotToolStart).toHaveBeenCalledTimes(1);
    expect(bridge.onCopilotToolComplete).toHaveBeenCalledTimes(1);
    expect(bridge.onCopilotTurnStart).toHaveBeenCalledTimes(1);
    expect(bridge.onCopilotTurnEnd).toHaveBeenCalledTimes(1);
    expect(bridge.onCopilotUserMessage).toHaveBeenCalledTimes(1);
    expect(bridge.onTerminalPreloadStatus).toHaveBeenCalledTimes(1);
    expect(bridge.queryAgentStatuses).toHaveBeenCalledWith('office-0');
  }, 15000);

  it('creates a new office via tabs UI and switches back to main office', async () => {
    await bootstrapMain();

    const officeName = 'Smoke Office';
    const workingDir = '.\\smoke';
    (document.getElementById('new-office-btn') as HTMLElement).click();
    expect(document.getElementById('nod-name')).toBeTruthy();

    (document.getElementById('nod-name') as HTMLInputElement).value = officeName;
    (document.getElementById('nod-path') as HTMLInputElement).value = workingDir;
    (document.getElementById('nod-create') as HTMLButtonElement).click();
    await flushUi();

    expect(findOfficeTab(officeName)).toBeTruthy();
    const subtitle = document.getElementById('terminal-subtitle');
    expect(subtitle?.textContent).toContain(officeName);
    expect(subtitle?.textContent).toContain(workingDir);

    const mainTab = findOfficeTab('Main Office');
    expect(mainTab).toBeTruthy();
    mainTab?.click();
    await flushUi();
    expect(subtitle?.textContent).toContain('Main Office');
  });

  it('refreshes an office SDK host from the tab context menu', async () => {
    const { bridge } = await bootstrapMain();
    const tab = findOfficeTab('Main Office');
    expect(tab).toBeTruthy();

    tab?.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 40,
      clientY: 30,
    }));

    const refreshButton = Array.from(document.querySelectorAll('.office-tab-context-menu button'))
      .find((button) => button.textContent === 'Refresh') as HTMLButtonElement | undefined;
    expect(refreshButton).toBeTruthy();
    refreshButton?.click();
    await flushUi();

    expect(bridge.refreshOfficeBackend).toHaveBeenCalledWith('office-0');
  });

  it('routes preload-ready bridge events to visible toast notifications', async () => {
    await bootstrapMain();

    expect(callbacks.preloadStatus).toBeTypeOf('function');
    callbacks.preloadStatus?.('generalist', 'ready', 'office-0');
    await flushUi();

    const toastContainer = document.getElementById('toast-container');
    expect(toastContainer).toBeTruthy();
    expect(toastContainer?.children.length).toBeGreaterThan(0);
    expect(toastContainer?.textContent).toContain('Gene');
  });

  it.each(['game', 'serious'])('opens a toast target in its original office in %s mode', async mode => {
    localStorage.setItem('agencyOffice:appMode', mode);
    await bootstrapMain();
    const { officeManager } = await import('../../../src/office/officeManager');
    const other = officeManager.createOffice('Other office', '.\\other');
    findOfficeTab('Other office')!.click();
    await flushUi();

    callbacks.preloadStatus?.('generalist', 'ready', 'office-0');
    expect(officeManager.getAgentStatus('office-0', 'generalist')?.unreadCount).toBe(1);
    expect(officeManager.getAgentStatus(other.config.id, 'generalist')?.unreadCount ?? 0).toBe(0);
    (document.querySelector('#toast-container > div') as HTMLElement).click();
    await flushUi();

    expect(officeManager.currentOfficeId).toBe('office-0');
    if (mode === 'game') expect(terminalOpens).toEqual(['generalist']);
    else expect(seriousOpen).toHaveBeenCalledWith(expect.objectContaining({ officeId: 'office-0', agentId: 'generalist' }));
    expect(officeManager.getAgentStatus('office-0', 'generalist')?.unreadCount).toBe(0);
  });

  it.each(['game', 'serious'])('routes native activation to the correct office and agent in %s mode', async mode => {
    localStorage.setItem('agencyOffice:appMode', mode);
    await bootstrapMain();
    const { officeManager } = await import('../../../src/office/officeManager');
    const other = officeManager.createOffice('Native target', '.\\native');
    const agentId = other.config.customAgents![0].id;
    callbacks.nativeClick?.({ officeId: other.config.id, agentId });
    await flushUi();
    expect(officeManager.currentOfficeId).toBe(other.config.id);
    if (mode === 'game') expect(terminalOpens).toEqual([agentId]);
    else expect(seriousOpen).toHaveBeenCalledWith(expect.objectContaining({ officeId: other.config.id, agentId }));
  });

  it('keeps background tool state and notifications in the event office', async () => {
    const { bridge } = await bootstrapMain();
    const { officeManager } = await import('../../../src/office/officeManager');
    const other = officeManager.createOffice('Background office', '.\\background');
    const agent = other.config.customAgents![0];
    vi.mocked(bridge.onCopilotToolStart).mock.calls[0][0](agent.id, 'ask_user', 'background-tool', 'Waiting', other.config.id);
    expect(officeManager.getOffice(other.config.id)?.agentTools.get(agent.id)).toEqual([
      { toolId: 'background-tool', name: 'ask_user', status: 'Waiting' },
    ]);
    expect(officeManager.getOffice('office-0')?.agentTools.has(agent.id)).toBe(false);
    expect(bridge.showNativeNotification).toHaveBeenCalledWith(
      expect.any(String), expect.any(String), { officeId: other.config.id, agentId: agent.id },
    );
    expect(document.getElementById('toast-container')?.textContent).toContain(agent.name);
    vi.mocked(bridge.onCopilotAskUser).mock.calls[0][0](agent.id, 'background-tool', 'q1', 'Continue?', [], true, other.config.id);
    expect(officeManager.getAgentStatus(other.config.id, agent.id)?.taskSummary).toBe('Continue?');
    expect(officeManager.getAgentStatus('office-0', agent.id)?.taskSummary).toBeUndefined();
  });

  it('clears matching ask_user metadata when its completion arrives from a background office', async () => {
    const { bridge } = await bootstrapMain();
    const { officeManager } = await import('../../../src/office/officeManager');
    const { setPendingAskUser, getPendingAskUser } = await import('../../../src/office/askUserRegistry');
    const other = officeManager.createOffice('Background office', '.\\background');
    const agentId = other.config.customAgents![0].id;
    setPendingAskUser(agentId, {
      toolId: 'background-question', requestId: 'request-a', question: 'Continue?', options: ['Yes'], freeform: false,
    });
    vi.mocked(bridge.onCopilotToolComplete).mock.calls[0][0](agentId, 'background-question', true, other.config.id);
    expect(getPendingAskUser(agentId)).toBeUndefined();
  });
});
