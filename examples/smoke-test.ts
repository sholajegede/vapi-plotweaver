/**
 * Play Vapi's part against a local bridge: ask the voice endpoint for a Hausa sentence, then send
 * it back to the transcriber endpoint the way Vapi sends a call, with the caller on channel 0 and
 * a tone standing in for the assistant on channel 1.
 *
 * Needs only PLOTWEAVER_API_KEY. Run: npm run smoke
 */
import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { createBridge } from '../src/index.js';

const TEXT = 'Sannu, barka da zuwa. Kuɗin da kuka biya naira dubu biyu ne.';
const RATE = 16_000;
const FRAME_BYTES = (RATE / 50) * 4;

const secret = randomBytes(16).toString('hex');
const bridge = createBridge({ secret, baseUrl: process.env.PLOTWEAVER_BASE_URL });
const server = await bridge.listen(0, '127.0.0.1');
const { port } = server.address() as AddressInfo;
const auth = { Authorization: `Bearer ${secret}` };

const resp = await fetch(`http://127.0.0.1:${port}/voice?language=ha&voice=maryam`, {
  method: 'POST',
  headers: { ...auth, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    message: { type: 'voice-request', text: TEXT, sampleRate: RATE, timestamp: Date.now() },
  }),
});
if (!resp.ok) throw new Error(`voice endpoint answered ${resp.status}: ${await resp.text()}`);
const speech = Buffer.from(await resp.arrayBuffer());
writeFileSync('smoke-test.wav', wav(speech, RATE));
console.log(
  `spoke ${(speech.length / 2 / RATE).toFixed(1)}s of Hausa at ${RATE} Hz to smoke-test.wav`,
);

const caller = Buffer.concat([speech, Buffer.alloc(RATE * 2 * 2)]);
const call = Buffer.alloc(caller.length * 2);
for (let i = 0; i < caller.length / 2; i++) {
  call.writeInt16LE(caller.readInt16LE(i * 2), i * 4);
  call.writeInt16LE(Math.round(3_000 * Math.sin((2 * Math.PI * 440 * i) / RATE)), i * 4 + 2);
}

const vapi = new WebSocket(`ws://127.0.0.1:${port}/transcriber`, { headers: auth });
await new Promise((resolve, reject) => {
  vapi.once('open', resolve);
  vapi.once('error', reject);
});
const finals: string[] = [];
vapi.on('message', (data) => {
  const reply = JSON.parse(data.toString()) as {
    transcription: string;
    transcriptType: string;
    channel: string;
  };
  if (reply.transcriptType === 'final' && reply.channel === 'customer') {
    finals.push(reply.transcription);
  }
});
vapi.send(
  JSON.stringify({
    type: 'start',
    encoding: 'linear16',
    container: 'raw',
    sampleRate: RATE,
    channels: 2,
  }),
);
for (let at = 0; at < call.length; at += FRAME_BYTES) {
  vapi.send(call.subarray(at, at + FRAME_BYTES));
  await new Promise((resolve) => setTimeout(resolve, 20));
}
vapi.close();
server.close();
console.log(finals.length ? `heard: ${finals.join(' ')}` : 'heard nothing');

function wav(pcm: Buffer, rate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
