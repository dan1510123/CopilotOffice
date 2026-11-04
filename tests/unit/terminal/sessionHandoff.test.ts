import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { SessionHandoff, handoffSessionRoot, validateHandoffArtifact, type HandoffDeps, type HandoffRecord } from '../../../electron/terminal/session-handoff';
import type { CopilotEvent } from '../../../electron/terminal/events-watcher';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'office-handoff-'));
  roots.push(home);
  const target = { officeId: 'office-a', agentId: 'gene', sourceSessionId: randomUUID() };
  const root = handoffSessionRoot(home, target.sourceSessionId);
  fs.mkdirSync(root, { recursive: true });
  let current = target.sourceSessionId;
  const changes: HandoffRecord[] = [];
  const artifact = path.join(root, 'HANDOFF_20261104_160000.md');
  const deps: HandoffDeps = {
    copilotHome: home, journalFile: path.join(home, 'operations.json'),
    preflight: vi.fn(() => ({ workingDir: home, hostWorkingDir: home, cols: 120, rows: 30, yolo: false, additionalParams: '--agent custom' })),
    currentSession: () => current,
    submit: vi.fn(async () => {}),
    rotate: vi.fn(async (record) => { current = record.destinationSessionId!; }),
    ready: vi.fn(async () => {}),
    onProgress: (record) => changes.push(record),
    generationTimeoutMs: 100,
  };
  const manager = new SessionHandoff(deps);
  const event = (type: string, data: Record<string, unknown> = {}, sourceSessionId = target.sourceSessionId) => {
    const e: CopilotEvent = { type, data, id: randomUUID(), timestamp: new Date().toISOString(), parentId: null };
    manager.observe({ ...target, sourceSessionId }, e);
  };
  const generate = async () => {
    const prompt = vi.mocked(deps.submit).mock.calls[0][1];
    event('user.message', { content: prompt });
    event('tool.execution_start', { toolName: 'skill', toolCallId: 'skill-1', arguments: { skill: 'handoff-me' } });
    event('tool.execution_complete', { toolCallId: 'skill-1', success: true });
    event('assistant.turn_end');
    expect(deps.rotate).not.toHaveBeenCalled();
    fs.writeFileSync(artifact, '# Handoff\n\n## Done\nSynthetic work.\n## Remaining\nContinue.\n## Next\nWrite the synthetic token.');
    event('assistant.message', { content: `Saved: ${artifact}` });
    event('session.idle');
    await vi.waitFor(() => expect(manager.get(target)?.stage).toBe('binding'));
  };
  return { manager, deps, target, root, artifact, event, generate, changes, changeSession: (id: string) => { current = id; } };
}

describe('SessionHandoff', () => {
  it('waits for bound user message, successful skill, verified file, and final idle before rotating and seeding once', async () => {
    const f = fixture();
    const record = f.manager.reserve(f.target);
    f.manager.run(record.operationId);
    f.event('session.idle');
    expect(f.deps.rotate).not.toHaveBeenCalled();
    await f.generate();
    const destination = f.manager.get(f.target)?.destinationSessionId;
    expect(destination).not.toBe(f.target.sourceSessionId);
    expect(f.deps.ready).toHaveBeenCalledTimes(1);
    expect(f.deps.submit).toHaveBeenCalledTimes(1);
    await f.manager.seed(record.operationId);
    expect(f.deps.submit).toHaveBeenCalledTimes(2);
    expect(vi.mocked(f.deps.submit).mock.calls[1][1]).toContain(JSON.stringify(f.artifact));
    expect(f.manager.get(f.target)?.stage).toBe('continued');
    await expect(f.manager.seed(record.operationId)).rejects.toThrow('not ready');
  });

  it('rejects duplicate reservations but isolates identical agent IDs in different offices', () => {
    const f = fixture();
    f.manager.reserve(f.target);
    expect(() => f.manager.reserve(f.target)).toThrow('already in progress');
    expect(f.manager.reserve({ ...f.target, officeId: 'office-b' }).operationId).toBeTruthy();
  });

  it('does not rotate when the skill was not invoked or a different user prompt arrives', async () => {
    const f = fixture();
    const record = f.manager.reserve(f.target);
    f.manager.run(record.operationId);
    f.event('user.message', { content: 'unrelated concurrent user prompt' });
    await vi.waitFor(() => expect(f.manager.get(f.target)?.stage).toBe('failed'));
    expect(f.deps.rotate).not.toHaveBeenCalled();
  });

  it('ignores events from another session and fails safely on generation timeout', async () => {
    const f = fixture();
    f.manager.run(f.manager.reserve(f.target).operationId);
    f.event('user.message', { content: vi.mocked(f.deps.submit).mock.calls[0][1] }, randomUUID());
    f.event('session.idle', {}, randomUUID());
    await vi.waitFor(() => expect(f.manager.get(f.target)?.stage).toBe('failed'));
    expect(f.deps.rotate).not.toHaveBeenCalled();
  });

  it('retains the destination and file after seed rejection; retry does not mint another session', async () => {
    const f = fixture();
    const record = f.manager.reserve(f.target);
    f.manager.run(record.operationId);
    await f.generate();
    vi.mocked(f.deps.submit).mockRejectedValueOnce(new Error('bridge disconnected'));
    await f.manager.seed(record.operationId);
    expect(f.manager.get(f.target)?.stage).toBe('recovery-required');
    const destination = f.manager.get(f.target)?.destinationSessionId;
    expect(() => f.manager.run(record.operationId, true)).toThrow('indeterminate');
    f.manager.run(record.operationId, true, true);
    await vi.waitFor(() => expect(f.manager.get(f.target)?.stage).toBe('binding'));
    await f.manager.seed(record.operationId);
    expect(f.manager.get(f.target)?.destinationSessionId).toBe(destination);
    expect(f.deps.rotate).toHaveBeenCalledTimes(1);
  });

  it('journals recovery before mutation and restores interrupted operations as locked', async () => {
    const f = fixture();
    f.manager.run(f.manager.reserve(f.target).operationId);
    await f.generate();
    const restored = new SessionHandoff(f.deps);
    expect(restored.get(f.target)?.stage).toBe('recovery-required');
    expect(restored.locked(f.target)).toBe(true);
    expect(restored.get(f.target)?.artifactPath).toBe(f.artifact);
  });

  it('retries Teams finalization after accepted seeding without rotating or submitting a duplicate continuation', async () => {
    const f = fixture();
    const record = f.manager.reserve(f.target);
    f.manager.run(record.operationId);
    await f.generate();
    await f.manager.seed(record.operationId);
    f.manager.fail(record.operationId, 'Teams completion notice failed');
    expect(f.manager.get(f.target)?.seedAccepted).toBe(true);
    f.manager.run(record.operationId, true);
    await vi.waitFor(() => expect(f.manager.get(f.target)?.stage).toBe('continued'));
    expect(f.deps.submit).toHaveBeenCalledTimes(2);
    expect(f.deps.rotate).toHaveBeenCalledTimes(1);
  });

  it('retries failed pre-rotation notice finalization without regenerating or rotating', async () => {
    const f = fixture();
    const record = f.manager.reserve(f.target);
    f.manager.fail(record.operationId, 'Generation failed');
    f.manager.fail(record.operationId, 'Failure notice unavailable', true);
    expect(f.manager.get(f.target)?.stage).toBe('recovery-required');
    f.manager.run(record.operationId, true);
    await vi.waitFor(() => expect(f.manager.get(f.target)?.stage).toBe('failed'));
    expect(f.deps.submit).not.toHaveBeenCalled();
    expect(f.deps.rotate).not.toHaveBeenCalled();
  });

  it('blocks unacknowledged seed replay after a crash in the acceptance persistence window', async () => {
    const f = fixture();
    const record = f.manager.reserve(f.target);
    f.manager.run(record.operationId);
    await f.generate();
    const journal = JSON.parse(fs.readFileSync(f.deps.journalFile, 'utf8'));
    journal[0].stage = 'seeding';
    journal[0].seedUncertain = true;
    fs.writeFileSync(f.deps.journalFile, JSON.stringify(journal));
    const recovered = new SessionHandoff(f.deps);
    expect(() => recovered.run(record.operationId, true)).toThrow('indeterminate');
    expect(f.deps.submit).toHaveBeenCalledTimes(1);
    recovered.run(record.operationId, true, true);
    await vi.waitFor(() => expect(recovered.get(f.target)?.stage).toBe('binding'));
  });

  it('refuses to seed a different current session or rotate after source identity changes', async () => {
    const f = fixture();
    const record = f.manager.reserve(f.target);
    f.manager.run(record.operationId);
    await f.generate();
    f.changeSession(randomUUID());
    await expect(f.manager.seed(record.operationId)).rejects.toThrow('Destination session changed');
    expect(f.deps.submit).toHaveBeenCalledTimes(1);
  });

  it('preserves a malformed journal and disables handoff without crashing terminal-server construction', () => {
    const f = fixture();
    fs.writeFileSync(f.deps.journalFile, '{truncated');
    const manager = new SessionHandoff(f.deps);
    expect(() => manager.assertAvailable()).toThrow('disabled');
    expect(fs.readFileSync(f.deps.journalFile, 'utf8')).toBe('{truncated');
    expect(() => manager.reserve(f.target)).toThrow('journal');
  });
});

describe('handoff artifact validation', () => {
  it('rejects outside roots, stale files, missing sections, and oversized artifacts', () => {
    const f = fixture();
    const outside = path.join(path.dirname(f.root), 'HANDOFF_20261104_160001.md');
    fs.writeFileSync(outside, 'outside');
    expect(() => validateHandoffArtifact(f.root, outside, Date.now())).toThrow('escapes');
    fs.writeFileSync(f.artifact, '# Handoff\n## Done\n## Remaining');
    expect(() => validateHandoffArtifact(f.root, f.artifact, Date.now())).toThrow('missing');
    fs.writeFileSync(f.artifact, 'x'.repeat(65537));
    expect(() => validateHandoffArtifact(f.root, f.artifact, Date.now())).toThrow('64 KiB');
    fs.writeFileSync(f.artifact, '# Handoff\n## Done\n## Remaining\n## Next\n');
    fs.utimesSync(f.artifact, 0, 0);
    expect(() => validateHandoffArtifact(f.root, f.artifact, Date.now())).toThrow('stale');
  });
});
