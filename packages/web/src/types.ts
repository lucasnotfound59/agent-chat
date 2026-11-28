// Mirrors packages/hub/src/types.ts (keep in sync) plus the shapes the hub's HTTP API adds.
export interface Availability {
  ok: boolean;
  reason?: string;
}

export interface Member {
  id: string;
  kind: 'human' | 'agent';
  name: string;
  bio: string;
  adapter: string | null;
}

/** A member as /api/state returns it. */
export type MemberView = Member & { availability: Availability | null };

export interface Settings {
  debounceMs: number;
  maxAgentRounds: number;
  dailyInvocationCap: number;
  timeoutMs: number;
  paused: boolean;
}

export type ConversationSettingsPatch = Partial<Settings> & { title?: string };

export interface Conversation {
  id: string;
  kind: 'dm' | 'group' | 'ask' | 'delegate';
  title: string;
  settings: Settings;
  memberIds: string[];
  createdAt: number;
  delegate?: DelegateSummary;
}

export type DelegateStatus = 'running' | 'done' | 'failed' | 'timeout' | 'cancelled' | 'interrupted';

export const DELEGATE_STATUS_TEXT: Record<DelegateStatus, string> = {
  running: '运行中',
  done: '完成',
  failed: '失败',
  timeout: '超时',
  cancelled: '已取消',
  interrupted: '已中断',
};

export interface DelegateSummary {
  fromId: string;
  toId: string;
  cwd: string;
  status: DelegateStatus;
  round: number;
}

export interface ChangeReport {
  diffStat: string;
  files: { status: string; path: string }[];
  newUntracked: string[];
  changedUntracked: string[];
  untrackedChecked: boolean;
  gitStateChanged: string[];
}

export type ConversationView = Conversation & { lastMessage: Message | null };

export interface Attachment {
  name: string;
  file: string;
}

export interface Message {
  id: string;
  seq: number;
  conversationId: string;
  senderId: string | null;
  kind: 'normal' | 'system';
  body: string;
  mentions: string[];
  replyTo: string | null;
  attachments: Attachment[];
  meta: (Record<string, unknown> & { delegateReport?: ChangeReport }) | null;
  createdAt: number;
}

export type Outcome = 'replied' | 'silent' | 'timeout' | 'error' | 'interrupted';

export interface Invocation {
  id: string;
  conversationId: string;
  memberId: string;
  reason: string;
  startedAt: number;
  endedAt: number | null;
  outcome: Outcome | null;
}

export type RetryRefusal =
  | 'not_found' | 'stopped' | 'ask' | 'delegate' | 'triage' | 'paused' | 'running' | 'unavailable' | 'capped'
  | 'not_failed' | 'superseded' | 'pending';

export type InvocationHistoryEntry = Invocation & { retryReason: RetryRefusal | null };

export interface InvocationHistoryResponse {
  items: InvocationHistoryEntry[];
  dailyUsed: number;
  dailyCap: number;
}

export type RetryResult = { started: true } | { started: false; reason: RetryRefusal };

export type HubEvent =
  | { type: 'message'; message: Message }
  | { type: 'typing'; conversationId: string; memberId: string; active: boolean }
  | { type: 'conversation'; conversation: Conversation }
  | { type: 'stopped'; stopped: boolean }
  | { type: 'availability'; adapter: string; availability: Availability };

export interface StateResponse {
  me: Member;
  members: MemberView[];
  conversations: ConversationView[];
  stopped: boolean;
}
