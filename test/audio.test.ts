import { describe, expect, it } from 'vitest';
import { ChannelSplitter, Framer, Resampler, decodeWav } from '../src/audio.js';
import { wavBytes } from './fake.js';

function sine(freq: number, rate: number, seconds: number, amplitude = 10_000): Buffer {
  const n = Math.floor(rate * seconds);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.round(amplitude * Math.sin((2 * Math.PI * freq * i) / rate)), i * 2);
  }
  return buf;
}

function rms(pcm: Buffer, skip = 0): number {
  let sum = 0;
  const n = pcm.length / 2;
  for (let i = skip; i < n - skip; i++) sum += pcm.readInt16LE(i * 2) ** 2;
  return Math.sqrt(sum / (n - 2 * skip));
}

describe('ChannelSplitter', () => {
  it('keeps channel 0 across chunks that split a frame', () => {
    const stereo = Buffer.alloc(4 * 5);
    for (let i = 0; i < 5; i++) {
      stereo.writeInt16LE(i + 1, i * 4);
      stereo.writeInt16LE(-100, i * 4 + 2);
    }
    const splitter = new ChannelSplitter(2);
    const out = Buffer.concat([
      splitter.push(stereo.subarray(0, 3)),
      splitter.push(stereo.subarray(3, 11)),
      splitter.push(stereo.subarray(11)),
    ]);
    expect([...new Int16Array(out.buffer, out.byteOffset, out.length / 2)]).toEqual([
      1, 2, 3, 4, 5,
    ]);
  });
});

describe('Framer', () => {
  it('emits equal frames and keeps the rest', () => {
    const framer = new Framer(4);
    expect(framer.push(Buffer.alloc(10)).map((f) => f.length)).toEqual([4, 4]);
    expect(framer.push(Buffer.alloc(3)).map((f) => f.length)).toEqual([4]);
    expect(framer.flush()?.length).toBe(1);
  });
});

describe('Resampler', () => {
  it('keeps speech-band tones and removes what would alias at 8 kHz', () => {
    const keep = new Resampler(24_000, 8_000);
    const kept = Buffer.concat([keep.push(sine(1_000, 24_000, 0.5)), keep.flush()]);
    expect(kept.length / 2).toBe(4_000);
    expect(rms(kept, 100) / (10_000 / Math.SQRT2)).toBeCloseTo(1, 1);

    const cut = new Resampler(24_000, 8_000);
    const removed = Buffer.concat([cut.push(sine(6_000, 24_000, 0.5)), cut.flush()]);
    expect(20 * Math.log10(rms(removed, 100) / (10_000 / Math.SQRT2))).toBeLessThan(-50);
  });

  it('gives the same audio however the input is chunked', () => {
    const input = sine(440, 24_000, 0.3);
    const whole = new Resampler(24_000, 16_000);
    const once = Buffer.concat([whole.push(input), whole.flush()]);
    const parts = new Resampler(24_000, 16_000);
    const pieces: Buffer[] = [];
    for (let at = 0; at < input.length; at += 482)
      pieces.push(parts.push(input.subarray(at, at + 482)));
    pieces.push(parts.flush());
    expect(Buffer.concat(pieces).equals(once)).toBe(true);
    expect(once.length / 2).toBe(4_800);
  });

  it('handles 22.05 kHz and passes equal rates through', () => {
    const r = new Resampler(22_050, 16_000);
    const out = Buffer.concat([r.push(sine(500, 22_050, 1)), r.flush()]);
    expect(out.length / 2).toBe(16_000);
    const same = new Resampler(24_000, 24_000);
    const input = sine(500, 24_000, 0.1);
    expect(same.push(input).equals(input)).toBe(true);
  });
});

describe('decodeWav', () => {
  it('reads rate and samples', () => {
    const wav = decodeWav(wavBytes(0.5, 22_050));
    expect(wav.sampleRate).toBe(22_050);
    expect(wav.pcm.length).toBe(22_050);
  });

  it('rejects other formats', () => {
    expect(() => decodeWav(Buffer.from('not audio at all'))).toThrow(/not a WAV/);
  });
});
