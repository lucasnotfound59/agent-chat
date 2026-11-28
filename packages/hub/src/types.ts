import type { Availability } from '@agent-chat/adapters';
import type { ChangeReport, RepoSnapshot } from './git';

export type MemberKind = 'human' | 'agent';

export interface Member {
  id: string;
  kind: MemberKind;
  name: string;
  bio: string;
  adapter: string | null;
}

export interface Settings {
  debounceMs: number;
  maxAgentRounds: number;
  dailyInvocationCap: number;
  timeoutMs: number;
  paused: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  debounceMs: 3000,
  maxAgentRounds: 6,
  dailyInvocationCap: 200,
  timeoutMs: 300000,
  paused: false,
};

export interface Conversation {
  id: string;
  kind: 'dm' | 'group' | 'ask' | 'delegate';
  title: string;
  settings: Settings;
  memberIds: string[];
  createdAt: number;
  delegate?: DelegateSummary;
}

export function isAgentDriven(c: Conversation): boolean {
  return c.kind === 'ask' || c.kind === 'delegate';
}

export type DelegateStatus = 'running' | 'done' | 'failed' | 'timeout' | 'cancelled' | 'interrupted';

export interface DelegateSummary {
  fromId: string;
  toId: string;
  cwd: string;
  status: DelegateStatus;
  round: number;
}

export interface Delegation {
  conversationId: string;
  fromId: string;
  toId: string;
  cwd: string;
  repoRoot: string;
  task: string;
  createdAt: number;
}

export interface DelegateRound {
  id: string;
  conversationId: string;
  n: number;
  invocationId: string;
  status: DelegateStatus;
  snapshot: RepoSnapshot | null;
  startedAt: number;
  endedAt: number | null;
  summary: string | null;
  report: ChangeReport | null;
  error: string | null;
}

export interface Attachment {
  name: string;
  /** Path relative to <dataDir>/attachments. */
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
  meta: Record<string, unknown> | null;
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

export type HubEvent =
  | { type: 'message'; message: Message }
  | { type: 'typing'; conversationId: string; memberId: string; active: boolean }
  | { type: 'conversation'; conversation: Conversation }
  | { type: 'stopped'; stopped: boolean }
  | { type: 'availability'; adapter: string; availability: Availability };
