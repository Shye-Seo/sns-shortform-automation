import { spawn } from 'node:child_process';
import { CreatorRenderError } from './errors';

/**
 * ffmpeg 파이프 — 프레임(JPEG)을 stdin으로 밀어 넣고 MP4 하나를 받는다.
 *
 * 왜 PNG 시퀀스가 아니라 파이프인가: 프레임 한 장이 1.4MB면 360장이 500MB다.
 * 렌더 워커가 디스크를 채우면 동시 렌더 수를 코어가 아니라 디스크가 정하게 된다.
 * JPEG(품질 0.92)는 같은 장면에서 326KB였고, ffmpeg가 디코드해 x264로 다시
 * 인코딩하므로 화질 손실은 최종 인코딩이 대부분을 덮는다(PoC §6-1).
 */

/** PATH에서 찾는 기본 이름. 컨테이너에서는 `FFMPEG_PATH`로 절대 경로를 준다. */
export const DEFAULT_FFMPEG_BIN = 'ffmpeg';

export function resolveFfmpegBin(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.FFMPEG_PATH?.trim();
  return configured && configured.length > 0 ? configured : DEFAULT_FFMPEG_BIN;
}

export interface FfmpegVersion {
  bin: string;
  version: string;
  /** libx264 포함 여부. 없으면 H.264로 인코딩할 수 없다. */
  hasLibx264: boolean;
}

export async function readFfmpegVersion(bin: string): Promise<FfmpegVersion> {
  const output = await runCapture(bin, ['-hide_banner', '-version'], 15_000).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // ENOENT만 "없다"다. EAGAIN/EMFILE(프로세스·파일 한도)은 이 머신이 지금
    // 바쁘다는 뜻이므로 재시도 가능한 실패로 둔다.
    if (code === 'ENOENT' || code === undefined) {
      throw new CreatorRenderError('ffmpeg_missing', `ffmpeg를 실행할 수 없습니다(${bin}). FFMPEG_PATH를 확인해 주세요.`, {
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    throw new CreatorRenderError('ffmpeg_failed', `ffmpeg를 시작하지 못했습니다(${code})`, {
      detail: error instanceof Error ? error.message : String(error),
      retryable: true,
    });
  });
  const version = /ffmpeg version (\S+)/.exec(output) ?? /(\S+)/.exec(output.trim());
  const encoders = await runCapture(bin, ['-hide_banner', '-encoders'], 20_000).catch(() => '');
  return { bin, version: version?.[1] ?? 'unknown', hasLibx264: /libx264\b/.test(encoders) };
}

export interface EncodeArgsInput {
  fps: number;
  width: number;
  height: number;
  crf: number;
  preset: string;
  videoBitrateKbps: number;
  audioPath?: string | null;
  /** true면 짧은 오디오 파일을 반복해 영상 길이를 채운다(사용자가 올린 BGM). */
  loopAudio?: boolean;
  audioBitrateKbps: number;
  faststart: boolean;
  /** 결과 길이 상한(초). 프레임 수/성능과 무관하게 컨테이너 길이를 고정한다. */
  durationSec: number;
  outputPath: string;
  /** null이면 ffmpeg 기본(코어 수). 1로 고정하면 바이트 재현성이 올라가고 느려진다. */
  threads?: number | null;
}

/**
 * 인코딩 인자. 값은 타임라인 문서의 render 절에서 오고, 여기서 순서만 정한다.
 * bitexact 계열은 MP4 mvhd의 생성 시각 같은 메타데이터를 0으로 만들어
 * "같은 입력 → 같은 파일"을 파일 해시로 확인할 수 있게 한다.
 */
export function buildEncodeArgs(input: EncodeArgsInput): string[] {
  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin'];
  args.push('-f', 'image2pipe', '-vcodec', 'mjpeg', '-framerate', String(input.fps), '-i', 'pipe:0');
  if (input.audioPath) {
    if (input.loopAudio === true) args.push('-stream_loop', '-1');
    args.push('-i', input.audioPath);
  }
  args.push('-map', '0:v:0');
  if (input.audioPath) args.push('-map', '1:a:0');
  args.push(
    '-c:v',
    'libx264',
    '-preset',
    input.preset,
    '-crf',
    String(input.crf),
    '-profile:v',
    'high',
    '-level',
    '4.0',
    '-pix_fmt',
    'yuv420p',
    // 캔버스 JPEG는 full range다. ffmpeg가 그대로 담으면 yuvj420p(pc)로 나가
    // 일부 플레이어에서 물빠져 보인다. 여기서 TV range로 한 번만 변환하고
    // bt709 태그를 붙여 업로드 플랫폼이 색을 잘못 해석하지 않게 한다.
    '-vf',
    'scale=in_range=full:out_range=tv',
    '-color_range',
    'tv',
    '-colorspace',
    'bt709',
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-r',
    String(input.fps),
    '-maxrate',
    `${Math.max(500, Math.round(input.videoBitrateKbps))}k`,
    '-bufsize',
    `${Math.max(1000, Math.round(input.videoBitrateKbps * 2))}k`,
  );
  if (input.threads && input.threads > 0) args.push('-threads', String(input.threads));
  if (input.audioPath) {
    args.push('-c:a', 'aac', '-b:a', `${Math.max(64, Math.round(input.audioBitrateKbps))}k`, '-ar', '48000', '-shortest');
  } else {
    args.push('-an');
  }
  args.push('-map_metadata', '-1', '-fflags', '+bitexact', '-flags:v', '+bitexact');
  if (input.audioPath) args.push('-flags:a', '+bitexact');
  if (input.faststart) args.push('-movflags', '+faststart');
  // 오디오가 한 프레임쯤 길어도 컨테이너 길이가 계획과 달라지지 않게 자른다.
  args.push('-t', input.durationSec.toFixed(3));
  args.push(input.outputPath);
  return args;
}

export interface EncoderResult {
  code: number;
  stderr: string;
  frames: number;
}

/** stdin에 JPEG를 순서대로 쓰고, 끝나면 종료 코드를 확인한다. */
export class FrameEncoder {
  private readonly child;
  private readonly stderrChunks: string[] = [];
  private stderrBytes = 0;
  private writeError: Error | null = null;
  private frames = 0;
  private readonly exited: Promise<number>;

  constructor(bin: string, args: string[]) {
    this.child = spawn(bin, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    this.child.stderr?.setEncoding('utf8');
    this.child.stderr?.on('data', (chunk: string) => {
      this.stderrChunks.push(chunk);
      this.stderrBytes += chunk.length;
      // 로그 폭주로 메모리를 먹지 않게 마지막 16KB만 남긴다.
      while (this.stderrBytes > 16_384 && this.stderrChunks.length > 1) {
        const removed = this.stderrChunks.shift();
        this.stderrBytes -= removed?.length ?? 0;
      }
    });
    this.child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      this.writeError = error;
    });
    this.exited = new Promise<number>((resolve, reject) => {
      this.child.on('error', (error) => {
        reject(
          new CreatorRenderError('ffmpeg_missing', `ffmpeg를 실행하지 못했습니다(${bin})`, {
            detail: error.message,
          }),
        );
      });
      this.child.on('close', (code) => resolve(code ?? -1));
    });
    // 종료 대기 프로미스가 거부되어도 프로세스가 살아 있는 한 프로세스 핸들에 붙잡히지 않게 한다.
    void this.exited.catch(() => undefined);
  }

  async write(frame: Buffer): Promise<void> {
    if (this.writeError) throw this.fail('ffmpeg가 프레임을 받지 못했습니다');
    if (!this.child.stdin || this.child.stdin.destroyed) throw this.fail('ffmpeg 입력이 닫혔습니다');
    this.frames += 1;
    const ok = this.child.stdin.write(frame);
    if (ok) return;
    await new Promise<void>((resolve, reject) => {
      const onDrain = (): void => {
        cleanup();
        resolve();
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      const cleanup = (): void => {
        this.child.stdin?.off('drain', onDrain);
        this.child.stdin?.off('error', onError);
      };
      this.child.stdin?.once('drain', onDrain);
      this.child.stdin?.once('error', onError);
    });
  }

  private fail(message: string): CreatorRenderError {
    this.child.kill('SIGKILL');
    return new CreatorRenderError('ffmpeg_failed', message, { detail: this.stderrTail() });
  }

  stderrTail(): string {
    return this.stderrChunks.join('').trim().split('\n').slice(-6).join('\n');
  }

  async finish(): Promise<EncoderResult> {
    if (this.child.stdin && !this.child.stdin.destroyed) this.child.stdin.end();
    const code = await this.exited;
    if (code !== 0) {
      throw new CreatorRenderError('ffmpeg_failed', `ffmpeg가 비정상 종료했습니다(code ${code})`, {
        detail: this.stderrTail(),
        retryable: true,
      });
    }
    return { code, stderr: this.stderrTail(), frames: this.frames };
  }

  kill(): void {
    if (!this.child.killed) this.child.kill('SIGKILL');
  }
}

export interface MediaProbe {
  durationSec: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  raw: string;
}

/** `ffmpeg -i`의 stderr를 읽어 길이·해상도·코덱을 뽑는다(ffprobe 없이). */
export async function probeMedia(bin: string, file: string): Promise<MediaProbe> {
  const output = await runCapture(bin, ['-hide_banner', '-i', file], 30_000, true).catch((error: unknown) => {
    throw new CreatorRenderError('output_invalid', `결과 파일을 읽지 못했습니다: ${file}`, {
      detail: error instanceof Error ? error.message : String(error),
    });
  });
  const duration = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(output);
  const video = /Stream #\d+:\d+.*?Video:\s*([a-z0-9]+).*?(\d{2,5})x(\d{2,5})/i.exec(output);
  const audio = /Stream #\d+:\d+.*?Audio:\s*([a-z0-9]+)/i.exec(output);
  const durationSec = duration
    ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3])
    : null;
  return {
    durationSec,
    width: video ? Number(video[2]) : null,
    height: video ? Number(video[3]) : null,
    videoCodec: video ? video[1] ?? null : null,
    audioCodec: audio ? audio[1] ?? null : null,
    raw: output,
  };
}

/** 짧은 명령 실행 → stdout+stderr 문자열. 실패하면 오류에 출력을 담는다. */
export async function runCapture(bin: string, args: string[], timeoutMs = 30_000, allowFailure = false): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: string[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`${bin} 시간 초과(${Math.round(timeoutMs / 1000)}초)`));
    }, timeoutMs);
    const collect = (chunk: Buffer): void => {
      chunks.push(chunk.toString('utf8'));
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const output = chunks.join('');
      if (code === 0 || allowFailure) resolve(output);
      else reject(new Error(`${bin} ${args.join(' ')} → code ${code}\n${output.slice(-800)}`));
    });
  });
}
