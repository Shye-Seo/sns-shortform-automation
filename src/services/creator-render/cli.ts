#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { renderTimeline, type RenderMetrics, type RenderOptions } from './render';
import { toRenderFailure } from './errors';

/**
 * `npm run render:creator -- --bundle <zip|폴더> --out <mp4>`
 *
 * 편집기의 "정밀 렌더" 패널이 내려준 번들을 그대로 받아 MP4를 만든다. 진행률은
 * 프레임 수 기준으로 stderr에 쓰고(터미널에서 `\r`로 갱신), `--json`을 주면
 * 기계가 읽을 결과(해시·프레임 지문·단계별 시간)를 파일로 남긴다.
 */

interface Args {
  bundle?: string;
  out?: string;
  quality?: number;
  threads?: number | null;
  audio: boolean;
  chromePath?: string;
  ffmpegPath?: string;
  pageDir?: string;
  fontsDir?: string;
  json?: string;
  quiet: boolean;
  sandbox?: boolean;
  timeoutSec?: number;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { audio: true, quiet: false, help: false };
  const rest = [...argv];
  const value = (): string => {
    const next = rest.shift();
    if (next === undefined) throw new Error('값이 필요한 옵션입니다');
    return next;
  };
  while (rest.length > 0) {
    const token = rest.shift()!;
    switch (token) {
      case '-h':
      case '--help':
        args.help = true;
        break;
      case '--bundle':
        args.bundle = value();
        break;
      case '--out':
        args.out = value();
        break;
      case '--quality':
        args.quality = Number(value());
        break;
      case '--threads':
        args.threads = Number(value());
        break;
      case '--no-audio':
        args.audio = false;
        break;
      case '--chrome':
        args.chromePath = value();
        break;
      case '--ffmpeg':
        args.ffmpegPath = value();
        break;
      case '--page-dir':
        args.pageDir = value();
        break;
      case '--fonts-dir':
        args.fontsDir = value();
        break;
      case '--json':
        args.json = value();
        break;
      case '--quiet':
        args.quiet = true;
        break;
      case '--no-sandbox':
        args.sandbox = false;
        break;
      case '--timeout':
        args.timeoutSec = Number(value());
        break;
      default:
        throw new Error(`알 수 없는 옵션: ${token}`);
    }
  }
  return args;
}

const HELP = `shortform 결정적 프레임 렌더 (1단계: JPEG → ffmpeg)

  npm run render:creator -- --bundle <렌더 번들.zip|폴더> --out <결과.mp4>

옵션
  --quality <0.6~1>     캔버스 JPEG 품질(기본 0.92)
  --threads <n>         x264 스레드 수(1이면 느리지만 바이트 재현성 ↑)
  --no-audio            오디오 트랙 없이 렌더
  --chrome <경로>       Chromium 실행 파일(CHROME_PATH 대신)
  --ffmpeg <경로>       ffmpeg 실행 파일(FFMPEG_PATH 대신)
  --page-dir <경로>     렌더 페이지 번들(기본 web/render/out, npm run build:render)
  --fonts-dir <경로>    번들 폰트(기본 web/render/fonts)
  --json <경로>         렌더 결과 지표를 JSON으로 저장
  --timeout <초>        전체 제한 시간(기본 900)
  --quiet               진행률 표시를 끔

준비
  npm run build:render        # web/render/out/{render.html,render.js}
  CHROME_PATH=... FFMPEG_PATH=...  # 자동 탐색이 실패할 때만
`;

function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function printSummary(metrics: RenderMetrics, outPath: string): void {
  const sizeMb = (metrics.bytes / (1024 * 1024)).toFixed(2);
  console.log('');
  console.log('── 렌더 완료 ─────────────────────────────────────────');
  console.log(`파일      ${relative(process.cwd(), outPath) || outPath}`);
  console.log(`크기      ${sizeMb}MB · sha256 ${metrics.sha256}`);
  console.log(`영상      ${metrics.width}×${metrics.height} · ${metrics.fps}fps · ${metrics.frameCount}프레임 · ${metrics.durationSec.toFixed(2)}초(계획 ${metrics.expectedDurationSec.toFixed(2)}초)`);
  console.log(`오디오    ${metrics.audio === 'none' ? '없음' : metrics.audio}`);
  console.log(`지문      ${metrics.fingerprint}`);
  console.log(`프레임    first ${metrics.frameDigests.first.slice(0, 16)}… / middle ${metrics.frameDigests.middle.slice(0, 16)}… / last ${metrics.frameDigests.last.slice(0, 16)}…`);
  const stages = Object.entries(metrics.stageMs)
    .map(([name, ms]) => `${name} ${formatMs(ms)}`)
    .join(' · ');
  console.log(`시간      전체 ${formatMs(metrics.elapsedMs)} · 프레임당 ${metrics.msPerFrame}ms`);
  console.log(`단계      ${stages}`);
  console.log(`엔진      chrome ${metrics.engine.chrome} / ffmpeg ${metrics.engine.ffmpeg} / ${metrics.engine.font} / crf ${metrics.engine.crf} ${metrics.engine.preset}`);
  console.log('──────────────────────────────────────────────────────');
}

async function main(): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(HELP);
    return 2;
  }
  if (args.help || !args.bundle || !args.out) {
    console.log(HELP);
    return args.help ? 0 : 2;
  }

  const outPath = resolve(args.out);
  const options: RenderOptions = {
    bundlePath: resolve(args.bundle),
    outPath,
    audio: args.audio,
    log: args.quiet ? undefined : (line) => console.error(line),
  };
  if (args.quality !== undefined) options.quality = args.quality;
  if (args.threads !== undefined) options.threads = args.threads;
  if (args.chromePath) options.chromePath = args.chromePath;
  if (args.ffmpegPath) options.ffmpegPath = args.ffmpegPath;
  if (args.pageDir) options.pageDir = args.pageDir;
  if (args.fontsDir) options.fontsDir = args.fontsDir;
  if (args.sandbox !== undefined) options.sandbox = args.sandbox;
  if (args.timeoutSec) options.timeoutMs = args.timeoutSec * 1000;

  let lastPrint = 0;
  if (!args.quiet) {
    options.onProgress = (progress) => {
      const now = Date.now();
      if (now - lastPrint < 200 && progress.ratio < 1) return;
      lastPrint = now;
      const percent = Math.round(progress.ratio * 100);
      process.stderr.write(`\r프레임 ${progress.frame}/${progress.frameCount} (${percent}%) · ${formatMs(progress.elapsedMs)} · ${Math.round(progress.frameBytes / 1024)}KB/장   `);
      if (progress.ratio >= 1) process.stderr.write('\n');
    };
  }

  try {
    const metrics = await renderTimeline(options);
    if (!args.quiet) printSummary(metrics, outPath);
    if (args.json) {
      await writeFile(resolve(args.json), `${JSON.stringify({ generatedAt: new Date().toISOString(), bundle: resolve(args.bundle), ...metrics }, null, 2)}\n`);
    }
    return 0;
  } catch (error) {
    const failure = toRenderFailure(error);
    console.error(`\n✗ 렌더 실패 [${failure.code}]${failure.retryable ? ' (재시도 가능)' : ' (재시도 금지)'}`);
    console.error(`  ${failure.message}`);
    if (failure.detail) console.error(`  ${failure.detail.split('\n').slice(-4).join('\n  ')}`);
    return 1;
  }
}

void main().then((code) => {
  process.exitCode = code;
});
