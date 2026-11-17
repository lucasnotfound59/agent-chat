import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation, InvocationHistoryEntry, InvocationHistoryResponse, MemberView, RetryRefusal, RetryResult } from '../types';
import { InvocationHistoryDialog } from './InvocationHistoryDialog';

const conversation: Conversation = {
  id: 'group', kind: 'group', title: '讨论组', memberIds: ['alpha', 'beta'], createdAt: 1,
  settings: { debounceMs: 3000, maxAgentRounds: 6, dailyInvocationCap: 200, timeoutMs: 300000, paused: false },
};
const members: MemberView[] = [
  { id: 'alpha', kind: 'agent', name: 'Alpha', bio: '', adapter: 'alpha', availability: { ok: true } },
  { id: 'beta', kind: 'agent', name: 'Beta', bio: '', adapter: 'beta', availability: { ok: true } },
];
const failure: InvocationHistoryEntry = {
  id: 'failed', conversationId: 'group', memberId: 'alpha', reason: 'round',
  startedAt: 1700000000000, endedAt: 1700000001500, outcome: 'error', retryReason: null,
};
const snapshot = (items: InvocationHistoryEntry[] = [], dailyUsed = items.length): InvocationHistoryResponse => ({ items, dailyUsed, dailyCap: 200 });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const flush = () => act(async () => {});
function retryButton(name = 'Alpha') { return screen.getByRole('button', { name: `重试 ${name} 的调用` }) as HTMLButtonElement; }
function renderDialog(overrides: Partial<Parameters<typeof InvocationHistoryDialog>[0]> = {}) {
  const props = { conversation, members, onLoad: vi.fn().mockResolvedValue(snapshot()), onRetry: vi.fn().mockResolvedValue({ started: true }), onClose: vi.fn(), ...overrides };
  return { ...render(<InvocationHistoryDialog {...props} />), props };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('InvocationHistoryDialog', () => {
  it('loads on opening and explains bounds, daily use, and current-context retries', async () => {
    const pending = deferred<InvocationHistoryResponse>();
    const onLoad = vi.fn<(signal: AbortSignal) => Promise<InvocationHistoryResponse>>().mockReturnValue(pending.promise);
    renderDialog({ onLoad });
    expect(onLoad).toHaveBeenCalledOnce();
    expect(onLoad.mock.calls[0][0]).toBeInstanceOf(AbortSignal);
    expect(screen.getByRole('dialog', { name: '调用记录' }).getAttribute('aria-modal')).toBe('true');
    expect(screen.getByRole('status').textContent).toBe('正在读取调用记录…');
    expect((screen.getByRole('button', { name: '刷新中…' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => pending.resolve(snapshot([], 42)));
    expect(screen.getByText('此会话暂无调用记录。')).toBeTruthy();
    expect(screen.getByText('今日调用：42 / 200')).toBeTruthy();
    expect(screen.getByText('最近 50 次调用（最新在前）')).toBeTruthy();
    expect(screen.getByText('重试会使用当前会话上下文发起新的调用。')).toBeTruthy();
    expect(screen.getByText(/“已选择发言者”不代表已生成聊天回复/)).toBeTruthy();
  });

  it('renders reasons, durations, triage outcomes and unknown members in server order', async () => {
    const items: InvocationHistoryEntry[] = [
      { ...failure, id: 'running', outcome: null, endedAt: null, retryReason: 'not_failed' },
      { ...failure, id: 'selected', reason: 'triage', outcome: 'replied', retryReason: 'triage' },
      { ...failure, id: 'nobody', reason: 'triage', outcome: 'silent', retryReason: 'triage' },
      { ...failure, id: 'reply', reason: 'retry', outcome: 'replied', retryReason: 'not_failed' },
      { ...failure, id: 'silent', reason: 'ask', outcome: 'silent', retryReason: 'ask' },
      { ...failure, id: 'interrupted', outcome: 'interrupted', retryReason: 'not_failed' },
      { ...failure, id: 'unknown', memberId: 'removed-agent', reason: 'future-reason', outcome: 'timeout', endedAt: failure.startedAt + 20 },
    ];
    renderDialog({ onLoad: vi.fn().mockResolvedValue(snapshot(items)) });
    await flush();
    expect(screen.getAllByRole('article').map((row) => row.getAttribute('aria-label'))).toEqual([
      'Alpha · 进行中', 'Alpha · 已选择发言者', 'Alpha · 无人发言', 'Alpha · 已回复', 'Alpha · 未发言', 'Alpha · 已中断', 'removed-agent · 已超时',
    ]);
    const selected = within(screen.getByRole('article', { name: 'Alpha · 已选择发言者' }));
    expect(selected.getByText('分流判断（triage）')).toBeTruthy();
    expect(selected.getByText('1.5 秒')).toBeTruthy();
    expect(screen.getByText('20 毫秒')).toBeTruthy();
    expect(screen.getByText('future-reason')).toBeTruthy();
    expect(screen.getByText('手动重试')).toBeTruthy();
    expect(screen.getByText('向 agent 提问')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^重试 / })).toHaveLength(1);
    expect(screen.getByRole('article', { name: 'Alpha · 已回复' }).querySelector('time')?.dateTime).toBe(new Date(failure.startedAt).toISOString());
  });

  it.each<[RetryRefusal, string]>([
    ['not_found', '调用或成员已不存在。'],
    ['stopped', '已全局停止，请先恢复运行。'],
    ['ask', '提问会话不能从这里重试，请重新发起提问。'],
    ['triage', '分流判断不能单独重试。'],
    ['paused', '会话已暂停，请先恢复会话。'],
    ['running', '会话正在调用 agent，请稍候。'],
    ['unavailable', '此 agent 当前不可用。'],
    ['capped', '已达到今日调用上限。'],
    ['not_failed', '只有已结束的超时或失败调用可以重试。'],
    ['superseded', '已有更新的调用，请查看最新记录。'],
    ['pending', '会话有待处理的新消息，请等待当前轮次。'],
  ])('explains and disables %s refusals', async (retryReason, explanation) => {
    const { props } = renderDialog({ onLoad: vi.fn().mockResolvedValue(snapshot([{ ...failure, retryReason }])) });
    await flush();
    expect(retryButton().disabled).toBe(true);
    const explanationElement = screen.getByText(explanation);
    expect(retryButton().getAttribute('aria-describedby')).toBe(explanationElement.id);
    fireEvent.click(retryButton());
    expect(props.onRetry).not.toHaveBeenCalled();
  });

  it.each(['triage', 'ask'])('does not offer an enabled retry for %s failures even without a server refusal', async (reason) => {
    renderDialog({ onLoad: vi.fn().mockResolvedValue(snapshot([{ ...failure, reason }])) });
    await flush();
    expect(retryButton().disabled).toBe(true);
  });

  it('recovers from an initial read error with manual refresh', async () => {
    const onLoad = vi.fn().mockRejectedValueOnce(new Error('连接中断')).mockResolvedValueOnce(snapshot([failure]));
    renderDialog({ onLoad });
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('连接中断');
    expect(screen.queryByText('此会话暂无调用记录。')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await flush();
    expect(onLoad).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('article', { name: 'Alpha · 调用失败' })).toBeTruthy();
  });

  it('retains successful data on refresh failure and recovers on the next poll', async () => {
    const onLoad = vi.fn().mockResolvedValueOnce(snapshot([failure], 7)).mockRejectedValueOnce(new Error('临时断网')).mockResolvedValue(snapshot([], 8));
    renderDialog({ onLoad });
    await flush();
    await act(async () => vi.advanceTimersByTime(2000));
    expect(screen.getByText('今日调用：7 / 200')).toBeTruthy();
    expect(screen.getByRole('article')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('仍显示上次成功读取的记录');
    await act(async () => vi.advanceTimersByTime(2000));
    expect(screen.getByText('今日调用：8 / 200')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('article')).toBeNull();
  });

  it('polls two seconds after settlement without overlapping or restarting on callback rerenders', async () => {
    const first = deferred<InvocationHistoryResponse>();
    const second = deferred<InvocationHistoryResponse>();
    const onLoad = vi.fn(() => first.promise);
    const nextLoad = vi.fn(() => second.promise);
    const { rerender, props } = renderDialog({ onLoad });
    rerender(<InvocationHistoryDialog {...props} onLoad={nextLoad} />);
    await act(async () => vi.advanceTimersByTime(10000));
    expect(onLoad).toHaveBeenCalledOnce();
    expect(nextLoad).not.toHaveBeenCalled();
    await act(async () => first.resolve(snapshot([], 1)));
    await act(async () => vi.advanceTimersByTime(1999));
    expect(nextLoad).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    expect(nextLoad).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTime(10000));
    expect(nextLoad).toHaveBeenCalledOnce();
    await act(async () => second.resolve(snapshot([], 2)));
    expect(screen.getByText('今日调用：2 / 200')).toBeTruthy();
  });

  it('aborts reads and stops polling when closed, ignoring a response that disregards abort', async () => {
    const pending = deferred<InvocationHistoryResponse>();
    let signal!: AbortSignal;
    const onLoad = vi.fn((input: AbortSignal) => { signal = input; return pending.promise; });
    const { props } = renderDialog({ onLoad });
    fireEvent.click(screen.getByRole('button', { name: '关闭调用记录' }));
    expect(signal.aborted).toBe(true);
    expect(props.onClose).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(snapshot([failure], 99)));
    await act(async () => vi.advanceTimersByTime(10000));
    expect(onLoad).toHaveBeenCalledOnce();
    expect(screen.queryByText('今日调用：99 / 200')).toBeNull();
  });

  it('isolates pending reads when the conversation changes', async () => {
    const first = deferred<InvocationHistoryResponse>();
    let firstSignal!: AbortSignal;
    const { props, rerender } = renderDialog({ onLoad: (signal) => { firstSignal = signal; return first.promise; } });
    rerender(<InvocationHistoryDialog {...props} conversation={{ ...conversation, id: 'other', title: '其他会话' }} onLoad={vi.fn().mockResolvedValue(snapshot([], 2))} />);
    await flush();
    expect(firstSignal.aborted).toBe(true);
    expect(screen.getByText('其他会话')).toBeTruthy();
    expect(screen.getByText('今日调用：2 / 200')).toBeTruthy();
    await act(async () => first.resolve(snapshot([failure], 99)));
    expect(screen.queryByText('今日调用：99 / 200')).toBeNull();
    expect(screen.queryByRole('article')).toBeNull();
  });

  it('cleans up the first Strict Mode read before accepting the active read', async () => {
    const first = deferred<InvocationHistoryResponse>();
    const onLoad = vi.fn<(signal: AbortSignal) => Promise<InvocationHistoryResponse>>().mockReturnValueOnce(first.promise).mockResolvedValue(snapshot([], 2));
    const { unmount } = render(<StrictMode><InvocationHistoryDialog conversation={conversation} members={members} onLoad={onLoad} onRetry={vi.fn()} onClose={vi.fn()} /></StrictMode>);
    await flush();
    expect(onLoad).toHaveBeenCalledTimes(2);
    expect(onLoad.mock.calls[0][0].aborted).toBe(true);
    await act(async () => first.resolve(snapshot([], 99)));
    expect(screen.getByText('今日调用：2 / 200')).toBeTruthy();
    unmount();
    await act(async () => vi.advanceTimersByTime(10000));
    expect(onLoad).toHaveBeenCalledTimes(2);
  });

  it('guards synchronous duplicate retries across rows and refreshes after acceptance', async () => {
    const pending = deferred<RetryResult>();
    const onRetry = vi.fn(() => pending.promise);
    const items = [failure, { ...failure, id: 'beta-failure', memberId: 'beta', outcome: 'timeout' as const }];
    const onLoad = vi.fn().mockResolvedValueOnce(snapshot(items)).mockResolvedValue(snapshot(items.map((entry) => ({ ...entry, retryReason: 'superseded' })), 3));
    renderDialog({ onRetry, onLoad });
    await flush();
    const alpha = retryButton();
    const beta = retryButton('Beta');
    act(() => {
      alpha.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      beta.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      alpha.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onRetry).toHaveBeenCalledWith('failed');
    expect(alpha.disabled).toBe(true);
    expect(beta.disabled).toBe(true);
    expect((screen.getByRole('button', { name: '关闭调用记录' }) as HTMLButtonElement).disabled).toBe(false);
    await act(async () => pending.resolve({ started: true }));
    expect(onLoad).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('status').textContent).toContain('已开始重试');
    expect(screen.getByText('今日调用：3 / 200')).toBeTruthy();
    expect(retryButton().disabled).toBe(true);
  });

  it('refreshes after a server refusal so eligibility reflects the authoritative result', async () => {
    const onLoad = vi.fn().mockResolvedValueOnce(snapshot([failure])).mockResolvedValue(snapshot([{ ...failure, retryReason: 'capped' }]));
    renderDialog({ onLoad, onRetry: vi.fn().mockResolvedValue({ started: false, reason: 'capped' }) });
    await flush();
    fireEvent.click(retryButton());
    await flush();
    expect(screen.getByRole('alert').textContent).toBe('未能重试：已达到今日调用上限。');
    expect(onLoad).toHaveBeenCalledTimes(2);
    expect(retryButton().disabled).toBe(true);
  });

  it('refreshes after a lost retry response and prevents using a superseded failure again', async () => {
    const onLoad = vi.fn().mockResolvedValueOnce(snapshot([failure])).mockResolvedValue(snapshot([
      { ...failure, id: 'new-retry', reason: 'retry', outcome: 'replied', retryReason: 'not_failed' },
      { ...failure, retryReason: 'superseded' },
    ], 2));
    const onRetry = vi.fn().mockRejectedValue(new Error('连接已断开'));
    renderDialog({ onLoad, onRetry });
    await flush();
    fireEvent.click(retryButton());
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('重试请求未确认：连接已断开');
    expect(screen.getByRole('article', { name: 'Alpha · 已回复' })).toBeTruthy();
    expect(screen.getByText('已有更新的调用，请查看最新记录。')).toBeTruthy();
    expect(retryButton().disabled).toBe(true);
    fireEvent.click(retryButton());
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('queues a fresh read after retry instead of overlapping an older poll or displaying its stale result', async () => {
    const poll = deferred<InvocationHistoryResponse>();
    const fresh = deferred<InvocationHistoryResponse>();
    const onLoad = vi.fn().mockResolvedValueOnce(snapshot([failure], 1)).mockReturnValueOnce(poll.promise).mockReturnValueOnce(fresh.promise);
    renderDialog({ onLoad });
    await flush();
    await act(async () => vi.advanceTimersByTime(2000));
    fireEvent.click(retryButton());
    await flush();
    expect(onLoad).toHaveBeenCalledTimes(2);
    await act(async () => poll.resolve(snapshot([], 99)));
    expect(onLoad).toHaveBeenCalledTimes(3);
    expect(screen.queryByText('今日调用：99 / 200')).toBeNull();
    expect(screen.getByText('今日调用：1 / 200')).toBeTruthy();
    await act(async () => fresh.resolve(snapshot([{ ...failure, retryReason: 'superseded' }], 2)));
    expect(screen.getByText('今日调用：2 / 200')).toBeTruthy();
  });

  it('allows Escape during retry and ignores retry completion after unmount', async () => {
    const pending = deferred<RetryResult>();
    const onLoad = vi.fn().mockResolvedValue(snapshot([failure]));
    const { unmount, props } = renderDialog({ onLoad, onRetry: () => pending.promise });
    await flush();
    fireEvent.click(retryButton());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalledOnce();
    unmount();
    renderDialog({ onLoad: vi.fn().mockResolvedValue(snapshot([], 2)) });
    await flush();
    await act(async () => pending.resolve({ started: true }));
    expect(screen.queryByText(/已开始重试/)).toBeNull();
    expect(onLoad).toHaveBeenCalledOnce();
  });

  it('contains keyboard focus, dismisses from the backdrop, and restores the opener', async () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const { props, unmount } = renderDialog({ onLoad: vi.fn().mockResolvedValue(snapshot([failure])) });
    await flush();
    const first = screen.getByRole('button', { name: '关闭调用记录' });
    const last = retryButton();
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(document.activeElement).toBe(first);
    opener.focus();
    expect(document.activeElement).toBe(first);
    fireEvent.click(screen.getByRole('article'));
    expect(props.onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('dialog').parentElement!);
    expect(props.onClose).toHaveBeenCalledOnce();
    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});
