#!/usr/bin/env node
import { createBridge } from './bridge.js';
import { VERSION } from './version.js';

const env = process.env;
const secret = env.VAPI_SECRET;
if (!secret) {
  console.error('Set VAPI_SECRET to the token on your Vapi Bearer Token custom credential.');
  process.exit(1);
}

const port = Number(env.PORT ?? 8080);
const bridge = createBridge({
  secret,
  baseUrl: env.PLOTWEAVER_BASE_URL,
  transcriber: { language: env.PLOTWEAVER_STT_LANGUAGE || undefined },
  voice: {
    language: env.PLOTWEAVER_LANGUAGE || undefined,
    voice: env.PLOTWEAVER_VOICE || undefined,
  },
});

const server = await bridge.listen(port, env.HOST);
console.info(
  `vapi-plotweaver ${VERSION} listening on port ${port}: POST /voice, WebSocket /transcriber`,
);

const shutdown = () => {
  server.close(() => process.exit(0));
  server.closeIdleConnections();
  setTimeout(() => process.exit(0), 10_000).unref();
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
