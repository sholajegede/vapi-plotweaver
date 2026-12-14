import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakePlotweaver } from './fake.js';
import { SECRET, startBridge, stop } from './helpers.js';

let fake: FakePlotweaver;
let bridge: { server: Server; http: string };

const request = (text: string, sampleRate: number, type = 'voice-request') =>
  JSON.stringify({ message: { type, text, sampleRate, timestamp: Date.now() } });

const post = (path: string, body: string, headers: Record<string, string> = {}) =>
  fetch(`${bridge.http}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json', ...headers },
    body,
  });

beforeEach(async () => {
  fake = await new FakePlotweaver().start();
  bridge = await startBridge(fake.baseUrl, { voice: { language: 'yo' } });
});

afterEach(async () => {
  await stop(bridge.server);
  await fake.stop();
});

describe('voice endpoint', () => {
  it('streams Nigerian languages as raw PCM at the rate Vapi asks for', async () => {
    const resp = await post('/voice?language=ha&voice=maryam&mode=speed', request('Sannu', 16_000));
    expect(resp.status).toBe(200);
    expect(resp.headers.get('content-type')).toBe('application/octet-stream');
    expect((await resp.arrayBuffer()).byteLength).toBe(0.5 * 16_000 * 2);
    expect(fake.speech[0]).toMatchObject({
      path: '/v1/speech/stream',
      key: 'pw-key',
      json: { text: 'Sannu', language: 'ha', voice_id: 'maryam', mode: 'speed', normalize: true },
    });
  });

  it('renders other languages as a file and resamples it', async () => {
    const resp = await post('/voice?language=sw&mode=speed', request('Habari', 8_000));
    expect((await resp.arrayBuffer()).byteLength).toBe(0.5 * 8_000 * 2);
    expect(fake.speech[0]?.path).toBe('/v1/speech');
    expect(fake.speech[0]?.json).not.toHaveProperty('mode');
  });

  it('uses the bridge default language', async () => {
    await (await post('/voice', request('Ẹ kú àárọ̀', 24_000))).arrayBuffer();
    expect(fake.speech[0]?.json.language).toBe('yo');
  });

  it('accepts the legacy X-Vapi-Secret header and rejects a wrong secret', async () => {
    const legacy = await fetch(`${bridge.http}/voice`, {
      method: 'POST',
      headers: { 'X-Vapi-Secret': SECRET },
      body: request('hi', 24_000),
    });
    expect(legacy.status).toBe(200);
    await legacy.arrayBuffer();
    expect(
      (await post('/voice', request('hi', 24_000), { Authorization: 'Bearer nope' })).status,
    ).toBe(401);
  });

  it('rejects requests Vapi would not send', async () => {
    expect((await post('/voice', request('hi', 11_025))).status).toBe(400);
    expect((await post('/voice', request('hi', 16_000, 'status-update'))).status).toBe(400);
    expect((await post('/voice', request('  ', 16_000))).status).toBe(400);
    expect((await post('/voice?mode=fastest', request('hi', 16_000))).status).toBe(400);
    expect(fake.speech).toHaveLength(0);
  });

  it('answers 503 with Retry-After when Plotweaver is at capacity', async () => {
    fake.ttsStatus = 429;
    fake.retryAfter = '3';
    const resp = await post('/voice', request('hi', 16_000));
    expect(resp.status).toBe(503);
    expect(resp.headers.get('retry-after')).toBe('3');
  });

  it('answers 502 when Plotweaver rejects the request', async () => {
    fake.ttsStatus = 401;
    expect((await post('/voice', request('hi', 16_000))).status).toBe(502);
  });

  it('serves a health check without auth', async () => {
    const resp = await fetch(`${bridge.http}/health`);
    expect(await resp.json()).toEqual({ status: 'ok' });
  });
});

describe('voice endpoint against an unreachable Plotweaver', () => {
  it('retries once, then answers 502', async () => {
    await fake.stop();
    const resp = await post('/voice', request('hi', 16_000));
    expect(resp.status).toBe(502);
    fake = await new FakePlotweaver().start();
  });
});
