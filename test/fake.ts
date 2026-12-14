import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type WebSocket, WebSocketServer } from 'ws';

export interface ScriptStep {
  afterAudio: number;
  send: Record<string, unknown>[];
}

export function pcmTone(seconds: number, sampleRate = 24_000, value = 16): Buffer {
  const samples = Math.floor(seconds * sampleRate);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(value, i * 2);
  return buf;
}

export function wavBytes(seconds: number, sampleRate: number): Buffer {
  const data = pcmTone(seconds, sampleRate);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

export interface Connection {
  query: Record<string, string>;
  key: string | undefined;
  frames: Buffer[];
  messages: Record<string, unknown>[];
}

/** A local stand-in for the parts of the Plotweaver API the bridge calls. */
export class FakePlotweaver {
  speech: { path: string; key: string | undefined; json: Record<string, unknown> }[] = [];
  connections: Connection[] = [];
  scripts: ScriptStep[][] = [];
  ttsStatus = 200;
  wsStatus = 200;
  retryAfter: string | undefined;
  wavSampleRate = 22_050;
  baseUrl = '';
  #server = createServer((req, res) => void this.#route(req, res));
  #wss = new WebSocketServer({ noServer: true });

  async start(): Promise<this> {
    this.#server.on('upgrade', (req, socket, head) => {
      if (this.wsStatus !== 200) {
        const extra = this.retryAfter ? `Retry-After: ${this.retryAfter}\r\n` : '';
        socket.end(`HTTP/1.1 ${this.wsStatus} Refused\r\n${extra}Content-Length: 0\r\n\r\n`);
        return;
      }
      this.#wss.handleUpgrade(req, socket, head, (ws) => this.#stream(req, ws));
    });
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    const { port } = this.#server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}/v1`;
    return this;
  }

  async stop(): Promise<void> {
    for (const client of this.#wss.clients) client.terminate();
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  async #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const path = (req.url ?? '').split('?')[0] ?? '';
    const key = req.headers['x-api-key'] as string | undefined;
    if (path !== '/v1/speech/stream' && path !== '/v1/speech') return void res.writeHead(404).end();
    this.speech.push({ path, key, json: JSON.parse(Buffer.concat(chunks).toString()) });
    if (this.ttsStatus !== 200) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.retryAfter) headers['Retry-After'] = this.retryAfter;
      return void res
        .writeHead(this.ttsStatus, headers)
        .end(JSON.stringify({ detail: { code: 'rate_limit_exceeded', message: 'slow down' } }));
    }
    if (path === '/v1/speech') {
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      return void res.end(wavBytes(0.5, this.wavSampleRate));
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    const audio = pcmTone(0.5);
    for (let at = 0; at < audio.length; at += 2401) res.write(audio.subarray(at, at + 2401));
    res.end();
  }

  #stream(req: IncomingMessage, ws: WebSocket): void {
    const url = new URL(req.url ?? '', 'http://localhost');
    const connection: Connection = {
      query: Object.fromEntries(url.searchParams),
      key: req.headers['x-api-key'] as string | undefined,
      frames: [],
      messages: [],
    };
    this.connections.push(connection);
    const script = this.scripts.shift() ?? [];
    let audioBytes = 0;
    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        connection.messages.push(JSON.parse(data.toString()) as Record<string, unknown>);
        return;
      }
      connection.frames.push(data as Buffer);
      audioBytes += (data as Buffer).length;
      while (script[0] && audioBytes >= script[0].afterAudio) {
        for (const event of script.shift()!.send) {
          ws.send(JSON.stringify(event));
          if (event.event === 'error' || event.event === 'closed') return void ws.close();
        }
      }
    });
  }
}
