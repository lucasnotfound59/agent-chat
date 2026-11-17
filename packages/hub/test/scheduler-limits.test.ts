import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { AdapterError, FakeAdapter } from '@agent-chat/adapters';
import type { InvokeRequest, InvokeResult } from '@agent-chat/adapters';
import { setup } from './helpers';
import { Scheduler, type TriageLogEntry } from '../src/scheduler';
import { Store } from '../src/store';
import { AgentTriage, type Triage } from '../src/triage';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const hang = (req: InvokeRequest) =>
  new Promise<InvokeResult>((_, reject) => {
    req.signal.addEventListener('abort', () => reject(new AdapterError('aborted', 'aborted')));
  });

describe('consecutive agent rounds', () => {
  it('stops after maxAgentRounds agent-only rounds and resumes when the human speaks', async () => {
    const t = setup({ triage: true, settings: { maxAgentRounds: 2 } });
    t.triage.pickNames = 'ALL';
    t.say(t.group.id, '开始讨论');
    await t.settle();
    // 1 human-triggered round + 2 agent-only rounds, 2 agents each.
    expect(t.fa.calls.length + t.fb.calls.length).toBe(6);

    t.say(t.group.id, '继续');
    await t.settle();
    expect(t.fa.calls.length + t.fb.calls.length).toBe(12);
  });
});

describe('daily cap', () => {
  it('stops invoking and posts one system notice', async () => {
    const t = setup({ triage: true, settings: { dailyInvocationCap: 1, maxAgentRounds: 0 } });
    t.triage.pickNames = 'ALL';
    t.say(t.group.id, '一');
    await t.settle();
    t.say(t.group.id, '二');
    await t.settle();
    expect(t.fa.calls.length + t.fb.calls.length).toBe(1);
    const notices = t.store.listMessages(t.group.id).filter((m) => m.kind === 'system');
    expect(notices).toHaveLength(1);
    expect(notices[0].body).toContain('上限');
  });
});

describe('triage versus cap, stop and logging', () => {
  it('does not call triage when the conversation is already at its cap', async () => {
    const t = setup({ triage: true, settings: { dailyInvocationCap: 1, maxAgentRounds: 0 } });
    t.triage.pickNames = ['A'];
    t.store.startInvocation(t.group.id, t.a.id, 'round');
    t.say(t.group.id, '没有点名');
    await t.settle();
    expect(t.triage.calls).toEqual([]);
    expect(t.fa.calls.length + t.fb.calls.length).toBe(0);
  });

  it('capped at round start with triage on: exactly one cap notice, no triage, nobody invoked, still one on a second message', async () => {
    const tf = new FakeAdapter('fake-t', 'T');
    const t = setup({ triage: new AgentTriage(tf, '/w'), settings: { dailyInvocationCap: 1, maxAgentRounds: 0 } });
    t.store.startInvocation(t.group.id, t.a.id, 'round');
    t.say(t.group.id, '没有点名');
    await t.settle();
    const notices = () => t.store.listMessages(t.group.id).filter((m) => m.kind === 'system');
    expect(notices()).toHaveLength(1);
    expect(notices()[0].body).toContain('上限');
    expect(tf.completeCalls).toEqual([]);
    expect(t.fa.calls.length + t.fb.calls.length).toBe(0);
    t.say(t.group.id, '再说一次');
    await t.settle();
    expect(notices()).toHaveLength(1);
    expect(tf.completeCalls).toEqual([]);
  });

  it('a mentioned agent in a capped conversation still gets the cap notice and is not invoked', async () => {
    const t = setup({ triage: true, settings: { dailyInvocationCap: 1, maxAgentRounds: 0 } });
    t.store.startInvocation(t.group.id, t.a.id, 'round');
    t.say(t.group.id, '@A 在吗', [t.a.id]);
    await t.settle();
    expect(t.triage.calls).toEqual([]);
    expect(t.fa.calls).toHaveLength(0);
    expect(t.store.listMessages(t.group.id).filter((m) => m.kind === 'system')).toHaveLength(1);
  });

  it('global stop aborts an in-flight triage call and nobody is invoked afterwards', async () => {
    const tf = new FakeAdapter('fake-t', 'T');
    let seen: AbortSignal | undefined;
    tf.completeHandler = (req) =>
      new Promise((_res, rej) => {
        seen = req.signal;
        req.signal.addEventListener('abort', () => rej(new Error('aborted')));
      });
    const t = setup({ triage: new AgentTriage(tf, '/w') });
    t.say(t.group.id, '没有点名');
    await vi.advanceTimersByTimeAsync(3000);
    expect(tf.completeCalls).toHaveLength(1);
    expect(seen!.aborted).toBe(false);
    t.scheduler.stopAll();
    await t.settle();
    expect(seen!.aborted).toBe(true);
    expect(t.fa.calls.length + t.fb.calls.length).toBe(0);
  });

  it('pausing the conversation aborts an in-flight triage call', async () => {
    const t = setup({ triage: true });
    t.triage.pick = (_i, signal) =>
      new Promise((_res, rej) => signal?.addEventListener('abort', () => rej(new Error('aborted'))));
    t.say(t.group.id, '没有点名');
    await vi.advanceTimersByTimeAsync(3000);
    t.scheduler.abortConversation(t.group.id);
    await t.settle();
    expect(t.fa.calls.length + t.fb.calls.length).toBe(0);
  });

  it('logs one entry per triage call without message bodies', async () => {
    const entries: TriageLogEntry[] = [];
    const t = setup({ triage: true, settings: { maxAgentRounds: 0 }, log: (e) => entries.push(e) });
    t.triage.pickNames = ['A'];
    t.say(t.group.id, '秘密内容');
    await t.settle();
    expect(entries).toHaveLength(1);
    expect(entries[0].outcome).toEqual({ kind: 'picked', names: ['A'] });
    expect(entries[0].adapter).toBeNull();
    expect(typeof entries[0].durationMs).toBe('number');
    expect(JSON.stringify(entries)).not.toContain('秘密内容');

    t.triage.fail = true;
    t.say(t.group.id, '再来');
    await t.settle();
    expect(entries).toHaveLength(2);
    expect(entries[1].outcome.kind).toBe('error');

    t.triage.fail = false;
    t.triage.pickNames = [];
    t.say(t.group.id, '第三');
    await t.settle();
    expect(entries[2].outcome).toEqual({ kind: 'none' });
  });
});

describe('triage error log', () => {
  it('logs only the adapter error code, never its message (which carries a stderr tail that may echo the chat)', async () => {
    const entries: TriageLogEntry[] = [];
    const leaky: Triage = {
      label: 'fake-b',
      pick: async () => {
        throw new AdapterError('crashed', 'no text in output; exit 1; stderr: 秘密内容 from the transcript');
      },
    };
    const t = setup({ triage: leaky, settings: { maxAgentRounds: 0 }, log: (e) => entries.push(e) });
    t.say(t.group.id, '秘密内容');
    await t.settle();
    expect(entries).toHaveLength(1);
    expect(entries[0].outcome).toEqual({ kind: 'error', message: 'adapter error: crashed' });
    expect(JSON.stringify(entries)).not.toContain('秘密内容');
  });
});

describe('triage is recorded as an invocation and counted against the daily cap', () => {
  const triageRows = (t: ReturnType<typeof setup>) => t.store.listInvocations(t.group.id).filter((i) => i.reason === 'triage');

  it('records one triage row per call on the triage agent, with the outcome mapped', async () => {
    const t = setup({ triage: true, settings: { maxAgentRounds: 0 } });
    t.triage.label = 'fake-b';
    t.triage.pickNames = ['A'];
    t.say(t.group.id, '没有点名');
    await t.settle();
    t.triage.pickNames = [];
    t.say(t.group.id, '第二');
    await t.settle();
    t.triage.fail = true;
    t.say(t.group.id, '第三');
    await t.settle();
    const rows = triageRows(t);
    expect(rows.map((r) => [r.memberId, r.outcome])).toEqual([
      [t.b.id, 'replied'],
      [t.b.id, 'silent'],
      [t.b.id, 'error'],
    ]);
    expect(rows.every((r) => r.endedAt !== null)).toBe(true);
  });

  it('a triage call uses up the cap: with a cap of 1 nobody is invoked after it, and the cap notice is posted', async () => {
    const t = setup({ triage: true, settings: { dailyInvocationCap: 1, maxAgentRounds: 0 } });
    t.triage.label = 'fake-b';
    t.triage.pickNames = ['A'];
    t.say(t.group.id, '没有点名');
    await t.settle();
    expect(t.triage.calls).toHaveLength(1);
    expect(t.fa.calls.length + t.fb.calls.length).toBe(0);
    expect(t.store.listMessages(t.group.id).filter((m) => m.kind === 'system').map((m) => m.body).join()).toContain('上限');
  });

  it('a triage row is never retried', async () => {
    const t = setup({ triage: true, settings: { maxAgentRounds: 0 } });
    t.triage.label = 'fake-b';
    t.say(t.group.id, '没有点名');
    await t.settle();
    const [row] = triageRows(t);
    expect(t.scheduler.retryRefusal(row.id)).toBe('triage');
    expect(await t.scheduler.retryInvocation(row.id)).toBe(false);
  });

  it('a triage that names no known agent is not recorded (nothing to attach the row to)', async () => {
    const t = setup({ triage: true, settings: { maxAgentRounds: 0 } });
    t.triage.pickNames = ['A'];
    t.say(t.group.id, '没有点名');
    await t.settle();
    expect(triageRows(t)).toEqual([]);
    expect(t.fa.calls).toHaveLength(1);
  });
});

describe('pause', () => {
  it('invokes nobody while paused and catches up after kick', async () => {
    const t = setup();
    t.store.updateSettings(t.group.id, { paused: true });
    t.say(t.group.id, '@A 在吗', [t.a.id]);
    await t.settle();
    expect(t.fa.calls).toHaveLength(0);

    t.store.updateSettings(t.group.id, { paused: false });
    t.scheduler.kick(t.group.id);
    await t.settle();
    expect(t.fa.calls).toHaveLength(1);
  });

  it('a pause resumed before the aborted adapter settles still asks the question again', async () => {
    const t = setup();
    // Rejects only 50ms after the abort, so the user can resume first.
    t.fa.handler = (req) =>
      new Promise<InvokeResult>((_, reject) => {
        req.signal.addEventListener('abort', () => setTimeout(() => reject(new AdapterError('aborted', 'aborted')), 50));
      });
    t.say(t.dm.id, 'hi');
    await vi.advanceTimersByTimeAsync(10);
    expect(t.fa.calls).toHaveLength(1);
    t.store.updateSettings(t.dm.id, { paused: true });
    t.scheduler.abortConversation(t.dm.id, 'pause');
    t.store.updateSettings(t.dm.id, { paused: false });
    t.scheduler.kick(t.dm.id);
    t.fa.handler = async () => ({ kind: 'reply', body: 'ok', harnessSessionId: 's' });
    await t.settle();
    expect(t.fa.calls).toHaveLength(2);
  });

  it('abortConversation interrupts a running invocation', async () => {
    const t = setup();
    t.fa.handler = hang;
    t.say(t.dm.id, 'hi');
    await vi.advanceTimersByTimeAsync(10);
    expect(t.fa.calls).toHaveLength(1);
    t.scheduler.abortConversation(t.dm.id);
    await t.settle();
    expect(t.bodies(t.dm.id)).toEqual(['hi']);
    expect(t.fa.calls[0].signal.aborted).toBe(true);
    expect(
      t.events.some((e) => e.type === 'typing' && !e.active && e.conversationId === t.dm.id),
    ).toBe(true);

    t.fa.handler = async () => ({ kind: 'reply', body: 'after abort', harnessSessionId: 's' });
    t.say(t.dm.id, 'again');
    await t.settle();
    expect(t.fa.calls).toHaveLength(2);
    expect(t.bodies(t.dm.id).at(-1)).toBe('after abort');
  });
});

describe('global stop', () => {
  it('aborts running work, blocks new work, and resumes on request', async () => {
    const t = setup();
    t.fa.handler = hang;
    t.say(t.dm.id, '一');
    await vi.advanceTimersByTimeAsync(10);
    t.scheduler.stopAll();
    await t.settle();
    expect(t.scheduler.isStopped()).toBe(true);
    expect(t.events.some((e) => e.type === 'stopped' && e.stopped)).toBe(true);
    expect(t.bodies(t.dm.id)).toEqual(['一']);

    t.fa.handler = async () => ({ kind: 'reply', body: 'back', harnessSessionId: 's' });
    t.say(t.dm.id, '二');
    await t.settle();
    expect(t.fa.calls).toHaveLength(1);

    t.scheduler.resumeAll();
    await t.settle();
    expect(t.fa.calls).toHaveLength(2);
    expect(t.bodies(t.dm.id)).toEqual(['一', '二', 'back']);
  });
});

describe('errors', () => {
  it.each([null, 'replied', 'silent', 'interrupted'] as const)('refuses retrying a %s invocation', async (outcome) => {
    const t = setup();
    const id = t.store.startInvocation(t.dm.id, t.a.id, 'round');
    if (outcome) t.store.finishInvocation(id, outcome);
    expect(t.scheduler.retryRefusal(id)).toBe('not_failed');
    expect(await t.scheduler.retryInvocation(id)).toBe(false);
    expect(t.fa.calls).toHaveLength(0);
    expect(t.store.listInvocations(t.dm.id)).toHaveLength(1);
  });

  it('rejects a repeated source even after its fast retry has completed', async () => {
    const t = setup();
    const id = t.store.startInvocation(t.dm.id, t.a.id, 'round');
    t.store.finishInvocation(id, 'timeout');
    expect(await t.scheduler.retryInvocation(id)).toBe(true);
    expect(t.store.listRecentInvocations(t.dm.id)[0].outcome).toBe('replied');
    expect(t.scheduler.retryRefusal(id)).toBe('superseded');
    expect(await t.scheduler.retryInvocation(id)).toBe(false);
    expect(t.fa.calls).toHaveLength(1);
    expect(t.store.listInvocations(t.dm.id)).toHaveLength(2);
    await t.settle();
  });

  it('reserves a retry before a simultaneous request can start a second call', async () => {
    const t = setup();
    const id = t.store.startInvocation(t.dm.id, t.a.id, 'round');
    t.store.finishInvocation(id, 'error');
    t.fa.handler = hang;
    const first = t.scheduler.retryInvocation(id);
    expect(await t.scheduler.retryInvocation(id)).toBe(false);
    expect(t.fa.calls).toHaveLength(1);
    expect(t.store.listInvocations(t.dm.id)).toHaveLength(2);
    t.scheduler.abortConversation(t.dm.id);
    expect(await first).toBe(true);
    expect(t.scheduler.retryRefusal(id)).toBe('superseded');
    expect(t.store.listRecentInvocations(t.dm.id)[0].outcome).toBe('interrupted');
  });

  it('allows retrying the failed retry row while its source stays superseded', async () => {
    const t = setup();
    const id = t.store.startInvocation(t.dm.id, t.a.id, 'round');
    t.store.finishInvocation(id, 'error');
    t.fa.handler = async () => { throw new AdapterError('timeout', 'no response'); };
    expect(await t.scheduler.retryInvocation(id)).toBe(true);
    const child = t.store.listRecentInvocations(t.dm.id)[0];
    expect(child).toMatchObject({ reason: 'retry', outcome: 'timeout' });
    expect(t.scheduler.retryRefusal(id)).toBe('superseded');
    expect(t.scheduler.retryRefusal(child.id)).toBeNull();
    t.fa.handler = async () => ({ kind: 'reply', body: 'recovered', harnessSessionId: 's' });
    expect(await t.scheduler.retryInvocation(child.id)).toBe(true);
    expect(t.fa.calls).toHaveLength(2);
    expect(t.store.listInvocations(t.dm.id)).toHaveLength(3);
    await t.settle();
  });

  it('preserves supersession across a fresh store and scheduler', async () => {
    const t = setup();
    const path = join(t.dataDir, 'history.sqlite');
    const persisted = new Store(path);
    const agent = persisted.createMember({ kind: 'agent', name: 'A', adapter: t.fa.name });
    const conversation = persisted.createConversation({ kind: 'dm', title: 'A', memberIds: [agent.id] });
    const original = persisted.startInvocation(conversation.id, agent.id, 'round');
    persisted.finishInvocation(original, 'error');
    const child = persisted.startInvocation(conversation.id, agent.id, 'retry');
    persisted.finishInvocation(child, 'error');
    persisted.startInvocation(conversation.id, agent.id, 'triage');
    const reopened = new Store(path);
    const scheduler = new Scheduler({
      store: reopened, adapters: new Map([[t.fa.name, t.fa]]), triage: () => null,
      emit: () => {}, dataDir: t.dataDir, isAvailable: () => true,
    });

    expect(scheduler.retryRefusal(original, { notifyCap: false })).toBe('superseded');
    expect(await scheduler.retryInvocation(original)).toBe(false);
    expect(scheduler.retryRefusal(child, { notifyCap: false })).toBeNull();
    expect(t.fa.calls).toHaveLength(0);
  });

  it('lets a debounced normal round handle new input instead of retrying it twice', async () => {
    const t = setup({ settings: { debounceMs: 3000, maxAgentRounds: 0 } });
    const original = t.store.startInvocation(t.group.id, t.a.id, 'round');
    t.store.finishInvocation(original, 'timeout');
    t.say(t.group.id, '@A new question', [t.a.id]);

    expect(t.scheduler.retryRefusal(original, { notifyCap: false })).toBe('pending');
    expect(await t.scheduler.retryInvocation(original)).toBe(false);
    expect(t.store.listInvocations(t.group.id)).toHaveLength(1);
    expect(t.fa.calls).toHaveLength(0);
    await t.settle();
    expect(t.fa.calls).toHaveLength(1);
    expect(t.fa.calls[0].newMessages.map((m) => m.body)).toEqual(['@A new question']);
    expect(t.scheduler.retryRefusal(original)).toBe('superseded');
  });

  it('keeps history eligibility reads free of state creation and cap notices', async () => {
    const t = setup();
    const original = t.store.startInvocation(t.dm.id, t.a.id, 'round');
    t.store.finishInvocation(original, 'timeout');
    t.store.updateSettings(t.dm.id, { dailyInvocationCap: 1 });
    expect(t.scheduler.retryRefusal(original, { notifyCap: false })).toBe('capped');
    expect(t.scheduler.retryRefusal(original, { notifyCap: false })).toBe('capped');
    expect(t.store.listMessages(t.dm.id)).toEqual([]);
    expect(t.events).toEqual([]);

    // No prior scheduler state means kick takes the current cursor and must not replay stored history.
    t.store.updateSettings(t.dm.id, { dailyInvocationCap: 10 });
    t.store.addMessage({ conversationId: t.dm.id, senderId: t.human.id, body: 'stored history' });
    t.scheduler.kick(t.dm.id);
    await t.settle();
    expect(t.fa.calls).toHaveLength(0);
    expect(t.store.listInvocations(t.dm.id)).toHaveLength(1);
  });

  it('refuses retries at the daily cap and allows them after the cap is raised', async () => {
    const t = setup();
    t.store.updateSettings(t.dm.id, { dailyInvocationCap: 1 });
    t.fa.handler = async () => {
      throw new AdapterError('timeout', 'no result');
    };
    t.say(t.dm.id, 'hi');
    await t.settle();
    const invocationId = t.store.listInvocations(t.dm.id)[0].id;

    expect(t.scheduler.retryRefusal(invocationId)).toBe('capped');
    expect(await t.scheduler.retryInvocation(invocationId)).toBe(false);
    expect(await t.scheduler.retryInvocation(invocationId)).toBe(false);
    expect(t.fa.calls).toHaveLength(1);
    expect(t.store.listInvocations(t.dm.id)).toHaveLength(1);
    expect(t.bodies(t.dm.id).filter((body) => body.includes('上限'))).toHaveLength(1);

    t.store.updateSettings(t.dm.id, { dailyInvocationCap: 2 });
    t.fa.handler = async () => ({ kind: 'reply', body: 'now ok', harnessSessionId: 's' });
    expect(t.scheduler.retryRefusal(invocationId)).toBeNull();
    expect(await t.scheduler.retryInvocation(invocationId)).toBe(true);
    await t.settle();
    expect(t.fa.calls).toHaveLength(2);
    expect(t.store.listInvocations(t.dm.id)).toHaveLength(2);
    expect(t.scheduler.retryRefusal(invocationId)).toBe('superseded');
  });

  it('refuses retries while the agent is unavailable and allows them after recovery', async () => {
    const t = setup();
    t.fa.handler = async () => {
      throw new AdapterError('timeout', 'no result');
    };
    t.say(t.dm.id, 'hi');
    await t.settle();
    const invocationId = t.store.listInvocations(t.dm.id)[0].id;
    t.unavailable.add(t.fa.name);

    expect(t.scheduler.retryRefusal(invocationId)).toBe('unavailable');
    expect(await t.scheduler.retryInvocation(invocationId)).toBe(false);
    expect(t.fa.calls).toHaveLength(1);
    expect(t.store.listInvocations(t.dm.id)).toHaveLength(1);

    t.unavailable.delete(t.fa.name);
    t.fa.handler = async () => ({ kind: 'reply', body: 'back', harnessSessionId: 's' });
    expect(t.scheduler.retryRefusal(invocationId)).toBeNull();
    expect(await t.scheduler.retryInvocation(invocationId)).toBe(true);
    await t.settle();
    expect(t.fa.calls).toHaveLength(2);
    expect(t.bodies(t.dm.id).at(-1)).toBe('back');
  });

  it('posts a retryable system message on timeout and retries on request', async () => {
    const t = setup();
    t.fa.handler = async () => {
      throw new AdapterError('timeout', 'no result');
    };
    t.say(t.dm.id, 'hi');
    await t.settle();
    const notice = t.store.listMessages(t.dm.id).at(-1)!;
    expect(notice.kind).toBe('system');
    expect(notice.body).toContain('超时');
    expect(notice.meta).toMatchObject({ retryable: true });
    const invocationId = notice.meta!.invocationId as string;
    expect(t.store.getInvocation(invocationId)!.outcome).toBe('timeout');

    t.fa.handler = async () => ({ kind: 'reply', body: 'now ok', harnessSessionId: 's' });
    expect(await t.scheduler.retryInvocation(invocationId)).toBe(true);
    await t.settle();
    expect(t.bodies(t.dm.id).at(-1)).toBe('now ok');
    expect(t.fa.calls[1].newMessages.map((m) => m.body)).toEqual(['hi']);
  });

  it('posts the error text when the agent crashes without a stored session', async () => {
    const t = setup();
    t.fa.handler = async () => {
      throw new AdapterError('crashed', 'boom');
    };
    t.say(t.dm.id, 'hi');
    await t.settle();
    const notice = t.store.listMessages(t.dm.id).at(-1)!;
    expect(notice.body).toContain('boom');
    expect(t.fa.calls).toHaveLength(1);
  });

  it('starts a fresh session with recent history when the stored session is lost', async () => {
    const t = setup();
    t.say(t.dm.id, '第一句');
    await t.settle();
    t.fa.handler = async (req) => {
      if (req.harnessSessionId) throw new AdapterError('crashed', 'unknown session');
      return { kind: 'reply', body: 'recovered', harnessSessionId: 'new-session' };
    };
    t.say(t.dm.id, '第二句');
    await t.settle();
    const last = t.fa.calls.at(-1)!;
    expect(last.harnessSessionId).toBeNull();
    expect(last.newMessages.map((m) => m.body)).toEqual(['第一句', 'reply from A', '第二句']);
    expect(t.store.getAgentSession(t.dm.id, t.a.id)!.harnessSessionId).toBe('new-session');
    expect(t.bodies(t.dm.id).at(-1)).toBe('recovered');
  });

  it('keeps the stored session when the fresh fallback attempt also fails', async () => {
    const t = setup();
    t.say(t.dm.id, '第一句');
    await t.settle();
    t.fa.handler = async (req) => {
      if (req.harnessSessionId) throw new AdapterError('crashed', 'unknown session');
      throw new AdapterError('timeout', 'slow');
    };
    t.say(t.dm.id, '第二句');
    await t.settle();
    expect(t.store.getAgentSession(t.dm.id, t.a.id)!.harnessSessionId).toBe('fake-a-session');
    const notice = t.store.listMessages(t.dm.id).at(-1)!;
    expect(notice.kind).toBe('system');
    expect(notice.meta).toMatchObject({ retryable: true });
  });

  it('survives a throwing emit: invocation is finished and the conversation is not stuck', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let thrown = false;
    const t = setup({
      onEmit: (e) => {
        if (!thrown && e.type === 'typing') {
          thrown = true;
          throw new Error('emit down');
        }
      },
    });
    t.say(t.dm.id, 'hi');
    await t.settle();
    const first = t.store.listMessages(t.dm.id);
    expect(first[0].body).toBe('hi');
    expect(thrown).toBe(true);
    // every started invocation has an outcome
    expect(t.store.countInvocationsSince(t.dm.id, 0)).toBe(1);
    const sys = first.find((m) => m.kind === 'system');
    const invId = sys?.meta?.invocationId as string | undefined;
    if (invId) expect(t.store.getInvocation(invId)!.outcome).not.toBeNull();

    t.say(t.dm.id, 'again');
    await t.settle();
    expect(t.bodies(t.dm.id)).toContain('reply from A');
    spy.mockRestore();
  });

  it('retryInvocation refuses unknown ids', async () => {
    const t = setup();
    expect(await t.scheduler.retryInvocation('nope')).toBe(false);
  });
});

describe('attachments', () => {
  it('copies attachments into the agent workdir and passes those paths', async () => {
    const t = setup();
    mkdirSync(join(t.dataDir, 'attachments', t.dm.id), { recursive: true });
    writeFileSync(join(t.dataDir, 'attachments', t.dm.id, 'note.txt'), 'hello');
    const m = t.store.addMessage({
      conversationId: t.dm.id,
      senderId: t.human.id,
      body: '看附件',
      attachments: [{ name: 'note.txt', file: `${t.dm.id}/note.txt` }],
    });
    t.scheduler.onMessage(m);
    await t.settle();
    const path = t.fa.calls[0].newMessages[0].attachments[0];
    expect(path).toBe(join(t.dataDir, 'workspaces', 'fake-a', 'attachments', t.dm.id, 'note.txt'));
    expect(existsSync(path)).toBe(true);
  });

  it('drops attachments whose file escapes the attachments root', async () => {
    const t = setup();
    writeFileSync(join(t.dataDir, 'config.json'), '{"token":"secret"}');
    const m = t.store.addMessage({
      conversationId: t.dm.id,
      senderId: t.human.id,
      body: 'x',
      attachments: [{ name: 'x', file: `${t.dm.id}/../../config.json` }],
    });
    t.scheduler.onMessage(m);
    await t.settle();
    expect(t.fa.calls[0].newMessages[0].attachments).toEqual([]);
    expect(existsSync(join(t.dataDir, 'workspaces', 'config.json'))).toBe(false);
    expect(existsSync(join(t.dataDir, 'workspaces', 'fake-a', 'config.json'))).toBe(false);
  });
});

describe('an interrupted round does not lose the question', () => {
  const answer = async () => ({ kind: 'reply' as const, body: '答', harnessSessionId: 's' });

  it('pausing mid-answer, then resuming, asks again', async () => {
    const t = setup();
    t.fa.handler = hang;
    t.say(t.dm.id, '问题');
    await vi.advanceTimersByTimeAsync(10);
    expect(t.fa.calls).toHaveLength(1);
    t.store.updateSettings(t.dm.id, { paused: true });
    t.scheduler.abortConversation(t.dm.id, 'pause');
    await t.settle();
    t.fa.handler = answer;
    t.store.updateSettings(t.dm.id, { paused: false });
    t.scheduler.kick(t.dm.id);
    await t.settle();
    expect(t.fa.calls).toHaveLength(2);
    expect(t.bodies(t.dm.id)).toContain('答');
  });

  it('stopping all mid-answer, then resuming, asks again', async () => {
    const t = setup();
    t.fa.handler = hang;
    t.say(t.dm.id, '问题');
    await vi.advanceTimersByTimeAsync(10);
    t.scheduler.stopAll();
    await t.settle();
    t.fa.handler = answer;
    t.scheduler.resumeAll();
    await t.settle();
    expect(t.fa.calls).toHaveLength(2);
    expect(t.bodies(t.dm.id)).toContain('答');
  });

  it('does not ask again when an agent already answered in that round', async () => {
    const t = setup({ settings: { maxAgentRounds: 0 } });
    t.fa.handler = answer;
    t.fb.handler = hang;
    t.say(t.group.id, '@A @B 看看', [t.a.id, t.b.id]);
    await t.settle();
    expect(t.fa.calls).toHaveLength(1);
    expect(t.fb.calls).toHaveLength(1);
    t.scheduler.stopAll();
    await t.settle();
    t.fb.handler = answer;
    t.scheduler.resumeAll();
    await t.settle();
    expect(t.fa.calls).toHaveLength(1);
    expect(t.fb.calls).toHaveLength(1);
  });
});
