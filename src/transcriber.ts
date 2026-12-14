import { type RawData, WebSocket } from 'ws';
import { ChannelSplitter, Framer } from './audio.js';
import type { Logger } from './logger.js';
import {
  type Keyterm,
  PlotweaverError,
  type STTDomain,
  type STTFormat,
  retryAfterSeconds,
  sleep,
  waitRetryAfter,
  wsUrl,
} from './plotweaver.js';

const FRAME_SECONDS = 0.04;
const REPLAY_SECONDS = 30;
const CONNECT_TIMEOUT_MS = 10_000;
const MAX_FAILED_CONNECTS = 5;
const STABLE_CONNECTION_MS = 5_000;
const RECONNECT_STATUS = new Set([408, 413, 502, 504]);

export interface TranscriberOptions {
  /** `yo`, `ha`, `ig`, `pcm` or `en`. Leave unset and Plotweaver detects the language itself. */
  language?: string;
  /** Pause that ends a sentence, 200 to 5000 ms. */
  endpointMs: number;
  /** `'medical'` adds drug names, Nigerian brands, lab tests and prescription short forms. */
  domain?: STTDomain;
  /** `'smart'` writes numbers, money and dates as digits; `'verbatim'` writes them as said. */
  format: STTFormat;
  /** Words the caller may say, such as product, brand or place names. */
  keyterms: Keyterm[];
  apiKey: string;
  baseUrl: string;
}

interface StartMessage {
  type: 'start';
  encoding?: string;
  container?: string;
  sampleRate?: number;
  channels?: number;
}

type Outcome = 'reconnect' | 'done';

/**
 * Serve one Vapi custom-transcriber connection.
 *
 * Vapi sends a `start` message, then interleaved stereo PCM: channel 0 is the caller, channel 1
 * the assistant. Only the caller is sent to Plotweaver, so the assistant never transcribes its
 * own voice, and each call uses one Plotweaver stream.
 */
export function handleTranscriber(vapi: WebSocket, opts: TranscriberOptions, logger: Logger): void {
  let session: CallerSession | undefined;

  vapi.on('message', (data: RawData, isBinary: boolean) => {
    if (isBinary) {
      session?.write(toBuffer(data));
      return;
    }
    let message: StartMessage | undefined;
    try {
      message = JSON.parse(data.toString()) as StartMessage;
    } catch {
      return;
    }
    if (message?.type !== 'start' || session) return;
    const sampleRate = Number(message.sampleRate ?? 16_000);
    const channels = Number(message.channels ?? 2);
    if (message.encoding && message.encoding !== 'linear16') {
      return vapi.close(1003, `unsupported encoding ${message.encoding}`);
    }
    if (!(sampleRate >= 8_000 && sampleRate <= 48_000) || !(channels >= 1 && channels <= 8)) {
      return vapi.close(1003, 'unsupported audio format');
    }
    session = new CallerSession(vapi, opts, logger, sampleRate, channels);
    void session.run();
  });
  vapi.once('close', () => session?.stop());
  vapi.on('error', (e) => logger.warn(`transcriber: Vapi socket error (${e.message})`));
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

class CallerSession {
  readonly #vapi: WebSocket;
  readonly #opts: TranscriberOptions;
  readonly #logger: Logger;
  readonly #sampleRate: number;
  readonly #splitter: ChannelSplitter;
  readonly #framer: Framer;
  readonly #stopped = new AbortController();
  #ws: WebSocket | undefined;
  #unfinished: Buffer[] = [];
  #unfinishedBytes = 0;
  #unfinishedAt = 0;

  constructor(
    vapi: WebSocket,
    opts: TranscriberOptions,
    logger: Logger,
    sampleRate: number,
    channels: number,
  ) {
    this.#vapi = vapi;
    this.#opts = opts;
    this.#logger = logger;
    this.#sampleRate = sampleRate;
    this.#splitter = new ChannelSplitter(channels, 0);
    this.#framer = new Framer(Math.round(sampleRate * FRAME_SECONDS) * 2);
  }

  write(chunk: Buffer): void {
    for (const frame of this.#framer.push(this.#splitter.push(chunk))) {
      this.#remember(frame);
      if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(frame);
    }
  }

  stop(): void {
    this.#stopped.abort();
    const ws = this.#ws;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ event: 'end' }));
      ws.close();
    } else if (ws?.readyState === WebSocket.CONNECTING) {
      ws.terminate();
    }
  }

  get #live(): boolean {
    return !this.#stopped.signal.aborted && this.#vapi.readyState === WebSocket.OPEN;
  }

  async run(): Promise<void> {
    let failures = 0;
    while (this.#live) {
      const openedAt = Date.now();
      try {
        this.#ws = await this.#open();
      } catch (e) {
        if (!this.#live) return;
        const error = e as Error;
        if (error instanceof PlotweaverError && error.status !== 429 && error.status < 500) {
          return this.#fail(error.message);
        }
        if (++failures >= MAX_FAILED_CONNECTS) return this.#fail(error.message);
        this.#logger.warn(`transcriber: ${error.message}, retrying`);
        if (error instanceof PlotweaverError && error.status === 429) {
          await waitRetryAfter(error.retryAfter, this.#stopped.signal);
        } else {
          await sleep(500 * 2 ** (failures - 1), this.#stopped.signal);
        }
        continue;
      }
      if (!this.#live) return this.stop();
      let outcome: Outcome;
      try {
        outcome = await this.#serve(this.#ws);
      } catch (e) {
        return this.#fail((e as Error).message);
      }
      if (outcome === 'done') return;
      failures = Date.now() - openedAt > STABLE_CONNECTION_MS ? 0 : failures + 1;
      if (failures >= MAX_FAILED_CONNECTS) return this.#fail('Plotweaver stream keeps dropping');
    }
  }

  #fail(reason: string): void {
    this.#logger.error(`transcriber: ${reason}`);
    if (this.#vapi.readyState === WebSocket.OPEN) this.#vapi.close(1011, reason.slice(0, 120));
  }

  #url(): string {
    const o = this.#opts;
    const params = new URLSearchParams({
      sample_rate: String(this.#sampleRate),
      encoding: 'pcm_s16le',
      endpoint_ms: String(o.endpointMs),
      format: o.format,
    });
    if (o.domain) params.set('domain', o.domain);
    if (o.language) params.set('language', o.language);
    return `${wsUrl(o.baseUrl, '/transcriptions/stream')}?${params}`;
  }

  #open(): Promise<WebSocket> {
    const ws = new WebSocket(this.#url(), { headers: { 'X-API-Key': this.#opts.apiKey } });
    return new Promise<WebSocket>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error('timed out connecting to Plotweaver'));
      }, CONNECT_TIMEOUT_MS);
      ws.once('open', () => {
        clearTimeout(timer);
        resolve(ws);
      });
      ws.once('unexpected-response', (_req, res) => {
        clearTimeout(timer);
        const status = res.statusCode ?? 0;
        const retryAfter = retryAfterSeconds(res.headers['retry-after'] as string | undefined);
        ws.terminate();
        reject(new PlotweaverError(status, 'stream refused', retryAfter));
      });
      ws.once('error', (e) => {
        clearTimeout(timer);
        reject(new Error(`could not reach Plotweaver (${e.message})`));
      });
    });
  }

  /** Run one Plotweaver stream until it ends; say whether to open another. */
  #serve(ws: WebSocket): Promise<Outcome> {
    const o = this.#opts;
    if (o.keyterms.length) {
      ws.send(
        JSON.stringify({
          event: 'configure',
          keyterms: o.keyterms,
          format: o.format,
          ...(o.domain ? { domain: o.domain } : {}),
        }),
      );
    }
    this.#replay(ws);

    return new Promise<Outcome>((resolve, reject) => {
      let next: Outcome | undefined;
      let failure: Error | undefined;
      let waiting: Promise<void> = Promise.resolve();

      ws.on('message', (raw: RawData, isBinary: boolean) => {
        if (isBinary) return;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(raw.toString()) as Record<string, unknown>;
        } catch {
          return;
        }
        const kind = event.event;
        if (kind === 'partial' || kind === 'final') {
          const text = typeof event.text === 'string' ? event.text.trim() : '';
          if (text) this.#send(text, kind === 'final' ? 'final' : 'partial');
          if (kind === 'final') this.#forgetUntil(event.end_s);
        } else if (kind === 'error') {
          const status = Number(event.status ?? 0);
          const detail = String(event.detail ?? 'stream error');
          if (RECONNECT_STATUS.has(status)) {
            this.#logger.info(`transcriber: Plotweaver stream ended (${status}), reconnecting`);
            next = 'reconnect';
          } else if (status === 429) {
            this.#logger.warn('transcriber: Plotweaver is at capacity, waiting to reconnect');
            waiting = waitRetryAfter(
              retryAfterSeconds(event.retry_after_s as number | undefined),
              this.#stopped.signal,
            );
            next = 'reconnect';
          } else {
            failure = new PlotweaverError(status, detail);
          }
        }
      });
      ws.once('close', () => {
        if (failure) return reject(failure);
        if (!this.#live) return resolve('done');
        void waiting.then(() => resolve(next ?? 'reconnect'));
      });
      ws.on('error', () => undefined);
    });
  }

  #send(transcription: string, transcriptType: 'partial' | 'final'): void {
    if (this.#vapi.readyState !== WebSocket.OPEN) return;
    this.#vapi.send(
      JSON.stringify({
        type: 'transcriber-response',
        transcription,
        channel: 'customer',
        transcriptType,
      }),
    );
  }

  #remember(frame: Buffer): void {
    this.#unfinished.push(frame);
    this.#unfinishedBytes += frame.length;
    const limit = this.#sampleRate * 2 * REPLAY_SECONDS;
    while (this.#unfinishedBytes > limit && this.#unfinished.length) {
      this.#forget(this.#unfinished[0]!.length);
    }
  }

  #forget(nbytes: number): void {
    let left = Math.min(nbytes, this.#unfinishedBytes);
    this.#unfinishedAt += left;
    this.#unfinishedBytes -= left;
    while (left > 0 && this.#unfinished.length) {
      const head = this.#unfinished[0]!;
      if (head.length <= left) {
        this.#unfinished.shift();
        left -= head.length;
      } else {
        this.#unfinished[0] = head.subarray(left);
        left = 0;
      }
    }
  }

  /** Drop the caller audio a final covered; what is left is resent if the stream drops. */
  #forgetUntil(endS: unknown): void {
    if (typeof endS !== 'number') return this.#forget(this.#unfinishedBytes);
    const covered = Math.floor(endS * this.#sampleRate) * 2 - this.#unfinishedAt;
    if (covered > 0) this.#forget(covered);
  }

  /** Send the caller audio no final has covered yet; the new stream's clock starts here. */
  #replay(ws: WebSocket): void {
    const frameBytes = Math.round(this.#sampleRate * FRAME_SECONDS) * 2;
    const skip = this.#unfinishedBytes % frameBytes;
    this.#unfinishedAt = -skip;
    const pending = Buffer.concat(this.#unfinished).subarray(skip);
    for (let at = 0; at < pending.length; at += frameBytes) {
      ws.send(pending.subarray(at, at + frameBytes));
    }
  }
}
