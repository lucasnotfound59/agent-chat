import { describe, expect, it } from 'vitest';
import { ApiError, HubDownError, UnauthorizedError, createApi } from './api';

function fakeFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe('createApi', () => {
  it('sends the bearer token and a JSON body', async () => {
    const f = fakeFetch(200, { id: 'm1' });
    await createApi('tok', f.impl).send('c 1', '你好');
    expect(f.calls[0].url).toBe('/api/conversations/c%201/messages');
    expect(f.calls[0].init.method).toBe('POST');
    expect((f.calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer tok');
    expect((f.calls[0].init.headers as Record<string, string>)['content-type']).toBe('application/json');
    expect(JSON.parse(String(f.calls[0].init.body))).toEqual({ body: '你好' });
  });

  it('pages messages with beforeSeq', async () => {
    const f = fakeFetch(200, []);
    await createApi('tok', f.impl).messages('c1', 42);
    expect(f.calls[0].url).toBe('/api/conversations/c1/messages?limit=50&beforeSeq=42');
  });

  it('posts an empty authenticated JSON object to cancel a delegation', async () => {
    const f = fakeFetch(200, { id: 'd /1', status: 'cancelled' });
    await expect(createApi('tok', f.impl).cancelDelegation('d /1')).resolves.toBeUndefined();
    expect(f.calls).toEqual([{
      url: '/api/delegate/d%20%2F1/cancel',
      init: expect.objectContaining({
        method: 'POST',
        body: '{}',
        headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      }),
    }]);
  });

  it('patches only the supplied settings on the captured conversation', async () => {
    const f = fakeFetch(200, { id: 'c 1' });
    await createApi('tok', f.impl).updateSettings('c 1', { dailyInvocationCap: 0, timeoutMs: 1500 });
    expect(f.calls[0].url).toBe('/api/conversations/c%201/settings');
    expect(f.calls[0].init.method).toBe('PATCH');
    expect(JSON.parse(String(f.calls[0].init.body))).toEqual({ dailyInvocationCap: 0, timeoutMs: 1500 });
  });

  it('loads history for the encoded conversation and forwards cancellation', async () => {
    const history = { items: [], dailyUsed: 2, dailyCap: 5 };
    const f = fakeFetch(200, history);
    const controller = new AbortController();
    await expect(createApi('tok', f.impl).invocations('c /1', controller.signal)).resolves.toEqual(history);
    expect(f.calls[0].url).toBe('/api/conversations/c%20%2F1/invocations');
    expect(f.calls[0].init.method).toBe('GET');
    expect(f.calls[0].init.signal).toBe(controller.signal);
    expect((f.calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer tok');
  });

  it.each([{ started: true }, { started: false, reason: 'capped' }])('preserves retry admission results: $started', async (result) => {
    const f = fakeFetch(200, result);
    await expect(createApi('tok', f.impl).retryInvocation('i /1')).resolves.toEqual(result);
    expect(f.calls[0].url).toBe('/api/invocations/i%20%2F1/retry');
    expect(f.calls[0].init.method).toBe('POST');
    expect(f.calls[0].init.body).toBeUndefined();
    expect(f.calls[0].init.signal).toBeUndefined();
  });

  it('preserves a fetch cancellation instead of reporting that the hub is down', async () => {
    const controller = new AbortController();
    const aborted = new DOMException('dialog closed', 'AbortError');
    const impl = (async () => { controller.abort(); throw aborted; }) as typeof fetch;
    await expect(createApi('tok', impl).invocations('c1', controller.signal)).rejects.toBe(aborted);
  });

  it('preserves body-read cancellation instead of returning an empty success', async () => {
    const controller = new AbortController();
    const aborted = new DOMException('dialog closed', 'AbortError');
    const response = new Response('{}');
    response.json = async () => { controller.abort(); throw aborted; };
    const impl = (async () => response) as typeof fetch;
    await expect(createApi('tok', impl).invocations('c1', controller.signal)).rejects.toBe(aborted);
  });

  it('rejects a read cancelled immediately after its body arrives', async () => {
    const controller = new AbortController();
    const response = new Response('{}');
    response.json = async () => { controller.abort(); return { items: [], dailyUsed: 0, dailyCap: 1 }; };
    const impl = (async () => response) as typeof fetch;
    await expect(createApi('tok', impl).invocations('c1', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('maps 401, network failure and other errors', async () => {
    await expect(createApi('tok', fakeFetch(401, { error: 'unauthorized' }).impl).state()).rejects.toBeInstanceOf(UnauthorizedError);
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    await expect(createApi('tok', down).state()).rejects.toBeInstanceOf(HubDownError);
    const err = await createApi('tok', fakeFetch(400, { error: 'empty message' }).impl)
      .send('c1', ' ')
      .catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(400);
    expect(err.message).toBe('empty message');
  });
});
