import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply } from 'fastify';
import websocket from '@fastify/websocket';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import type { Availability } from '@agent-chat/adapters';
import { AskError } from './ask';
import type { AskErrorCode, AskService } from './ask';
import type { ConfigStore } from './config';
import { DelegateError, type DelegateErrorCode, type DelegateService, type DelegateView } from './delegate';
import { parseMentions } from './mentions';
import type { Scheduler } from './scheduler';
import type { Store } from './store';
import type { Attachment, HubEvent, Settings } from './types';
import { WEB_ROUTES, registerWeb } from './web';

export class Bus {
  private readonly listeners = new Set<(e: HubEvent) => void>();
  emit(e: HubEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch (err) {
        console.error('[bus] listener failed', err);
      }
    }
  }
  on(fn: (e: HubEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

export interface ServerDeps {
  store: Store;
  scheduler: Scheduler;
  config: ConfigStore;
  token: () => string;
  bus: Bus;
  availability: Map<string, Availability>;
  ask: AskService;
  delegate: DelegateService;
  /** Re-checks every adapter (the hub's AvailabilityMonitor.refresh). */
  refreshAvailability: () => Promise<void>;
  /** Directory of the built web UI (packages/web/dist); omitted in tests that do not need it. */
  webRoot?: string;
}

const ASK_STATUS: Record<AskErrorCode, number> = {
  bad_request: 400,
  unavailable: 409,
  stopped: 503,
  capped: 429,
  timeout: 504,
  failed: 502,
  aborted: 499,
};

const DELEGATE_STATUS: Record<DelegateErrorCode, number> = {
  bad_request: 400,
  not_found: 404,
  forbidden: 403,
  unavailable: 409,
  busy: 409,
  stopped: 503,
  capped: 429,
};

async function delegateResponse(reply: FastifyReply, action: () => Promise<DelegateView>) {
  try {
    return await action();
  } catch (err) {
    if (!(err instanceof DelegateError)) throw err;
    return reply.code(DELEGATE_STATUS[err.code]).send({ error: err.message, code: err.code });
  }
}

const UPLOAD_FILE = /^([^/\\]+)\/[0-9a-f-]{36}-[^/\\]+$/;
const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function hostAllowed(host: string | undefined): boolean {
  if (!host) return false;
  const m = /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(host.trim().toLowerCase());
  return m !== null && ALLOWED_HOSTS.has(m[1]);
}

/** Constant-time token comparison; a missing or empty configured token never matches. */
function tokenMatches(expected: unknown, given: unknown): boolean {
  if (typeof expected !== 'string' || expected === '' || typeof given !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

const NUMERIC_SETTINGS = ['debounceMs', 'maxAgentRounds', 'dailyInvocationCap', 'timeoutMs'] as const;

function cleanSettings(input: Record<string, unknown>): Partial<Settings> {
  const patch: Partial<Settings> = {};
  for (const key of NUMERIC_SETTINGS) {
    const v = input[key];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) patch[key] = Math.floor(v);
  }
  if (typeof input.paused === 'boolean') patch.paused = input.paused;
  return patch;
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const { store, scheduler, config, bus, availability, ask, delegate } = deps;
  const app = Fastify({ bodyLimit: 50 * 1024 * 1024 });
  const attachmentsRoot = join(config.dataDir, 'attachments');
  const me = () => store.listMembers().find((m) => m.kind === 'human')!;

  const publicConfig = () => {
    const c = config.get();
    return {
      triageAgent: c.triageAgent,
      dsh: c.dsh,
    };
  };

  const validAttachment = (convId: string, file: string): boolean => {
    const m = UPLOAD_FILE.exec(file);
    if (!m || m[1] !== convId || file.includes('..')) return false;
    const dir = resolve(attachmentsRoot, convId);
    const full = resolve(attachmentsRoot, file);
    if (!full.startsWith(dir + sep)) return false;
    try {
      return statSync(full).isFile();
    } catch {
      return false;
    }
  };

  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  app.register(websocket);

  // Deny by default: only the matched `/ws` route is exempt (it authenticates by its first message).
  // Deciding on the matched route, not the raw URL, also covers encoded paths and unmatched routes.
  app.addHook('onRequest', async (req, reply) => {
    if (!hostAllowed(req.headers.host)) return reply.code(403).send({ error: 'forbidden host' });
    if (req.routeOptions.url === '/ws') return;
    if (deps.webRoot !== undefined && WEB_ROUTES.has(req.routeOptions.url ?? '')) return;
    const header = req.headers.authorization;
    const given = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!tokenMatches(deps.token(), given)) return reply.code(401).send({ error: 'unauthorized' });
  });

  app.register(async (ws) => {
    ws.get('/ws', { websocket: true }, (socket, req) => {
      // A browser always sends Origin; another site's page must not reach the event stream.
      const origin = req.headers.origin;
      if (origin !== undefined && origin.toLowerCase() !== `http://${(req.headers.host ?? '').toLowerCase()}`) {
        socket.close(4003, 'forbidden origin');
        return;
      }
      let off: (() => void) | null = null;
      socket.on('message', (raw: Buffer) => {
        if (off) return;
        let msg: any = null;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          // handled below
        }
        if (msg?.type !== 'auth' || !tokenMatches(deps.token(), msg.token)) {
          socket.close(4001, 'unauthorized');
          return;
        }
        off = bus.on((e) => socket.send(JSON.stringify(e)));
        socket.send(JSON.stringify({ type: 'ready' }));
      });
      socket.on('close', () => off?.());
    });
  });

  app.get('/api/state', async () => ({
    me: me(),
    members: store.listMembers().map((m) => ({
      ...m,
      availability: m.adapter ? (availability.get(m.adapter) ?? { ok: false, reason: '尚未检查' }) : null,
    })),
    conversations: store.listConversations().map((c) => ({ ...c, lastMessage: store.listMessages(c.id, { limit: 1 })[0] ?? null })),
    stopped: scheduler.isStopped(),
  }));

  app.get<{ Params: { id: string }; Querystring: { beforeSeq?: string; limit?: string } }>(
    '/api/conversations/:id/messages',
    async (req, reply) => {
      if (!store.getConversation(req.params.id)) return reply.code(404).send({ error: 'unknown conversation' });
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
      const beforeSeq = req.query.beforeSeq ? Number(req.query.beforeSeq) : undefined;
      return store.listMessages(req.params.id, { beforeSeq, limit });
    },
  );

  app.get<{ Params: { id: string } }>('/api/conversations/:id/invocations', async (req, reply) => {
    const conversation = store.getConversation(req.params.id);
    if (!conversation) return reply.code(404).send({ error: 'unknown conversation' });
    return {
      items: store.listRecentInvocations(conversation.id).map((invocation) => ({
        ...invocation,
        retryReason: scheduler.retryRefusal(invocation, { notifyCap: false }),
      })),
      dailyUsed: conversation.kind === 'delegate' ? delegate.dailyUsage() : scheduler.dailyUsage(conversation.id),
      dailyCap: conversation.kind === 'delegate' ? config.get().delegateDailyCap : conversation.settings.dailyInvocationCap,
    };
  });

  app.post<{ Body: { title?: string; memberIds?: string[] } }>('/api/conversations', async (req, reply) => {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const ids = Array.isArray(req.body?.memberIds) ? req.body.memberIds.filter((id) => store.getMember(id)) : [];
    if (!title || ids.length === 0) return reply.code(400).send({ error: 'title and memberIds are required' });
    const conversation = store.createConversation({ kind: 'group', title, memberIds: [me().id, ...ids] });
    bus.emit({ type: 'conversation', conversation });
    return conversation;
  });

  app.patch<{ Params: { id: string }; Body: Record<string, unknown> }>(
    '/api/conversations/:id/settings',
    async (req, reply) => {
      const before = store.getConversation(req.params.id);
      if (!before) return reply.code(404).send({ error: 'unknown conversation' });
      let title: string | undefined;
      if (req.body?.title !== undefined) {
        if (before.kind !== 'group') return reply.code(400).send({ error: '只有群聊可以改名' });
        if (typeof req.body.title !== 'string' || !req.body.title.trim()) {
          return reply.code(400).send({ error: '请填写群名' });
        }
        title = req.body.title.trim();
      }
      const conversation = store.updateSettings(req.params.id, cleanSettings(req.body ?? {}), title);
      if (conversation.settings.paused && !before.settings.paused) scheduler.abortConversation(conversation.id, 'pause');
      if (!conversation.settings.paused && before.settings.paused) scheduler.kick(conversation.id);
      bus.emit({ type: 'conversation', conversation });
      return conversation;
    },
  );

  app.post<{ Params: { id: string }; Body: { body?: string; replyTo?: string; attachments?: Attachment[] } }>(
    '/api/conversations/:id/messages',
    async (req, reply) => {
      const conv = store.getConversation(req.params.id);
      if (!conv) return reply.code(404).send({ error: 'unknown conversation' });
      if (conv.kind === 'delegate') {
        return reply.code(400).send({ error: '委托会话由发起委托的 agent 驱动，不能在这里发消息' });
      }
      const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
      const attachments = (Array.isArray(req.body?.attachments) ? req.body.attachments : []).filter(
        (a) => typeof a?.name === 'string' && typeof a?.file === 'string' && validAttachment(conv.id, a.file),
      );
      if (!body && attachments.length === 0) return reply.code(400).send({ error: 'empty message' });
      const sender = me();
      const message = store.addMessage({
        conversationId: conv.id,
        senderId: sender.id,
        body,
        mentions: parseMentions(body, store.listConversationMembers(conv.id), sender.id),
        replyTo: typeof req.body?.replyTo === 'string' ? req.body.replyTo : null,
        attachments,
      });
      bus.emit({ type: 'message', message });
      if (conv.kind === 'ask') void scheduler.answerInAsk(message).catch((err) => console.error('[ask] answer failed', err));
      else scheduler.onMessage(message);
      return message;
    },
  );

  app.post<{ Params: { id: string }; Querystring: { name?: string }; Body: Buffer }>(
    '/api/conversations/:id/attachments',
    async (req, reply) => {
      if (!store.getConversation(req.params.id)) return reply.code(404).send({ error: 'unknown conversation' });
      if (!Buffer.isBuffer(req.body)) return reply.code(400).send({ error: 'send raw bytes as application/octet-stream' });
      const name = basename(req.query.name || 'file');
      const safe = name.replace(/[^\p{L}\p{N}._-]+/gu, '_');
      const file = `${req.params.id}/${randomUUID()}-${safe}`;
      mkdirSync(join(attachmentsRoot, req.params.id), { recursive: true });
      writeFileSync(join(attachmentsRoot, file), req.body);
      const attachment: Attachment = { name, file };
      return attachment;
    },
  );

  app.get<{ Params: { '*': string } }>('/api/attachments/*', async (req, reply) => {
    const full = resolve(attachmentsRoot, req.params['*']);
    if (!full.startsWith(resolve(attachmentsRoot) + sep) || !existsSync(full)) {
      return reply.code(404).send({ error: 'not found' });
    }
    return reply.type('application/octet-stream').send(readFileSync(full));
  });

  app.patch<{ Params: { id: string }; Body: { bio?: string } }>('/api/members/:id', async (req, reply) => {
    if (!store.getMember(req.params.id)) return reply.code(404).send({ error: 'unknown member' });
    if (typeof req.body?.bio !== 'string') return reply.code(400).send({ error: 'bio is required' });
    store.updateMemberBio(req.params.id, req.body.bio);
    return store.getMember(req.params.id);
  });

  app.get('/api/members', async () =>
    store.listMembers().map((m) => {
      const a = m.adapter ? (availability.get(m.adapter) ?? { ok: false, reason: '尚未检查' }) : null;
      return {
        name: m.name,
        adapter: m.adapter,
        kind: m.kind,
        bio: m.bio,
        available: a ? a.ok : true,
        reason: a && !a.ok ? (a.reason ?? '') : null,
      };
    }),
  );

  app.post<{ Body: { as?: string; to?: string; question?: string } }>('/api/ask', async (req, reply) => {
    const ctl = new AbortController();
    let finished = false;
    // Abort only if the connection closes before the response was sent. `req.raw` emits 'close'
    // as soon as the request body is read (Node >= 16), so the response's 'close' is the signal.
    reply.raw.on('close', () => {
      if (!finished && !reply.raw.writableFinished) ctl.abort();
    });
    try {
      const b = req.body ?? {};
      const out = await ask.ask({
        as: b.as as string,
        to: b.to as string,
        question: b.question as string,
        signal: ctl.signal,
      });
      return out;
    } catch (e) {
      const err = e instanceof AskError ? e : new AskError('failed', (e as Error).message);
      return reply.code(ASK_STATUS[err.code]).send({ error: err.message, code: err.code });
    } finally {
      finished = true;
    }
  });

  app.post<{ Body: Parameters<DelegateService['start']>[0] }>('/api/delegate', async (req, reply) =>
    delegateResponse(reply, () => delegate.start(req.body ?? { as: '', cwd: '', task: '' })),
  );

  app.get<{ Params: { id: string }; Querystring: { wait?: string } }>('/api/delegate/:id', async (req, reply) => {
    const wait = Math.min(40, Math.max(0, Number(req.query.wait) || 0));
    return delegateResponse(reply, () => delegate.status(req.params.id, wait * 1000));
  });

  app.post<{ Params: { id: string }; Body: Parameters<DelegateService['reply']>[1] }>(
    '/api/delegate/:id/reply',
    async (req, reply) => delegateResponse(reply, () => delegate.reply(req.params.id, req.body ?? { as: '', message: '' })),
  );

  app.post<{ Params: { id: string }; Body: { as?: string } }>('/api/delegate/:id/cancel', async (req, reply) => {
    const as = req.body?.as;
    return delegateResponse(reply, () => {
      if (as !== undefined && typeof as !== 'string') throw new DelegateError('bad_request', '委托发起者必须是字符串');
      // The web UI omits as. Any holder of the shared local token can use this human cancellation path.
      return delegate.cancel(req.params.id, as ?? null);
    });
  });

  app.post('/api/availability/refresh', async () => {
    await deps.refreshAvailability();
    return Object.fromEntries(availability);
  });

  app.post('/api/stop', async () => {
    scheduler.stopAll();
    delegate.stopAll();
    return { stopped: true };
  });

  app.post('/api/resume', async () => {
    scheduler.resumeAll();
    return { stopped: false };
  });

  app.post<{ Params: { id: string } }>('/api/invocations/:id/retry', async (req) => {
    const reason = scheduler.retryRefusal(req.params.id);
    if (reason) return { started: false, reason };
    // Runs in the background; the outcome arrives as message events.
    void scheduler.retryInvocation(req.params.id).catch(() => {});
    return { started: true };
  });

  app.get('/api/config', async () => publicConfig());

  app.put<{ Body: { triageAgent?: string | null; dsh?: { provider: string; model: string } | null } }>(
    '/api/config',
    async (req) => {
      const patch: Parameters<ConfigStore['update']>[0] = {};
      const b = req.body ?? {};
      if (b.triageAgent === null || b.triageAgent === 'off' || (typeof b.triageAgent === 'string' && availability.has(b.triageAgent))) {
        patch.triageAgent = b.triageAgent;
      }
      if (b.dsh === null) patch.dsh = null;
      else if (b.dsh && typeof b.dsh.provider === 'string' && typeof b.dsh.model === 'string') {
        patch.dsh = { provider: b.dsh.provider, model: b.dsh.model };
      }
      config.update(patch);
      return publicConfig();
    },
  );

  if (deps.webRoot !== undefined) registerWeb(app, deps.webRoot);
  return app;
}
