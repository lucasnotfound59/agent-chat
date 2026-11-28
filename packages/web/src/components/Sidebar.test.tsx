import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { initialState, reduce } from '../store';
import type { StateResponse } from '../types';
import { Sidebar } from './Sidebar';

const settings = { debounceMs: 3000, maxAgentRounds: 6, dailyInvocationCap: 200, timeoutMs: 300000, paused: false };
const state: StateResponse = {
  me: { id: 'me', kind: 'human', name: '我', bio: '', adapter: null },
  members: [
    { id: 'me', kind: 'human', name: '我', bio: '', adapter: null, availability: null },
    { id: 'a', kind: 'agent', name: 'Alpha', bio: '', adapter: 'fake-a', availability: { ok: true } },
    { id: 'c', kind: 'agent', name: 'Claude Code', bio: '', adapter: 'claude', availability: { ok: false, reason: '未登录' } },
  ],
  conversations: [
    { id: 'dm-a', kind: 'dm', title: 'Alpha', settings, memberIds: ['me', 'a'], createdAt: 1, lastMessage: null },
    { id: 'dm-c', kind: 'dm', title: 'Claude Code', settings, memberIds: ['me', 'c'], createdAt: 2, lastMessage: null },
    {
      id: 'g', kind: 'group', title: '讨论组', settings, memberIds: ['me', 'a'], createdAt: 3,
      lastMessage: { id: 'm', seq: 1, conversationId: 'g', senderId: 'a', kind: 'normal', body: '同意', mentions: [], replyTo: null, attachments: [], meta: null, createdAt: 5 },
    },
    { id: 'q', kind: 'ask', title: 'Alpha → Claude Code', settings, memberIds: ['a', 'c'], createdAt: 4, lastMessage: null },
  ],
  stopped: false,
};

function renderSidebar(overrides: Partial<Parameters<typeof Sidebar>[0]> = {}) {
  const props = {
    state: { ...reduce(initialState, { type: 'state', state }), connection: 'open' as const },
    activeId: 'g',
    onSelect: vi.fn(),
    onNewGroup: vi.fn(),
    onRefresh: vi.fn(),
    ...overrides,
  };
  render(<Sidebar {...props} />);
  return props;
}

describe('Sidebar', () => {
  it('lists groups, private chats and asks under their headings, with the last message', () => {
    renderSidebar();
    expect(screen.getByText('群聊')).toBeTruthy();
    expect(screen.getByText('私聊')).toBeTruthy();
    expect(screen.getByText('agent 互问')).toBeTruthy();
    expect(screen.getByRole('button', { name: '讨论组' }).textContent).toContain('Alpha：同意');
    expect(screen.getByRole('button', { name: '讨论组' }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('button', { name: 'Alpha → Claude Code' })).toBeTruthy();
  });

  it('shows the empty delegations section after agent asks', () => {
    renderSidebar();
    const asks = screen.getByText('agent 互问');
    const heading = screen.getByRole('heading', { name: '委托' });
    expect(asks.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(screen.getByRole('region', { name: '委托' })).getByText('还没有委托')).toBeTruthy();
  });

  it('shows the caller, target, folder, and current status for a delegation', () => {
    let chat = reduce(initialState, { type: 'state', state });
    chat = reduce(chat, {
      type: 'event', event: { type: 'conversation', conversation: {
        id: 'work', kind: 'delegate', title: '委托：Update the tests', settings, memberIds: ['c', 'a'], createdAt: 5,
        delegate: { fromId: 'c', toId: 'a', cwd: join(tmpdir(), 'testing-repo') + '/', status: 'running', round: 1 },
      } },
    });
    const props = renderSidebar({ state: chat });
    const region = within(screen.getByRole('region', { name: '委托' }));
    const item = region.getByRole('button', { name: /Update the tests/ });
    expect(within(item).getByText('Claude Code → Alpha')).toBeTruthy();
    expect(within(item).getByText('testing-repo')).toBeTruthy();
    expect(within(item).getByText('运行中')).toBeTruthy();
    fireEvent.click(item);
    expect(props.onSelect).toHaveBeenCalledWith('work');
  });

  it('shows why an agent is unavailable', () => {
    renderSidebar();
    expect(screen.getByRole('button', { name: 'Claude Code' }).textContent).toContain('未登录');
  });

  it('selects a conversation, opens the new-group dialog and refreshes availability', () => {
    const p = renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }));
    expect(p.onSelect).toHaveBeenCalledWith('dm-a');
    fireEvent.click(screen.getByRole('button', { name: '＋ 群聊' }));
    expect(p.onNewGroup).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '重新检查可用状态' }));
    expect(p.onRefresh).toHaveBeenCalled();
    expect(screen.getByText('已连接 hub')).toBeTruthy();
  });
});
