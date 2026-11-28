// Hub for the Playwright tests: two fake agents, a fixed test token, a temp data dir. It never touches
// the keychain, a real agent CLI or the user's data, and never opens a browser.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdapterError, FakeAdapter } from '@agent-chat/adapters';
import type { InvokeRequest, InvokeResult } from '@agent-chat/adapters';
import { AskService } from '../src/ask';
import { AvailabilityMonitor } from '../src/availability';
import { seed } from '../src/bootstrap';
import { ConfigStore } from '../src/config';
import { DelegateService } from '../src/delegate';
import { gitEnvironment } from '../src/git';
import { Scheduler } from '../src/scheduler';
import { Bus, buildServer } from '../src/server';
import { Store } from '../src/store';

const port = Number(process.env.E2E_PORT ?? 4399);
const TOKEN = 'e2e-token';
const dataDir = mkdtempSync(join(tmpdir(), 'agentchat-e2e-'));
const delegateRepo = join(dataDir, 'delegate-repo');
mkdirSync(delegateRepo);
const gitEnv = gitEnvironment();
execFileSync('git', ['-C', delegateRepo, 'init', '-q'], { env: gitEnv });
execFileSync('git', [
  '-C', delegateRepo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-qm', 'initial',
], { env: gitEnv });

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done, fail) => {
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      fail(new AdapterError('aborted', 'aborted'));
    }, { once: true });
  });

/** Fake-only controls: FAIL_ONCE fails once per message; SLOW delays successful replies by 4 s. */
function fake(name: string, displayName: string): FakeAdapter {
  const a = new FakeAdapter(name, displayName);
  const failedMessages = new Set<string>();
  a.handler = async (req: InvokeRequest): Promise<InvokeResult> => {
    const message = req.newMessages.at(-1);
    const last = message?.body ?? '';
    if (message && last.includes('FAIL_ONCE') && !failedMessages.has(message.id)) {
      await wait(300, req.signal);
      failedMessages.add(message.id);
      throw new AdapterError('crashed', '模拟一次失败');
    }
    await wait(last.includes('SLOW') ? 4000 : 300, req.signal);
    return { kind: 'reply', body: `reply from ${displayName}: ${last}`, harnessSessionId: `${name}-session` };
  };
  return a;
}

const delegateTarget = fake('fake-a', 'Alpha');
delegateTarget.delegateHandler = async (req) => {
  await wait(req.text.includes('SLOW') ? 4000 : 300, req.signal);
  await writeFile(join(req.cwd, 'delegated.txt'), req.text);
  return { text: `delegated: ${req.text}`, harnessSessionId: 'fake-a-delegate' };
};
const adapterList = [delegateTarget, fake('fake-b', 'Beta')];
const adapters = new Map(adapterList.map((a) => [a.name, a]));
const store = new Store(join(dataDir, 'agentchat.db'));
const config = new ConfigStore(dataDir);
seed(store, adapterList);
const bus = new Bus();
const monitor = new AvailabilityMonitor(adapterList, (e) => bus.emit(e));
await monitor.refresh();
const isAvailable = (n: string) => monitor.map.get(n)?.ok ?? false;
const scheduler = new Scheduler({
  store,
  adapters,
  triage: () => null,
  emit: (e) => bus.emit(e),
  dataDir,
  isAvailable,
});
const ask = new AskService({ store, scheduler, isAvailable, availabilityReason: (n) => monitor.map.get(n)?.reason, emit: (e) => bus.emit(e) });
const delegate = new DelegateService({
  store, adapters, isAvailable, availabilityReason: (n) => monitor.map.get(n)?.reason ?? '尚未检查',
  isStopped: () => scheduler.isStopped(), emit: (e) => bus.emit(e),
  settings: () => ({ dailyCap: config.get().delegateDailyCap, timeoutMs: config.get().delegateTimeoutMs }),
});
const app = buildServer({
  store,
  scheduler,
  config,
  token: () => TOKEN,
  bus,
  availability: monitor.map,
  ask,
  delegate,
  refreshAvailability: () => monitor.refresh(),
  webRoot: resolve(dirname(fileURLToPath(import.meta.url)), '../../web/dist'),
});
// Test-only, read-only observation; buildServer's authentication hook also protects this route.
app.get<{ Params: { id: string } }>('/api/e2e/conversations/:id/invocation-count', async (req, reply) => {
  if (!store.getConversation(req.params.id)) return reply.code(404).send({ error: 'unknown conversation' });
  return { count: store.listInvocations(req.params.id).length };
});
app.get('/api/e2e/delegate-repo', async () => ({ cwd: delegateRepo }));
await app.listen({ port, host: '127.0.0.1' });
console.log(`e2e hub listening on http://127.0.0.1:${port}`);
console.log(`E2E_DELEGATE_REPO=${delegateRepo}`);
