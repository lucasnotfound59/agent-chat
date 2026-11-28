import { DELEGATE_STATUS_TEXT, type Conversation } from '../types';

interface Props {
  conversation: Conversation | null;
  memberNames: string[];
  stopped: boolean;
  onTogglePause(): void;
  onStop(): void;
  onResume(): void;
  onSettings?(): void;
  onHistory?(): void;
  onCancelDelegation?(): void;
  cancelDelegationPending?: boolean;
}

export function ChatHeader({
  conversation, memberNames, stopped, onTogglePause, onStop, onResume, onSettings, onHistory,
  onCancelDelegation, cancelDelegationPending,
}: Props) {
  const paused = conversation?.settings.paused ?? false;
  const delegate = conversation?.delegate;
  return (
    <header className={delegate ? 'chat-header chat-header-delegate' : 'chat-header'}>
      {delegate ? (
        <div className="chat-title chat-title-delegate">
          <div className="chat-delegate-heading">
            <h2>{conversation.title}</h2>
            <span className="delegate-status" data-status={delegate.status}>{DELEGATE_STATUS_TEXT[delegate.status]}</span>
          </div>
          <code className="delegate-cwd">{delegate.cwd}</code>
        </div>
      ) : (
        <div className="chat-title">
          <h2>{conversation?.title ?? 'Agent Chat'}</h2>
          {memberNames.length > 0 && <span className="chat-members">{memberNames.join('、')}</span>}
        </div>
      )}
      <div className="chat-actions">
        {conversation && onHistory && <button className="pill" onClick={onHistory}>调用记录</button>}
        {conversation && conversation.kind !== 'delegate' && onSettings && <button className="pill" onClick={onSettings}>会话设置</button>}
        {conversation?.kind === 'group' && (
          <button className={`pill${paused ? ' pill-on' : ''}`} aria-pressed={paused} onClick={onTogglePause}>
            {paused ? '▶ 恢复本群' : '⏸ 暂停本群'}
          </button>
        )}
        {delegate?.status === 'running' && onCancelDelegation && (
          <button className="pill pill-cancel" onClick={onCancelDelegation} disabled={cancelDelegationPending}>取消</button>
        )}
        {stopped ? (
          <button className="pill pill-resume" onClick={onResume}>
            ▶ 恢复
          </button>
        ) : (
          <button className="pill pill-stop" onClick={onStop}>
            ■ 全部停止
          </button>
        )}
      </div>
    </header>
  );
}
