import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { coerceNotes, synthesizeWav } from './audio';
import { openRenderPage, resolveChromeBin, waitForRenderReady } from './browser';
import { assetFileNameFor, assetRoutes, assertBundleReady, loadBundle, verifyBundleAssets } from './bundle';
import { CreatorRenderError } from './errors';
import { buildEncodeArgs, FrameEncoder, probeMedia, readFfmpegVersion, resolveFfmpegBin } from './ffmpeg';
import { startRenderServer } from './server';
import type { RenderTimeline } from './timeline';

/**
 * 1단계 결정적 프레임 렌더 — 타임라인 하나를 MP4 하나로.
 *
 * 편집기(브라우저)의 실시간 녹화와 나란히 두는 **선택형 경로**다. 여기서는
 * ① 프레임 번호로 그릴 시각을 정하고 ② 프레임을 JPEG로 꺼내 ③ ffmpeg에 순서대로
 * 밀어 넣는다. 벽시계도 MediaRecorder도 쓰지 않으므로 같은 번들이면 같은 프레임이
 * 나오고, 인코더 설정이 같으면 파일 해시까지 같아질 수 있다(실측은 보고서 참고).
 *
 * 프라이버시: 이 경로는 사진 원본이 렌더 머신으로 간다는 뜻이다. 그래서 제품
 * 기본값이 아니라 사용자가 명시적으로 고르는 옵션이고, 번들은 사용자가 직접
 * 내보낸 폴더/ZIP이다(자동 업로드 없음).
 */

export interface RenderOptions {
  /** 편집기가 내려준 ZIP 또는 풀어 놓은 폴더. */
  bundlePath: string;
  /** 결과 MP4 경로. */
  outPath: string;
  /** `npm run build:render` 산출물(render.html·render.js). 기본 `web/render/out`. */
  pageDir?: string;
  /** 번들 폰트 폴더. 기본 `web/render/fonts`. */
  fontsDir?: string;
  chromePath?: string;
  ffmpegPath?: string;
  /** 캔버스 JPEG 품질(0.6~1). 최종 화질은 x264가 정한다. */
  quality?: number;
  /** x264 스레드. 1로 고정하면 재현성이 올라가고 느려진다. */
  threads?: number | null;
  /** false면 오디오 트랙을 넣지 않는다(BGM 검증용). */
  audio?: boolean;
  sandbox?: boolean;
  timeoutMs?: number;
  onProgress?: (progress: RenderProgress) => void;
  log?: (line: string) => void;
}

export interface RenderProgress {
  frame: number;
  frameCount: number;
  ratio: number;
  elapsedMs: number;
  /** 이번 프레임 JPEG 크기(바이트). */
  frameBytes: number;
}

export interface RenderMetrics {
  ok: true;
  outPath: string;
  bytes: number;
  sha256: string;
  width: number;
  height: number;
  fps: number;
  frameCount: number;
  /** 컨테이너에서 읽은 실제 길이. */
  durationSec: number;
  expectedDurationSec: number;
  audio: 'none' | 'loop' | 'file';
  /** 같은 입력이면 같은 값이어야 하는 프레임 지문(처음·중간·마지막). */
  frameDigests: { first: string; middle: string; last: string };
  fingerprint: string;
  elapsedMs: number;
  msPerFrame: number;
  stageMs: Record<string, number>;
  engine: {
    chrome: string;
    ffmpeg: string;
    font: string;
    quality: number;
    crf: number;
    preset: string;
    threads: number | null;
  };
}

interface PageInfo {
  ok: boolean;
  frameCount: number;
  fps: number;
  width: number;
  height: number;
  clipCount: number;
  font: { family: string; label?: string; ok: boolean; probe: { bundled: number; fallback: number } };
  fingerprint: string;
  plan: string;
}

type FontManifestFace = { file: string; weight: string; sha256: string };
type FontManifestFont = { id: string; family: string; label: string; faces: FontManifestFace[] };
type FontManifest = { fonts: FontManifestFont[]; defaultId?: string; fallbackFamily?: string };

interface CaptureResult {
  frame: number;
  timeSec: number;
  clipId: string;
  progress: number;
  transition: number;
  mediaTimeSec: number | null;
  base64: string;
  bytes: number;
}

function digest(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

async function fileSha256(path: string): Promise<string> {
  const bytes = await readFile(path);
  return digest(bytes);
}

async function exists(path: string): Promise<boolean> {
  return Boolean(await stat(path).catch(() => null));
}

/**
 * 번들 폰트 전수 검사 — 매니페스트에 적힌 모든 얼굴의 sha256을 디스크 파일과 맞춘다.
 *
 * 한 폰트만 검사하면 "이번에 고른 폰트는 맞는데 다른 폰트가 바뀐" 경우를 놓친다.
 * 파일 몇 개·수 MB라 렌더 준비 단계에서 전부 해시하는 편이 싸다.
 */
async function verifyBundledFonts(fontsDir: string): Promise<FontManifest> {
  const manifestRaw = await readFile(join(fontsDir, 'font-manifest.json'), 'utf8').catch(() => null);
  if (!manifestRaw) {
    throw new CreatorRenderError('font_unavailable', '폰트 매니페스트(font-manifest.json)가 없습니다');
  }
  const manifest = JSON.parse(manifestRaw) as FontManifest;
  if (!Array.isArray(manifest.fonts) || manifest.fonts.length === 0) {
    throw new CreatorRenderError('font_unavailable', '폰트 매니페스트에 폰트가 하나도 없습니다');
  }
  for (const font of manifest.fonts) {
    for (const face of font.faces) {
      const actual = await fileSha256(join(fontsDir, face.file)).catch(() => null);
      if (!actual || actual !== face.sha256) {
        throw new CreatorRenderError(
          'font_unavailable',
          `번들 폰트 파일이 매니페스트와 다릅니다(${font.family} · ${face.file}). 글자 폭이 PC마다 달라지므로 렌더를 멈춥니다.`,
          { detail: `manifest ${face.sha256.slice(0, 12)}… / file ${(actual ?? 'none').slice(0, 12)}…` },
        );
      }
    }
  }
  return manifest;
}

/** 타임라인의 theme.font가 번들 폰트 한 얼굴과 정확히 같은지 확인한다. */
function documentFont(
  manifest: FontManifest,
  font: { family: string; file: string; sha256: string },
): { font: FontManifestFont; face: FontManifestFace } {
  const entry = manifest.fonts.find((item) => item.family === font.family);
  if (!entry) {
    throw new CreatorRenderError(
      'font_unavailable',
      `타임라인이 번들에 없는 폰트(${font.family})를 요구합니다. 이 렌더러가 가진 폰트: ${manifest.fonts.map((item) => item.family).join(', ')}`,
    );
  }
  const face = entry.faces.find((item) => item.file === font.file && item.sha256 === font.sha256);
  if (!face) {
    throw new CreatorRenderError(
      'font_unavailable',
      `타임라인의 폰트 파일(${font.file})이 번들(${entry.family})과 다릅니다. 글자 폭이 PC마다 달라지므로 렌더를 멈춥니다.`,
      { detail: `bundle ${entry.faces.map((item) => item.file).join(', ')}` },
    );
  }
  return { font: entry, face };
}

export async function renderTimeline(options: RenderOptions): Promise<RenderMetrics> {
  const startedAt = Date.now();
  const stageMs: Record<string, number> = {};
  const mark = (name: string, from: number): void => {
    stageMs[name] = Date.now() - from;
  };
  const log = options.log ?? ((): void => undefined);
  const quality = Math.max(0.6, Math.min(1, options.quality ?? 0.92));
  const pageDir = resolve(options.pageDir ?? join(process.cwd(), 'web/render/out'));
  const fontsDir = resolve(options.fontsDir ?? join(process.cwd(), 'web/render/fonts'));
  const timeoutMs = options.timeoutMs ?? 15 * 60_000;
  const outPath = resolve(options.outPath);

  /* 1. 번들·자산 검증 (영구 실패가 먼저 걸러진다) */
  let cursor = Date.now();
  const bundle = await loadBundle(options.bundlePath);
  const doc: RenderTimeline = bundle.doc;
  const verification = verifyBundleAssets(bundle);
  assertBundleReady(verification);
  if (verification.ignored.length > 0) log(`· 렌더에 쓰지 않는 자산 ${verification.ignored.length}개(포스터)는 건너뜁니다`);
  mark('verify', cursor);

  /* 2. 렌더 페이지·폰트 준비 확인 */
  cursor = Date.now();
  for (const file of ['render.html', 'render.js']) {
    if (!(await exists(join(pageDir, file)))) {
      throw new CreatorRenderError(
        'render_page_missing',
        `렌더 페이지가 없습니다(${join(pageDir, file)}). 먼저 \`npm run build:render\`를 실행해 주세요.`,
      );
    }
  }
  const manifest = await verifyBundledFonts(fontsDir);
  const docFont = documentFont(manifest, doc.theme.font);
  mark('prepare', cursor);
  log(`· 폰트: ${docFont.font.label} (${docFont.font.family}) ${docFont.face.file}`);

  const workDir = await mkdtemp(join(tmpdir(), 'shortform-frames-'));
  let server: Awaited<ReturnType<typeof startRenderServer>> | null = null;
  let page: Awaited<ReturnType<typeof openRenderPage>> | null = null;
  let encoder: FrameEncoder | null = null;

  try {
    /* 3. 로컬 렌더 서버 — 페이지·타임라인·자산을 같은 출처로 */
    cursor = Date.now();
    server = await startRenderServer({
      pageDir,
      fontsDir,
      timelineJson: bundle.timelineJson,
      assets: assetRoutes(bundle),
    });
    mark('server', cursor);

    /* 4. headless Chromium → 렌더 페이지 */
    cursor = Date.now();
    const chromeBin = options.chromePath ?? resolveChromeBin();
    log(`· chrome: ${chromeBin}`);
    page = await openRenderPage({
      bin: chromeBin,
      url: `${server.origin}/render.html?timeline=/timeline.json`,
      timeoutMs: Math.min(60_000, timeoutMs),
      sandbox: options.sandbox,
    });
    await waitForRenderReady(page, Math.min(timeoutMs, 120_000));
    const info = await page.evaluate<PageInfo>('window.__CREATOR_RENDER__.info()');
    if (!info?.ok) throw new CreatorRenderError('frame_capture_failed', '렌더 페이지가 준비 상태를 보고하지 않았습니다');
    if (!info.font.ok) {
      throw new CreatorRenderError(
        'font_unavailable',
        '렌더 페이지가 번들 폰트를 쓰지 못했습니다(글자 폭이 달라짐).',
        { detail: JSON.stringify(info.font.probe) },
      );
    }
    if (info.frameCount !== doc.canvas.frameCount || info.width !== doc.canvas.width || info.height !== doc.canvas.height) {
      throw new CreatorRenderError(
        'invalid_timeline',
        `렌더 페이지가 문서와 다른 계획을 세웠습니다(${info.frameCount}f ${info.width}×${info.height} vs ${doc.canvas.frameCount}f ${doc.canvas.width}×${doc.canvas.height})`,
      );
    }
    mark('browser', cursor);
    log(`· 계획: ${doc.clips.length}컷 · ${info.frameCount}프레임 · ${info.fps}fps · 폰트 ${info.font.label ?? info.font.family} ok`);

    /* 5. 오디오 — 내장 루프는 페이지 음표 → Node PCM, 파일은 자산 그대로 */
    cursor = Date.now();
    let audioPath: string | null = null;
    let audioKind: RenderMetrics['audio'] = 'none';
    if (options.audio !== false && doc.audio.bgm.kind !== 'none') {
      audioKind = doc.audio.bgm.kind;
      if (doc.audio.bgm.kind === 'loop') {
        const rawNotes = await page.evaluate<unknown>('window.__CREATOR_RENDER__.notes()');
        const notes = coerceNotes(rawNotes);
        if (notes.length === 0) throw new CreatorRenderError('invalid_timeline', 'BGM 음표를 계산하지 못했습니다');
        const wav = synthesizeWav(notes, {
          durationSec: doc.canvas.durationSec + 0.05,
          volume: doc.audio.bgm.volume,
          sampleRate: 48_000,
        });
        audioPath = join(workDir, 'bgm.wav');
        await writeFile(audioPath, wav);
        log(`· BGM: loop ${doc.audio.bgm.id} (음표 ${notes.length}개, WAV ${(wav.length / 1024).toFixed(0)}KB)`);
      } else {
        const asset = doc.assets.find((item) => item.id === doc.audio.bgm.assetId);
        if (!asset?.mime) throw new CreatorRenderError('asset_missing', 'BGM 자산을 찾지 못했습니다');
        const extension = asset.mime.split('/')[1] ?? 'bin';
        const bytes = bundle.files.get(`assets/${assetFileNameFor({ id: asset.id, mime: asset.mime })}`);
        if (!bytes) throw new CreatorRenderError('asset_missing', 'BGM 파일이 번들에 없습니다');
        audioPath = join(workDir, `bgm.${extension}`);
        await writeFile(audioPath, bytes);
        log(`· BGM: file ${asset.name ?? asset.id.slice(0, 19)} (${(bytes.length / 1024).toFixed(0)}KB)`);
      }
    }
    mark('audio', cursor);

    /* 6. ffmpeg + 프레임 루프 */
    cursor = Date.now();
    const ffmpegBin = options.ffmpegPath ?? resolveFfmpegBin();
    const ffmpeg = await readFfmpegVersion(ffmpegBin);
    if (!ffmpeg.hasLibx264) {
      throw new CreatorRenderError('ffmpeg_failed', 'ffmpeg에 libx264가 없어 H.264로 인코딩할 수 없습니다', { retryable: false });
    }
    log(`· ffmpeg: ${ffmpeg.version} (${ffmpeg.bin})`);

    encoder = new FrameEncoder(
      ffmpegBin,
      buildEncodeArgs({
        fps: doc.canvas.fps,
        width: doc.canvas.width,
        height: doc.canvas.height,
        crf: doc.render.crf,
        preset: doc.render.preset,
        videoBitrateKbps: doc.render.videoBitrateKbps,
        audioPath,
        loopAudio: doc.audio.bgm.kind === 'file',
        audioBitrateKbps: doc.render.audioBitrateKbps,
        durationSec: doc.canvas.frameCount / doc.canvas.fps,
        faststart: doc.render.faststart,
        outputPath: outPath,
        threads: options.threads === undefined ? 1 : options.threads,
      }),
    );

    const frameCount = info.frameCount;
    const mid = Math.floor(frameCount / 2);
    const frameDigests = { first: '', middle: '', last: '' };
    let captureMs = 0;
    let writeMs = 0;
    const captureStart = Date.now();
    for (let frame = 0; frame < frameCount; frame += 1) {
      const frameStart = Date.now();
      const captured = await page.evaluate<CaptureResult>(
        `window.__CREATOR_RENDER__.captureFrame(${frame}, ${quality})`,
        60_000,
      );
      if (!captured || typeof captured.base64 !== 'string') {
        throw new CreatorRenderError('frame_capture_failed', `${frame}번 프레임을 받지 못했습니다`);
      }
      const afterEvaluate = Date.now();
      captureMs += afterEvaluate - frameStart;
      const buffer = Buffer.from(captured.base64, 'base64');
      if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
        throw new CreatorRenderError('frame_capture_failed', `${frame}번 프레임이 JPEG가 아닙니다`, {
          detail: `magic ${buffer.subarray(0, 4).toString('hex')}`,
        });
      }
      if (frame === 0) frameDigests.first = digest(buffer);
      else if (frame === mid) frameDigests.middle = digest(buffer);
      if (frame === frameCount - 1) frameDigests.last = digest(buffer);
      await encoder.write(buffer);
      writeMs += Date.now() - afterEvaluate;
      options.onProgress?.({
        frame: frame + 1,
        frameCount,
        ratio: (frame + 1) / frameCount,
        elapsedMs: Date.now() - startedAt,
        frameBytes: buffer.length,
      });
    }
    const encoded = await encoder.finish();
    encoder = null;
    mark('capture', captureStart);
    const perFrame = (total: number): number => Math.round((total / Math.max(1, frameCount)) * 10) / 10;
    stageMs.captureAvgMs = perFrame(captureMs);
    stageMs.writeAvgMs = perFrame(writeMs);
    log(`· 프레임 ${encoded.frames}장 — 캡처 ${perFrame(captureMs)}ms/장 · ffmpeg 전달 ${perFrame(writeMs)}ms/장`);
    mark('encode', cursor);

    /* 7. 결과 검증 — 파일·길이·해상도·코덱 */
    cursor = Date.now();
    if (!(await exists(outPath))) throw new CreatorRenderError('output_invalid', `결과 파일이 만들어지지 않았습니다: ${outPath}`);
    const outputBytes = (await stat(outPath)).size;
    if (outputBytes < 1024) throw new CreatorRenderError('output_invalid', `결과 파일이 너무 작습니다(${outputBytes} bytes)`);
    const probe = await probeMedia(ffmpegBin, outPath);
    const expectedDurationSec = doc.canvas.frameCount / doc.canvas.fps;
    if (probe.durationSec === null) {
      throw new CreatorRenderError('output_invalid', '결과 파일의 길이를 읽지 못했습니다');
    }
    const tolerance = 1.5 / doc.canvas.fps;
    if (Math.abs(probe.durationSec - expectedDurationSec) > tolerance) {
      throw new CreatorRenderError(
        'output_invalid',
        `결과 길이가 계획과 다릅니다(${probe.durationSec.toFixed(3)}초 vs ${expectedDurationSec.toFixed(3)}초)`,
      );
    }
    if (probe.width !== doc.canvas.width || probe.height !== doc.canvas.height) {
      throw new CreatorRenderError(
        'output_invalid',
        `결과 해상도가 다릅니다(${probe.width}×${probe.height} vs ${doc.canvas.width}×${doc.canvas.height})`,
      );
    }
    const sha256 = await fileSha256(outPath);
    mark('probe', cursor);

    const elapsedMs = Date.now() - startedAt;
    return {
      ok: true,
      outPath,
      bytes: outputBytes,
      sha256,
      width: probe.width ?? doc.canvas.width,
      height: probe.height ?? doc.canvas.height,
      fps: doc.canvas.fps,
      frameCount,
      durationSec: probe.durationSec,
      expectedDurationSec,
      audio: audioKind,
      frameDigests,
      fingerprint: info.fingerprint,
      elapsedMs,
      msPerFrame: Math.round((elapsedMs / Math.max(1, frameCount)) * 10) / 10,
      stageMs,
      engine: {
        chrome: page.browserVersion,
        ffmpeg: ffmpeg.version,
        font: `${docFont.font.family} ${docFont.face.file} ${docFont.face.sha256.slice(0, 12)}…`,
        quality,
        crf: doc.render.crf,
        preset: doc.render.preset,
        threads: options.threads === undefined ? 1 : options.threads,
      },
    };
  } finally {
    encoder?.kill();
    await page?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 테스트·도구용: 문서 하나를 그대로 지문 계산 없이 확인한다. */
export function summarizeTimeline(doc: RenderTimeline): string {
  const cuts = doc.clips.map((clip) => `${clip.durationSec.toFixed(2)}s`).join(' + ');
  return `${doc.clips.length}컷 · ${doc.canvas.durationSec.toFixed(2)}초 · ${doc.canvas.frameCount}프레임 (${cuts})`;
}
