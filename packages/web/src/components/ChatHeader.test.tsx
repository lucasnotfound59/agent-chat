import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Conversation } from '../types';
import { ChatHeader } from './ChatHeader';

const settings = { debounceMs: 3000, maxAgentRounds: 6, dailyInvocationCap: 200, timeoutMs: 300000, paused: false };
const group: Conversation = { id: 'g', kind: 'group', title: '讨论组', settings, memberIds: [], createdAt: 1 };

describe('ChatHeader', () => {
  it('shows the full directory, status and cancel action for a running delegation', () => {
    const cwd = join(tmpdir(), 'repo', 'work');
    const delegate = { cwd, fromId: 'c', toId: 'a', status: 'running' as const, round: 1 };
    const conversation: Conversation = { ...group, kind: 'delegate', delegate };
    const actions = { onTogglePause: vi.fn(), onStop: vi.fn(), onResume: vi.fn(), onSettings: vi.fn(), onCancelDelegation: vi.fn() };
    const { rerender } = render(<ChatHeader conversation={conversation} memberNames={[]} stopped={false} {...actions} />);
    expect(screen.getByText(cwd)).toBeTruthy();
    expect(screen.getByText('运行中')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(actions.onCancelDelegation).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: /暂停|会话设置/ })).toBeNull();

    rerender(<ChatHeader conversation={{ ...conversation, delegate: { ...delegate, status: 'done' } }} memberNames={[]} stopped={false} {...actions} />);
    expect(screen.getByText('完成')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull();
  });

  it('shows the pause switch only for groups, and stop or resume', () => {
    const on = { onTogglePause: vi.fn(), onStop: vi.fn(), onResume: vi.fn() };
    const { rerender } = render(<ChatHeader conversation={group} memberNames={['我', 'Alpha']} stopped={false} {...on} />);
    expect(screen.getByRole('heading', { name: '讨论组' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '⏸ 暂停本群' }));
    expect(on.onTogglePause).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '■ 全部停止' }));
    expect(on.onStop).toHaveBeenCalled();

    rerender(<ChatHeader conversation={{ ...group, settings: { ...settings, paused: true } }} memberNames={[]} stopped {...on} />);
    expect(screen.getByRole('button', { name: '▶ 恢复本群' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '▶ 恢复' }));
    expect(on.onResume).toHaveBeenCalled();

    rerender(<ChatHeader conversation={{ ...group, kind: 'dm' }} memberNames={[]} stopped={false} {...on} />);
    expect(screen.queryByRole('button', { name: '⏸ 暂停本群' })).toBeNull();
  });

  it('still offers stop with no conversation open', () => {
    render(<ChatHeader conversation={null} memberNames={[]} stopped={false} onTogglePause={() => {}} onStop={() => {}} onResume={() => {}} />);
    expect(screen.getByRole('button', { name: '■ 全部停止' })).toBeTruthy();
  });

  it('opens settings for the selected conversation only when a handler is provided', () => {
    const onSettings = vi.fn();
    const actions = { onTogglePause: vi.fn(), onStop: vi.fn(), onResume: vi.fn() };
    const { rerender } = render(<ChatHeader conversation={group} memberNames={[]} stopped={false} onSettings={onSettings} {...actions} />);
    fireEvent.click(screen.getByRole('button', { name: '会话设置' }));
    expect(onSettings).toHaveBeenCalledOnce();

    rerender(<ChatHeader conversation={{ ...group, kind: 'dm' }} memberNames={[]} stopped={false} onSettings={onSettings} {...actions} />);
    expect(screen.getByRole('button', { name: '会话设置' })).toBeTruthy();

    rerender(<ChatHeader conversation={null} memberNames={[]} stopped={false} onSettings={onSettings} {...actions} />);
    expect(screen.queryByRole('button', { name: '会话设置' })).toBeNull();

    rerender(<ChatHeader conversation={group} memberNames={[]} stopped={false} {...actions} />);
    expect(screen.queryByRole('button', { name: '会话设置' })).toBeNull();
  });

  it('opens history only for a selected conversation with a handler', () => {
    const onHistory = vi.fn();
    const actions = { onTogglePause: vi.fn(), onStop: vi.fn(), onResume: vi.fn() };
    const { rerender } = render(<ChatHeader conversation={null} memberNames={[]} stopped={false} onHistory={onHistory} {...actions} />);
    expect(screen.queryByRole('button', { name: '调用记录' })).toBeNull();
    rerender(<ChatHeader conversation={group} memberNames={[]} stopped={false} onHistory={onHistory} {...actions} />);
    fireEvent.click(screen.getByRole('button', { name: '调用记录' }));
    expect(onHistory).toHaveBeenCalledOnce();
    rerender(<ChatHeader conversation={{ ...group, kind: 'dm' }} memberNames={[]} stopped={false} onHistory={onHistory} {...actions} />);
    expect(screen.getByRole('button', { name: '调用记录' })).toBeTruthy();
    rerender(<ChatHeader conversation={group} memberNames={[]} stopped={false} {...actions} />);
    expect(screen.queryByRole('button', { name: '调用记录' })).toBeNull();
  });
});
