/** Takes one channel out of interleaved 16-bit PCM that arrives in arbitrary chunk sizes. */
export class ChannelSplitter {
  readonly #channels: number;
  readonly #index: number;
  #carry = Buffer.alloc(0);

  constructor(channels: number, index = 0) {
    if (!Number.isInteger(channels) || channels < 1) throw new RangeError('channels must be >= 1');
    if (index < 0 || index >= channels) throw new RangeError('channel index out of range');
    this.#channels = channels;
    this.#index = index;
  }

  push(chunk: Buffer): Buffer {
    const data = this.#carry.length ? Buffer.concat([this.#carry, chunk]) : chunk;
    const frameBytes = this.#channels * 2;
    const frames = Math.floor(data.length / frameBytes);
    this.#carry = Buffer.from(data.subarray(frames * frameBytes));
    if (this.#channels === 1) return data.subarray(0, frames * 2);
    const out = Buffer.alloc(frames * 2);
    for (let i = 0; i < frames; i++) {
      out.writeInt16LE(data.readInt16LE(i * frameBytes + this.#index * 2), i * 2);
    }
    return out;
  }
}

/** Splits a byte stream into equal frames, keeping the remainder for the next push. */
export class Framer {
  readonly #size: number;
  #pending = Buffer.alloc(0);

  constructor(frameBytes: number) {
    this.#size = frameBytes;
  }

  push(chunk: Buffer): Buffer[] {
    const data = this.#pending.length ? Buffer.concat([this.#pending, chunk]) : chunk;
    const frames: Buffer[] = [];
    let at = 0;
    for (; at + this.#size <= data.length; at += this.#size) {
      frames.push(Buffer.from(data.subarray(at, at + this.#size)));
    }
    this.#pending = Buffer.from(data.subarray(at));
    return frames;
  }

  flush(): Buffer | undefined {
    const rest = this.#pending;
    this.#pending = Buffer.alloc(0);
    return rest.length ? rest : undefined;
  }
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 50; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

const ZERO_CROSSINGS = 16;
const KAISER_BETA = 8.6;

/**
 * Streaming resampler for mono 16-bit PCM: a polyphase windowed-sinc filter that low-passes
 * below the lower Nyquist frequency, so 24 kHz speech can go to an 8 kHz phone line cleanly.
 */
export class Resampler {
  readonly #up: number;
  readonly #down: number;
  readonly #radius: number;
  readonly #phases: Float32Array[];
  #buf: Float32Array;
  #bufStart: number;
  #next = 0;
  #received = 0;

  constructor(inputRate: number, outputRate: number) {
    const g = gcd(inputRate, outputRate);
    this.#up = outputRate / g;
    this.#down = inputRate / g;
    const cutoff = 0.92 * Math.min(1, outputRate / inputRate);
    this.#radius = Math.ceil(ZERO_CROSSINGS / cutoff);
    this.#phases = [];
    const norm = besselI0(KAISER_BETA);
    for (let p = 0; p < this.#up; p++) {
      const taps = new Float32Array(2 * this.#radius);
      const frac = p / this.#up;
      let sum = 0;
      for (let k = 0; k < taps.length; k++) {
        const d = k - this.#radius + 1 - frac;
        const x = d / this.#radius;
        const window = Math.abs(x) >= 1 ? 0 : besselI0(KAISER_BETA * Math.sqrt(1 - x * x)) / norm;
        const sinc = d === 0 ? 1 : Math.sin(Math.PI * cutoff * d) / (Math.PI * cutoff * d);
        taps[k] = sinc * window;
        sum += taps[k]!;
      }
      for (let k = 0; k < taps.length; k++) taps[k]! /= sum;
      this.#phases.push(taps);
    }
    this.#buf = new Float32Array(this.#radius);
    this.#bufStart = -this.#radius;
  }

  get passthrough(): boolean {
    return this.#up === this.#down;
  }

  push(pcm: Buffer): Buffer {
    const samples = Math.floor(pcm.length / 2);
    if (this.passthrough) return pcm.subarray(0, samples * 2);
    const grown = new Float32Array(this.#buf.length + samples);
    grown.set(this.#buf);
    for (let i = 0; i < samples; i++) grown[this.#buf.length + i] = pcm.readInt16LE(i * 2);
    this.#buf = grown;
    this.#received += samples;
    return this.#drain(Infinity);
  }

  /** Emit the tail held back for the filter, then reset for the next utterance. */
  flush(): Buffer {
    if (this.passthrough) return Buffer.alloc(0);
    const total = Math.ceil((this.#received * this.#up) / this.#down);
    const padded = new Float32Array(this.#buf.length + this.#radius);
    padded.set(this.#buf);
    this.#buf = padded;
    const out = this.#drain(total);
    this.#buf = new Float32Array(this.#radius);
    this.#bufStart = -this.#radius;
    this.#next = 0;
    this.#received = 0;
    return out;
  }

  #drain(limit: number): Buffer {
    const end = this.#bufStart + this.#buf.length;
    const values: number[] = [];
    for (; this.#next < limit; this.#next++) {
      const pos = this.#next * this.#down;
      const i = Math.floor(pos / this.#up);
      if (i + this.#radius >= end) break;
      const taps = this.#phases[pos % this.#up]!;
      const base = i - this.#radius + 1 - this.#bufStart;
      let acc = 0;
      for (let k = 0; k < taps.length; k++) acc += taps[k]! * this.#buf[base + k]!;
      values.push(acc);
    }
    const keepFrom = Math.floor((this.#next * this.#down) / this.#up) - this.#radius + 1;
    const drop = Math.max(0, Math.min(keepFrom - this.#bufStart, this.#buf.length));
    if (drop > 0) {
      this.#buf = this.#buf.slice(drop);
      this.#bufStart += drop;
    }
    const out = Buffer.alloc(values.length * 2);
    for (let i = 0; i < values.length; i++) {
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(values[i]!))), i * 2);
    }
    return out;
  }
}

export interface DecodedWav {
  sampleRate: number;
  /** Mono 16-bit PCM; multi-channel files keep their first channel. */
  pcm: Buffer;
}

/** Decode a 16-bit PCM WAV file, walking its chunks to find `fmt ` and `data`. */
export function decodeWav(buf: Buffer): DecodedWav {
  if (
    buf.length < 12 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error('Plotweaver returned audio that is not a WAV file');
  }
  let sampleRate = 0;
  let channels = 1;
  let bits = 0;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
      bits = buf.readUInt16LE(body + 14);
    } else if (id === 'data') {
      if (bits !== 16) throw new Error(`Plotweaver returned ${bits}-bit WAV; expected 16-bit`);
      const data = buf.subarray(body, Math.min(body + size, buf.length));
      return { sampleRate, pcm: new ChannelSplitter(channels).push(data) };
    }
    offset = body + size + (size % 2);
  }
  throw new Error('Plotweaver returned a WAV file without audio data');
}
