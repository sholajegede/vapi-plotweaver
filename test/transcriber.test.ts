import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { FakePlotweaver } from './fake.js';
import { SECRET, startBridge, stop } from './helpers.js';

const RATE = 16_000;
const FRAME = RATE * 0.04 * 2;

let fake: FakePlotweaver;
let bridge: { server: Server; ws: string };

interface VapiCall {
  socket: WebSocket;
  replies: Record<string, unknown>[];
  closed: Promise<number>;
}

async function call(query = '', start: Record<string, unknown> = {}): Promise<VapiCall> {
  const socket = new WebSocket(`${bridge.ws}/transcriber${query}`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  const replies: Record<string, unknown>[] = [];
  socket.on('message', (data) => replies.push(JSON.parse(data.toString())));
  const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  socket.send(
    JSON.stringify({
      type: 'start',
      encoding: 'linear16',
      container: 'raw',
      sampleRate: RATE,
      channels: 2,
      ...start,
    }),
  );
  return { socket, replies, closed };
}

/** Interleaved stereo: the caller on channel 0, the assistant on channel 1. */
function stereo(seconds: number, caller = 1_000, assistant = -1_000, rate = RATE): Buffer {
  const frames = Math.floor(seconds * rate);
  const buf = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    buf.writeInt16LE(caller, i * 4);
    buf.writeInt16LE(assistant, i * 4 + 2);
  }
  return buf;
}

async function speak(vapi: VapiCall, audio: Buffer, chunk = 1_234): Promise<void> {
  for (let at = 0; at < audio.length; at += chunk) {
    vapi.socket.send(audio.subarray(at, at + chunk));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function until(check: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const samples = (frames: Buffer[]) => {
  const all = Buffer.concat(frames);
  return new Set(Array.from({ length: all.length / 2 }, (_, i) => all.readInt16LE(i * 2)));
};

beforeEach(async () => {
  fake = await new FakePlotweaver().start();
  bridge = await startBridge(fake.baseUrl);
});

afterEach(async () => {
  await stop(bridge.server);
  await fake.stop();
});

describe('transcriber endpoint', () => {
  it('sends only the caller channel, in 40 ms frames', async () => {
    const vapi = await call();
    await speak(vapi, stereo(1));
    await until(() => Buffer.concat(fake.connections[0]?.frames ?? []).length >= 24 * FRAME);
    const { frames, key, query } = fake.connections[0]!;
    expect(frames.every((f) => f.length === FRAME)).toBe(true);
    expect(samples(frames)).toEqual(new Set([1_000]));
    expect(key).toBe('pw-key');
    expect(query).toEqual({
      sample_rate: '16000',
      encoding: 'pcm_s16le',
      endpoint_ms: '700',
      format: 'smart',
    });
    vapi.socket.close();
  });

  it('turns Plotweaver partials and finals into Vapi transcripts', async () => {
    fake.scripts.push([
      { afterAudio: 5 * FRAME, send: [{ event: 'partial', text: 'Sannu' }] },
      {
        afterAudio: 10 * FRAME,
        send: [{ event: 'final', text: 'Sannu, barka da zuwa.', start_s: 0, end_s: 0.4 }],
      },
    ]);
    const vapi = await call('?language=ha&domain=medical&endpoint_ms=600', { sampleRate: 8_000 });
    await speak(vapi, stereo(1, 1_000, -1_000, 8_000));
    await until(() => vapi.replies.length >= 2);
    expect(vapi.replies).toEqual([
      {
        type: 'transcriber-response',
        transcription: 'Sannu',
        channel: 'customer',
        transcriptType: 'partial',
      },
      {
        type: 'transcriber-response',
        transcription: 'Sannu, barka da zuwa.',
        channel: 'customer',
        transcriptType: 'final',
      },
    ]);
    expect(fake.connections[0]?.query).toMatchObject({
      sample_rate: '8000',
      language: 'ha',
      domain: 'medical',
      endpoint_ms: '600',
    });
    vapi.socket.close();
  });

  it('sends keyterms from the URL as a configure message', async () => {
    const vapi = await call('?keyterms=Coartem,Lonart%7Clo%20nat');
    await until(() => (fake.connections[0]?.messages.length ?? 0) > 0);
    expect(fake.connections[0]?.messages[0]).toEqual({
      event: 'configure',
      keyterms: ['Coartem', 'Lonart|lo nat'],
      format: 'smart',
    });
    vapi.socket.close();
  });

  it('reconnects after a 502 and resends the audio no final covered', async () => {
    fake.scripts.push([
      { afterAudio: 5 * FRAME, send: [{ event: 'final', text: 'one', start_s: 0, end_s: 0.2 }] },
      { afterAudio: 10 * FRAME, send: [{ event: 'error', status: 502, detail: 'upstream' }] },
    ]);
    const vapi = await call();
    await speak(vapi, stereo(0.4));
    await until(() => fake.connections.length === 2 && fake.connections[1]!.frames.length > 0);
    const replayed = Buffer.concat(fake.connections[1]!.frames).length;
    expect(replayed).toBe(5 * FRAME);
    await speak(vapi, stereo(0.2));
    await until(() => Buffer.concat(fake.connections[1]!.frames).length >= 10 * FRAME);
    vapi.socket.close();
  });

  it('closes the Vapi socket when Plotweaver rejects the key', async () => {
    fake.scripts.push([
      { afterAudio: FRAME, send: [{ event: 'error', status: 401, detail: 'bad key' }] },
    ]);
    const vapi = await call();
    await speak(vapi, stereo(0.2));
    expect(await vapi.closed).toBe(1011);
    expect(fake.connections).toHaveLength(1);
  });

  it('waits and retries when Plotweaver is at capacity', async () => {
    fake.wsStatus = 429;
    fake.retryAfter = '0.2';
    const vapi = await call();
    setTimeout(() => (fake.wsStatus = 200), 100);
    await speak(vapi, stereo(0.2));
    await until(() => fake.connections.length === 1);
    await until(() => Buffer.concat(fake.connections[0]!.frames).length >= 5 * FRAME);
    vapi.socket.close();
  });

  it('ends the Plotweaver stream when the call hangs up', async () => {
    const vapi = await call();
    await speak(vapi, stereo(0.2));
    await until(() => (fake.connections[0]?.frames.length ?? 0) > 0);
    vapi.socket.close();
    await until(() => fake.connections[0]!.messages.some((m) => m.event === 'end'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fake.connections).toHaveLength(1);
  });

  it('refuses callers without the secret, and bad options, before the upgrade', async () => {
    const status = (url: string, headers: Record<string, string>) =>
      new Promise<number>((resolve) => {
        const socket = new WebSocket(url, { headers });
        socket.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        socket.once('open', () => resolve(101));
        socket.once('error', () => undefined);
      });
    expect(await status(`${bridge.ws}/transcriber`, {})).toBe(401);
    expect(
      await status(`${bridge.ws}/transcriber?language=sw`, { Authorization: `Bearer ${SECRET}` }),
    ).toBe(400);
    expect(await status(`${bridge.ws}/elsewhere`, { Authorization: `Bearer ${SECRET}` })).toBe(404);
  });
});
