/**
 * BGM을 WAV(PCM16)로 굽는다 — 브라우저 없이, 난수 없이.
 *
 * 스튜디오는 Web Audio 오실레이터로 그 자리에서 연주한다. 서버 렌더에서는 그
 * 소리를 ffmpeg에 넣어야 하므로 같은 음표 목록(렌더 페이지가 `notesForLoop`로
 * 계산해 돌려준 값)을 순수 함수로 더해 PCM으로 만든다. 난수·시계를 쓰지 않으므로
 * 같은 음표 목록이면 바이트까지 같고, 그래서 MP4 해시 비교가 의미를 갖는다.
 */
export interface RenderNote {
  timeSec: number;
  durationSec: number;
  freq: number;
  gain: number;
  waveform: 'sine' | 'triangle' | 'square' | 'sawtooth';
}

export interface WavOptions {
  durationSec: number;
  /** 0~1. 문서의 audio.bgm.volume. */
  volume?: number;
  sampleRate?: number;
  /** 기본 0.012초(미리보기와 같은 어택). */
  attackSec?: number;
  /** 최대 0.18초(미리보기와 같은 릴리즈). */
  releaseSec?: number;
}

export const DEFAULT_SAMPLE_RATE = 48_000;

function waveformAt(kind: RenderNote['waveform'], phase: number): number {
  switch (kind) {
    case 'sine':
      return Math.sin(2 * Math.PI * phase);
    case 'triangle': {
      const t = phase - Math.floor(phase);
      return 4 * Math.abs(t - 0.5) - 1;
    }
    case 'square':
      return phase - Math.floor(phase) < 0.5 ? 1 : -1;
    case 'sawtooth': {
      const t = phase - Math.floor(phase);
      return 2 * t - 1;
    }
    default:
      return 0;
  }
}

function envelope(elapsed: number, duration: number, attackSec: number, releaseSec: number): number {
  if (elapsed < 0 || elapsed > duration) return 0;
  const attack = Math.min(attackSec, duration * 0.5);
  const release = Math.min(releaseSec, duration * 0.5);
  const inAttack = attack > 0 ? Math.min(1, elapsed / attack) : 1;
  const remaining = duration - elapsed;
  const inRelease = release > 0 ? Math.min(1, remaining / release) : 1;
  return inAttack * inRelease;
}

/** 음표 목록 → 16-bit PCM mono WAV 버퍼. */
export function synthesizeWav(notes: readonly RenderNote[], options: WavOptions): Buffer {
  const sampleRate = Math.max(8_000, Math.round(options.sampleRate ?? DEFAULT_SAMPLE_RATE));
  const durationSec = Math.max(0, options.durationSec);
  const totalSamples = Math.max(1, Math.round(durationSec * sampleRate));
  const volume = Math.max(0, Math.min(1, options.volume ?? 1));
  const attackSec = options.attackSec ?? 0.012;
  const releaseSec = options.releaseSec ?? 0.18;

  const mix = new Float32Array(totalSamples);
  for (const note of notes) {
    if (!Number.isFinite(note.freq) || note.freq <= 0 || !Number.isFinite(note.durationSec) || note.durationSec <= 0) continue;
    const start = Math.max(0, Math.round(note.timeSec * sampleRate));
    const length = Math.max(1, Math.round(note.durationSec * sampleRate));
    const end = Math.min(totalSamples, start + length);
    const gain = Number.isFinite(note.gain) ? note.gain : 0.1;
    for (let index = start; index < end; index += 1) {
      const elapsed = (index - start) / sampleRate;
      const phase = note.freq * elapsed;
      const amp = envelope(elapsed, note.durationSec, attackSec, releaseSec) * gain;
      mix[index] += waveformAt(note.waveform, phase) * amp;
    }
  }

  const samples = Buffer.alloc(totalSamples * 2);
  for (let index = 0; index < totalSamples; index += 1) {
    const value = Math.max(-1, Math.min(1, mix[index]! * volume));
    samples.writeInt16LE(Math.round(value * 32767), index * 2);
  }
  return wavBuffer(samples, sampleRate, 1, 16);
}

/** RIFF/WAVE 헤더. ffmpeg가 `-i`로 바로 읽는다. */
export function wavBuffer(pcm: Buffer, sampleRate: number, channels: number, bitsPerSample: number): Buffer {
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** 음표 목록이 문자열(페이지 JSON)로 왔을 때 모양을 확인하며 받는다. */
export function coerceNotes(input: unknown): RenderNote[] {
  if (!Array.isArray(input)) return [];
  const notes: RenderNote[] = [];
  for (const item of input) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const waveform = record.waveform;
    if (waveform !== 'sine' && waveform !== 'triangle' && waveform !== 'square' && waveform !== 'sawtooth') continue;
    const timeSec = Number(record.timeSec);
    const durationSec = Number(record.durationSec);
    const freq = Number(record.freq);
    const gain = Number(record.gain);
    if (!Number.isFinite(timeSec) || !Number.isFinite(durationSec) || !Number.isFinite(freq) || !Number.isFinite(gain)) continue;
    notes.push({ timeSec, durationSec, freq, gain, waveform });
  }
  return notes;
}
