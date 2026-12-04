import { CreatorRenderError } from './errors';

/**
 * Node 쪽이 timeline.json에서 **읽어야 하는 부분만** 검사한다.
 *
 * 왜 전체 스키마를 여기 다시 쓰지 않는가: 스키마의 주인은 `web/model/creator/
 * timeline.schema.ts` 하나다(렌더 페이지가 그것으로 검증한다). 여기서 중복 구현하면
 * 두 스키마가 조금씩 갈라져 "Node는 통과, 페이지는 거부" 같은 상태가 생긴다.
 * 그래서 Node는 ① 버전 ② 자산 목록 ③ 프레임 수 ④ 인코더 설정만 확인하고,
 * 나머지 의미 검증은 페이지의 검증 결과를 그대로 실패로 받는다.
 */

export interface RenderTimelineAsset {
  id: string;
  kind: 'image' | 'video' | 'audio';
  role: string;
  mime: string;
  width: number | null;
  height: number | null;
  bytes: number;
  durationSec: number | null;
  name?: string;
}

export interface RenderTimelineClip {
  id: string;
  kind: 'image' | 'video' | 'placeholder';
  startSec: number;
  endSec: number;
  durationSec: number;
  assetId: string | null;
  caption: string;
}

/** 자막 글꼴 — 가족·파일·해시 세 값이 번들 매니페스트의 한 얼굴과 같아야 한다. */
export interface RenderFontRef {
  family: string;
  file: string;
  sha256: string;
}

export interface RenderAudioSettings {
  bgm: { kind: 'none' | 'loop' | 'file'; id: 'upbeat' | 'calm' | 'lofi' | null; assetId: string | null; volume: number };
}

export interface RenderTimeline {
  version: string;
  id: string;
  canvas: {
    width: number;
    height: number;
    fps: number;
    transitionSec: number;
    durationSec: number;
    frameCount: number;
    background: string;
  };
  theme: { font: RenderFontRef };
  audio: RenderAudioSettings;
  assets: RenderTimelineAsset[];
  clips: RenderTimelineClip[];
  render: {
    container: 'mp4';
    videoCodec: 'h264';
    videoBitrateKbps: number;
    audioCodec: 'aac';
    audioBitrateKbps: number;
    crf: number;
    preset: string;
    pixelFormat: 'yuv420p';
    faststart: boolean;
  };
}

export const SUPPORTED_TIMELINE_VERSION = 'shortform.timeline/1';

const PRESETS = new Set(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow']);

function invalid(message: string): never {
  throw new CreatorRenderError('invalid_timeline', `timeline.json이 올바르지 않습니다 — ${message}`);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(`${label}이 객체가 아닙니다`);
  return value as Record<string, unknown>;
}

function asNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(`${label}이 숫자가 아닙니다`);
  return value;
}

function asString(value: unknown, label: string): string {
  if (typeof value !== 'string') invalid(`${label}이 문자열이 아닙니다`);
  return value;
}

/** JSON(객체) → 렌더에 필요한 최소 타임라인. 모양이 다르면 영구 실패로 던진다. */
export function readRenderTimeline(input: unknown): RenderTimeline {
  const doc = asRecord(input, '문서');
  const version = asString(doc.version, 'version');
  if (version !== SUPPORTED_TIMELINE_VERSION) {
    throw new CreatorRenderError(
      'invalid_timeline',
      `지원하지 않는 타임라인 버전입니다(받은 값: ${version}, 기대: ${SUPPORTED_TIMELINE_VERSION})`,
    );
  }
  const theme = asRecord(doc.theme, 'theme');
  const rawFont = asRecord(theme.font, 'theme.font');
  const font: RenderFontRef = {
    family: asString(rawFont.family, 'theme.font.family'),
    file: asString(rawFont.file, 'theme.font.file'),
    sha256: asString(rawFont.sha256, 'theme.font.sha256'),
  };
  if (!/^[0-9a-f]{64}$/.test(font.sha256)) invalid('theme.font.sha256은 64자 hex여야 합니다');
  const canvas = asRecord(doc.canvas, 'canvas');
  const render = asRecord(doc.render, 'render');
  const audio = asRecord(doc.audio, 'audio');
  const bgm = asRecord(audio.bgm, 'audio.bgm');
  const bgmKind = asString(bgm.kind, 'audio.bgm.kind');
  if (bgmKind !== 'none' && bgmKind !== 'loop' && bgmKind !== 'file') invalid('audio.bgm.kind');
  const bgmId = bgm.id === null || bgm.id === undefined ? null : asString(bgm.id, 'audio.bgm.id');

  const rawAssets = doc.assets;
  if (!Array.isArray(rawAssets)) invalid('assets[]가 배열이 아닙니다');
  const assets: RenderTimelineAsset[] = rawAssets.map((item, index) => {
    const asset = asRecord(item, `assets[${index}]`);
    const kind = asString(asset.kind, `assets[${index}].kind`);
    if (kind !== 'image' && kind !== 'video' && kind !== 'audio') invalid(`assets[${index}].kind`);
    const entry: RenderTimelineAsset = {
      id: asString(asset.id, `assets[${index}].id`),
      kind,
      role: asset.role === undefined ? 'media' : asString(asset.role, `assets[${index}].role`),
      mime: asString(asset.mime, `assets[${index}].mime`),
      width: asset.width === null ? null : asNumber(asset.width, `assets[${index}].width`),
      height: asset.height === null ? null : asNumber(asset.height, `assets[${index}].height`),
      bytes: asNumber(asset.bytes, `assets[${index}].bytes`),
      durationSec: asset.durationSec === null || asset.durationSec === undefined ? null : asNumber(asset.durationSec, `assets[${index}].durationSec`),
    };
    if (typeof asset.name === 'string') entry.name = asset.name;
    return entry;
  });

  const rawClips = doc.clips;
  if (!Array.isArray(rawClips) || rawClips.length === 0) invalid('clips[]가 비어 있습니다');
  const clips: RenderTimelineClip[] = rawClips.map((item, index) => {
    const clip = asRecord(item, `clips[${index}]`);
    const kind = asString(clip.kind, `clips[${index}].kind`);
    if (kind !== 'image' && kind !== 'video' && kind !== 'placeholder') invalid(`clips[${index}].kind`);
    return {
      id: asString(clip.id, `clips[${index}].id`),
      kind,
      startSec: asNumber(clip.startSec, `clips[${index}].startSec`),
      endSec: asNumber(clip.endSec, `clips[${index}].endSec`),
      durationSec: asNumber(clip.durationSec, `clips[${index}].durationSec`),
      assetId: clip.assetId === null || clip.assetId === undefined ? null : asString(clip.assetId, `clips[${index}].assetId`),
      caption: typeof clip.caption === 'string' ? clip.caption : '',
    };
  });

  const fps = asNumber(canvas.fps, 'canvas.fps');
  if (!Number.isInteger(fps) || fps < 1 || fps > 60) invalid('canvas.fps는 1~60 정수여야 합니다');
  const width = asNumber(canvas.width, 'canvas.width');
  const height = asNumber(canvas.height, 'canvas.height');
  if (width < 2 || height < 2) invalid('canvas 크기가 너무 작습니다');
  const durationSec = asNumber(canvas.durationSec, 'canvas.durationSec');
  if (durationSec <= 0) invalid('canvas.durationSec이 0입니다');
  const frameCount = asNumber(canvas.frameCount, 'canvas.frameCount');
  if (!Number.isInteger(frameCount) || frameCount < 1) invalid('canvas.frameCount');
  const transitionSec = canvas.transitionSec === undefined ? 0.4 : asNumber(canvas.transitionSec, 'canvas.transitionSec');

  const preset = asString(render.preset, 'render.preset');
  if (!PRESETS.has(preset)) invalid(`render.preset(${preset})`);
  const container = asString(render.container, 'render.container');
  if (container !== 'mp4') invalid('render.container는 mp4만 지원합니다');
  const videoCodec = asString(render.videoCodec, 'render.videoCodec');
  if (videoCodec !== 'h264') invalid('render.videoCodec는 h264만 지원합니다');

  return {
    version,
    id: typeof doc.id === 'string' ? doc.id : 'prj_unknown',
    canvas: {
      width,
      height,
      fps,
      transitionSec,
      durationSec,
      frameCount,
      background: typeof canvas.background === 'string' ? canvas.background : '#0b1220',
    },
    theme: { font },
    audio: {
      bgm: {
        kind: bgmKind,
        id: bgmId as RenderAudioSettings['bgm']['id'],
        assetId: bgm.assetId === null || bgm.assetId === undefined ? null : asString(bgm.assetId, 'audio.bgm.assetId'),
        volume: bgm.volume === undefined ? 0.55 : asNumber(bgm.volume, 'audio.bgm.volume'),
      },
    },
    assets,
    clips,
    render: {
      container: 'mp4',
      videoCodec: 'h264',
      videoBitrateKbps: asNumber(render.videoBitrateKbps, 'render.videoBitrateKbps'),
      audioCodec: 'aac',
      audioBitrateKbps: asNumber(render.audioBitrateKbps, 'render.audioBitrateKbps'),
      crf: asNumber(render.crf, 'render.crf'),
      preset,
      pixelFormat: 'yuv420p',
      faststart: render.faststart !== false,
    },
  };
}
