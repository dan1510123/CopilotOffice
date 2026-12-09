import { describe, expect, it } from 'vitest';
import { buildAskUserRelay, normalizeAskUserArgs, formatToolStatus, UserInputToolTracker } from '../../../electron/terminal/events-watcher';
import { addActiveTool, removeCompletedTool, nextSubStateAfterToolComplete } from '../../../src/util/toolStatus';

// spec 015 — the server relays an ask_user interaction as a dedicated additive
// copilot-ask-user event IN ADDITION to the unchanged copilot-tool-start (FR-016).
// buildAskUserRelay is the pure translator the server watcherCallback uses.

describe('buildAskUserRelay — SDK/ui-server (user_input.requested, native payload)', () => {
  it('normalizes the native fields incl. the requestId single-resolution key', () => {
    const relay = buildAskUserRelay(
      {
        type: 'user_input.requested',
        data: {
          requestId: 'req-1',
          toolCallId: 'tool-9',
          question: 'Which database?',
          choices: ['PostgreSQL', 'MySQL', 'SQLite'],
          allowFreeform: false,
        },
      },
      'ui-server',
    );
    expect(relay).toEqual({
      toolId: 'tool-9',
      requestId: 'req-1',
      question: 'Which database?',
      options: [{ text: 'PostgreSQL' }, { text: 'MySQL' }, { text: 'SQLite' }],
      freeform: false,
    });
  });

  it('coerces allowFreeform and object-shaped choices', () => {
    const relay = buildAskUserRelay(
      {
        type: 'user_input.requested',
        data: {
          requestId: 'req-2',
          toolCallId: 'tool-2',
          question: 'Pick one',
          choices: [{ label: 'Red' }, { value: 'Green' }, { text: 'Blue' }],
          allowFreeform: 1,
        },
      },
      'copilot-sdk',
    );
    expect(relay?.freeform).toBe(true);
    expect(relay?.options).toEqual([{ text: 'Red' }, { text: 'Green' }, { text: 'Blue' }]);
    expect(relay?.requestId).toBe('req-2');
  });

  // The static tool-start label the server also emits stays byte-for-byte (FR-016).
  it('leaves the ask_user tool-start status untouched', () => {
    expect(formatToolStatus('ask_user', { question: 'x', options: ['a'] })).toBe('Waiting for your answer');
  });
});

describe('buildAskUserRelay — node-pty degraded path (tool.execution_start)', () => {
  it('normalizes ask_user arguments best-effort with empty requestId', () => {
    const relay = buildAskUserRelay(
      {
        type: 'tool.execution_start',
        data: {
          toolName: 'ask_user',
          toolCallId: 'tool-3',
          arguments: { prompt: 'Proceed?', choices: ['Yes', 'No'], allowFreeform: true },
        },
      },
      'node-pty',
    );
    expect(relay).toEqual({
      toolId: 'tool-3',
      requestId: '',
      question: 'Proceed?',
      options: [{ text: 'Yes' }, { text: 'No' }],
      freeform: true,
    });
  });

  it('does NOT relay ask_user tool.execution_start on the SDK/ui-server backend (avoids duplicate)', () => {
    const relay = buildAskUserRelay(
      {
        type: 'tool.execution_start',
        data: { toolName: 'ask_user', toolCallId: 'tool-4', arguments: { question: 'q', options: ['a'] } },
      },
      'ui-server',
    );
    expect(relay).toBeNull();
  });

  it('returns null for a non-ask_user tool (no copilot-ask-user; tool-start unchanged) — FR-016', () => {
    const relay = buildAskUserRelay(
      {
        type: 'tool.execution_start',
        data: { toolName: 'view', toolCallId: 'tool-5', arguments: { path: '/x/y.ts' } },
      },
      'node-pty',
    );
    expect(relay).toBeNull();
    // the generic tool-start still describes the tool normally.
    expect(formatToolStatus('view', { path: '/x/y.ts' })).toContain('Reading');
  });
});

describe('normalizeAskUserArgs — upstream key-name tolerance', () => {
  it('accepts question/options string[]', () => {
    expect(normalizeAskUserArgs({ question: 'Q?', options: ['A', 'B'] })).toEqual({
      question: 'Q?',
      options: [{ text: 'A' }, { text: 'B' }],
      freeform: false,
    });
  });

  it('accepts prompt/choices {label,value}[] and a freeText flag', () => {
    expect(
      normalizeAskUserArgs({ prompt: 'P?', choices: [{ label: 'One' }, { value: 'Two' }], freeText: true }),
    ).toEqual({ question: 'P?', options: [{ text: 'One' }, { text: 'Two' }], freeform: true });
  });

  it('degrades to empty options and false freeform when absent', () => {
    expect(normalizeAskUserArgs({})).toEqual({ question: '', options: [], freeform: false });
    expect(normalizeAskUserArgs(undefined)).toEqual({ question: '', options: [], freeform: false });
  });
});

describe('UserInputToolTracker - resolved questions do not block background work', () => {
  it('clears the waiting tool when a request completes while a subtask is running', () => {
    const tracker = new UserInputToolTracker();
    const toolId = tracker.start('req-1', 'ask-1');
    const tools = [
      { toolId, name: 'ask_user', status: 'Waiting for your answer' },
      { toolId: 'task-1', name: 'task', status: 'Running background subtask' },
    ];
    expect(nextSubStateAfterToolComplete(tools)).toEqual({ kind: 'waiting' });
    const completed = removeCompletedTool(tools, tracker.complete('req-1')!);
    expect(completed.completed?.toolId).toBe('ask-1');
    expect(nextSubStateAfterToolComplete(completed.tools)).toEqual({ kind: 'thinking', detail: 'task' });
  });

  it('assigns distinct status tool IDs when the SDK omits toolCallId', () => {
    const tracker = new UserInputToolTracker();
    const first = tracker.start('req-1', '');
    const second = tracker.start('req-2', '');
    expect(first).toBe('user-input:req-1');
    expect(second).toBe('user-input:req-2');
    const tools = addActiveTool(
      [{ toolId: first, name: 'ask_user', status: null }],
      { toolId: second, name: 'ask_user', status: null },
    ).tools;
    const completed = removeCompletedTool(tools, tracker.complete('req-1')!);
    expect(completed.tools.map(t => t.toolId)).toEqual([second]);
    expect(nextSubStateAfterToolComplete(completed.tools)).toEqual({ kind: 'waiting' });
    expect(tracker.complete('req-1')).toBeUndefined();
    expect(tracker.complete('unknown')).toBeUndefined();
    expect(tracker.complete('req-2')).toBe(second);
  });

  it('does not disturb a different session or depend on a second tool completion', () => {
    const firstSession = new UserInputToolTracker();
    const secondSession = new UserInputToolTracker();
    firstSession.start('req-1', 'ask-1');
    secondSession.start('req-1', 'ask-2');
    expect(firstSession.complete('req-1')).toBe('ask-1');
    expect(firstSession.complete('req-1')).toBeUndefined();
    expect(secondSession.complete('req-1')).toBe('ask-2');
  });

  it('tolerates the normal tool completion arriving before the request completion', () => {
    const tracker = new UserInputToolTracker();
    const toolId = tracker.start('form-1', 'ask-1');
    const tools = [{ toolId, name: 'ask_user', status: null }];
    const first = removeCompletedTool(tools, toolId);
    const duplicate = removeCompletedTool(first.tools, tracker.complete('form-1')!);
    expect(duplicate.completed).toBeNull();
    expect(duplicate.tools).toEqual([]);
  });
});
