import { useEffect, useId, useRef, useState } from 'react';
import type { Conversation, InvocationHistoryEntry, InvocationHistoryResponse, MemberView, RetryRefusal, RetryResult } from '../types';
import './InvocationHistoryDialog.css';

interface Props {
  conversation: Conversation;
  members: MemberView[];
  onLoad(signal: AbortSignal): Promise<InvocationHistoryResponse>;
  onRetry(id: string): Promise<RetryResult>;
  onClose(): void;
}

const refusalLabels: Record<RetryRefusal, string> = {
  not_found: '调用或成员已不存在。',
  stopped: '已全局停止，请先恢复运行。',
  ask: '提问会话不能从这里重试，请重新发起提问。',
  delegate: '委托不能从这里重试。',
  triage: '分流判断不能单独重试。',
  paused: '会话已暂停，请先恢复会话。',
  running: '会话正在调用 agent，请稍候。',
  unavailable: '此 agent 当前不可用。',
  capped: '已达到今日调用上限。',
  not_failed: '只有已结束的超时或失败调用可以重试。',
  superseded: '已有更新的调用，请查看最新记录。',
  pending: '会话有待处理的新消息，请等待当前轮次。',
};

const reasonLabels: Record<string, string> = {
  round: '会话回复', retry: '手动重试', triage: '分流判断（triage）', ask: '向 agent 提问', delegate: '委托',
};

function outcomeLabel(entry: InvocationHistoryEntry): string {
  if (entry.outcome === null) return '进行中';
  if (entry.reason === 'triage') {
    if (entry.outcome === 'replied') return '已选择发言者';
    if (entry.outcome === 'silent') return '无人发言';
  }
  return { replied: '已回复', silent: '未发言', timeout: '已超时', error: '调用失败', interrupted: '已中断' }[entry.outcome];
}

function duration(entry: InvocationHistoryEntry): string {
  if (entry.endedAt === null) return '进行中';
  const milliseconds = Math.max(0, entry.endedAt - entry.startedAt);
  return milliseconds < 1000 ? `${milliseconds} 毫秒` : `${(milliseconds / 1000).toFixed(1)} 秒`;
}

function errorText(error: unknown, fallback: string): string {
  return (error instanceof Error ? error.message : String(error)) || fallback;
}

function retryRefusal(entry: InvocationHistoryEntry, conversation: Conversation): RetryRefusal | null {
  if (entry.retryReason !== null) return entry.retryReason;
  if (conversation.kind === 'ask' || entry.reason === 'ask') return 'ask';
  if (entry.reason === 'triage') return 'triage';
  if (entry.endedAt === null || (entry.outcome !== 'timeout' && entry.outcome !== 'error')) return 'not_failed';
  return null;
}

export function InvocationHistoryDialog({ conversation, members, onLoad, onRetry, onClose }: Props) {
  const id = useId();
  const [data, setData] = useState<InvocationHistoryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const load = useRef(onLoad);
  const close = useRef(onClose);
  load.current = onLoad;
  close.current = onClose;
  const scope = useRef<{ active: boolean; refresh(): void; stop(): void } | null>(null);
  const retryLock = useRef<object | null>(null);

  useEffect(() => {
    let inFlight = false;
    let refreshQueued = false;
    let controller: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = {
      active: true,
      refresh: () => { void read(); },
      stop: () => {
        current.active = false;
        clearTimeout(timer);
        controller?.abort();
      },
    };

    async function read() {
      if (!current.active) return;
      if (inFlight) {
        refreshQueued = true;
        return;
      }
      inFlight = true;
      clearTimeout(timer);
      controller = new AbortController();
      const signal = controller.signal;
      setLoading(true);
      try {
        const next = await load.current(signal);
        // A retry may have queued a newer snapshot while this read was pending.
        if (current.active && !signal.aborted && !refreshQueued) {
          setData(next);
          setLoadError(null);
        }
      } catch (error) {
        if (current.active && !signal.aborted && !refreshQueued) {
          setLoadError(errorText(error, '读取调用记录失败。'));
        }
      } finally {
        inFlight = false;
        if (current.active) {
          if (refreshQueued) {
            refreshQueued = false;
            void read();
          } else {
            setLoading(false);
            timer = setTimeout(() => { void read(); }, 2000);
          }
        }
      }
    }

    scope.current = current;
    retryLock.current = null;
    setData(null);
    setLoadError(null);
    setFeedback(null);
    setRetrying(null);
    current.refresh();
    return current.stop;
  }, [conversation.id]);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusFirst = () => {
      (dialog.current?.querySelector<HTMLElement>('button:not(:disabled)') ?? dialog.current)?.focus();
    };
    focusFirst();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        scope.current?.stop();
        close.current();
      } else if (event.key === 'Tab') {
        const controls = dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled)');
        const first = controls?.[0];
        const last = controls?.[controls.length - 1];
        if (!first || !last) {
          event.preventDefault();
          dialog.current?.focus();
        } else if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog.current)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Node && !dialog.current?.contains(event.target)) focusFirst();
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', onFocusIn);
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  const requestClose = () => {
    scope.current?.stop();
    onClose();
  };

  const retry = async (entry: InvocationHistoryEntry) => {
    const current = scope.current;
    if (!current?.active || retryLock.current || retryRefusal(entry, conversation) !== null) return;
    const token = {};
    retryLock.current = token;
    setRetrying(entry.id);
    setFeedback(null);
    // Keep keyboard focus on an enabled control while all retry buttons are disabled.
    dialog.current?.focus();
    try {
      const result = await onRetry(entry.id);
      if (!current.active) return;
      setFeedback(result.started
        ? { error: false, message: '已开始重试，调用记录将自动更新。' }
        : { error: true, message: `未能重试：${refusalLabels[result.reason]}` });
    } catch (error) {
      if (current.active) setFeedback({ error: true, message: `重试请求未确认：${errorText(error, '网络连接失败。')} 请查看刷新后的记录确认状态。` });
    } finally {
      if (retryLock.current === token) retryLock.current = null;
      if (current.active) {
        setRetrying(null);
        current.refresh();
      }
    }
  };

  const memberNames = new Map(members.map((member) => [member.id, member.name]));

  return (
    <div className="dialog-backdrop invocation-history-backdrop" onClick={(event) => { if (event.target === event.currentTarget) requestClose(); }}>
      <div ref={dialog} className="dialog invocation-history" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`} tabIndex={-1}>
        <div className="invocation-history-heading">
          <div><h3 id={`${id}-title`}>调用记录</h3><p id={`${id}-description`}>{conversation.title}</p></div>
          <button type="button" aria-label="关闭调用记录" onClick={requestClose}>关闭</button>
        </div>
        <div className="invocation-history-toolbar">
          <div><p>最近 50 次调用（最新在前）</p><p className="invocation-history-usage">{data ? `今日调用：${data.dailyUsed} / ${data.dailyCap}` : '今日调用：读取中…'}</p></div>
          <button type="button" disabled={loading} onClick={() => scope.current?.refresh()}>{loading ? '刷新中…' : '刷新'}</button>
        </div>
        <div className="invocation-history-help">
          <p>重试会使用当前会话上下文发起新的调用。</p>
          <p>分流判断（triage）也计入调用次数；“已选择发言者”不代表已生成聊天回复。</p>
        </div>
        {loadError && <p role="alert" className="invocation-history-error">刷新失败：{loadError}{data ? ' 仍显示上次成功读取的记录。' : ' 请点击刷新重试。'}</p>}
        {feedback && <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'invocation-history-error' : 'invocation-history-feedback'}>{feedback.message}</p>}
        {data === null && !loadError && <p role="status" className="invocation-history-empty">正在读取调用记录…</p>}
        {data?.items.length === 0 && <p className="invocation-history-empty">此会话暂无调用记录。</p>}
        {data && data.items.length > 0 && <ol className="invocation-history-list" aria-label="最近调用记录">
          {data.items.map((entry) => {
            const memberName = memberNames.get(entry.memberId) ?? entry.memberId;
            const outcome = outcomeLabel(entry);
            const failed = entry.outcome === 'timeout' || entry.outcome === 'error';
            const refusal = retryRefusal(entry, conversation);
            const explanationId = `${id}-retry-${entry.id}`;
            return <li key={entry.id}>
              <article aria-label={`${memberName} · ${outcome}`}>
                <div className="invocation-history-row-heading"><strong>{memberName}</strong><span className={`invocation-history-outcome${failed ? ' invocation-history-outcome-failed' : ''}`}>{outcome}</span></div>
                <dl>
                  <div><dt>原因</dt><dd>{reasonLabels[entry.reason] ?? entry.reason}</dd></div>
                  <div><dt>开始</dt><dd><time dateTime={new Date(entry.startedAt).toISOString()}>{new Date(entry.startedAt).toLocaleString('zh-CN', { hour12: false })}</time></dd></div>
                  <div><dt>耗时</dt><dd>{duration(entry)}</dd></div>
                </dl>
                {failed && <div className="invocation-history-retry">
                  <button type="button" aria-label={`重试 ${memberName} 的调用`} aria-describedby={refusal ? explanationId : undefined} disabled={retrying !== null || refusal !== null} onClick={() => { void retry(entry); }}>{retrying === entry.id ? '重试中…' : '重试'}</button>
                  {refusal && <p id={explanationId}>{refusalLabels[refusal]}</p>}
                </div>}
              </article>
            </li>;
          })}
        </ol>}
      </div>
    </div>
  );
}
