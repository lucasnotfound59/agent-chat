import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChangeReport, RepoSnapshot } from '../src/git';
import { Store } from '../src/store';
import { DEFAULT_SETTINGS } from '../src/types';

let store: Store;
let human: string, a: string, b: string, group: string;

beforeEach(() => {
  store = new Store(':memory:');
  human = store.createMember({ kind: 'human', name: '我' }).id;
  a = store.createMember({ kind: 'agent', name: 'A', bio: 'agent a', adapter: 'fake-a' }).id;
  b = store.createMember({ kind: 'agent', name: 'B', adapter: 'fake-b' }).id;
  group = store.createConversation({ kind: 'group', title: 'G', memberIds: [human, a, b] }).id;
});

afterEach(() => vi.restoreAllMocks());

describe('members', () => {
  it('creates, lists, gets and updates bio', () => {
    expect(store.listMembers().map((m) => m.name)).toEqual(['我', 'A', 'B']);
    expect(store.getMember(a)).toMatchObject({ kind: 'agent', bio: 'agent a', adapter: 'fake-a' });
    expect(store.getMember('nope')).toBeNull();
    store.updateMemberBio(a, 'new bio');
    expect(store.getMember(a)!.bio).toBe('new bio');
  });
});

describe('conversations', () => {
  it('stores members and default settings', () => {
    const c = store.getConversation(group)!;
    expect(c.settings).toEqual(DEFAULT_SETTINGS);
    expect(c.memberIds.sort()).toEqual([human, a, b].sort());
    expect(store.listConversationMembers(group).map((m) => m.name).sort()).toEqual(['A', 'B', '我']);
    expect(store.listConversations()).toHaveLength(1);
    expect(store.getConversation('nope')).toBeNull();
  });
  it('merges settings patches', () => {
    const c = store.updateSettings(group, { paused: true, maxAgentRounds: 2 });
    expect(c.settings).toEqual({ ...DEFAULT_SETTINGS, paused: true, maxAgentRounds: 2 });
    expect(store.getConversation(group)!.settings.paused).toBe(true);
  });
});

describe('delegations', () => {
  const cwd = join(tmpdir(), 'repo', 'sub');
  const repoRoot = join(cwd, '..');
  const snapshot: RepoSnapshot = {
    base: 'base', untracked: { 'notes.txt': 'hash' }, untrackedHashed: true,
    head: 'head', branch: 'refs/heads/main', refs: 'refs/heads/main head',
  };
  const report: ChangeReport = {
    diffStat: 'a.txt | 1 +', files: [{ path: 'a.txt', status: 'M' }], newUntracked: [],
    changedUntracked: [], untrackedChecked: true, gitStateChanged: [],
  };

  it('stores the delegation, its two numbered rounds and the latest summary', () => {
    const input = { fromId: a, toId: b, cwd, repoRoot, task: 'Add a test', title: '委托：Add a test' };
    const c = store.createDelegation(input);
    expect(c).toMatchObject({ kind: 'delegate', memberIds: [a, b], delegate: { fromId: a, toId: b, cwd, status: 'running', round: 0 } });
    expect(store.getDelegation(c.id)).toEqual({
      conversationId: c.id, fromId: a, toId: b, cwd, repoRoot, task: input.task, createdAt: c.createdAt,
    });
    const i1 = store.startInvocation(c.id, b, 'delegate');
    const r1 = store.startRound(c.id, i1);
    expect(r1).toMatchObject({ n: 1, status: 'running', invocationId: i1, snapshot: null, endedAt: null });
    store.setRoundSnapshot(r1.id, snapshot);
    store.finishRound(r1.id, { status: 'done', summary: 'round one', report });
    expect(store.latestRound(c.id)).toMatchObject({
      id: r1.id, n: 1, status: 'done', summary: 'round one', snapshot, report, endedAt: expect.any(Number),
    });
    const r2 = store.startRound(c.id, store.startInvocation(c.id, b, 'delegate'));
    expect(r2.n).toBe(2);
    store.finishRound(r2.id, { status: 'failed', error: 'round two' });
    expect(store.latestRound(c.id)).toMatchObject({ id: r2.id, status: 'failed', error: 'round two' });
    expect(store.listConversations().find((row) => row.id === c.id)?.delegate).toEqual({
      fromId: a, toId: b, cwd, status: 'failed', round: 2,
    });
    expect(store.latestRound(group)).toBeNull();
    expect(store.getConversation(group)).not.toHaveProperty('delegate');
  });

  it('interrupts running rounds and leaves completed rounds intact', () => {
    const make = () => store.createDelegation({ fromId: a, toId: b, cwd, repoRoot, task: 'Task', title: 'Task' });
    const running = make();
    const done = make();
    const i1 = store.startInvocation(running.id, b, 'delegate');
    store.startRound(running.id, i1);
    const i2 = store.startInvocation(done.id, b, 'delegate');
    store.finishRound(store.startRound(done.id, i2).id, { status: 'done' });
    store.finishInvocation(i2, 'replied');

    expect(store.markRunningRoundsInterrupted()).toEqual([running.id]);
    expect(store.latestRound(running.id)).toMatchObject({ status: 'interrupted', endedAt: expect.any(Number) });
    expect(store.latestRound(done.id)?.status).toBe('done');
    expect(store.markRunningRoundsInterrupted()).toEqual([]);
  });

  it('reopens a database with stored delegations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentchat-store-'));
    try {
      const db = join(dir, 'chat.db');
      const first = new Store(db);
      const c = first.createDelegation({ fromId: a, toId: b, cwd, repoRoot, task: 'Task', title: 'Task' });
      first.startRound(c.id, first.startInvocation(c.id, b, 'delegate'));
      const second = new Store(db);
      expect(second.getConversation(c.id)?.delegate).toEqual({ fromId: a, toId: b, cwd, status: 'running', round: 1 });
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('counts invocations of one reason since a cutoff across conversations', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(10);
    store.startInvocation(group, a, 'delegate');
    now.mockReturnValue(20);
    store.startInvocation(group, a, 'round');
    store.startInvocation(group, a, 'delegate');
    const c = store.createDelegation({ fromId: a, toId: b, cwd, repoRoot, task: 'Task', title: 'Task' });
    store.startInvocation(c.id, b, 'delegate');
    expect(store.countInvocationsByReasonSince('delegate', 20)).toBe(2);
  });
});

describe('messages', () => {
  it('assigns increasing seq and round-trips all fields', () => {
    const m1 = store.addMessage({ conversationId: group, senderId: human, body: 'hi @A', mentions: [a] });
    const m2 = store.addMessage({
      conversationId: group,
      senderId: null,
      kind: 'system',
      body: 'note',
      meta: { invocationId: 'i1', retryable: true },
      attachments: [{ name: 'x.png', file: 'g/x.png' }],
      replyTo: m1.id,
    });
    expect(m2.seq).toBeGreaterThan(m1.seq);
    expect(m1).toMatchObject({ kind: 'normal', mentions: [a], attachments: [], meta: null, replyTo: null });
    const all = store.listMessages(group);
    expect(all.map((m) => m.id)).toEqual([m1.id, m2.id]);
    expect(all[1]).toEqual(m2);
  });
  it('pages backwards with beforeSeq and limit', () => {
    const ms = [1, 2, 3, 4, 5].map((i) => store.addMessage({ conversationId: group, senderId: human, body: `m${i}` }));
    expect(store.listMessages(group, { limit: 2 }).map((m) => m.body)).toEqual(['m4', 'm5']);
    expect(store.listMessages(group, { beforeSeq: ms[3].seq, limit: 2 }).map((m) => m.body)).toEqual(['m2', 'm3']);
  });
  it('lists messages after a seq and reports maxSeq', () => {
    expect(store.maxSeq(group)).toBe(0);
    const m1 = store.addMessage({ conversationId: group, senderId: human, body: 'one' });
    const m2 = store.addMessage({ conversationId: group, senderId: a, body: 'two' });
    expect(store.listMessagesAfter(group, m1.seq).map((m) => m.body)).toEqual(['two']);
    expect(store.maxSeq(group)).toBe(m2.seq);
  });
});

describe('agent sessions', () => {
  it('sets, gets and clears', () => {
    expect(store.getAgentSession(group, a)).toBeNull();
    store.setAgentSession(group, a, 's1', 3);
    store.setAgentSession(group, a, 's2', 7);
    expect(store.getAgentSession(group, a)).toEqual({ harnessSessionId: 's2', lastSeenSeq: 7 });
    store.clearAgentSession(group, a);
    expect(store.getAgentSession(group, a)).toBeNull();
  });
});

describe('invocations', () => {
  it('bounds recent history to 50 and preserves insertion order for equal or backwards timestamps', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const other = store.createConversation({ kind: 'dm', title: 'Other', memberIds: [human, a] });
    const ids = Array.from({ length: 55 }, () => store.startInvocation(group, a, 'round'));
    store.startInvocation(other.id, a, 'round');
    now.mockReturnValue(999);
    const newest = store.startInvocation(group, b, 'triage');
    const expected = [newest, ...ids.reverse()].slice(0, 50);

    expect(store.listRecentInvocations(group).map((i) => i.id)).toEqual(expected);
    expect(store.listRecentInvocations(group, 500).map((i) => i.id)).toEqual(expected);
    expect(store.listRecentInvocations(group, 2).map((i) => i.id)).toEqual(expected.slice(0, 2));
    expect(store.listRecentInvocations('missing')).toEqual([]);
    expect(store.listRecentInvocations(group)[0]).toMatchObject({ reason: 'triage', outcome: null, endedAt: null });
  });

  it('selects the latest non-triage attempt only for the requested conversation and member', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    const first = store.startInvocation(group, a, 'round');
    const retry = store.startInvocation(group, a, 'retry');
    store.startInvocation(group, a, 'triage');
    store.startInvocation(group, b, 'round');
    const other = store.createConversation({ kind: 'dm', title: 'Other', memberIds: [human, a] });
    store.startInvocation(other.id, a, 'round');

    expect(store.latestMemberInvocation(group, a)?.id).toBe(retry);
    expect(store.latestMemberInvocation(group, a)?.id).not.toBe(first);
    expect(store.latestMemberInvocation(group, human)).toBeNull();
    expect(store.latestMemberInvocation('missing', a)).toBeNull();
  });

  it('tracks outcome, counts by time and marks unfinished ones', () => {
    const before = Date.now();
    const i1 = store.startInvocation(group, a, 'round');
    const i2 = store.startInvocation(group, b, 'round');
    store.finishInvocation(i1, 'replied');
    expect(store.getInvocation(i1)).toMatchObject({ memberId: a, outcome: 'replied', reason: 'round' });
    expect(store.getInvocation(i1)!.endedAt).not.toBeNull();
    expect(store.countInvocationsSince(group, before)).toBe(2);
    expect(store.countInvocationsSince(group, Date.now() + 1000)).toBe(0);
    expect(store.markUnfinishedInterrupted()).toBe(1);
    expect(store.getInvocation(i2)!.outcome).toBe('interrupted');
  });
});
