import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildZip } from '../src/services/editPackage';
import {
  assetFileNameFor,
  assertBundleReady,
  loadBundle,
  readZipEntries,
  verifyBundleAssets,
} from '../src/services/creator-render/bundle';
import { buildEncodeArgs, FrameEncoder } from '../src/services/creator-render/ffmpeg';
import { coerceNotes, synthesizeWav, wavBuffer } from '../src/services/creator-render/audio';
import { CreatorRenderError, toRenderFailure } from '../src/services/creator-render/errors';
import { readRenderTimeline, SUPPORTED_TIMELINE_VERSION } from '../src/services/creator-render/timeline';
import { buildRenderBundle } from '../web/model/creator/renderBundle';
import { buildTimelineDocument, timelineFingerprint } from '../web/model/creator/serialize';
import { createAsset } from '../web/model/creator/assets';
import { makeCut, type CreatorCut } from '../web/model/creator/types';

/**
 * 렌더 파이프라인의 Node 쪽 계약 — 브라우저·ffmpeg 없이 검사할 수 있는 것 전부.
 *
 * 여기서 고정하는 것은 "인자를 어떻게 만드는가", "WAV가 규격인가", "번들 ZIP을
 * 읽고 해시를 대조하는가", "실패를 재시도 가능/불가로 나누는가"다. 실제 인코딩은
 * `tests/creatorRenderE2E.test.ts`(환경 변수로 켜는 스모크)와 검증 스크립트가 맡는다.
 */

const ENCODE_BASE = {
  fps: 30,
  width: 1080,
  height: 1920,
  crf: 18,
  preset: 'medium',
  videoBitrateKbps: 4000,
  audioBitrateKbps: 128,
  faststart: true,
  durationSec: 12,
  outputPath: '/tmp/out.mp4',
};

describe('ffmpeg 인자', () => {
  it('JPEG 파이프 → libx264 High, fps 고정, faststart', () => {
    const args = buildEncodeArgs({ ...ENCODE_BASE, audioPath: null });
    const joined = args.join(' ');
    expect(joined).toContain('-f image2pipe -vcodec mjpeg -framerate 30 -i pipe:0');
    expect(joined).toContain('-c:v libx264 -preset medium -crf 18 -profile:v high -level 4.0');
    expect(joined).toContain('-pix_fmt yuv420p');
    expect(joined).toContain('-vf scale=in_range=full:out_range=tv');
    expect(joined).toContain('-r 30');
    expect(joined).toContain('-map 0:v:0');
    expect(joined).toContain('-an');
    expect(joined).toContain('-movflags +faststart');
    expect(args[args.length - 1]).toBe('/tmp/out.mp4');
  });

  it('오디오가 있으면 두 번째 입력으로 매핑하고 -shortest로 자른다', () => {
    const args = buildEncodeArgs({ ...ENCODE_BASE, audioPath: '/tmp/bgm.wav', loopAudio: true });
    const joined = args.join(' ');
    expect(joined).toContain('-stream_loop -1 -i /tmp/bgm.wav');
    expect(joined).toContain('-map 1:a:0');
    expect(joined).toContain('-c:a aac -b:a 128k -ar 48000 -shortest');
    expect(joined).not.toContain('-an');
  });

  it('내장 루프 WAV는 반복하지 않고, 결과 길이를 -t로 고정한다', () => {
    const args = buildEncodeArgs({ ...ENCODE_BASE, audioPath: '/tmp/bgm.wav', loopAudio: false });
    const joined = args.join(' ');
    expect(joined).not.toContain('-stream_loop');
    expect(joined).toContain('-t 12.000');
  });

  it('스레드를 지정하면 그대로 넘긴다(1 = 바이트 재현성 우선)', () => {
    const args = buildEncodeArgs({ ...ENCODE_BASE, audioPath: null, threads: 1 });
    expect(args.slice(args.indexOf('-threads'), args.indexOf('-threads') + 2)).toEqual(['-threads', '1']);
    expect(buildEncodeArgs({ ...ENCODE_BASE, audioPath: null }).includes('-threads')).toBe(false);
  });

  it('bitexact 계열로 메타데이터를 고정한다', () => {
    const joined = buildEncodeArgs({ ...ENCODE_BASE, audioPath: '/tmp/a.wav' }).join(' ');
    expect(joined).toContain('-map_metadata -1');
    expect(joined).toContain('-fflags +bitexact');
    expect(joined).toContain('-flags:a +bitexact');
  });

  it('ffmpeg가 없으면 재시도 불가 오류로 정리된다', async () => {
    const encoder = new FrameEncoder('/definitely/not/ffmpeg', buildEncodeArgs({ ...ENCODE_BASE, audioPath: null }));
    await expect(encoder.finish()).rejects.toMatchObject({ code: 'ffmpeg_missing', retryable: false });
  });
});

describe('BGM WAV', () => {
  const notes = [
    { timeSec: 0, durationSec: 0.5, freq: 440, gain: 0.2, waveform: 'sine' as const },
    { timeSec: 0.25, durationSec: 0.5, freq: 660, gain: 0.15, waveform: 'triangle' as const },
  ];

  it('RIFF/WAVE 헤더와 길이가 맞는다', () => {
    const wav = synthesizeWav(notes, { durationSec: 1, volume: 0.5, sampleRate: 48_000 });
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wav.readUInt16LE(20)).toBe(1); // PCM
    expect(wav.readUInt16LE(22)).toBe(1); // mono
    expect(wav.readUInt32LE(24)).toBe(48_000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.length).toBe(44 + 48_000 * 2);
  });

  it('같은 음표면 바이트까지 같다(난수·시계 없음)', () => {
    const first = synthesizeWav(notes, { durationSec: 1, volume: 0.5 });
    const second = synthesizeWav(notes, { durationSec: 1, volume: 0.5 });
    expect(first.equals(second)).toBe(true);
  });

  it('음표가 없으면 무음이지만 길이는 유지한다', () => {
    const wav = synthesizeWav([], { durationSec: 0.5, sampleRate: 8_000 });
    const body = wav.subarray(44);
    expect(body.length).toBe(8_000);
    expect(body.every((value) => value === 0)).toBe(true);
  });

  it('헤더 계산을 직접 확인한다', () => {
    const wav = wavBuffer(Buffer.alloc(100), 44_100, 2, 16);
    expect(wav.readUInt32LE(4)).toBe(36 + 100);
    expect(wav.readUInt32LE(28)).toBe((44_100 * 2 * 16) / 8);
    expect(wav.readUInt16LE(32)).toBe(4);
  });

  it('페이지에서 온 음표 JSON에서 이상한 항목을 걸러 낸다', () => {
    const parsed = coerceNotes([
      { timeSec: 0, durationSec: 1, freq: 440, gain: 0.1, waveform: 'sine' },
      { timeSec: 1, durationSec: 1, freq: 'bad', gain: 0.1, waveform: 'sine' },
      { timeSec: 2, durationSec: 1, freq: 440, gain: 0.1, waveform: 'noise' },
      null,
      'x',
    ]);
    expect(parsed).toHaveLength(1);
    expect(coerceNotes('nope')).toEqual([]);
  });
});

describe('렌더 번들 ZIP', () => {
  const encoder = new TextEncoder();

  it('우리가 만든 ZIP을 다시 읽는다(store)', () => {
    const zip = buildZip([
      { name: 'timeline.json', bytes: encoder.encode('{"version":"x"}') },
      { name: 'assets/abc.jpg', bytes: new Uint8Array([1, 2, 3]) },
    ]);
    const entries = readZipEntries(Buffer.from(zip));
    expect(entries.map((entry) => entry.name)).toEqual(['timeline.json', 'assets/abc.jpg']);
    expect(entries[1]!.bytes).toEqual(Buffer.from([1, 2, 3]));
  });

  it('ZIP이 아니면 이유를 밝혀 실패한다', () => {
    expect(() => readZipEntries(Buffer.from('not a zip'))).toThrow(CreatorRenderError);
    expect(() => readZipEntries(Buffer.from('not a zip'))).toThrow(/EOCD/);
  });

  it('해시 이름 규칙이 문서 id와 일치한다', () => {
    const asset = createAsset({ bytes: new Uint8Array([5, 6, 7]), mime: 'image/png' });
    expect(assetFileNameFor({ id: asset.id, mime: asset.mime })).toMatch(/^[0-9a-f]{64}\.png$/);
  });
});

async function writeBundleFixture(): Promise<{
  dir: string;
  doc: ReturnType<typeof buildTimelineDocument>;
  assetId: string;
  fileName: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'creator-bundle-'));
  await mkdir(join(dir, 'assets'), { recursive: true });
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9, 9]);
  const asset = createAsset({ bytes, mime: 'image/jpeg', width: 1200, height: 1600, role: 'media', name: 'a.jpg' });
  const cut = makeCut({ kind: 'image', name: 'a.jpg', width: 1200, height: 1600, durationSec: 2, caption: '테스트' });
  cut.id = 'cut-a';
  cut.src = 'blob:https://x/a';
  const doc = buildTimelineDocument({
    cuts: [cut],
    settings: { handle: '@a', badge: 'b', disclosure: 'none', bgm: 'none', volume: 0.5, fps: 30 },
    assetForCut: () => asset,
    projectId: 'prj_bundle',
    createdAt: '2026-12-03T06:40:00.000Z',
  });
  await writeFile(join(dir, 'timeline.json'), JSON.stringify(doc));
  const fileName = `assets/${assetFileNameFor(asset)}`;
  await writeFile(join(dir, fileName), Buffer.from(bytes));
  return { dir, doc, assetId: asset.id, fileName };
}

describe('번들 로드·자산 검증', () => {
  it('폴더 번들을 읽고 자산 해시를 통과한다', async () => {
    const fixture = await writeBundleFixture();
    try {
      const bundle = await loadBundle(fixture.dir);
      expect(bundle.source).toBe('dir');
      expect(bundle.doc.canvas.frameCount).toBe(Math.round(fixture.doc.canvas.frameCount));
      const verification = verifyBundleAssets(bundle);
      expect(verification).toEqual({ missing: [], mismatched: [], ignored: [] });
      expect(() => assertBundleReady(verification)).not.toThrow();
    } finally {
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  it('파일이 바뀌면 asset_hash_mismatch로 막는다(재시도 금지)', async () => {
    const fixture = await writeBundleFixture();
    try {
      await writeFile(join(fixture.dir, fixture.fileName), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 1, 1, 1]));
      const bundle = await loadBundle(fixture.dir);
      const verification = verifyBundleAssets(bundle);
      expect(verification.mismatched).toEqual([fixture.assetId]);
      let error: unknown = null;
      try {
        assertBundleReady(verification);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(CreatorRenderError);
      expect((error as CreatorRenderError).code).toBe('asset_hash_mismatch');
      expect((error as CreatorRenderError).retryable).toBe(false);
    } finally {
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  it('자산이 없으면 asset_missing, 재시도 불가', async () => {
    const fixture = await writeBundleFixture();
    try {
      await rm(join(fixture.dir, fixture.fileName));
      const bundle = await loadBundle(fixture.dir);
      const verification = verifyBundleAssets(bundle);
      expect(verification.missing).toEqual([fixture.assetId]);
      expect(() => assertBundleReady(verification)).toThrow(/다시 내보내/);
    } finally {
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  it('타임라인 버전이 다르면 invalid_timeline', async () => {
    expect(() => readRenderTimeline({ version: 'nope' })).toThrow(/버전/);
    expect(SUPPORTED_TIMELINE_VERSION).toBe('shortform.timeline/1');
  });

  it('실패 분류는 코드에 따라 재시도 여부를 정한다', () => {
    expect(toRenderFailure(new CreatorRenderError('asset_missing', 'x'))).toMatchObject({ retryable: false });
    expect(toRenderFailure(new CreatorRenderError('ffmpeg_failed', 'x'))).toMatchObject({ retryable: true });
    expect(toRenderFailure(new Error('boom'))).toMatchObject({ code: 'browser_failed', retryable: true });
  });
});

function placeholderCuts(count: number, durationSec: number): CreatorCut[] {
  return Array.from({ length: count }, (_, index) => {
    const cut = makeCut({ kind: 'placeholder', durationSec, caption: `컷 ${index + 1}`, origin: 'sample' });
    cut.id = `cut-${index + 1}`;
    return cut;
  });
}

describe('편집기 렌더 번들 만들기', () => {
  it('컷·타임라인·README를 ZIP 하나로 묶고 지문을 만든다', async () => {
    const result = await buildRenderBundle({
      cuts: placeholderCuts(4, 3),
      settings: { handle: '@shye', badge: '주방', disclosure: 'none', bgm: 'calm', volume: 0.5 },
      readAsset: async () => null,
    });
    const names = result.files.map((file) => file.name);
    expect(names).toContain('timeline.json');
    expect(names).toContain('assets/index.json');
    expect(names).toContain('README.txt');
    expect(result.assets).toHaveLength(0);
    expect(result.zip.length).toBeGreaterThan(400);
    expect(result.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(result.fileName.endsWith('-render-bundle.zip')).toBe(true);
    const entries = readZipEntries(Buffer.from(result.zip));
    const timeline = JSON.parse(entries.find((entry) => entry.name === 'timeline.json')!.bytes.toString('utf8'));
    expect(timeline.canvas.frameCount).toBe(360);
    expect(timeline.clips).toHaveLength(4);
    expect(timeline.audio.bgm).toMatchObject({ kind: 'loop', id: 'calm' });
  });

  it('같은 편집이면 같은 지문·같은 ZIP이 나온다(시간·랜덤 없음)', async () => {
    const input = {
      cuts: placeholderCuts(2, 2),
      settings: { handle: '@shye', badge: '주방', disclosure: 'none' as const, bgm: 'none' as const, volume: 0.5 },
      readAsset: async () => null,
    };
    const first = await buildRenderBundle(input);
    const second = await buildRenderBundle(input);
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(Buffer.from(second.zip).equals(Buffer.from(first.zip))).toBe(true);
    expect(second.doc.id).toBe(first.doc.id);
  });

  it('사진 바이트를 sha256 이름으로 담고, 실패한 컷은 skipped로 보고한다', async () => {
    const cuts = placeholderCuts(2, 2);
    cuts[0]!.kind = 'image';
    cuts[0]!.src = 'blob:https://x/photo';
    cuts[0]!.name = 'photo.jpg';
    cuts[0]!.width = 1200;
    cuts[0]!.height = 1600;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 42]);
    const result = await buildRenderBundle({
      cuts,
      settings: { handle: '@shye', badge: '주방', disclosure: 'none', bgm: 'none', volume: 0.5 },
      readAsset: async (cut) => (cut.id === cuts[0]!.id ? { bytes, mime: 'image/jpeg' } : null),
    });
    expect(result.assets).toHaveLength(1);
    const assetFile = result.files.find((file) => file.name.startsWith('assets/sha256') || file.name.match(/^assets\/[0-9a-f]{64}\.jpg$/));
    expect(assetFile?.bytes).toEqual(bytes);
    expect(result.doc.clips[0]!.assetId).toBe(result.assets[0]!.id);
    expect(result.skipped).toEqual([]);

    const skipped = await buildRenderBundle({
      cuts,
      settings: { handle: '@shye', badge: '주방', disclosure: 'none', bgm: 'none', volume: 0.5 },
      readAsset: async () => null,
    });
    expect(skipped.skipped).toEqual([cuts[0]!.id]);
    expect(skipped.doc.clips[0]!.assetId).toBeNull();
  });

  it('BGM 파일을 오디오 자산으로 담는다', async () => {
    const result = await buildRenderBundle({
      cuts: placeholderCuts(1, 2),
      settings: { handle: '@a', badge: 'b', disclosure: 'none', bgm: 'file', volume: 0.4 },
      readAsset: async () => null,
      bgmFile: { name: 'bgm.wav', mime: 'audio/wav', bytes: new Uint8Array([82, 73, 70, 70]) },
    });
    expect(result.doc.audio.bgm.kind).toBe('file');
    expect(result.assets.map((asset) => asset.kind)).toEqual(['audio']);
    expect(timelineFingerprint(result.doc)).toBe(result.fingerprint);
  });
});
