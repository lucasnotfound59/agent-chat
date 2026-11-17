import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { MemberView } from '../types';
import { useDrafts } from '../useDrafts';
import { Composer } from './Composer';

const candidates: MemberView[] = [
  { id: 'a', kind: 'agent', name: 'Alpha', bio: '', adapter: 'fake-a', availability: { ok: true } },
  { id: 'b', kind: 'agent', name: 'Beta', bio: '', adapter: 'fake-b', availability: { ok: false, reason: '未登录' } },
];
const box = () => screen.getByLabelText('消息') as HTMLTextAreaElement;

function EditableComposer({ onSend, members = [] }: {
  onSend: (body: string) => Promise<void>;
  members?: MemberView[];
}) {
  const [value, onChange] = useState('');
  return <Composer candidates={members} value={value} onChange={onChange} sending={false} error={null} onSend={onSend} />;
}

function DraftComposer({ id = 'a', onSend }: { id?: string; onSend: (id: string, body: string) => Promise<void> }) {
  const drafts = useDrafts(onSend);
  const draft = drafts.get(id);
  return (
    <Composer key={id} candidates={[]} value={draft.text} onChange={(text) => drafts.change(id, text)}
      sending={draft.sending} error={draft.error} onSend={() => drafts.send(id)} />
  );
}

describe('Composer', () => {
  it('preserves each draft when switching conversation composers', () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<DraftComposer id="a" onSend={onSend} />);
    fireEvent.change(box(), { target: { value: 'draft for a' } });
    rerender(<DraftComposer id="b" onSend={onSend} />);
    fireEvent.change(box(), { target: { value: 'draft for b' } });
    rerender(<DraftComposer id="a" onSend={onSend} />);
    expect(box().value).toBe('draft for a');
  });

  it('keeps editing enabled during a pending send and preserves the edits', async () => {
    let finish!: () => void;
    const onSend = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<DraftComposer onSend={onSend} />);
    fireEvent.change(box(), { target: { value: 'submitted' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true);
    expect(box().disabled).toBe(false);
    fireEvent.change(box(), { target: { value: 'next message' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
    expect(box().value).toBe('next message');
  });

  it('sends on Enter, keeps Shift+Enter for a new line, and reflects draft clearing after success', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<DraftComposer onSend={onSend} />);
    fireEvent.change(box(), { target: { value: '你好' } });
    fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(box(), { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('a', '你好'));
    await waitFor(() => expect(box().value).toBe(''));
  });

  it('renders external draft state and requests edits without clearing its value itself', async () => {
    const onChange = vi.fn();
    const onSend = vi.fn().mockResolvedValue(undefined);
    const props = { candidates: [], value: '  draft  ', onChange, sending: false, error: null, onSend };
    const { rerender } = render(<Composer {...props} />);
    fireEvent.change(box(), { target: { value: 'suggested edit' } });
    expect(onChange).toHaveBeenCalledWith('suggested edit');
    expect(box().value).toBe('  draft  ');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送' })); });
    expect(onSend).toHaveBeenCalledWith('draft');
    expect(box().value).toBe('  draft  ');
    rerender(<Composer {...props} value="another draft" sending error="offline" />);
    expect(box().value).toBe('another draft');
    expect(screen.getByRole('alert').textContent).toBe('发送失败：offline');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('completes an @mention with Enter, then sends with the next Enter', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<EditableComposer members={candidates} onSend={onSend} />);
    fireEvent.change(box(), { target: { value: '看看 @Be' } });
    expect(screen.getByRole('option', { name: '@Beta（未登录）' })).toBeTruthy();
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(box().value).toBe('看看 @Beta ');
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(box(), { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('看看 @Beta'));
  });

  it('navigates mention choices, accepts Tab and mouse selection, and dismisses with Escape', () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<EditableComposer members={candidates} onSend={onSend} />);
    fireEvent.change(box(), { target: { value: '@' } });
    fireEvent.keyDown(box(), { key: 'ArrowDown' });
    fireEvent.keyDown(box(), { key: 'Tab' });
    expect(box().value).toBe('@Beta ');
    expect(box().selectionStart).toBe(6);
    fireEvent.change(box(), { target: { value: '@Al' } });
    fireEvent.keyDown(box(), { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.change(box(), { target: { value: '@A' } });
    fireEvent.mouseDown(screen.getByRole('option', { name: '@Alpha' }));
    expect(box().value).toBe('@Alpha ');
    expect(document.activeElement).toBe(box());
    expect(onSend).not.toHaveBeenCalled();
  });

  it('keeps the text and shows the reason when sending fails', async () => {
    const onSend = vi.fn().mockRejectedValue(new Error('empty message'));
    render(<DraftComposer onSend={onSend} />);
    fireEvent.change(box(), { target: { value: '你好' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('发送失败：empty message'));
    expect(box().value).toBe('你好');
  });

  it('does not send while an input method is composing', () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<EditableComposer onSend={onSend} />);
    fireEvent.change(box(), { target: { value: 'ni' } });
    fireEvent.keyDown(box(), { key: 'Enter', isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('does not send on the Safari composition-ending Enter (keyCode 229)', () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<EditableComposer onSend={onSend} />);
    fireEvent.change(box(), { target: { value: 'ni' } });
    fireEvent.keyDown(box(), { key: 'Enter', keyCode: 229 });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('does not select a mention while composing', () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<EditableComposer members={candidates} onSend={onSend} />);
    fireEvent.change(box(), { target: { value: '@Al' } });
    fireEvent.keyDown(box(), { key: 'Enter', isComposing: true });
    fireEvent.keyDown(box(), { key: 'Enter', keyCode: 229 });
    expect(box().value).toBe('@Al');
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();
  });
});
