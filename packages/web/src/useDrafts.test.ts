import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useDrafts } from './useDrafts';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function renderDrafts(sendMessage: (id: string, body: string) => Promise<void>) {
  return renderHook(({ id }) => {
    const drafts = useDrafts(sendMessage);
    return { ...drafts, draft: drafts.get(id) };
  }, { initialProps: { id: 'a' } });
}

describe('useDrafts', () => {
  it('keeps independent text when switching conversations', () => {
    const { result, rerender } = renderDrafts(vi.fn().mockResolvedValue(undefined));
    act(() => result.current.change('a', 'draft a'));
    rerender({ id: 'b' });
    expect(result.current.draft).toEqual({ text: '', sending: false, error: null });
    act(() => result.current.change('b', 'draft b'));
    rerender({ id: 'a' });
    expect(result.current.draft.text).toBe('draft a');
    rerender({ id: 'b' });
    expect(result.current.draft.text).toBe('draft b');
  });

  it('trims the request and clears only after a successful unchanged send', async () => {
    const request = deferred();
    const sendMessage = vi.fn(() => request.promise);
    const { result } = renderDrafts(sendMessage);
    let sending!: Promise<void>;
    act(() => {
      result.current.change('a', '  hello\n');
      sending = result.current.send('a');
    });
    expect(sendMessage).toHaveBeenCalledWith('a', 'hello');
    expect(result.current.draft).toEqual({ text: '  hello\n', sending: true, error: null });
    await act(async () => { request.resolve(); await sending; });
    expect(result.current.draft).toEqual({ text: '', sending: false, error: null });
  });

  it('does not send an empty or whitespace-only draft', async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const { result } = renderDrafts(sendMessage);
    await act(async () => { await result.current.send('a'); });
    act(() => result.current.change('a', ' \n\t'));
    await act(async () => { await result.current.send('a'); });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(result.current.draft).toEqual({ text: ' \n\t', sending: false, error: null });
  });

  it.each(['next message', 'submitted'])('preserves the newer revision when its text is %j', async (edited) => {
    const request = deferred();
    const { result } = renderDrafts(() => request.promise);
    let sending!: Promise<void>;
    act(() => {
      result.current.change('a', 'submitted');
      sending = result.current.send('a');
    });
    act(() => {
      result.current.change('a', 'intermediate edit');
      result.current.change('a', edited);
    });
    await act(async () => { request.resolve(); await sending; });
    expect(result.current.draft).toEqual({ text: edited, sending: false, error: null });
  });

  it('restores pending state on return and settles the captured conversation only', async () => {
    const request = deferred();
    const sendMessage = vi.fn(() => request.promise);
    const { result, rerender } = renderDrafts(sendMessage);
    let sending!: Promise<void>;
    act(() => {
      result.current.change('a', 'draft a');
      sending = result.current.send('a');
    });
    rerender({ id: 'b' });
    act(() => result.current.change('b', 'draft b'));
    rerender({ id: 'a' });
    expect(result.current.draft).toEqual({ text: 'draft a', sending: true, error: null });
    rerender({ id: 'b' });
    await act(async () => { request.resolve(); await sending; });
    expect(sendMessage).toHaveBeenCalledWith('a', 'draft a');
    expect(result.current.draft).toEqual({ text: 'draft b', sending: false, error: null });
    rerender({ id: 'a' });
    expect(result.current.draft.text).toBe('');
  });

  it('keeps failures and edits across switching, handles rejection, and allows retry', async () => {
    const first = deferred();
    const retry = deferred();
    const sendMessage = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
    const { result, rerender } = renderDrafts(sendMessage);
    let sending!: Promise<void>;
    act(() => {
      result.current.change('a', 'submitted');
      sending = result.current.send('a');
      result.current.change('a', 'edited while sending');
    });
    rerender({ id: 'b' });
    await act(async () => {
      first.reject(new Error('offline'));
      await expect(sending).resolves.toBeUndefined();
    });
    expect(result.current.draft).toEqual({ text: '', sending: false, error: null });
    rerender({ id: 'a' });
    expect(result.current.draft).toEqual({ text: 'edited while sending', sending: false, error: 'offline' });
    act(() => { sending = result.current.send('a'); });
    expect(result.current.draft).toEqual({ text: 'edited while sending', sending: true, error: null });
    expect(sendMessage).toHaveBeenLastCalledWith('a', 'edited while sending');
    await act(async () => { retry.resolve(); await sending; });
    expect(result.current.draft).toEqual({ text: '', sending: false, error: null });
  });

  it('blocks duplicate sends before rerender while allowing another conversation to send', async () => {
    const a = deferred();
    const b = deferred();
    const sendMessage = vi.fn((id: string) => id === 'a' ? a.promise : b.promise);
    const { result } = renderDrafts(sendMessage);
    let sendingA!: Promise<void>;
    let sendingB!: Promise<void>;
    act(() => {
      result.current.change('a', 'draft a');
      result.current.change('b', 'draft b');
      sendingA = result.current.send('a');
      void result.current.send('a');
      sendingB = result.current.send('b');
      void result.current.send('b');
    });
    expect(sendMessage.mock.calls).toEqual([['a', 'draft a'], ['b', 'draft b']]);
    await act(async () => { b.resolve(); await sendingB; });
    expect(result.current.get('a').sending).toBe(true);
    expect(result.current.get('b')).toEqual({ text: '', sending: false, error: null });
    await act(async () => { a.resolve(); await sendingA; });
    expect(result.current.get('a').sending).toBe(false);
  });

  it('starts with fresh drafts when the owning hook is remounted', () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const first = renderDrafts(sendMessage);
    act(() => first.result.current.change('a', 'temporary'));
    first.unmount();
    const second = renderDrafts(sendMessage);
    expect(second.result.current.draft).toEqual({ text: '', sending: false, error: null });
  });
});
