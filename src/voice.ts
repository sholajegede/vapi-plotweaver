import type { IncomingMessage, ServerResponse } from 'node:http';
import { Resampler, decodeWav } from './audio.js';
import type { Logger } from './logger.js';
import { NIGERIAN_LANGUAGES, PlotweaverError, type TTSMode, raiseForStatus } from './plotweaver.js';

/** The rates Vapi asks a custom voice for. */
export const VAPI_SAMPLE_RATES: ReadonlySet<number> = new Set([8000, 16000, 22050, 24000, 44100]);

const STREAM_RATE = 24_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 64 * 1024;

export interface VoiceOptions {
  /** Language code, for example `'yo'`, `'ha'`, `'pcm'` or `'sw'`. */
  language: string;
  /** A built-in voice id (`'maryam'`), its name, or a cloned voice id. */
  voice?: string;
  /** Pin an engine. Plotweaver picks one when omitted. */
  model?: string;
  /** `'speed'` for the lowest latency, `'quality'` for the most natural voice. Nigerian languages only. */
  mode?: TTSMode;
  /** Read currency, numbers, units and dates as words. */
  normalize: boolean;
  /** Skip quality retries on whole-file languages for lower latency. */
  fast: boolean;
  apiKey: string;
  baseUrl: string;
}

/**
 * Speak `text` with Plotweaver as raw 16-bit mono PCM at `sampleRate`.
 *
 * Nigerian languages stream as they are generated; other languages arrive as one file.
 * Errors from Plotweaver are thrown before the first chunk, so a caller can still pick a status.
 */
export async function* synthesize(
  text: string,
  sampleRate: number,
  opts: VoiceOptions,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  const streams = NIGERIAN_LANGUAGES.has(opts.language);
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const request = () =>
    fetch(`${opts.baseUrl}${streams ? '/speech/stream' : '/speech'}`, {
      method: 'POST',
      headers: { 'X-API-Key': opts.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        language: opts.language,
        normalize: opts.normalize,
        ...(opts.voice ? { voice_id: opts.voice } : {}),
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.mode && streams ? { mode: opts.mode } : {}),
        ...(opts.fast && !streams ? { fast: true } : {}),
      }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  let resp: Response;
  try {
    resp = await request();
  } catch (e) {
    // A connection that drops before Plotweaver answers has billed nothing; try it once more.
    if (signal?.aborted || timeout.aborted || !isNetworkError(e)) throw e;
    resp = await request();
  }
  await raiseForStatus(resp);

  if (!streams) {
    const wav = decodeWav(Buffer.from(await resp.arrayBuffer()));
    const resampler = new Resampler(wav.sampleRate, sampleRate);
    yield Buffer.concat([resampler.push(wav.pcm), resampler.flush()]);
    return;
  }

  const resampler = new Resampler(STREAM_RATE, sampleRate);
  let odd: Buffer | undefined;
  for await (const chunk of resp.body ?? []) {
    let data = Buffer.from(chunk);
    if (odd) data = Buffer.concat([odd, data]);
    odd = data.length % 2 ? data.subarray(data.length - 1) : undefined;
    const out = resampler.push(odd ? data.subarray(0, data.length - 1) : data);
    if (out.length) yield out;
  }
  const tail = resampler.flush();
  if (tail.length) yield tail;
}

function isNetworkError(e: unknown): boolean {
  return e instanceof TypeError && e.message === 'fetch failed';
}

/** `fetch failed` hides the reason in `cause`; surface it. */
export function describeError(e: unknown): string {
  const error = e as Error & { cause?: { code?: string; message?: string } };
  const cause = error.cause?.code ?? error.cause?.message;
  return cause ? `${error.message}: ${cause}` : error.message;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new RangeError('request body too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function reply(res: ServerResponse, status: number, error: string, headers = {}): void {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify({ error }));
}

/** Answer one Vapi `voice-request` with Plotweaver audio. */
export async function handleVoiceRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: VoiceOptions,
  logger: Logger,
): Promise<void> {
  if (req.method !== 'POST') return reply(res, 405, 'use POST', { Allow: 'POST' });

  let message: { type?: unknown; text?: unknown; sampleRate?: unknown };
  try {
    message = (JSON.parse(await readBody(req)) as { message?: typeof message }).message ?? {};
  } catch {
    return reply(res, 400, 'body must be JSON with a message object');
  }
  if (message.type !== 'voice-request')
    return reply(res, 400, 'message.type must be voice-request');
  if (typeof message.text !== 'string' || !message.text.trim()) {
    return reply(res, 400, 'message.text must be a non-empty string');
  }
  const sampleRate = Number(message.sampleRate);
  if (!VAPI_SAMPLE_RATES.has(sampleRate)) {
    return reply(res, 400, `unsupported sampleRate ${String(message.sampleRate)}`);
  }

  const abort = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) abort.abort();
  });

  const audio = synthesize(message.text, sampleRate, opts, abort.signal);
  try {
    const first = await audio.next();
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    if (!first.done) res.write(first.value);
    for await (const chunk of { [Symbol.asyncIterator]: () => audio }) {
      if (!res.write(chunk)) await new Promise((resolve) => res.once('drain', resolve));
    }
    res.end();
  } catch (e) {
    if (abort.signal.aborted) return;
    if (e instanceof PlotweaverError) {
      logger.error(`voice: ${e.message}`);
      if (e.status === 429) {
        return reply(res, 503, 'Plotweaver is at capacity', {
          'Retry-After': String(Math.ceil(e.retryAfter ?? 1)),
        });
      }
      return reply(res, 502, e.message);
    }
    logger.error(`voice: speech failed (${describeError(e)})`);
    reply(res, 502, 'speech failed');
  }
}
