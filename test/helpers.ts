import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type BridgeOptions, createBridge } from '../src/bridge.js';
import type { Logger } from '../src/logger.js';

export const SECRET = 'test-secret';
export const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {} };

export async function startBridge(
  baseUrl: string,
  options: Partial<BridgeOptions> = {},
): Promise<{ server: Server; http: string; ws: string }> {
  const bridge = createBridge({
    secret: SECRET,
    apiKey: 'pw-key',
    baseUrl,
    logger: quiet,
    ...options,
  });
  const server = await bridge.listen(0, '127.0.0.1');
  const { port } = server.address() as AddressInfo;
  return { server, http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}` };
}

export async function stop(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
