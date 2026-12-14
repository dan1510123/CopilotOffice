import type { NotificationTarget } from '../util/notificationTarget';

interface NavigationDeps {
  validate(target: NotificationTarget): void;
  canNavigate(): boolean;
  currentOfficeId(): string | null;
  switchOffice(officeId: string): void;
  openTerminal(agentId: string): Promise<void>;
  acknowledge(target: NotificationTarget): void;
  onError(error: unknown): void;
}

/** Serializes terminal opens while coalescing clicks during scene transitions. */
export class NotificationNavigator {
  private pending: NotificationTarget | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly deps: NavigationDeps) {}

  activate(target: NotificationTarget): Promise<void> {
    this.pending = { ...target };
    if (!this.running) {
      this.running = this.drain().finally(() => { this.running = null; });
    }
    return this.running;
  }

  private async drain(): Promise<void> {
    while (this.pending) {
      const target = this.pending;
      try {
        this.deps.validate(target);
        const deadline = Date.now() + 10_000;
        await this.waitUntilReady(deadline);
        if (this.pending !== target) continue;
        this.deps.validate(target);
        if (this.deps.currentOfficeId() !== target.officeId) {
          this.deps.switchOffice(target.officeId);
        }
        await this.waitUntilReady(deadline);
        if (this.pending !== target) continue;
        if (this.deps.currentOfficeId() !== target.officeId) {
          throw new Error('Could not switch to the notification office.');
        }
        this.deps.validate(target);
        await this.deps.openTerminal(target.agentId);
        if (this.pending === target && this.deps.currentOfficeId() === target.officeId) {
          this.deps.acknowledge(target);
        }
      } catch (error) {
        if (this.pending === target) this.deps.onError(error);
      } finally {
        if (this.pending === target) this.pending = null;
      }
    }
  }

  private async waitUntilReady(deadline: number): Promise<void> {
    while (!this.deps.canNavigate()) {
      if (Date.now() >= deadline) {
        throw new Error('Office navigation is busy. Try again after closing the current overlay or scene.');
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}
