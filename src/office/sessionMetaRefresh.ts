export class SessionMetaRefresh<T> {
  private generation = 0;

  invalidate(): void {
    this.generation++;
  }

  async load(
    officeId: string,
    currentOfficeId: () => string | null,
    fetch: () => Promise<T>,
    apply: (meta: T) => void,
    cache: (meta: T) => void,
  ): Promise<void> {
    const generation = ++this.generation;
    const meta = await fetch();
    if (generation !== this.generation || currentOfficeId() !== officeId) return;
    cache(meta);
    apply(meta);
  }
}
