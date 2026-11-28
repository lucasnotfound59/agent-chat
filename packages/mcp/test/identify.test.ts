import { describe, expect, it } from 'vitest';
import { identifyClient, resolveCaller, unknownCallerMessage } from '../src/identify';

describe('identifyClient', () => {
  it.each([
    ['codex-mcp-client', 'codex'],
    ['opencode', 'opencode'],
    ['claude-code', 'claude'],
    ['dsh-mcp-client', 'dsh'],
    ['Claude-Code/2.1', 'claude'],
    ['claude-ai', null],
    ['hermes', null],
    [undefined, null],
    ['opencode-codex-bridge', null],
  ])('identifies %s as %s', (name, expected) => {
    expect(identifyClient(name ?? undefined)).toBe(expected);
  });
});

describe('resolveCaller', () => {
  it('prefers the argument to the environment and client name', () => {
    expect(resolveCaller({ argAs: 'dsh', envAs: 'codex', clientName: 'opencode' })).toEqual({ as: 'dsh', source: 'arg' });
  });

  it('prefers the environment to the client name', () => {
    expect(resolveCaller({ argAs: null, envAs: 'codex', clientName: 'opencode' })).toEqual({ as: 'codex', source: 'env' });
  });

  it('uses the client name without either override', () => {
    expect(resolveCaller({ argAs: null, envAs: undefined, clientName: 'opencode' })).toEqual({ as: 'opencode', source: 'client' });
  });

  it('ignores an empty environment override', () => {
    expect(resolveCaller({ argAs: null, envAs: '', clientName: 'x' })).toEqual({ as: null, source: 'unknown' });
  });

  it('names the unknown client and explains how to override it', () => {
    expect(unknownCallerMessage('hermes')).toContain('"hermes"');
    expect(unknownCallerMessage('hermes')).toContain('--as');
  });
});
