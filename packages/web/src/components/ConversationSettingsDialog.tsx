import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { Conversation, ConversationSettingsPatch, Settings } from '../types';
import './ConversationSettingsDialog.css';

interface Props {
  conversation: Conversation;
  onSave(patch: ConversationSettingsPatch): Promise<void>;
  onClose(): void;
}

type NumericSetting = Exclude<keyof Settings, 'paused'>;
type Values = Record<NumericSetting, string>;
const MAX_TIMER_MS = 2_147_483_647;

const fields: { key: NumericSetting; label: string; duration: boolean; help: string }[] = [
  { key: 'dailyInvocationCap', label: '每日调用上限', duration: false, help: '设为 0 会停止新的调用。分流判断（triage）也计入调用次数。' },
  { key: 'timeoutMs', label: '回复超时（秒）', duration: true, help: '单次 agent 调用的最长等待时间，可精确到 0.001 秒。' },
  { key: 'debounceMs', label: '消息合并等待（秒）', duration: true, help: '群聊收到消息后，等待这段时间再处理，可精确到 0.001 秒。' },
  { key: 'maxAgentRounds', label: '最大连续轮数', duration: false, help: '限制群聊中 agent 连续讨论的轮数。' },
];

function seconds(milliseconds: number): string {
  const whole = Math.floor(milliseconds / 1000);
  const fraction = String(milliseconds % 1000).padStart(3, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}

function parseValue(raw: string, duration: boolean): number | null {
  const value = raw.trim();
  if (!duration) {
    if (!/^\d+$/.test(value)) return null;
    const count = BigInt(value);
    return count <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(count) : null;
  }
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return null;
  const [whole, decimal = ''] = value.split('.');
  const fraction = decimal.replace(/0+$/, '');
  if (fraction.length > 3) return null;
  // Decimal arithmetic preserves milliseconds without floating-point multiplication.
  const milliseconds = BigInt(whole || '0') * 1000n + BigInt(fraction.padEnd(3, '0'));
  return milliseconds <= BigInt(MAX_TIMER_MS) ? Number(milliseconds) : null;
}

export function ConversationSettingsDialog({ conversation, onSave, onClose }: Props) {
  const id = useId();
  const original = useRef({ ...conversation.settings });
  const originalTitle = useRef(conversation.title);
  const [title, setTitle] = useState(conversation.title);
  const [values, setValues] = useState<Values>(() => ({
    dailyInvocationCap: String(original.current.dailyInvocationCap),
    timeoutMs: seconds(original.current.timeoutMs),
    debounceMs: seconds(original.current.debounceMs),
    maxAgentRounds: String(original.current.maxAgentRounds),
  }));
  const [error, setError] = useState<string | null>(null);
  const [invalidField, setInvalidField] = useState<NumericSetting | 'title' | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mounted = useRef(false);
  const dialog = useRef<HTMLFormElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const visibleFields = conversation.kind === 'group' ? fields : fields.slice(0, 2);

  useEffect(() => {
    mounted.current = true;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusFirst = () => {
      const first = dialog.current?.querySelector<HTMLElement>('input:not(:disabled), button:not(:disabled)');
      (first ?? dialog.current)?.focus();
    };
    focusFirst();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!savingRef.current) close.current();
      } else if (event.key === 'Tab') {
        const controls = dialog.current?.querySelectorAll<HTMLElement>('input:not(:disabled), button:not(:disabled)');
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
      mounted.current = false;
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', onFocusIn);
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  const requestClose = () => {
    if (!savingRef.current) onClose();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (savingRef.current) return;
    const patch: ConversationSettingsPatch = {};
    if (conversation.kind === 'group' && title !== originalTitle.current) {
      const trimmed = title.trim();
      if (!trimmed) {
        setInvalidField('title');
        setError('请填写群名');
        (dialog.current?.elements.namedItem('title') as HTMLInputElement | null)?.focus();
        return;
      }
      if (trimmed !== originalTitle.current) patch.title = trimmed;
    }
    for (const field of visibleFields) {
      const value = parseValue(values[field.key], field.duration);
      if (value === null) {
        setInvalidField(field.key);
        setError(`${field.label}：${field.duration ? '请填写 0 至 2147483.647 之间的秒数，须精确到整毫秒。' : '请填写非负整数，且不超过 9007199254740991。'}`);
        (dialog.current?.elements.namedItem(field.key) as HTMLInputElement | null)?.focus();
        return;
      }
      if (value !== original.current[field.key]) patch[field.key] = value;
    }
    setError(null);
    setInvalidField(null);
    if (Object.keys(patch).length === 0) return onClose();
    savingRef.current = true;
    setSaving(true);
    dialog.current?.focus();
    try {
      await onSave(patch);
      if (mounted.current) close.current();
    } catch (err) {
      if (mounted.current) setError((err instanceof Error ? err.message : String(err)) || '保存失败，请重试。');
    } finally {
      savingRef.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  return (
    <div className="dialog-backdrop conversation-settings-backdrop" onClick={(event) => { if (event.target === event.currentTarget) requestClose(); }}>
      <form ref={dialog} className="dialog conversation-settings" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={conversation.kind === 'group' ? undefined : `${id}-description`} aria-busy={saving} tabIndex={-1} noValidate onSubmit={submit}>
        <div className="conversation-settings-heading">
          <h3 id={`${id}-title`}>会话设置</h3>
          {conversation.kind !== 'group' && <p id={`${id}-description`}>{conversation.title}</p>}
        </div>
        {conversation.kind === 'group' && (
          <div className="field">
            <label htmlFor={`${id}-title-input`}>群名</label>
            <input id={`${id}-title-input`} name="title" value={title} disabled={saving}
              aria-invalid={invalidField === 'title' || undefined}
              aria-describedby={invalidField === 'title' ? `${id}-error` : undefined}
              onChange={(event) => setTitle(event.target.value)} />
          </div>
        )}
        {visibleFields.map((field) => (
          <div className="field" key={field.key}>
            <label htmlFor={`${id}-${field.key}`}>{field.label}</label>
            <input
              id={`${id}-${field.key}`}
              name={field.key}
              type="text"
              inputMode={field.duration ? 'decimal' : 'numeric'}
              value={values[field.key]}
              disabled={saving}
              aria-invalid={invalidField === field.key || undefined}
              aria-describedby={`${id}-${field.key}-help${invalidField === field.key ? ` ${id}-error` : ''}`}
              onChange={(event) => setValues((current) => ({ ...current, [field.key]: event.target.value }))}
            />
            <p className="conversation-settings-help" id={`${id}-${field.key}-help`}>{field.help}</p>
          </div>
        ))}
        {error && <div role="alert" className="dialog-error" id={`${id}-error`}>{error}</div>}
        <div className="dialog-actions">
          <button type="button" disabled={saving} onClick={requestClose}>取消</button>
          <button type="submit" className="primary" disabled={saving}>{saving ? '保存中…' : '保存'}</button>
        </div>
      </form>
    </div>
  );
}
