import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { ChangeReport, RepoSnapshot } from './git';
import { DEFAULT_SETTINGS } from './types';
import type { Attachment, Conversation, Delegation, DelegateRound, DelegateStatus, Invocation, Member, MemberKind, Message, Outcome, Settings } from './types';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS members (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
  name TEXT NOT NULL UNIQUE, bio TEXT NOT NULL, adapter TEXT);
CREATE TABLE IF NOT EXISTS conversations (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, title TEXT NOT NULL,
  settings TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id TEXT NOT NULL, member_id TEXT NOT NULL, PRIMARY KEY (conversation_id, member_id));
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL,
  sender_id TEXT, kind TEXT NOT NULL, body TEXT NOT NULL, mentions TEXT NOT NULL, reply_to TEXT,
  attachments TEXT NOT NULL, meta TEXT, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS messages_conv ON messages (conversation_id, seq);
CREATE TABLE IF NOT EXISTS agent_sessions (
  conversation_id TEXT NOT NULL, member_id TEXT NOT NULL, harness_session_id TEXT NOT NULL,
  last_seen_seq INTEGER NOT NULL, PRIMARY KEY (conversation_id, member_id));
CREATE TABLE IF NOT EXISTS invocations (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, member_id TEXT NOT NULL, reason TEXT NOT NULL,
  started_at INTEGER NOT NULL, ended_at INTEGER, outcome TEXT);
CREATE INDEX IF NOT EXISTS invocations_conv ON invocations (conversation_id);
CREATE INDEX IF NOT EXISTS invocations_member ON invocations (conversation_id, member_id) WHERE reason != 'triage';
CREATE INDEX IF NOT EXISTS invocations_day ON invocations (conversation_id, started_at);
CREATE INDEX IF NOT EXISTS invocations_reason_day ON invocations (reason, started_at);
CREATE TABLE IF NOT EXISTS delegations (
  conversation_id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
  cwd TEXT NOT NULL, repo_root TEXT NOT NULL, task TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS delegate_rounds (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, n INTEGER NOT NULL, invocation_id TEXT NOT NULL,
  status TEXT NOT NULL, snapshot TEXT, started_at INTEGER NOT NULL, ended_at INTEGER,
  summary TEXT, report TEXT, error TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS delegate_rounds_conv ON delegate_rounds (conversation_id, n);
`;

type Row = Record<string, any>;

const toMember = (r: Row): Member => ({ id: r.id, kind: r.kind, name: r.name, bio: r.bio, adapter: r.adapter ?? null });

const toInvocation = (r: Row): Invocation => ({
  id: r.id,
  conversationId: r.conversation_id,
  memberId: r.member_id,
  reason: r.reason,
  startedAt: Number(r.started_at),
  endedAt: r.ended_at == null ? null : Number(r.ended_at),
  outcome: r.outcome ?? null,
});

const toDelegation = (r: Row): Delegation => ({
  conversationId: r.conversation_id,
  fromId: r.from_id,
  toId: r.to_id,
  cwd: r.cwd,
  repoRoot: r.repo_root,
  task: r.task,
  createdAt: Number(r.created_at),
});

const toDelegateRound = (r: Row): DelegateRound => ({
  id: r.id,
  conversationId: r.conversation_id,
  n: Number(r.n),
  invocationId: r.invocation_id,
  status: r.status,
  snapshot: r.snapshot === null ? null : JSON.parse(r.snapshot),
  startedAt: Number(r.started_at),
  endedAt: r.ended_at === null ? null : Number(r.ended_at),
  summary: r.summary,
  report: r.report === null ? null : JSON.parse(r.report),
  error: r.error,
});

const toMessage = (r: Row): Message => ({
  id: r.id,
  seq: Number(r.seq),
  conversationId: r.conversation_id,
  senderId: r.sender_id ?? null,
  kind: r.kind,
  body: r.body,
  mentions: JSON.parse(r.mentions),
  replyTo: r.reply_to ?? null,
  attachments: JSON.parse(r.attachments),
  meta: r.meta ? JSON.parse(r.meta) : null,
  createdAt: Number(r.created_at),
});

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
    // Phase 1 databases lack the ask columns.
    const cols = this.db.prepare('PRAGMA table_info(conversations)').all().map((c: Row) => c.name as string);
    for (const col of ['ask_from', 'ask_to']) {
      if (!cols.includes(col)) this.db.exec(`ALTER TABLE conversations ADD COLUMN ${col} TEXT`);
    }
  }

  /** Runs synchronous writes atomically. Savepoints also allow a caller to compose transactions. */
  transaction<T>(write: () => T): T {
    this.db.exec('SAVEPOINT store_write');
    try {
      const result = write();
      this.db.exec('RELEASE store_write');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK TO store_write');
      this.db.exec('RELEASE store_write');
      throw err;
    }
  }

  createMember(input: { kind: MemberKind; name: string; bio?: string; adapter?: string | null }): Member {
    const m: Member = {
      id: randomUUID(),
      kind: input.kind,
      name: input.name,
      bio: input.bio ?? '',
      adapter: input.adapter ?? null,
    };
    this.db
      .prepare('INSERT INTO members (id, kind, name, bio, adapter) VALUES (?, ?, ?, ?, ?)')
      .run(m.id, m.kind, m.name, m.bio, m.adapter);
    return m;
  }

  listMembers(): Member[] {
    return this.db.prepare('SELECT * FROM members ORDER BY rowid').all().map(toMember);
  }

  getMember(id: string): Member | null {
    const r = this.db.prepare('SELECT * FROM members WHERE id = ?').get(id);
    return r ? toMember(r) : null;
  }

  updateMemberBio(id: string, bio: string): void {
    this.db.prepare('UPDATE members SET bio = ? WHERE id = ?').run(bio, id);
  }

  createConversation(input: {
    kind: Conversation['kind'];
    title: string;
    memberIds: string[];
    settings?: Partial<Settings>;
    askFrom?: string;
    askTo?: string;
  }): Conversation {
    const c: Conversation = {
      id: randomUUID(),
      kind: input.kind,
      title: input.title,
      settings: { ...DEFAULT_SETTINGS, ...input.settings },
      memberIds: [...new Set(input.memberIds)],
      createdAt: Date.now(),
    };
    this.db
      .prepare(
        'INSERT INTO conversations (id, kind, title, settings, created_at, ask_from, ask_to) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(c.id, c.kind, c.title, JSON.stringify(c.settings), c.createdAt, input.askFrom ?? null, input.askTo ?? null);
    const add = this.db.prepare('INSERT INTO conversation_members (conversation_id, member_id) VALUES (?, ?)');
    for (const id of c.memberIds) add.run(c.id, id);
    return c;
  }

  private toConversation(r: Row): Conversation {
    const memberIds = this.db
      .prepare('SELECT member_id FROM conversation_members WHERE conversation_id = ?')
      .all(r.id)
      .map((x: Row) => x.member_id as string);
    const conversation: Conversation = {
      id: r.id,
      kind: r.kind,
      title: r.title,
      settings: { ...DEFAULT_SETTINGS, ...JSON.parse(r.settings) },
      memberIds,
      createdAt: Number(r.created_at),
    };
    const delegation = conversation.kind === 'delegate' ? this.getDelegation(conversation.id) : null;
    if (delegation) {
      const round = this.db.prepare('SELECT n, status FROM delegate_rounds WHERE conversation_id = ? ORDER BY n DESC LIMIT 1')
        .get(conversation.id);
      conversation.delegate = {
        fromId: delegation.fromId,
        toId: delegation.toId,
        cwd: delegation.cwd,
        status: (round?.status as DelegateStatus | undefined) ?? 'running',
        round: Number(round?.n ?? 0),
      };
    }
    return conversation;
  }

  listConversations(): Conversation[] {
    return this.db
      .prepare('SELECT * FROM conversations ORDER BY rowid')
      .all()
      .map((r: Row) => this.toConversation(r));
  }

  getConversation(id: string): Conversation | null {
    const r = this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
    return r ? this.toConversation(r) : null;
  }

  findAskConversation(askerId: string, targetId: string): Conversation | null {
    const r = this.db
      .prepare("SELECT * FROM conversations WHERE kind = 'ask' AND ask_from = ? AND ask_to = ? ORDER BY rowid LIMIT 1")
      .get(askerId, targetId);
    return r ? this.toConversation(r) : null;
  }

  /** The member an `ask` conversation was asked of, or null for any other conversation. */
  askTarget(conversationId: string): string | null {
    const r = this.db.prepare("SELECT ask_to FROM conversations WHERE id = ? AND kind = 'ask'").get(conversationId);
    return (r?.ask_to as string | null | undefined) ?? null;
  }

  createDelegation(input: Omit<Delegation, 'conversationId' | 'createdAt'> & { title: string }): Conversation {
    const { fromId, toId, cwd, repoRoot, task, title } = input;
    return this.transaction(() => {
      const c = this.createConversation({ kind: 'delegate', title, memberIds: [fromId, toId] });
      this.db.prepare('INSERT INTO delegations (conversation_id, from_id, to_id, cwd, repo_root, task, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(c.id, fromId, toId, cwd, repoRoot, task, c.createdAt);
      return { ...c, delegate: { fromId, toId, cwd, status: 'running', round: 0 } };
    });
  }

  getDelegation(conversationId: string): Delegation | null {
    const row = this.db.prepare('SELECT * FROM delegations WHERE conversation_id = ?').get(conversationId);
    return row ? toDelegation(row) : null;
  }

  startRound(conversationId: string, invocationId: string): DelegateRound {
    const n = this.db.prepare('SELECT COALESCE(MAX(n), 0) + 1 AS next FROM delegate_rounds WHERE conversation_id = ?')
      .get(conversationId)?.next;
    const round: DelegateRound = {
      id: randomUUID(), conversationId, n: Number(n), invocationId, status: 'running',
      snapshot: null, startedAt: Date.now(), endedAt: null, summary: null, report: null, error: null,
    };
    this.db.prepare('INSERT INTO delegate_rounds (id, conversation_id, n, invocation_id, status, started_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(round.id, conversationId, round.n, invocationId, round.status, round.startedAt);
    return round;
  }

  setRoundSnapshot(roundId: string, snap: RepoSnapshot): void {
    this.db.prepare('UPDATE delegate_rounds SET snapshot = ? WHERE id = ?').run(JSON.stringify(snap), roundId);
  }

  finishRound(roundId: string, patch: { status: DelegateStatus; summary?: string; report?: ChangeReport; error?: string }): void {
    this.db.prepare('UPDATE delegate_rounds SET status = ?, ended_at = ?, summary = ?, report = ?, error = ? WHERE id = ?')
      .run(patch.status, Date.now(), patch.summary ?? null, patch.report ? JSON.stringify(patch.report) : null, patch.error ?? null, roundId);
  }

  latestRound(conversationId: string): DelegateRound | null {
    const row = this.db.prepare('SELECT * FROM delegate_rounds WHERE conversation_id = ? ORDER BY n DESC LIMIT 1').get(conversationId);
    return row ? toDelegateRound(row) : null;
  }

  markRunningRoundsInterrupted(): string[] {
    return this.transaction(() => {
      const rows = this.db.prepare(
        "UPDATE delegate_rounds SET status = 'interrupted', ended_at = ? WHERE status = 'running' RETURNING conversation_id, invocation_id",
      ).all(Date.now());
      for (const row of rows) this.finishInvocation(row.invocation_id as string, 'interrupted');
      return [...new Set(rows.map((row) => row.conversation_id as string))];
    });
  }

  updateSettings(id: string, patch: Partial<Settings>, title?: string): Conversation {
    const c = this.getConversation(id);
    if (!c) throw new Error(`unknown conversation ${id}`);
    const settings = { ...c.settings, ...patch };
    const nextTitle = title ?? c.title;
    this.db.prepare('UPDATE conversations SET settings = ?, title = ? WHERE id = ?').run(JSON.stringify(settings), nextTitle, id);
    return { ...c, settings, title: nextTitle };
  }

  listConversationMembers(id: string): Member[] {
    return this.db
      .prepare(
        'SELECT m.* FROM members m JOIN conversation_members cm ON cm.member_id = m.id WHERE cm.conversation_id = ? ORDER BY m.rowid',
      )
      .all(id)
      .map(toMember);
  }

  addMessage(input: {
    conversationId: string;
    senderId: string | null;
    kind?: 'normal' | 'system';
    body: string;
    mentions?: string[];
    replyTo?: string | null;
    attachments?: Attachment[];
    meta?: Record<string, unknown> | null;
  }): Message {
    const id = randomUUID();
    const createdAt = Date.now();
    const info = this.db
      .prepare(
        'INSERT INTO messages (id, conversation_id, sender_id, kind, body, mentions, reply_to, attachments, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        input.conversationId,
        input.senderId,
        input.kind ?? 'normal',
        input.body,
        JSON.stringify(input.mentions ?? []),
        input.replyTo ?? null,
        JSON.stringify(input.attachments ?? []),
        input.meta ? JSON.stringify(input.meta) : null,
        createdAt,
      );
    return {
      id,
      seq: Number(info.lastInsertRowid),
      conversationId: input.conversationId,
      senderId: input.senderId,
      kind: input.kind ?? 'normal',
      body: input.body,
      mentions: input.mentions ?? [],
      replyTo: input.replyTo ?? null,
      attachments: input.attachments ?? [],
      meta: input.meta ?? null,
      createdAt,
    };
  }

  listMessages(conversationId: string, opts: { beforeSeq?: number; limit?: number } = {}): Message[] {
    const limit = opts.limit ?? 50;
    const before = opts.beforeSeq ?? Number.MAX_SAFE_INTEGER;
    return this.db
      .prepare('SELECT * FROM messages WHERE conversation_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
      .all(conversationId, before, limit)
      .map(toMessage)
      .reverse();
  }

  listMessagesAfter(conversationId: string, seq: number): Message[] {
    return this.db
      .prepare('SELECT * FROM messages WHERE conversation_id = ? AND seq > ? ORDER BY seq')
      .all(conversationId, seq)
      .map(toMessage);
  }

  maxSeq(conversationId: string): number {
    const r = this.db.prepare('SELECT MAX(seq) AS s FROM messages WHERE conversation_id = ?').get(conversationId);
    return Number(r?.s ?? 0);
  }

  getAgentSession(conversationId: string, memberId: string): { harnessSessionId: string; lastSeenSeq: number } | null {
    const r = this.db
      .prepare('SELECT * FROM agent_sessions WHERE conversation_id = ? AND member_id = ?')
      .get(conversationId, memberId);
    return r ? { harnessSessionId: r.harness_session_id as string, lastSeenSeq: Number(r.last_seen_seq) } : null;
  }

  setAgentSession(conversationId: string, memberId: string, harnessSessionId: string, lastSeenSeq: number): void {
    this.db
      .prepare(
        'INSERT INTO agent_sessions (conversation_id, member_id, harness_session_id, last_seen_seq) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT (conversation_id, member_id) DO UPDATE SET harness_session_id = excluded.harness_session_id, last_seen_seq = excluded.last_seen_seq',
      )
      .run(conversationId, memberId, harnessSessionId, lastSeenSeq);
  }

  clearAgentSession(conversationId: string, memberId: string): void {
    this.db
      .prepare('DELETE FROM agent_sessions WHERE conversation_id = ? AND member_id = ?')
      .run(conversationId, memberId);
  }

  startInvocation(conversationId: string, memberId: string, reason: string): string {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO invocations (id, conversation_id, member_id, reason, started_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, conversationId, memberId, reason, Date.now());
    return id;
  }

  finishInvocation(id: string, outcome: Outcome): void {
    this.db.prepare('UPDATE invocations SET ended_at = ?, outcome = ? WHERE id = ?').run(Date.now(), outcome, id);
  }

  getInvocation(id: string): Invocation | null {
    const r = this.db.prepare('SELECT * FROM invocations WHERE id = ?').get(id);
    return r ? toInvocation(r) : null;
  }

  listInvocations(conversationId: string): Invocation[] {
    return this.db
      .prepare('SELECT * FROM invocations WHERE conversation_id = ? ORDER BY started_at, rowid')
      .all(conversationId)
      .map(toInvocation);
  }

  /** Newest launches first; insertion order is stable even when clocks repeat or move backwards. */
  listRecentInvocations(conversationId: string, limit = 50): Invocation[] {
    const bounded = Number.isFinite(limit) ? Math.min(50, Math.max(0, Math.floor(limit))) : 50;
    return this.db
      .prepare('SELECT * FROM invocations WHERE conversation_id = ? ORDER BY rowid DESC LIMIT ?')
      .all(conversationId, bounded)
      .map(toInvocation);
  }

  /** Triage does not supersede a member's conversation reply attempt. */
  latestMemberInvocation(conversationId: string, memberId: string): Invocation | null {
    const row = this.db
      .prepare("SELECT * FROM invocations WHERE conversation_id = ? AND member_id = ? AND reason != 'triage' ORDER BY rowid DESC LIMIT 1")
      .get(conversationId, memberId);
    return row ? toInvocation(row) : null;
  }

  countInvocationsSince(conversationId: string, sinceMs: number): number {
    const r = this.db
      .prepare('SELECT COUNT(*) AS n FROM invocations WHERE conversation_id = ? AND started_at >= ?')
      .get(conversationId, sinceMs);
    return Number(r?.n ?? 0);
  }

  countInvocationsByReasonSince(reason: string, sinceMs: number): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM invocations WHERE reason = ? AND started_at >= ?').get(reason, sinceMs);
    return Number(row?.n ?? 0);
  }

  markUnfinishedInterrupted(): number {
    const info = this.db
      .prepare("UPDATE invocations SET ended_at = ?, outcome = 'interrupted' WHERE outcome IS NULL")
      .run(Date.now());
    return Number(info.changes);
  }
}
