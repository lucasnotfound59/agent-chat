import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

export interface RepoSnapshot {
  base: string;
  untracked: Record<string, string | null>;
  untrackedSizes?: Record<string, number>;
  untrackedHashed: boolean;
  head: string | null;
  branch: string;
  refs: string;
}

export interface ChangeReport {
  diffStat: string;
  files: { status: string; path: string }[];
  newUntracked: string[];
  changedUntracked: string[];
  untrackedChecked: boolean;
  gitStateChanged: string[];
}

const execFileAsync = promisify(execFile);
let hashLimits = { maxFiles: 2000, maxBytes: 50_000_000 };
// Repository-scoped variables listed by git rev-parse --local-env-vars.
const repoEnvironment = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE', 'GIT_PREFIX',
  'GIT_SHALLOW_FILE', 'GIT_COMMON_DIR',
];

export function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const key of repoEnvironment) delete env[key];
  return env;
}

export function setUntrackedHashLimits(limits: { maxFiles: number; maxBytes: number }): void {
  hashLimits = { ...limits };
}

async function git(root: string, args: string[], signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const { stdout } = await execFileAsync('git', ['-C', root, '-c', 'core.fsmonitor=false', ...args], {
    env: gitEnvironment(),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    signal,
    killSignal: 'SIGKILL',
  });
  return stdout;
}

async function optionalGit(root: string, args: string[], absentExitCode: number, signal?: AbortSignal): Promise<string | null> {
  try {
    return await git(root, args, signal);
  } catch (err) {
    if ((err as { code?: unknown }).code === absentExitCode) return null;
    throw err;
  }
}

export async function repoRootOf(cwd: string): Promise<string | null> {
  const root = await optionalGit(cwd, ['rev-parse', '--show-toplevel'], 128, AbortSignal.timeout(40_000));
  return root === null ? null : realpath(root.replace(/\n$/, ''));
}

export async function emptyTree(root: string, signal?: AbortSignal): Promise<string> {
  return (await git(root, ['hash-object', '-t', 'tree', devNull], signal)).trim();
}

function nulList(output: string): string[] {
  return output === '' ? [] : output.slice(0, -1).split('\0');
}

async function untrackedPaths(root: string, signal?: AbortSignal): Promise<string[]> {
  return nulList(await git(root, ['ls-files', '-z', '--others', '--exclude-standard'], signal));
}

async function gitState(root: string, signal?: AbortSignal): Promise<Pick<RepoSnapshot, 'head' | 'branch' | 'refs'>> {
  const [head, branch, refs] = await Promise.all([
    optionalGit(root, ['rev-parse', '--verify', '-q', 'HEAD'], 1, signal),
    optionalGit(root, ['symbolic-ref', '-q', 'HEAD'], 1, signal),
    git(root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags'], signal),
  ]);
  return { head: head?.trim() ?? null, branch: branch?.trim() ?? '', refs: refs.trimEnd() };
}

async function disableFilters(root: string, signal?: AbortSignal): Promise<string[]> {
  const keys = await optionalGit(root, [
    'config', '--includes', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$',
  ], 1, signal);
  const drivers = new Set(nulList(keys ?? '').map((key) => key.slice(0, key.lastIndexOf('.'))));
  const overrides: string[] = [];
  for (const driver of drivers) {
    overrides.push('-c', `${driver}.clean=`, '-c', `${driver}.smudge=`, '-c', `${driver}.process=`, '-c', `${driver}.required=false`);
  }
  return overrides;
}

async function fileStat(path: string) {
  try {
    return await lstat(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

async function hashFile(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha1');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

async function snapshotUntracked(root: string, signal?: AbortSignal): Promise<Pick<RepoSnapshot, 'untracked' | 'untrackedHashed' | 'untrackedSizes'>> {
  const paths = await untrackedPaths(root, signal);
  const { maxFiles, maxBytes } = hashLimits;
  const namesOnly = () => ({
    untracked: Object.fromEntries(paths.map((path) => [path, null])),
    untrackedHashed: false,
  });
  if (paths.length > maxFiles) return namesOnly();
  const entries: [string, string | null][] = [];
  const sizes: [string, number][] = [];
  let bytes = 0;
  for (const name of paths) {
    signal?.throwIfAborted();
    const path = join(root, name);
    const stat = await fileStat(path);
    if (!stat?.isFile()) {
      entries.push([name, null]);
      continue;
    }
    bytes += stat.size;
    if (bytes > maxBytes) return namesOnly();
    entries.push([name, await hashFile(path, signal)]);
    sizes.push([name, stat.size]);
  }
  return { untracked: Object.fromEntries(entries), untrackedHashed: true, untrackedSizes: Object.fromEntries(sizes) };
}

export async function takeSnapshot(root: string, signal?: AbortSignal): Promise<RepoSnapshot> {
  const state = await gitState(root, signal);
  let base: string;
  if (state.head === null) {
    base = await emptyTree(root, signal);
  } else {
    // The repository's own hooks (for example a global core.hooksPath) run as for any git command the user runs.
    const filterOptions = await disableFilters(root, signal);
    base = (await git(root, [
      ...filterOptions, '-c', 'user.name=AgentChat', '-c', 'user.email=agentchat@localhost', 'stash', 'create',
    ], signal)).trim() || state.head;
  }
  return { base, ...state, ...await snapshotUntracked(root, signal) };
}

export async function changeReport(root: string, snap: RepoSnapshot, signal?: AbortSignal): Promise<ChangeReport> {
  const filterOptions = await disableFilters(root, signal);
  const diff = [...filterOptions, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
  const [stat, nameStatus, currentUntracked, state] = await Promise.all([
    git(root, [...diff, '--stat', snap.base, '--'], signal),
    git(root, [...diff, '--name-status', '-z', snap.base, '--'], signal),
    untrackedPaths(root, signal),
    gitState(root, signal),
  ]);
  const names = nulList(nameStatus);
  const files: ChangeReport['files'] = [];
  for (let i = 0; i < names.length; i += 2) files.push({ status: names[i], path: names[i + 1] });
  const tracked = new Set(files.map((file) => file.path));
  const untracked = new Set(currentUntracked);
  const changedUntracked: string[] = [];
  for (const [name, hash] of Object.entries(snap.untracked)) {
    signal?.throwIfAborted();
    if (tracked.has(name)) continue;
    if (untracked.has(name) && hash === null) continue;
    const path = join(root, name);
    const current = await fileStat(path);
    const size = snap.untrackedSizes?.[name];
    // A path that still exists but is now ignored is outside the report.
    if (current === null || (untracked.has(name) && (
      !current.isFile() || (size !== undefined && current.size !== size) || await hashFile(path, signal) !== hash
    ))) {
      changedUntracked.push(name);
    }
  }
  const gitStateChanged: string[] = [];
  if (state.head !== snap.head) gitStateChanged.push(`HEAD changed from ${snap.head ?? 'unborn'} to ${state.head ?? 'unborn'}.`);
  if (state.branch !== snap.branch) {
    gitStateChanged.push(`Branch changed from ${snap.branch || 'detached'} to ${state.branch || 'detached'}.`);
  }
  if (state.refs !== snap.refs) gitStateChanged.push('Local branch or tag refs changed.');
  return {
    diffStat: stat.trimEnd(),
    files,
    newUntracked: currentUntracked.filter((path) => !Object.hasOwn(snap.untracked, path)),
    changedUntracked,
    untrackedChecked: snap.untrackedHashed,
    gitStateChanged,
  };
}
