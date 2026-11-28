import { expect, test, type APIRequestContext, type Page, type WebSocketRoute } from '@playwright/test';

const TOKEN = 'e2e-token';
const auth = { authorization: `Bearer ${TOKEN}` };

async function open(page: Page) {
  await page.goto(`/#token=${TOKEN}`);
  await expect(page.getByText('已连接 hub')).toBeVisible();
}
const conv = (page: Page, title: string) => page.getByRole('navigation').getByRole('button', { name: title, exact: true });
const box = (page: Page) => page.getByLabel('消息');
async function send(page: Page, text: string) {
  await box(page).fill(text);
  await box(page).press('Enter');
}
async function newGroup(page: Page, title: string, members: string[]) {
  await page.getByRole('button', { name: '＋ 群聊' }).click();
  const dialog = page.getByRole('dialog', { name: '新建群聊' });
  await dialog.getByLabel('群名').fill(title);
  for (const m of members) await dialog.getByLabel(m, { exact: true }).check();
  await dialog.getByRole('button', { name: '创建' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
}

test('opens with the token, wipes it from the address bar and remembers it', async ({ page }) => {
  await open(page);
  expect(page.url()).not.toContain('token');
  await expect(conv(page, 'Alpha')).toBeVisible();
  await expect(conv(page, 'Beta')).toBeVisible();
  await page.goto('/');
  await expect(page.getByText('已连接 hub')).toBeVisible();
});

test('private chat: typing indicator, then the reply', async ({ page }) => {
  await open(page);
  await conv(page, 'Alpha').click();
  await send(page, 'SLOW 你好-1');
  await expect(page.getByLabel('Alpha 正在输入')).toBeVisible();
  await expect(page.getByText('reply from Alpha: SLOW 你好-1', { exact: true })).toBeVisible({ timeout: 10000 });
  await expect(page.getByLabel('Alpha 正在输入')).toHaveCount(0);
});

test('new group with an @mention: only the mentioned agent answers', async ({ page }) => {
  await open(page);
  await newGroup(page, 'e2e 群', ['Alpha', 'Beta']);
  await box(page).fill('看看这个 @Be');
  await page.getByRole('option', { name: '@Beta' }).click();
  await box(page).press('Enter');
  await expect(page.getByText('reply from Beta: 看看这个 @Beta', { exact: true })).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(page.getByText(/reply from Alpha: 看看这个/)).toHaveCount(0);
});

test('pausing a group holds the question until it is resumed', async ({ page }) => {
  await open(page);
  await newGroup(page, 'e2e 暂停群', ['Alpha']);
  await page.getByRole('button', { name: '⏸ 暂停本群' }).click();
  await expect(page.getByRole('button', { name: '▶ 恢复本群' })).toBeVisible();
  await send(page, '@Alpha 暂停中-1');
  await page.waitForTimeout(1500);
  await expect(page.getByText('reply from Alpha: @Alpha 暂停中-1')).toHaveCount(0);
  await page.getByRole('button', { name: '▶ 恢复本群' }).click();
  await expect(page.getByText('reply from Alpha: @Alpha 暂停中-1', { exact: true })).toBeVisible({ timeout: 10000 });
});

test('stop all interrupts a reply in progress; resume answers the question again', async ({ page }) => {
  await open(page);
  await conv(page, 'Beta').click();
  await send(page, 'SLOW 停止-1');
  await expect(page.getByLabel('Beta 正在输入')).toBeVisible();
  await page.getByRole('button', { name: '■ 全部停止' }).click();
  await expect(page.getByRole('button', { name: '▶ 恢复', exact: true })).toBeVisible();
  await expect(page.getByLabel('Beta 正在输入')).toHaveCount(0);
  await page.getByRole('button', { name: '▶ 恢复', exact: true }).click();
  await expect(page.getByText('reply from Beta: SLOW 停止-1', { exact: true })).toBeVisible({ timeout: 10000 });
});

test('an ask between agents shows up, and the human can join in', async ({ page, request }) => {
  await open(page);
  const r = await request.post('/api/ask', { headers: auth, data: { as: 'fake-b', to: 'Alpha', question: 'ask 问题-1' } });
  expect(r.ok()).toBeTruthy();
  await conv(page, 'Beta → Alpha').click();
  await expect(page.getByText('reply from Alpha: ask 问题-1', { exact: true })).toBeVisible();
  await send(page, '插话-1');
  await expect(page.getByText('reply from Alpha: 插话-1', { exact: true })).toBeVisible();
});

async function startDelegation(request: APIRequestContext, task: string) {
  const repo = await request.get('/api/e2e/delegate-repo', { headers: auth });
  expect(repo.ok()).toBe(true);
  const { cwd } = await repo.json();
  const response = await request.post('/api/delegate', { headers: auth, data: { as: 'fake-b', cwd, task } });
  expect(response.ok()).toBe(true);
  expect(await response.json()).toMatchObject({ id: expect.any(String), status: 'running' });
}

const delegation = (page: Page, task: string) =>
  page.getByRole('region', { name: '委托', exact: true }).getByRole('button', { name: new RegExp(task) });

test('delegation runs to done and shows its report', async ({ page, request }, testInfo) => {
  await open(page);
  await expect(conv(page, 'Alpha')).toBeVisible();
  const task = `SLOW Write a file ${testInfo.repeatEachIndex}-${testInfo.retry}`;
  await startDelegation(request, task);
  const item = delegation(page, task);
  await expect(item.getByText('运行中', { exact: true })).toBeVisible();
  await expect(item.getByText('完成', { exact: true })).toBeVisible({ timeout: 10000 });
  await item.click();
  const chat = page.getByRole('main');
  await expect(chat.getByText(task, { exact: true })).toBeVisible();
  await expect(chat.getByText(`delegated: ${task}`, { exact: true })).toBeVisible();
  await expect(chat.getByRole('region', { name: '变更报告' }).getByText('delegated.txt', { exact: true })).toBeVisible();
});

test('cancel a running delegation from the UI', async ({ page, request }, testInfo) => {
  await open(page);
  await expect(conv(page, 'Alpha')).toBeVisible();
  const task = `SLOW Cancel this round ${testInfo.repeatEachIndex}-${testInfo.retry}`;
  await startDelegation(request, task);
  const item = delegation(page, task);
  await expect(item.getByText('运行中', { exact: true })).toBeVisible();
  await item.click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(item.getByText('已取消', { exact: true })).toBeVisible();
});

test('after the connection drops, the page reconnects and catches up', async ({ page, request }) => {
  let first: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    ws.connectToServer();
    first ??= ws;
  });
  await open(page);
  await conv(page, 'Alpha').click();
  await first!.close();
  await expect(page.getByText('连接中断，正在重连…')).toBeVisible();
  const state = await (await request.get('/api/state', { headers: auth })).json();
  const dm = state.conversations.find((c: { kind: string; title: string }) => c.kind === 'dm' && c.title === 'Alpha');
  await request.post(`/api/conversations/${dm.id}/messages`, { headers: auth, data: { body: '断线时-1' } });
  await expect(page.getByText('reply from Alpha: 断线时-1', { exact: true })).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('已连接 hub')).toBeVisible();
});

test('keeps a separate unfinished draft when switching conversations', async ({ page }) => {
  await open(page);
  await conv(page, 'Alpha').click();
  await box(page).fill('Alpha 的未发送草稿');
  await conv(page, 'Beta').click();
  await expect(box(page)).toHaveValue('');
  await box(page).fill('Beta 的未发送草稿');
  await conv(page, 'Alpha').click();
  await expect(box(page)).toHaveValue('Alpha 的未发送草稿');
  await conv(page, 'Beta').click();
  await expect(box(page)).toHaveValue('Beta 的未发送草稿');
});

test('a completed send preserves edits made while the request was pending', async ({ page }) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let received!: () => void;
  const started = new Promise<void>((resolve) => { received = resolve; });
  await page.route('**/api/conversations/*/messages', async (route) => {
    if (route.request().method() === 'POST') {
      received();
      await held;
    }
    await route.continue();
  });
  await open(page);
  await conv(page, 'Alpha').click();
  await send(page, '草稿测试第一条');
  await started;
  await box(page).fill('等待发送时写的第二条');
  await conv(page, 'Beta').click();
  await box(page).fill('另一会话的草稿');
  await conv(page, 'Alpha').click();
  await expect(box(page)).toHaveValue('等待发送时写的第二条');
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  release();
  await expect(page.getByText('草稿测试第一条', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
  await expect(box(page)).toHaveValue('等待发送时写的第二条');
  await conv(page, 'Beta').click();
  await expect(box(page)).toHaveValue('另一会话的草稿');
});

test('a failed send keeps its draft and error across chat switches, then succeeds on retry', async ({ page }) => {
  let fail = true;
  await page.route('**/api/conversations/*/messages', async (route) => {
    if (route.request().method() === 'POST' && fail) {
      fail = false;
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '临时发送失败' }) });
      return;
    }
    await route.continue();
  });
  await open(page);
  await conv(page, 'Alpha').click();
  await send(page, '发送重试的草稿');
  await expect(page.getByRole('alert')).toContainText('临时发送失败');
  await conv(page, 'Beta').click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await conv(page, 'Alpha').click();
  await expect(box(page)).toHaveValue('发送重试的草稿');
  await expect(page.getByRole('alert')).toContainText('临时发送失败');
  await box(page).press('Enter');
  await expect(page.getByText('发送重试的草稿', { exact: true })).toBeVisible();
  await expect(box(page)).toHaveValue('');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('conversation settings persist and recover from a failed save', async ({ page, request }, testInfo) => {
  await open(page);
  await newGroup(page, 'e2e 设置群', ['Alpha']);
  await page.getByRole('button', { name: '会话设置', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '会话设置', exact: true });
  await dialog.getByLabel('每日调用上限', { exact: true }).fill('12');
  await dialog.getByLabel('回复超时（秒）', { exact: true }).fill('90.5');
  await dialog.getByLabel('消息合并等待（秒）', { exact: true }).fill('0.25');
  await dialog.getByLabel('最大连续轮数', { exact: true }).fill('2');
  await page.route('**/api/conversations/*/settings', (route) => route.fulfill({
    status: 500,
    contentType: 'application/json',
    body: JSON.stringify({ error: '暂时无法保存设置' }),
  }), { times: 1 });
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('暂时无法保存设置');
  await expect(dialog.getByLabel('每日调用上限', { exact: true })).toHaveValue('12');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await page.getByRole('button', { name: '会话设置', exact: true }).click();
  await expect(dialog.getByLabel('每日调用上限', { exact: true })).toHaveValue('12');
  await expect(dialog.getByLabel('回复超时（秒）', { exact: true })).toHaveValue('90.5');
  await expect(dialog.getByLabel('消息合并等待（秒）', { exact: true })).toHaveValue('0.25');
  await expect(dialog.getByLabel('最大连续轮数', { exact: true })).toHaveValue('2');
  await page.emulateMedia({ colorScheme: 'light' });
  await dialog.screenshot({ path: testInfo.outputPath('conversation-settings-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await dialog.screenshot({ path: testInfo.outputPath('conversation-settings-dark.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  const bounds = await dialog.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  await dialog.screenshot({ path: testInfo.outputPath('conversation-settings-narrow.png') });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 720 });

  const state = await (await request.get('/api/state', { headers: auth })).json();
  const group = state.conversations.find((c: { title: string }) => c.title === 'e2e 设置群');
  expect(group.settings).toMatchObject({
    dailyInvocationCap: 12,
    timeoutMs: 90500,
    debounceMs: 250,
    maxAgentRounds: 2,
    paused: false,
  });
  await page.getByRole('button', { name: '会话设置', exact: true }).click();
  await dialog.getByLabel('每日调用上限', { exact: true }).fill('0');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await send(page, '@Alpha 设置为零后不调用');
  await expect(page.getByText('今日唤起次数已达上限（0），agent 暂停发言。', { exact: true })).toBeVisible();
  const invocations = await request.get(`/api/e2e/conversations/${group.id}/invocation-count`, { headers: auth });
  expect(invocations.ok()).toBe(true);
  expect(await invocations.json()).toEqual({ count: 0 });
  await expect(page.getByText('reply from Alpha: @Alpha 设置为零后不调用', { exact: true })).toHaveCount(0);
});

test('retrying stop after a lost response keeps all agents stopped', async ({ page, request }) => {
  await open(page);
  await page.route('**/api/stop', async (route) => {
    // The server accepts the stop and broadcasts it, but the HTTP response fails on its way back.
    await route.fetch();
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '响应丢失' }) });
  }, { times: 1 });
  try {
    await page.getByRole('button', { name: '■ 全部停止', exact: true }).click();
    await expect(page.getByRole('button', { name: '▶ 恢复', exact: true })).toBeVisible();
    const retryStop = page.getByRole('button', { name: '重试停止全部 agent', exact: true });
    await expect(retryStop).toBeVisible();
    const retryResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/stop');
    await retryStop.click();
    expect((await retryResponse).ok()).toBe(true);
    await expect(page.getByText('停止全部 agent失败：响应丢失', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '▶ 恢复', exact: true })).toBeVisible();
    const state = await (await request.get('/api/state', { headers: auth })).json();
    expect(state.stopped).toBe(true);
  } finally {
    await request.post('/api/resume', { headers: auth });
  }
});

test('invocation history shows failures, respects the cap, and safely retries after it is raised', async ({ page, request }, testInfo) => {
  await open(page);
  await newGroup(page, 'e2e 调用记录', ['Alpha']);
  const state = await (await request.get('/api/state', { headers: auth })).json();
  const group = state.conversations.find((c: { title: string }) => c.title === 'e2e 调用记录');
  const historyUrl = `/api/conversations/${group.id}/invocations`;
  expect((await request.patch(`/api/conversations/${group.id}/settings`, {
    headers: auth, data: { debounceMs: 0, maxAgentRounds: 0, dailyInvocationCap: 1 },
  })).ok()).toBe(true);
  await send(page, '@Alpha FAIL_ONCE 调用记录-1');
  await expect(page.getByText('Alpha 出错：模拟一次失败', { exact: true })).toBeVisible();
  const failed = await (await request.get(historyUrl, { headers: auth })).json();
  expect(failed.items).toHaveLength(1);
  expect(failed.items[0]).toMatchObject({ outcome: 'error', retryReason: 'capped' });

  await page.getByRole('button', { name: '调用记录', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '调用记录', exact: true });
  await expect(dialog.getByText('今日调用：1 / 1', { exact: true })).toBeVisible();
  const retry = dialog.getByRole('button', { name: '重试 Alpha 的调用', exact: true });
  await expect(retry).toBeDisabled();
  expect((await request.patch(`/api/conversations/${group.id}/settings`, {
    headers: auth, data: { dailyInvocationCap: 2 },
  })).ok()).toBe(true);
  // Open history polls: a changed cap makes the existing failed row eligible without reopening.
  await expect(retry).toBeEnabled({ timeout: 8000 });
  const retryResponse = page.waitForResponse((r) =>
    r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/invocations/${failed.items[0].id}/retry`);
  await retry.click();
  expect(await (await retryResponse).json()).toEqual({ started: true });
  await expect.poll(async () => (await (await request.get(historyUrl, { headers: auth })).json()).items[0].outcome).toBe('replied');
  await expect(dialog.getByText('今日调用：2 / 2', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('article')).toHaveCount(2);
  await expect(dialog.getByRole('article', { name: 'Alpha · 已回复', exact: true })).toBeVisible();
  await expect(retry).toBeDisabled();

  const repeated = await request.post(`/api/invocations/${failed.items[0].id}/retry`, { headers: auth });
  expect(await repeated.json()).toEqual({ started: false, reason: 'superseded' });
  const current = await (await request.get(historyUrl, { headers: auth })).json();
  expect(current.items).toHaveLength(2);
  expect(current.items[0]).toMatchObject({ reason: 'retry', outcome: 'replied' });
  expect(current.dailyUsed).toBe(2);

  await page.emulateMedia({ colorScheme: 'light' });
  await dialog.screenshot({ path: testInfo.outputPath('invocation-history-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await dialog.screenshot({ path: testInfo.outputPath('invocation-history-dark.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  const bounds = await dialog.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  await dialog.screenshot({ path: testInfo.outputPath('invocation-history-narrow.png') });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('reply from Alpha: @Alpha FAIL_ONCE 调用记录-1', { exact: true })).toBeVisible();
});

test('renaming a group updates both tabs and preserves messages and drafts', async ({ page, context }) => {
  await open(page);
  await newGroup(page, '改名前', ['Alpha']);
  await page.getByRole('button', { name: '⏸ 暂停本群' }).click();
  await expect(page.getByRole('button', { name: '▶ 恢复本群' })).toBeVisible();
  await send(page, '群内已有消息');
  await expect(box(page)).toHaveValue('');
  const peer = await context.newPage();
  await open(peer);
  await conv(peer, '改名前').click();
  await box(peer).fill('尚未发送的草稿');

  await page.getByRole('button', { name: '会话设置' }).click();
  const settings = page.getByRole('dialog', { name: '会话设置' });
  await settings.getByLabel('群名', { exact: true }).fill('  新群名  ');
  await settings.getByLabel('每日调用上限').fill('17');
  await settings.getByRole('button', { name: '保存', exact: true }).click();
  await expect(settings).toHaveCount(0);
  for (const tab of [page, peer]) {
    await expect(tab.getByRole('heading', { name: '新群名', exact: true })).toBeVisible();
    await expect(conv(tab, '新群名')).toBeVisible();
    await expect(conv(tab, '改名前')).toHaveCount(0);
  }
  await expect(box(peer)).toHaveValue('尚未发送的草稿');
  await page.reload();
  await conv(page, '新群名').click();
  await expect(page.locator('main').getByText('群内已有消息', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '会话设置' }).click();
  await expect(settings.getByLabel('群名', { exact: true })).toHaveValue('新群名');
  await expect(settings.getByLabel('每日调用上限')).toHaveValue('17');
});
