export const DEFAULT_BASE_URL = 'https://api.plotweaver.app/v1';
export const API_KEY_ENV = 'PLOTWEAVER_API_KEY';
export const MAX_RETRY_AFTER_MS = 30_000;

/** Languages with streaming speech and real-time transcription. */
export const NIGERIAN_LANGUAGES: ReadonlySet<string> = new Set(['yo', 'ha', 'ig', 'pcm', 'en']);

export type STTDomain = 'medical';
export type STTFormat = 'smart' | 'verbatim';
export type TTSMode = 'quality' | 'speed';

/** A word list term with how it is said, for example `{ term: 'Lonart', sounds_like: ['lo nat'] }`. */
export interface KeytermHint {
  term: string;
  sounds_like?: string[];
}

/** A term (`'Coartem'`, or `'Lonart|lo nat'` with a pronunciation) or a {@link KeytermHint}. */
export type Keyterm = string | KeytermHint;

/** An error reply from Plotweaver. */
export class PlotweaverError extends Error {
  readonly status: number;
  /** Seconds to wait before retrying, when Plotweaver says. */
  readonly retryAfter: number | undefined;

  constructor(status: number, detail: string, retryAfter?: number) {
    super(`Plotweaver error ${status}: ${detail}`);
    this.name = 'PlotweaverError';
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function resolveApiKey(apiKey?: string): string {
  const key = apiKey ?? process.env[API_KEY_ENV];
  if (!key) {
    throw new Error(`Plotweaver API key is required: pass apiKey or set ${API_KEY_ENV}`);
  }
  return key;
}

export function wsUrl(baseUrl: string, path: string): string {
  if (baseUrl.startsWith('https://')) return `wss://${baseUrl.slice('https://'.length)}${path}`;
  if (baseUrl.startsWith('http://')) return `ws://${baseUrl.slice('http://'.length)}${path}`;
  return `${baseUrl}${path}`;
}

export function retryAfterSeconds(value: string | number | null | undefined): number | undefined {
  const seconds = Number(value ?? NaN);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

/** Wait for Plotweaver's retry hint, capped so a call never stalls for long. */
export function waitRetryAfter(seconds: number | undefined, signal?: AbortSignal): Promise<void> {
  return sleep(Math.min((seconds ?? 1) * 1000, MAX_RETRY_AFTER_MS), signal);
}

export function errorDetail(body: string): string {
  try {
    const detail = (JSON.parse(body) as { detail?: unknown })?.detail;
    if (detail && typeof detail === 'object') {
      const { code, message } = detail as { code?: string; message?: string };
      return code ? `${code}: ${message ?? ''}`.trim() : (message ?? JSON.stringify(detail));
    }
    return detail ? String(detail) : body;
  } catch {
    return body || 'request failed';
  }
}

export async function raiseForStatus(resp: Response): Promise<void> {
  if (resp.ok) return;
  throw new PlotweaverError(
    resp.status,
    errorDetail(await resp.text()),
    retryAfterSeconds(resp.headers.get('Retry-After')),
  );
}
