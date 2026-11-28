import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { TOKEN_KEY } from './token';
import type { Conversation, InvocationHistoryResponse, Message } from './types';

afterEach(() => window.localStorage.removeItem(TOKEN_KEY));

it('asks for the address printed by npm run hub when there is no token', () => {
  render(<App />);
  expect(screen.getByText(/npm run hub/)).toBeTruthy();
});

class FakeSocket {
  static instances: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor() {
    FakeSocket.instances.push(this);
  }
  send() {}
  close() {}
  serverClose(code = 1006) {
    this.onclose?.({ code });
  }
}

const BANNER = /页面会自动重连/;

function deferredResponse() {
  let resolve!: (response: Response) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Response>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('connection handling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
    window.localStorage.setItem(TOKEN_KEY, 'tok');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('shows the hub-down banner when the socket closes before ready, and keeps it while retrying', async () => {
    render(<App />);
    expect(screen.queryByText(BANNER)).toBeNull();
    act(() => FakeSocket.instances[0].serverClose());
    expect(screen.getByText(BANNER)).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(FakeSocket.instances.length).toBe(2);
    expect(screen.getByText(BANNER)).toBeTruthy();
  });

  it('keeps the expired screen after a 4001 close and later status events', async () => {
    render(<App />);
    act(() => FakeSocket.instances[0].serverClose(4001));
    expect(screen.getByText('访问令牌已失效。')).toBeTruthy();
    // a stray reconnect (e.g. another socket) must not bring the app back
    act(() => FakeSocket.instances[0].serverClose(1006));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByText('访问令牌已失效。')).toBeTruthy();
    expect(screen.queryByText(BANNER)).toBeNull();
  });
});

describe('conversation controls and drafts', () => {
  const settings = { debounceMs: 0, maxAgentRounds: 1, dailyInvocationCap: 1, timeoutMs: 1, paused: false };
  const me = { id: 'h1', kind: 'human', name: 'me', bio: '', adapter: null };
  const agent = { id: 'a1', kind: 'agent', name: 'bot', bio: '', adapter: 'x', availability: { ok: true } };
  const msg = (conversationId: string, body: string) => ({
    id: `m-${conversationId}`, seq: 1, conversationId, senderId: 'h1', kind: 'normal', body,
    mentions: [], replyTo: null, attachments: [], meta: null, createdAt: 1,
  });
  const dm = { id: 'c-dm', kind: 'dm', title: 'bot', settings, memberIds: ['h1', 'a1'], createdAt: 1, lastMessage: null };
  const group = { id: 'c-group', kind: 'group', title: 'team', settings, memberIds: ['h1', 'a1'], createdAt: 2, lastMessage: null };
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  const invocation = {
    id: 'i /dm', conversationId: 'c-dm', memberId: 'a1', reason: 'dm',
    startedAt: 1000, endedAt: 2000, outcome: 'error' as const, retryReason: null,
  };
  const history: InvocationHistoryResponse = { items: [invocation], dailyUsed: 1, dailyCap: 5 };
  const delegation = {
    ...group, id: 'c-delegate', kind: 'delegate', title: '委托：Update the tests', memberIds: ['a0', 'a1'],
    delegate: { fromId: 'a0', toId: 'a1', cwd: join(tmpdir(), 'repo'), status: 'running', round: 1 },
  } satisfies Conversation;

  async function boot() {
    const view = render(<App />);
    await act(async () => {
      FakeSocket.instances[0].onmessage?.({ data: JSON.stringify({ type: 'ready' }) });
    });
    return view;
  }

  async function select(title: string) {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: title })); });
  }

  beforeEach(() => {
    FakeSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/state')) return json({ me, members: [me, agent], conversations: [dm, group], stopped: false });
        if (url.includes('/c-dm/messages')) return json([msg('c-dm', 'hello from the private chat')]);
        if (url.includes('/c-group/messages')) return json([]);
        if (url.endsWith('/invocations')) return json({ items: [], dailyUsed: 0, dailyCap: 5 });
        return json({});
      }),
    );
    window.localStorage.setItem(TOKEN_KEY, 'tok');
  });
  afterEach(() => vi.unstubAllGlobals());

  async function openDelegation(messages: Message[] = []) {
    await boot();
    act(() => {
      FakeSocket.instances[0].onmessage?.({ data: JSON.stringify({ type: 'conversation', conversation: delegation }) });
    });
    vi.mocked(fetch).mockResolvedValueOnce(json(messages));
    const item = within(screen.getByRole('region', { name: '委托' })).getByRole('button', { name: /Update the tests/ });
    await act(async () => { fireEvent.click(item); });
    return item;
  }

  it('shows the delegation note and an accessible change report with a Git warning', async () => {
    const stat = ' notes.txt | 1 +';
    await openDelegation([{
      ...msg(delegation.id, '变更报告'), kind: 'system', senderId: null,
      meta: {
        delegateReport: {
          files: [{ status: 'M', path: 'notes.txt' }], diffStat: stat, newUntracked: ['new.txt'],
          changedUntracked: ['existing.txt'], untrackedChecked: true, gitStateChanged: ['Branch changed.'],
        },
      },
    }]);
    expect(screen.getByText('这个委托由发起它的 agent 驱动，这里只能查看和取消。')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: '消息' })).toBeNull();
    for (const path of ['notes.txt', 'new.txt', 'existing.txt']) expect(screen.getByText(path)).toBeTruthy();
    expect(screen.getByText(stat.trim()).closest('pre')?.textContent).toBe(stat);
    const warning = screen.getByRole('alert');
    expect(warning.textContent).toContain('Branch changed.');
    expect(warning.classList.contains('delegate-warning')).toBe(true);
  });

  it('surfaces cancellation errors and updates the running badge from a websocket event', async () => {
    const item = await openDelegation();
    expect(within(item).getByText('运行中')).toBeTruthy();
    vi.mocked(fetch).mockResolvedValueOnce(json({ error: '暂时无法取消' }, 503));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect((await screen.findByRole('alert')).textContent).toContain('暂时无法取消');
    expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/delegate/c-delegate/cancel', expect.objectContaining({ method: 'POST', body: '{}' }));

    vi.mocked(fetch).mockResolvedValueOnce(json({ status: 'cancelled' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试取消委托' })); });
    act(() => {
      const conversation = { ...delegation, delegate: { ...delegation.delegate, status: 'cancelled' } };
      FakeSocket.instances[0].onmessage?.({ data: JSON.stringify({ type: 'conversation', conversation }) });
    });
    expect(within(item).getByText('已取消')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull();
  });

  it.each([false, true])('preserves live delegation updates across a stale state response (%s)', async (alreadyListed) => {
    const pending = deferredResponse();
    vi.mocked(fetch).mockReturnValueOnce(pending.promise);
    await boot();
    act(() => {
      const conversation = { ...delegation, delegate: { ...delegation.delegate, status: 'done' } };
      FakeSocket.instances[0].onmessage?.({ data: JSON.stringify({ type: 'conversation', conversation }) });
    });
    const section = within(screen.getByRole('region', { name: '委托' }));
    expect(section.getByText('完成')).toBeTruthy();
    const conversations = alreadyListed ? [dm, { ...delegation, lastMessage: null }] : [dm];
    await act(async () => { pending.resolve(json({ me, members: [me, agent], conversations, stopped: false })); });
    expect(section.getByText('完成')).toBeTruthy();
    expect(section.queryByText('运行中')).toBeNull();
  });

  it('replaces the message list instead of leaving the previous conversation behind', async () => {
    const { container } = render(<App />);
    await act(async () => {
      FakeSocket.instances[0].onmessage?.({ data: JSON.stringify({ type: 'ready' }) });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'bot' }));
    });
    expect(await screen.findByText('hello from the private chat')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'team' }));
    });
    expect(container.querySelectorAll('.messages').length).toBe(1);
    expect(screen.queryByText('hello from the private chat')).toBeNull();
  });

  it('preserves conversation drafts and edits made during a send to a different conversation', async () => {
    await boot();
    await select('bot');
    fireEvent.change(screen.getByRole('textbox', { name: '消息' }), { target: { value: '  private message  ' } });
    const pending = deferredResponse();
    vi.mocked(fetch).mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(vi.mocked(fetch).mock.calls.at(-1)).toEqual([
      '/api/conversations/c-dm/messages',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ body: 'private message' }) }),
    ]);
    fireEvent.change(screen.getByRole('textbox', { name: '消息' }), { target: { value: 'next private message' } });
    await select('team');
    fireEvent.change(screen.getByRole('textbox', { name: '消息' }), { target: { value: 'group draft' } });
    await act(async () => { pending.resolve(json(msg('c-dm', 'private message'))); });
    expect((screen.getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement).value).toBe('group draft');
    await select('bot');
    expect((screen.getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement).value).toBe('next private message');
    await select('team');
    expect((screen.getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement).value).toBe('group draft');
  });

  it('keeps a failed send with its conversation and clears that unchanged draft after retry', async () => {
    await boot();
    await select('bot');
    fireEvent.change(screen.getByRole('textbox', { name: '消息' }), { target: { value: 'keep this draft' } });
    const pending = deferredResponse();
    vi.mocked(fetch).mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await select('team');
    await act(async () => { pending.resolve(json({ error: 'send unavailable' }, 503)); });
    expect(screen.queryByText(/发送失败/)).toBeNull();
    await select('bot');
    expect(screen.getByText('发送失败：send unavailable')).toBeTruthy();
    expect((screen.getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement).value).toBe('keep this draft');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送' })); });
    expect((screen.getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement).value).toBe('');
    expect(screen.queryByText(/发送失败/)).toBeNull();
  });

  it('retries message loading with visible progress and clears its failure', async () => {
    await boot();
    const pending = deferredResponse();
    vi.mocked(fetch).mockReturnValueOnce(pending.promise);
    await select('bot');
    expect(screen.getByText('加载消息中…')).toBeTruthy();
    await act(async () => { pending.resolve(json({ error: 'messages unavailable' }, 503)); });
    expect(screen.getByText('加载消息失败：messages unavailable')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试加载消息' })); });
    expect(screen.getByText('hello from the private chat')).toBeTruthy();
    expect(screen.queryByText(/加载消息失败/)).toBeNull();
  });

  it('keeps message failures scoped to their conversation', async () => {
    await boot();
    vi.mocked(fetch).mockResolvedValueOnce(json({ error: 'private chat unavailable' }, 503));
    await select('bot');
    expect(screen.getByText('加载消息失败：private chat unavailable')).toBeTruthy();
    await select('team');
    expect(screen.queryByText(/加载消息失败/)).toBeNull();
  });

  it('ignores an old network failure after a newer message attempt succeeds', async () => {
    await boot();
    const old = deferredResponse();
    vi.mocked(fetch).mockReturnValueOnce(old.promise);
    await select('bot');
    await select('bot');
    expect(screen.getByText('hello from the private chat')).toBeTruthy();
    await act(async () => { old.reject(new TypeError('offline')); });
    expect(screen.queryByText(/加载消息失败/)).toBeNull();
    expect(screen.queryByText(BANNER)).toBeNull();
  });

  it('retries a failed initial state sync without an existing conversation', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ error: 'state unavailable' }, 503));
    await boot();
    expect(screen.getByText('同步会话失败：state unavailable')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试同步会话' })); });
    expect(screen.getByRole('button', { name: 'bot' })).toBeTruthy();
    expect(screen.queryByText(/同步会话失败/)).toBeNull();
  });

  it.each([
    { action: 'stop', button: '■ 全部停止', label: '停止全部 agent', result: { stopped: true }, initialEvent: null },
    { action: 'resume', button: '▶ 恢复', label: '恢复全部 agent', result: { stopped: false }, initialEvent: { type: 'stopped', stopped: true } },
    { action: 'pause group', button: '⏸ 暂停本群', label: '暂停本群', result: { ...group, settings: { ...settings, paused: true } }, initialEvent: null },
    { action: 'resume group', button: '▶ 恢复本群', label: '恢复本群', result: group, initialEvent: { type: 'conversation', conversation: { ...group, settings: { ...settings, paused: true } } } },
    { action: 'refresh availability', button: '重新检查可用状态', label: '检查可用状态', result: { x: { ok: true } }, initialEvent: null },
  ])('shows and recovers from $action failures', async ({ button, label, result, initialEvent }) => {
    await boot();
    await select('team');
    if (initialEvent) act(() => FakeSocket.instances[0].onmessage?.({ data: JSON.stringify(initialEvent) }));
    vi.mocked(fetch).mockResolvedValueOnce(json({ error: 'temporarily unavailable' }, 503));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: button })); });
    expect(screen.getByText(`${label}失败：temporarily unavailable`)).toBeTruthy();
    const retry = deferredResponse();
    vi.mocked(fetch).mockReturnValueOnce(retry.promise);
    fireEvent.click(screen.getByRole('button', { name: `重试${label}` }));
    expect(screen.getByText(`${label}中…`)).toBeTruthy();
    await act(async () => { retry.resolve(json(result)); });
    expect(screen.queryByText(/temporarily unavailable/)).toBeNull();
    expect(screen.queryByText(`${label}中…`)).toBeNull();
  });

  it.each([
    {
      action: 'stop', button: '■ 全部停止', retry: '重试停止全部 agent',
      event: { type: 'stopped', stopped: true }, result: { stopped: true },
      path: '/api/stop', init: { method: 'POST' },
    },
    {
      action: 'pause', button: '⏸ 暂停本群', retry: '重试暂停本群',
      event: { type: 'conversation', conversation: { ...group, settings: { ...settings, paused: true } } },
      result: { ...group, settings: { ...settings, paused: true } },
      path: '/api/conversations/c-group/settings', init: { method: 'PATCH', body: JSON.stringify({ paused: true }) },
    },
  ])('retries the original $action intent when a server event arrives before the HTTP failure', async ({ button, retry, event, result, path, init }) => {
    await boot();
    await select('team');
    const pending = deferredResponse();
    vi.mocked(fetch).mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole('button', { name: button }));
    await act(async () => {
      FakeSocket.instances[0].onmessage?.({ data: JSON.stringify(event) });
      pending.resolve(json({ error: 'response failed' }, 503));
    });
    vi.mocked(fetch).mockResolvedValueOnce(json(result));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: retry })); });
    expect(vi.mocked(fetch)).toHaveBeenLastCalledWith(path, expect.objectContaining(init));
  });

  it('keeps token expiry terminal through later HTTP failures, success, and socket status', async () => {
    await boot();
    const stop = deferredResponse();
    const refresh = deferredResponse();
    const messages = deferredResponse();
    vi.mocked(fetch).mockReturnValueOnce(stop.promise).mockReturnValueOnce(refresh.promise).mockReturnValueOnce(messages.promise);
    fireEvent.click(screen.getByRole('button', { name: '■ 全部停止' }));
    fireEvent.click(screen.getByRole('button', { name: '重新检查可用状态' }));
    await select('bot');
    await act(async () => {
      stop.resolve(json({}, 401));
      await Promise.resolve();
      await Promise.resolve();
      messages.reject(new TypeError('offline'));
      refresh.resolve(json({ x: { ok: true } }));
      FakeSocket.instances[0].onmessage?.({ data: JSON.stringify({ type: 'ready' }) });
    });
    expect(screen.getByText('访问令牌已失效。')).toBeTruthy();
    expect(screen.queryByText(BANNER)).toBeNull();
    expect(window.localStorage.getItem(TOKEN_KEY)).toBeNull();
  });

  it('keeps settings edits and their destination after a failed save and a selection change', async () => {
    await boot();
    await select('bot');
    fireEvent.click(screen.getByRole('button', { name: '会话设置' }));
    fireEvent.change(screen.getByLabelText('每日调用上限'), { target: { value: '7' } });
    // The open dialog owns its original conversation even if selection changes elsewhere.
    await select('team');
    vi.mocked(fetch).mockResolvedValueOnce(json({ error: 'settings unavailable' }, 503));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })); });
    expect(screen.getByRole('dialog', { name: '会话设置' })).toBeTruthy();
    expect(screen.getByText('settings unavailable')).toBeTruthy();
    expect(vi.mocked(fetch).mock.calls.at(-1)).toEqual([
      '/api/conversations/c-dm/settings',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ dailyInvocationCap: 7 }) }),
    ]);
    vi.mocked(fetch).mockResolvedValueOnce(json({ ...dm, settings: { ...settings, dailyInvocationCap: 7 } }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })); });
    expect(screen.queryByRole('dialog')).toBeNull();
    await select('bot');
    fireEvent.click(screen.getByRole('button', { name: '会话设置' }));
    expect((screen.getByLabelText('每日调用上限') as HTMLInputElement).value).toBe('7');
  });

  it('does not let a delayed settings response undo a newer pause event', async () => {
    await boot();
    await select('team');
    fireEvent.click(screen.getByRole('button', { name: '会话设置' }));
    fireEvent.change(screen.getByLabelText('每日调用上限'), { target: { value: '7' } });
    const pending = deferredResponse();
    vi.mocked(fetch).mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await act(async () => {
      FakeSocket.instances[0].onmessage?.({ data: JSON.stringify({
        type: 'conversation', conversation: { ...group, settings: { ...settings, paused: true, dailyInvocationCap: 7 } },
      }) });
      pending.resolve(json({ ...group, settings: { ...settings, dailyInvocationCap: 7 } }));
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: '▶ 恢复本群' })).toBeTruthy();
  });

  it('does not let a delayed pause response undo newer numeric settings', async () => {
    await boot();
    await select('team');
    const pending = deferredResponse();
    vi.mocked(fetch).mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole('button', { name: '⏸ 暂停本群' }));
    await act(async () => {
      FakeSocket.instances[0].onmessage?.({ data: JSON.stringify({
        type: 'conversation', conversation: { ...group, settings: { ...settings, paused: true, dailyInvocationCap: 9 } },
      }) });
      pending.resolve(json({ ...group, settings: { ...settings, paused: true } }));
    });
    fireEvent.click(screen.getByRole('button', { name: '会话设置' }));
    expect((screen.getByLabelText('每日调用上限') as HTMLInputElement).value).toBe('9');
  });

  it('shows the older-message retry control after a network error', async () => {
    const { container } = await boot();
    vi.mocked(fetch).mockResolvedValueOnce(json(Array.from({ length: 50 }, (_, index) => ({
      ...msg('c-dm', `message ${index + 1}`), id: `m-${index + 1}`, seq: index + 1,
    }))));
    await select('bot');
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
    await act(async () => { fireEvent.scroll(container.querySelector('.messages')!); });
    expect(screen.getByRole('button', { name: '加载失败，点击重试' })).toBeTruthy();
    vi.mocked(fetch).mockResolvedValueOnce(json([]));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '加载失败，点击重试' })); });
    expect(screen.queryByRole('button', { name: '加载失败，点击重试' })).toBeNull();
    expect(screen.queryByText(BANNER)).toBeNull();
  });

  it('keeps history scoped to its opening conversation through selection changes and refreshes', async () => {
    await boot();
    expect(screen.queryByRole('button', { name: '调用记录' })).toBeNull();
    await select('bot');
    vi.mocked(fetch).mockResolvedValueOnce(json({ ...history, items: [{ ...invocation, reason: 'private-only' }] }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '调用记录' })); });
    const dialog = screen.getByRole('dialog', { name: '调用记录' });
    expect(within(dialog).getByText('private-only')).toBeTruthy();
    const read = vi.mocked(fetch).mock.calls.at(-1)!;
    expect(read[0]).toBe('/api/conversations/c-dm/invocations');
    expect(read[1]?.signal).toBeInstanceOf(AbortSignal);
    await select('team');
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/invocations'))).toHaveLength(1);
    expect(within(dialog).getByText('private-only')).toBeTruthy();
    vi.mocked(fetch).mockResolvedValueOnce(json(history));
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: '刷新' })); });
    expect(vi.mocked(fetch)).toHaveBeenLastCalledWith('/api/conversations/c-dm/invocations', expect.objectContaining({ method: 'GET' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭调用记录' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '调用记录' })); });
    expect(vi.mocked(fetch)).toHaveBeenLastCalledWith('/api/conversations/c-group/invocations', expect.objectContaining({ method: 'GET' }));
    expect(screen.getByText('此会话暂无调用记录。')).toBeTruthy();
    expect(screen.queryByText('private-only')).toBeNull();
  });

  it.each(['fetch', 'body'])('closing history cancels its pending %s read without reporting hub-down', async (phase) => {
    await boot();
    await select('bot');
    const pending = deferredResponse();
    let signal: AbortSignal | undefined;
    vi.mocked(fetch).mockImplementationOnce(async (_url, init) => {
      signal = init?.signal ?? undefined;
      signal?.addEventListener('abort', () => pending.reject(new DOMException('closed', 'AbortError')));
      if (phase === 'fetch') return pending.promise;
      const response = new Response('{}');
      response.json = () => pending.promise;
      return response;
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '调用记录' })); });
    expect(screen.getByText('正在读取调用记录…')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '关闭调用记录' })); });
    expect(signal?.aborted).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText(BANNER)).toBeNull();
    expect(screen.getByText('已连接 hub')).toBeTruthy();
  });

  it('recovers the connection when a failed history read is refreshed successfully', async () => {
    await boot();
    await select('bot');
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '调用记录' })); });
    expect(screen.getByText(BANNER)).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('刷新失败：hub 没有运行');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '刷新' })); });
    expect(screen.getByText('此会话暂无调用记录。')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(BANNER)).toBeNull();
  });

  it('retries the recorded invocation and refreshes its captured conversation history', async () => {
    await boot();
    await select('bot');
    vi.mocked(fetch).mockResolvedValueOnce(json(history));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '调用记录' })); });
    await select('team');
    vi.mocked(fetch)
      .mockResolvedValueOnce(json({ started: true }))
      .mockResolvedValueOnce(json({ ...history, dailyUsed: 2, items: [{ ...invocation, retryReason: 'superseded' }] }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试 bot 的调用' })); });
    expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/invocations/i%20%2Fdm/retry', expect.objectContaining({ method: 'POST' }));
    expect(vi.mocked(fetch)).toHaveBeenLastCalledWith('/api/conversations/c-dm/invocations', expect.objectContaining({ method: 'GET' }));
    expect(screen.getByText('已开始重试，调用记录将自动更新。')).toBeTruthy();
    expect(screen.getByText('今日调用：2 / 5')).toBeTruthy();
    expect((screen.getByRole('button', { name: '重试 bot 的调用' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([
    { kind: 'admission refusal', result: { started: false, reason: 'capped' }, status: 200, feedback: '未能重试：已达到今日调用上限。' },
    { kind: 'HTTP error', result: { error: 'retry unavailable' }, status: 503, feedback: '重试请求未确认：retry unavailable' },
  ])('surfaces retry $kind and refreshes history afterwards', async ({ result, status, feedback }) => {
    await boot();
    await select('bot');
    vi.mocked(fetch).mockResolvedValueOnce(json(history));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '调用记录' })); });
    vi.mocked(fetch).mockResolvedValueOnce(json(result, status)).mockResolvedValueOnce(json(history));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试 bot 的调用' })); });
    expect(screen.getByRole('alert').textContent).toContain(feedback);
    expect(vi.mocked(fetch)).toHaveBeenLastCalledWith('/api/conversations/c-dm/invocations', expect.objectContaining({ method: 'GET' }));
    expect(screen.queryByText('已开始重试，调用记录将自动更新。')).toBeNull();
  });

  it.each(['history', 'retry'])('keeps authentication expiry terminal after a %s request is rejected', async (request) => {
    await boot();
    await select('bot');
    vi.mocked(fetch).mockResolvedValueOnce(request === 'history' ? json({}, 401) : json(history));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '调用记录' })); });
    if (request === 'retry') {
      vi.mocked(fetch).mockResolvedValueOnce(json({}, 401));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试 bot 的调用' })); });
    }
    await act(async () => { FakeSocket.instances[0].onmessage?.({ data: JSON.stringify({ type: 'ready' }) }); });
    expect(screen.getByText('访问令牌已失效。')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.localStorage.getItem(TOKEN_KEY)).toBeNull();
  });
});
