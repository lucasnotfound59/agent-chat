import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Conversation } from '../types';
import { ConversationSettingsDialog } from './ConversationSettingsDialog';

const group: Conversation = {
  id: 'group', kind: 'group', title: '讨论组', memberIds: [], createdAt: 1,
  settings: { debounceMs: 3000, maxAgentRounds: 6, dailyInvocationCap: 200, timeoutMs: 300000, paused: true },
};

function change(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function input(label: string): HTMLInputElement {
  return screen.getByLabelText(label) as HTMLInputElement;
}

describe('ConversationSettingsDialog', () => {
  it('prepopulates values in seconds and explains the cap', () => {
    render(<ConversationSettingsDialog conversation={{ ...group, settings: { ...group.settings, timeoutMs: 1001 } }} onSave={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole('dialog', { name: '会话设置' }).getAttribute('aria-modal')).toBe('true');
    expect(input('每日调用上限').value).toBe('200');
    expect(input('回复超时（秒）').value).toBe('1.001');
    expect(input('消息合并等待（秒）').value).toBe('3');
    expect(input('最大连续轮数').value).toBe('6');
    expect(screen.getByText(/设为 0 会停止新的调用/).textContent).toContain('triage');
  });

  it.each(['dm', 'ask'] as const)('offers only cap and timeout in %s conversations', async (kind) => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<ConversationSettingsDialog conversation={{ ...group, kind }} onSave={onSave} onClose={vi.fn()} />);
    expect(screen.queryByLabelText('消息合并等待（秒）')).toBeNull();
    expect(screen.queryByLabelText('最大连续轮数')).toBeNull();
    expect(screen.queryByLabelText('群名')).toBeNull();
    change('每日调用上限', '0');
    change('回复超时（秒）', '1.001');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ dailyInvocationCap: 0, timeoutMs: 1001 }));
  });

  it('converts decimal seconds exactly and saves only changed numeric fields', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    render(<ConversationSettingsDialog conversation={group} onSave={onSave} onClose={onClose} />);
    change('回复超时（秒）', '1.001');
    change('消息合并等待（秒）', '.001');
    change('最大连续轮数', '0');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledOnce();
    expect(onSave).toHaveBeenCalledWith({ timeoutMs: 1001, debounceMs: 1, maxAgentRounds: 0 });
  });

  it('closes an unchanged form without a request, including equivalent decimals', () => {
    const onSave = vi.fn();
    const onClose = vi.fn();
    render(<ConversationSettingsDialog conversation={group} onSave={onSave} onClose={onClose} />);
    change('消息合并等待（秒）', '3.0000');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('keeps the opening snapshot when another update arrives', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const { rerender } = render(<ConversationSettingsDialog conversation={group} onSave={onSave} onClose={onClose} />);
    change('回复超时（秒）', '30');
    rerender(<ConversationSettingsDialog conversation={{ ...group, settings: { ...group.settings, dailyInvocationCap: 500, paused: false } }} onSave={onSave} onClose={onClose} />);
    expect(input('回复超时（秒）').value).toBe('30');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledOnce();
    expect(onSave).toHaveBeenCalledWith({ timeoutMs: 30000 });
  });

  it.each(['', ' ', '-1', '1.5', 'NaN', 'Infinity', '9007199254740992', '9007199254740993'])('rejects invalid count %j', (value) => {
    const onSave = vi.fn();
    const onClose = vi.fn();
    render(<ConversationSettingsDialog conversation={group} onSave={onSave} onClose={onClose} />);
    change('每日调用上限', value);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(screen.getByRole('alert').textContent).toContain('非负整数');
    expect(input('每日调用上限').getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(input('每日调用上限'));
    expect(onSave).not.toHaveBeenCalled();
  });

  it.each(['', '-1', 'NaN', 'Infinity', '0.0001', '1.0000000000000001', '2147483.648', '9007199254740.991'])('rejects invalid or unsafe timer seconds %j', (value) => {
    const onSave = vi.fn();
    render(<ConversationSettingsDialog conversation={group} onSave={onSave} onClose={vi.fn()} />);
    change('回复超时（秒）', value);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(screen.getByRole('alert').textContent).toContain('整毫秒');
    expect(onSave).not.toHaveBeenCalled();
  });

  it('accepts safe maximum counts, the timer boundary, and zero duration', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<ConversationSettingsDialog conversation={group} onSave={onSave} onClose={vi.fn()} />);
    change('每日调用上限', '9007199254740991');
    change('回复超时（秒）', '2147483.647');
    change('消息合并等待（秒）', '0');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledWith({ dailyInvocationCap: Number.MAX_SAFE_INTEGER, timeoutMs: 2147483647, debounceMs: 0 });
  });

  it('retains inputs after a failed save and supports retry', async () => {
    const onSave = vi.fn().mockRejectedValueOnce(new Error('网络连接失败')).mockResolvedValueOnce(undefined);
    const onClose = vi.fn();
    render(<ConversationSettingsDialog conversation={group} onSave={onSave} onClose={onClose} />);
    change('每日调用上限', '15');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect((await screen.findByRole('alert')).textContent).toBe('网络连接失败');
    expect(input('每日调用上限').value).toBe('15');
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenNthCalledWith(2, { dailyInvocationCap: 15 });
  });

  it('prevents duplicate submission and dismissal during a pending save', async () => {
    let resolve!: () => void;
    const onSave = vi.fn(() => new Promise<void>((done) => { resolve = done; }));
    const onClose = vi.fn();
    render(<ConversationSettingsDialog conversation={group} onSave={onSave} onClose={onClose} />);
    change('每日调用上限', '15');
    const dialog = screen.getByRole('dialog');
    fireEvent.submit(dialog);
    fireEvent.submit(dialog);
    expect(onSave).toHaveBeenCalledOnce();
    expect((screen.getByRole('button', { name: '保存中…' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(dialog.parentElement!);
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(dialog);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => resolve());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('contains focus, closes on Escape and restores the opener on unmount', () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const onClose = vi.fn();
    const { unmount } = render(<ConversationSettingsDialog conversation={group} onSave={vi.fn()} onClose={onClose} />);
    const first = input('群名');
    const last = screen.getByRole('button', { name: '保存' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(document.activeElement).toBe(first);
    opener.focus();
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('dismisses from Cancel or backdrop, but not from clicks inside', () => {
    const onClose = vi.fn();
    render(<ConversationSettingsDialog conversation={group} onSave={vi.fn()} onClose={onClose} />);
    fireEvent.click(input('每日调用上限'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('dialog').parentElement!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('does not close a newly opened dialog when an unmounted save resolves', async () => {
    let resolve!: () => void;
    const onSave = vi.fn(() => new Promise<void>((done) => { resolve = done; }));
    const onClose = vi.fn();
    const { unmount } = render(<ConversationSettingsDialog conversation={group} onSave={onSave} onClose={onClose} />);
    change('每日调用上限', '15');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    unmount();
    await act(async () => resolve());
    expect(onClose).not.toHaveBeenCalled();
  });
});
