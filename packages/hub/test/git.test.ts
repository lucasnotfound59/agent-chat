import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { changeReport, emptyTree, repoRootOf, setUntrackedHashLimits, takeSnapshot } from '../src/git';

const dirs: string[] = [];

async function tempDir() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agentchat-git-')));
  dirs.push(root);
  return root;
}

function git(root: string, ...args: string[]) {
  return execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
}

async function repo(committed = true) {
  const root = await tempDir();
  git(root, 'init', '-q');
  if (committed) {
    await writeFile(join(root, 'a.txt'), 'a\n');
    await writeFile(join(root, 'b.txt'), 'b\n');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'initial commit');
  }
  return root;
}

afterEach(async () => {
  setUntrackedHashLimits({ maxFiles: 2000, maxBytes: 50_000_000 });
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true })));
});

describe('repoRootOf', () => {
  it('returns the real root of a work tree and null outside one', async () => {
    const root = await repo();
    const sub = join(root, 'sub');
    await mkdir(sub);
    expect(await repoRootOf(sub)).toBe(root);
    expect(await repoRootOf(await tempDir())).toBeNull();
  });

  it('finds the requested repository even when the parent Git environment names another', async () => {
    const root = await repo();
    const other = await repo();
    vi.stubEnv('GIT_DIR', join(other, '.git'));
    vi.stubEnv('GIT_WORK_TREE', other);
    try {
      expect(await repoRootOf(root)).toBe(root);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('git snapshot and report', () => {
  it('snapshots a dirty tree when the repository has an executable post-index-change hook', async () => {
    // agent-guard installs a global hooks directory with this hook; delegation must still work there.
    const root = await repo();
    await writeFile(join(root, '.git', 'hooks', 'post-index-change'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(root, 'a.txt'), 'caller edit\n');
    const snap = await takeSnapshot(root);
    await writeFile(join(root, 'b.txt'), 'codex edit\n');
    const report = await changeReport(root, snap);
    expect(report.files).toEqual([{ status: 'M', path: 'b.txt' }]);
  });

  it('reports tracked edits and new untracked files from a clean baseline', async () => {
    const root = await repo();
    const snap = await takeSnapshot(root);
    expect(snap.base).toBe(snap.head);
    await writeFile(join(root, 'a.txt'), 'edited\n');
    await writeFile(join(root, 'new file.txt'), 'untracked\n');
    const report = await changeReport(root, snap);
    expect(report.files).toEqual([{ status: 'M', path: 'a.txt' }]);
    expect(report.newUntracked).toEqual(['new file.txt']);
    expect(report.diffStat).toContain('a.txt');
    expect(report.gitStateChanged).toEqual([]);
  });

  it('excludes both staged and unstaged pre-existing tracked edits', async () => {
    const root = await repo();
    await writeFile(join(root, 'a.txt'), 'staged by caller\n');
    git(root, 'add', 'a.txt');
    await writeFile(join(root, 'a.txt'), 'also edited after staging\n');
    const index = git(root, 'diff', '--cached');
    const snap = await takeSnapshot(root);
    expect(git(root, 'diff', '--cached')).toBe(index);
    expect(git(root, 'stash', 'list')).toBe('');
    await writeFile(join(root, 'b.txt'), 'edited by delegate\n');
    expect((await changeReport(root, snap)).files).toEqual([{ status: 'M', path: 'b.txt' }]);
  });

  it('can snapshot tracked changes without running configured external clean filters', async () => {
    const root = await repo();
    await writeFile(join(root, '.gitattributes'), '*.txt filter=example\n');
    git(root, 'add', '.gitattributes');
    git(root, 'commit', '-qm', 'configure attributes');
    git(root, 'config', 'filter.example.clean', 'false');
    git(root, 'config', 'filter.example.required', 'true');
    await writeFile(join(root, 'a.txt'), 'edited before delegation');
    const snap = await takeSnapshot(root);
    await writeFile(join(root, 'b.txt'), 'edited during delegation');
    expect((await changeReport(root, snap)).files).toEqual([{ status: 'M', path: 'b.txt' }]);
  });

  it('reports edits to and deletion of an existing untracked file', async () => {
    const root = await repo();
    const path = join(root, 'notes.txt');
    await writeFile(path, 'original');
    const snap = await takeSnapshot(root);
    expect((await changeReport(root, snap)).changedUntracked).toEqual([]);
    await writeFile(path, 'edited');
    expect((await changeReport(root, snap)).changedUntracked).toEqual(['notes.txt']);
    await unlink(path);
    expect((await changeReport(root, snap)).changedUntracked).toEqual(['notes.txt']);
  });

  it('uses the empty tree in an unborn repository and reports the files', async () => {
    const root = await repo(false);
    await writeFile(join(root, 'first.txt'), 'staged');
    git(root, 'add', 'first.txt');
    const snap = await takeSnapshot(root);
    expect(snap.base).toBe(await emptyTree(root));
    expect(snap.head).toBeNull();
    await writeFile(join(root, 'second.txt'), 'untracked');
    const report = await changeReport(root, snap);
    expect(report.files).toEqual([{ status: 'A', path: 'first.txt' }]);
    expect(report.newUntracked).toEqual(['second.txt']);
  });

  it('reports a rename as a deletion and an addition', async () => {
    const root = await repo();
    const snap = await takeSnapshot(root);
    git(root, 'mv', 'a.txt', 'moved.txt');
    expect((await changeReport(root, snap)).files).toEqual([
      { status: 'D', path: 'a.txt' }, { status: 'A', path: 'moved.txt' },
    ]);
  });

  it('records an untracked nested repository without hashing it', async () => {
    const root = await repo();
    const nested = join(root, 'nested');
    await mkdir(nested);
    git(nested, 'init', '-q');
    const snap = await takeSnapshot(root);
    expect(snap.untracked).toEqual({ 'nested/': null });
  });

  it('reports a staged untracked file once, as a tracked addition', async () => {
    const root = await repo();
    await writeFile(join(root, 'notes.txt'), 'original');
    const snap = await takeSnapshot(root);
    git(root, 'add', 'notes.txt');
    const report = await changeReport(root, snap);
    expect(report.files).toEqual([{ status: 'A', path: 'notes.txt' }]);
    expect(report.changedUntracked).toEqual([]);
  });

  it('takes a dirty snapshot without a user git identity', async () => {
    const root = await repo();
    await writeFile(join(root, 'a.txt'), 'changed');
    const previousHome = process.env.HOME;
    const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    process.env.HOME = await tempDir();
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    try {
      const snap = await takeSnapshot(root);
      expect(snap.base).not.toBe(snap.head);
      expect((await changeReport(root, snap)).files).toEqual([]);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
    }
  });

  it('round-trips spaces, Unicode and newlines in tracked and untracked paths', async () => {
    const root = await repo();
    const names = ['a b.txt', 'ü.txt', 'line\nbreak.txt'];
    for (const name of names) await writeFile(join(root, name), 'new');
    expect((await takeSnapshot(root)).untracked).toEqual(
      Object.fromEntries(names.map((name) => [name, expect.any(String)])),
    );
    const snap = await takeSnapshot(root);
    git(root, 'add', '--', ...names);
    const report = await changeReport(root, snap);
    expect(report.files).toHaveLength(names.length);
    expect(report.files).toEqual(expect.arrayContaining(names.map((path) => ({ status: 'A', path }))));
    expect(report.changedUntracked).toEqual([]);
  });

  it.each([
    ['commit', ['commit', '-qam', 'delegate commit']],
    ['branch switch', ['switch', '-qc', 'other']],
    ['new tag', ['tag', 't1']],
  ])('detects a %s', async (_name, args) => {
    const root = await repo();
    const snap = await takeSnapshot(root);
    await writeFile(join(root, 'a.txt'), 'changed');
    git(root, ...args);
    const report = await changeReport(root, snap);
    expect(report.gitStateChanged.length).toBeGreaterThan(0);
    expect(report.files).toEqual([{ status: 'M', path: 'a.txt' }]);
  });

  it.each([
    { maxFiles: 2, maxBytes: 1e9 },
    { maxFiles: 2000, maxBytes: 2 },
  ])('keeps only untracked names once a hashing limit is reached (%o)', async (limits) => {
    const root = await repo();
    for (const name of ['c', 'd', 'e']) await writeFile(join(root, name), 'a');
    setUntrackedHashLimits(limits);
    const snap = await takeSnapshot(root);
    expect(snap.untrackedHashed).toBe(false);
    expect(snap.untracked).toEqual({ c: null, d: null, e: null });
    expect((await changeReport(root, snap)).untrackedChecked).toBe(false);
  });
});
