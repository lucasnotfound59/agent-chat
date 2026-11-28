import type { ChangeReport, MemberView, Message } from '../types';
import { Avatar } from './Avatar';
import { Markdown } from './Markdown';

export function MessageItem({ message, sender, mine }: { message: Message; sender: MemberView | undefined; mine: boolean }) {
  if (message.kind === 'system') {
    const report = message.meta?.delegateReport;
    if (report) return <DelegateReport report={report} title={message.body} />;
    return (
      <div className="msg-system" role="note">
        {message.body}
      </div>
    );
  }
  if (mine) {
    return (
      <div className="msg msg-mine">
        <div className="bubble bubble-mine">{message.body}</div>
      </div>
    );
  }
  const name = sender?.name ?? '未知';
  const time = new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return (
    <div className="msg msg-agent">
      <Avatar name={name} />
      <div className="msg-col">
        <div className="msg-meta">
          {name} · {time}
        </div>
        <div className="bubble bubble-agent">
          <Markdown text={message.body} />
        </div>
      </div>
    </div>
  );
}

function DelegateReport({ report, title }: { report: ChangeReport; title: string }) {
  const hasFiles = report.files.length + report.newUntracked.length + report.changedUntracked.length > 0;
  return (
    <section className="delegate-report" aria-label="变更报告">
      <p>{title}</p>
      {report.gitStateChanged.length > 0 && (
        <div className="delegate-warning" role="alert">
          <strong>Git 状态已改变</strong>
          <ul>{report.gitStateChanged.map((warning) => <li key={warning}>{warning}</li>)}</ul>
        </div>
      )}
      {hasFiles && (
        <ul className="delegate-files">
          {report.files.map(({ status, path }) => <li key={`tracked:${path}`}><span>{status}</span> <code>{path}</code></li>)}
          {report.newUntracked.map((path) => <li key={`new:${path}`}><span>新增未跟踪</span> <code>{path}</code></li>)}
          {report.changedUntracked.map((path) => <li key={`changed:${path}`}><span>变更或删除未跟踪</span> <code>{path}</code></li>)}
        </ul>
      )}
      {report.diffStat && <pre><code>{report.diffStat}</code></pre>}
      {!report.untrackedChecked && <p>未检查原有未跟踪文件的内容变更。</p>}
    </section>
  );
}
