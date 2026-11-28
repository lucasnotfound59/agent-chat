import { useState } from 'react';
import { ChatHeader } from './components/ChatHeader';
import { Composer } from './components/Composer';
import { ConversationSettingsDialog } from './components/ConversationSettingsDialog';
import { InvocationHistoryDialog } from './components/InvocationHistoryDialog';
import { MessageList } from './components/MessageList';
import { NewGroupDialog } from './components/NewGroupDialog';
import { Sidebar } from './components/Sidebar';
import { takeToken } from './token';
import type { Conversation, InvocationHistoryResponse } from './types';
import { useChat, type OperationStatus } from './useChat';
import { useDrafts } from './useDrafts';

export function App() {
  const [token] = useState(() => takeToken());
  if (!token) return <NoToken expired={false} />;
  return <Chat token={token} />;
}

function NoToken({ expired }: { expired: boolean }) {
  return (
    <div className="no-token">
      <h1>Agent Chat</h1>
      <p>{expired ? '访问令牌已失效。' : '这个浏览器还没有访问令牌。'}</p>
      <p>
        请用终端里 <code>npm run hub</code> 打印的地址（以 <code>#token=</code> 结尾）重新打开这个页面。
      </p>
    </div>
  );
}

function Chat({ token }: { token: string }) {
  const chat = useChat(token);
  const drafts = useDrafts(chat.send);
  const [dialog, setDialog] = useState(false);
  const [settingsConversation, setSettingsConversation] = useState<Conversation | null>(null);
  const [history, setHistory] = useState<{
    conversation: Conversation;
    load(signal: AbortSignal): Promise<InvocationHistoryResponse>;
  } | null>(null);
  const { state } = chat;
  if (state.connection === 'unauthorized') return <NoToken expired />;

  const conv = state.conversations.find((c) => c.id === chat.activeId) ?? null;
  const convMembers = conv ? state.members.filter((m) => conv.memberIds.includes(m.id)) : [];
  const candidates = conv?.kind === 'group' ? convMembers.filter((m) => m.kind === 'agent') : [];
  const draft = conv ? drafts.get(conv.id) : null;

  return (
    <div className="app">
      <Sidebar
        state={state}
        activeId={chat.activeId}
        onSelect={chat.select}
        onNewGroup={() => setDialog(true)}
        onRefresh={() => void chat.refreshAvailability()}
      />
      <main className="chat">
        <ChatHeader
          conversation={conv}
          memberNames={convMembers.map((m) => m.name)}
          stopped={state.stopped}
          onTogglePause={() => void chat.togglePause()}
          onStop={() => void chat.stop()}
          onResume={() => void chat.resume()}
          onSettings={() => setSettingsConversation(conv)}
          onCancelDelegation={conv?.kind === 'delegate' ? () => void chat.cancelDelegation(conv.id) : undefined}
          cancelDelegationPending={chat.cancelDelegationStatus?.loading}
          onHistory={() => {
            if (conv) setHistory({ conversation: conv, load: (signal) => chat.loadInvocations(conv.id, signal) });
          }}
        />
        {(state.connection === 'hub_down' || state.connection === 'closed') && (
          <div className="banner" role="status">
            hub 没有运行，请在终端运行 <code>npm run hub</code>，页面会自动重连。
          </div>
        )}
        <OperationFeedback status={chat.syncStatus} label="同步会话" onRetry={() => void chat.resync()} />
        <OperationFeedback
          status={chat.stopStatus}
          label={chat.stopStatus?.target === false ? '恢复全部 agent' : '停止全部 agent'}
          onRetry={() => void chat.retryStop()}
        />
        <OperationFeedback status={chat.availabilityStatus} label="检查可用状态" onRetry={() => void chat.refreshAvailability()} />
        {conv ? (
          <>
            <OperationFeedback status={chat.messageStatus} label="加载消息" onRetry={() => void chat.loadLatest(conv.id)} />
            <OperationFeedback
              status={chat.pauseStatus}
              label={chat.pauseStatus?.target === false ? '恢复本群' : '暂停本群'}
              onRetry={() => void chat.retryPause()}
            />
            {conv.delegate?.status === 'running' && (
              <OperationFeedback
                status={chat.cancelDelegationStatus}
                label="取消委托"
                onRetry={() => void chat.cancelDelegation(conv.id)}
              />
            )}
            <MessageList
              key={`messages-${conv.id}`}
              messages={state.messages[conv.id] ?? []}
              members={state.members}
              meId={state.me?.id ?? null}
              typingIds={state.typing[conv.id] ?? []}
              hasMore={state.hasMore[conv.id] ?? false}
              onLoadOlder={chat.loadOlder}
            />
            {conv.kind === 'delegate' ? (
              <div className="delegate-composer-note">这个委托由发起它的 agent 驱动，这里只能查看和取消。</div>
            ) : (
              <Composer
                key={`composer-${conv.id}`}
                candidates={candidates}
                value={draft?.text ?? ''}
                sending={draft?.sending ?? false}
                error={draft?.error ?? null}
                onChange={(text) => drafts.change(conv.id, text)}
                onSend={() => drafts.send(conv.id)}
                placeholder={conv.kind === 'ask' ? '在这里插话，被问的 agent 会回答' : '发消息，@ 提到成员'}
              />
            )}
          </>
        ) : (
          <div className="empty">选择左侧的会话开始聊天</div>
        )}
      </main>
      {dialog && (
        <NewGroupDialog
          agents={state.members.filter((m) => m.kind === 'agent')}
          onClose={() => setDialog(false)}
          onCreate={async (title, ids) => {
            await chat.createGroup(title, ids);
            setDialog(false);
          }}
        />
      )}
      {settingsConversation && (
        <ConversationSettingsDialog
          key={settingsConversation.id}
          conversation={settingsConversation}
          onSave={(patch) => chat.updateSettings(settingsConversation.id, patch)}
          onClose={() => setSettingsConversation((current) => current === settingsConversation ? null : current)}
        />
      )}
      {history && (
        <InvocationHistoryDialog
          key={history.conversation.id}
          conversation={history.conversation}
          members={state.members}
          onLoad={history.load}
          onRetry={chat.retryInvocation}
          onClose={() => setHistory((current) => current === history ? null : current)}
        />
      )}
    </div>
  );
}

function OperationFeedback({ status, label, onRetry }: { status?: OperationStatus; label: string; onRetry(): void }) {
  if (status?.loading) return <div className="operation-status" role="status">{label}中…</div>;
  if (!status?.error) return null;
  return (
    <div className="operation-status operation-error" role="alert">
      <span>{label}失败：{status.error}</span>
      <button className="link" onClick={onRetry}>重试{label}</button>
    </div>
  );
}
