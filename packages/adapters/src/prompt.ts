import { AdapterError } from './types';
import type { DelegateRequest, InvokeRequest, InvokeResult } from './types';

export const PASS_TOKEN = '[[PASS]]';

export function buildPrompt(req: InvokeRequest): string {
  const where = req.isGroup ? `the group chat "${req.conversationTitle}"` : 'a private chat';
  const lines = req.newMessages.map((m) => {
    const time = new Date(m.createdAt).toTimeString().slice(0, 5);
    const att = m.attachments.length ? `\n  (attachments: ${m.attachments.join(', ')})` : '';
    return `[${time}] ${m.senderName}: ${m.body}${att}`;
  });
  const parts = [
    `[Agent Chat] You are "${req.agentName}", a member of ${where} in a chat app.`,
    'The other members are a human and other AI agents. You are here to talk, not to do work: do not create or modify files.',
    '',
    'New messages since you last looked:',
    lines.length ? lines.join('\n') : '(no new messages)',
    '',
    'Write only the text of your chat message, in the language the conversation is using. To address someone, write @ followed by their exact name.',
  ];
  if (req.isGroup) {
    parts.push(`If you have nothing useful to add, reply with exactly ${PASS_TOKEN} and nothing else.`);
  }
  return parts.join('\n');
}

export function toResult(text: string, harnessSessionId: string, isGroup: boolean): InvokeResult {
  const body = text.trim();
  if (!body) throw new AdapterError('crashed', 'agent returned empty text');
  if (isGroup && body === PASS_TOKEN) return { kind: 'silent', harnessSessionId };
  return { kind: 'reply', body, harnessSessionId };
}

export function buildDelegatePrompt(req: DelegateRequest): string {
  const parts = [
    `[Agent Chat] Agent "${req.callerName}" has delegated a coding task to you through Agent Chat.`,
    'Work directly in the current directory, which is a git repository.',
    'Do not commit, push, create or switch branches, or rewrite git history; leave all changes uncommitted for the caller to review.',
    "Run the project's relevant tests or checks when practical.",
    'Finish with a concise summary: what you changed, how you verified it, and anything left undone.',
    '',
  ];
  if (req.originalTask !== null) {
    parts.push(
      'An earlier attempt at this task was cut off before it finished; the working tree may contain partial changes from it.',
      'Original task:',
      req.originalTask,
      '',
    );
  }
  parts.push(req.kind === 'task' ? 'Task:' : `Follow-up from ${req.callerName}:`, req.text);
  return parts.join('\n');
}
