import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createHubClient, resolveBaseUrl } from './hubClient';
import { resolveCaller } from './identify';
import { buildMcpServer } from './server';

// stdout carries the MCP protocol; every diagnostic goes to stderr.
function parseAs(argv: string[]): string | null {
  const i = argv.indexOf('--as');
  const v = i >= 0 ? argv[i + 1] : undefined;
  return v && !v.startsWith('--') ? v : null;
}

/** Starts the stdio MCP server. Exits 2 on an AGENTCHAT_PORT error. `getToken` is the only source of the hub token. */
export async function startMcp(argv: string[], env: NodeJS.ProcessEnv, getToken: () => string | null): Promise<void> {
  const { as, source } = resolveCaller({ argAs: parseAs(argv), envAs: env.AGENTCHAT_AS, clientName: undefined });
  let baseUrl: string;
  try {
    baseUrl = resolveBaseUrl(env.AGENTCHAT_PORT);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(2);
  }
  const invokedByHub = env.AGENTCHAT_INVOCATION === '1';
  const server = buildMcpServer({
    as,
    asSource: source === 'arg' || source === 'env' ? source : null,
    client: createHubClient({ baseUrl, getToken }),
    invokedByHub,
  });
  await server.connect(new StdioServerTransport());
}
