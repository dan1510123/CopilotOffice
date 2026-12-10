export function beginOtherTitleEditOnPointerDown(
  event: PointerEvent,
  activeAgentId: string | null,
  beginEdit: (agentId: string) => void,
): void {
  if (!activeAgentId || event.button !== 0 || !(event.target instanceof Element)) return;
  const title = event.target.closest<HTMLElement>('.session-title-display');
  const agentId = title?.dataset.agent;
  if (!agentId || agentId === activeAgentId) return;
  event.preventDefault();
  beginEdit(agentId);
}

export function replaceWithSessionTitleInput(
  el: HTMLElement,
  currentValue: string,
  onSave: (value: string) => Promise<void>,
  onEditEnd: () => void,
  onError: (error: unknown) => void,
): void {
  if (el.querySelector('input')) return;

  const input = document.createElement('input');
  input.type = 'text';
  input.value = currentValue;
  input.placeholder = 'Session title...';
  input.maxLength = 80;
  input.style.cssText = `
    width: 100%; background: var(--co-bg-badge-inset); border: 1px solid var(--co-sel-border);
    color: var(--co-text-strong); font-size: ${el.style.fontSize || '12px'};
    font-family: inherit; padding: 2px 4px; border-radius: 3px;
    outline: none; box-sizing: border-box;
  `;

  const originalContent = el.innerHTML;
  el.replaceChildren(input);
  let finished = false;
  const finish = (save: boolean) => {
    if (finished) return;
    finished = true;
    const value = input.value.trim();
    el.innerHTML = originalContent;
    onEditEnd();
    if (save && value !== currentValue) {
      void onSave(value).catch(onError);
    }
  };
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Enter') input.blur();
    else if (event.key === 'Escape') finish(false);
  });
  input.focus();
  input.select();
}
