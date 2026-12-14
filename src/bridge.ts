import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { isAuthorized } from './auth.js';
import type { Logger } from './logger.js';
import {
  DEFAULT_BASE_URL,
  NIGERIAN_LANGUAGES,
  type STTDomain,
  type STTFormat,
  type TTSMode,
  resolveApiKey,
} from './plotweaver.js';
import { type TranscriberOptions, handleTranscriber } from './transcriber.js';
import { type VoiceOptions, handleVoiceRequest } from './voice.js';

type Defaults<T> = Partial<Omit<T, 'apiKey' | 'baseUrl'>>;

export interface BridgeOptions {
  /** The shared secret Vapi sends; set the same token on a Bearer Token custom credential. */
  secret: string;
  /** Defaults to the `PLOTWEAVER_API_KEY` environment variable. */
  apiKey?: string;
  baseUrl?: string;
  /** Defaults for every call; a call can override them with query parameters on its URL. */
  transcriber?: Defaults<TranscriberOptions>;
  /** Defaults for every call; a call can override them with query parameters on its URL. */
  voice?: Defaults<VoiceOptions>;
  /** Default `/transcriber`. */
  transcriberPath?: string;
  /** Default `/voice`. */
  voicePath?: string;
  /** Default `console`. */
  logger?: Logger;
}

export interface Bridge {
  /** Serves `POST <voicePath>` and `GET /health`; passes anything else to `next`, or answers 404. */
  handleRequest(req: IncomingMessage, res: ServerResponse, next?: () => void): void;
  /** Accepts Vapi's transcriber WebSocket; returns false for other paths so you can route them. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  /** Start a standalone HTTP server with both endpoints. */
  listen(port: number, host?: string): Promise<Server>;
}

class QueryError extends Error {}

const STT_FORMATS = new Set(['smart', 'verbatim']);
const TTS_MODES = new Set(['quality', 'speed']);

function flag(value: string | null, fallback: boolean): boolean {
  if (value === null) return fallback;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw new QueryError(`expected true or false, got ${value}`);
}

function transcriberOptions(base: TranscriberOptions, query: URLSearchParams): TranscriberOptions {
  const language = query.get('language')?.toLowerCase() ?? base.language;
  if (language && !NIGERIAN_LANGUAGES.has(language)) {
    throw new QueryError(`live transcription supports ${[...NIGERIAN_LANGUAGES].join(', ')}`);
  }
  const endpointMs = Number(query.get('endpoint_ms') ?? base.endpointMs);
  if (!(endpointMs >= 200 && endpointMs <= 5_000)) {
    throw new QueryError('endpoint_ms must be between 200 and 5000');
  }
  const format = query.get('format') ?? base.format;
  if (!STT_FORMATS.has(format)) throw new QueryError('format must be smart or verbatim');
  const domain = query.get('domain') ?? base.domain;
  if (domain && domain !== 'medical') throw new QueryError('domain must be medical');
  const keyterms = query.get('keyterms');
  return {
    ...base,
    partials: flag(query.get('partials'), base.partials),
    language,
    endpointMs,
    format: format as STTFormat,
    domain: (domain || undefined) as STTDomain | undefined,
    keyterms: keyterms
      ? keyterms
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : base.keyterms,
  };
}

function voiceOptions(base: Partial<VoiceOptions>, query: URLSearchParams): VoiceOptions {
  const language = query.get('language')?.toLowerCase() ?? base.language;
  if (!language) throw new QueryError('set a language: ?language=ha, or a default on the bridge');
  const mode = query.get('mode') ?? base.mode;
  if (mode && !TTS_MODES.has(mode)) throw new QueryError('mode must be quality or speed');
  return {
    ...base,
    language,
    voice: query.get('voice') ?? base.voice,
    model: query.get('model') ?? base.model,
    mode: mode as TTSMode | undefined,
    normalize: flag(query.get('normalize'), base.normalize ?? true),
    fast: flag(query.get('fast'), base.fast ?? false),
    apiKey: base.apiKey!,
    baseUrl: base.baseUrl!,
  };
}

/** Header names only, never values, so a refusal can be debugged without leaking secrets. */
function headerNames(req: IncomingMessage): string {
  return Object.keys(req.headers).sort().join(', ');
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** Build the Vapi custom-transcriber and custom-voice endpoints on top of Plotweaver. */
export function createBridge(options: BridgeOptions): Bridge {
  if (!options.secret) throw new Error('secret is required: Vapi must authenticate to the bridge');
  const logger = options.logger ?? console;
  const apiKey = resolveApiKey(options.apiKey);
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const transcriberPath = options.transcriberPath ?? '/transcriber';
  const voicePath = options.voicePath ?? '/voice';
  const transcriberBase: TranscriberOptions = {
    endpointMs: 700,
    format: 'smart',
    keyterms: [],
    partials: false,
    ...options.transcriber,
    apiKey,
    baseUrl,
  };
  const voiceBase: Partial<VoiceOptions> = { ...options.voice, apiKey, baseUrl };
  const wss = new WebSocketServer({ noServer: true });

  const handleRequest: Bridge['handleRequest'] = (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://bridge');
    if (url.pathname === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok"}');
      return;
    }
    if (url.pathname !== voicePath) {
      if (next) return next();
      res.writeHead(404).end();
      return;
    }
    if (!isAuthorized(req.headers, options.secret)) {
      logger.warn(`voice: refused a request without the secret (headers: ${headerNames(req)})`);
      res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}');
      return;
    }
    let voice: VoiceOptions;
    try {
      voice = voiceOptions(voiceBase, url.searchParams);
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: (e as Error).message }));
      return;
    }
    handleVoiceRequest(req, res, voice, logger).catch((e: unknown) => {
      logger.error(`voice: ${(e as Error).message}`);
      if (!res.headersSent) res.writeHead(500).end();
      else res.destroy();
    });
  };

  const handleUpgrade: Bridge['handleUpgrade'] = (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://bridge');
    if (url.pathname !== transcriberPath) return false;
    if (!isAuthorized(req.headers, options.secret)) {
      logger.warn(
        `transcriber: refused a connection without the secret (headers: ${headerNames(req)})`,
      );
      rejectUpgrade(socket, 401, 'Unauthorized');
      return true;
    }
    let transcriber: TranscriberOptions;
    try {
      transcriber = transcriberOptions(transcriberBase, url.searchParams);
    } catch (e) {
      logger.warn(`transcriber: ${(e as Error).message}`);
      rejectUpgrade(socket, 400, 'Bad Request');
      return true;
    }
    logger.info('transcriber: Vapi connected');
    wss.handleUpgrade(req, socket, head, (ws) => handleTranscriber(ws, transcriber, logger));
    return true;
  };

  return {
    handleRequest,
    handleUpgrade,
    listen(port, host) {
      const server = createServer((req, res) => handleRequest(req, res));
      server.on('upgrade', (req, socket, head) => {
        if (!handleUpgrade(req, socket, head)) rejectUpgrade(socket, 404, 'Not Found');
      });
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve(server);
        });
      });
    },
  };
}
