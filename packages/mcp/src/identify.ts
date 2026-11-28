const clients = [
  [/opencode/, 'opencode'],
  [/codex/, 'codex'],
  [/^claude-code/, 'claude'],
  [/^dsh/, 'dsh'],
] as const;

export function identifyClient(clientName: string | undefined): string | null {
  const name = clientName?.toLowerCase() ?? '';
  const matches = clients.filter(([pattern]) => pattern.test(name));
  return matches.length === 1 ? matches[0][1] : null;
}

export function resolveCaller(o: {
  argAs: string | null;
  envAs: string | undefined;
  clientName: string | undefined;
}): { as: string | null; source: 'arg' | 'env' | 'client' | 'unknown' } {
  if (o.argAs !== null) return { as: o.argAs, source: 'arg' };
  if (o.envAs) return { as: o.envAs, source: 'env' };
  const as = identifyClient(o.clientName);
  return { as, source: as === null ? 'unknown' : 'client' };
}

export function unknownCallerMessage(clientName: string | undefined): string {
  return `Agent Chat could not tell which agent is calling (MCP client ${JSON.stringify(clientName ?? 'unknown')}). Add "--as <adapter>" (codex, claude, opencode or dsh) to this agent's agent-chat MCP server entry, then restart the agent.`;
}
