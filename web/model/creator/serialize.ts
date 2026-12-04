import { sha256Hex } from '../../../src/lib/hash';
import type { BgmId } from './bgm';
import { dedupeAssets, assetFileName } from './assets';
import { DEFAULT_FONT, DEFAULT_FONT_ID, findBundledFont, getBundledFont, primaryFace } from './fonts';
import { FRAME } from './render';
import { buildCreatorTimeline, DEFAULT_TRANSITION_SEC } from './timeline';
import { TIMELINE_VERSION, type TimelineAsset, type TimelineDocument } from './timeline.schema';
import type { CreatorCut, Disclosure } from './types';

/**
 * 편집 상태 ↔ `timeline.json`.
 *
 * 편집기는 상태를 React에 들고 있고, 렌더러는 JSON 하나만 받는다. 이 파일이 그
 * 두 사이의 유일한 변환이며, 왕복(cuts → JSON → cuts)에서 값이 하나도 변하지
 * 않는 것이 계약이다 — 렌더 결과가 미리보기와 달라지는 첫 번째 원인이 직렬화
 * 손실이기 때문이다.
 *
 * 문서에 들어가지 않는 것은 셋뿐이다: `blob:` URL(자산 id로 교체), `File`(자산
 * id로 교체), 그리고 표시용 `poster` data URL(자산 role='poster'로 분리). 나머지
 * 18개 필드는 이름까지 그대로 간다.
 */

export interface TimelineProjectSettings {
  handle: string;
  badge: string;
  disclosure: Disclosure;
  bgm: BgmId;
  /** 0~1. BGM 자체 볼륨. */
  volume: number;
  /** 자막 글꼴 id(`FONT_CHOICES`). 없으면 기본 프리텐다드. */
  font?: string;
  /** 화면에서 고를 수 없는 값이라 문서에 저장해 둔다. */
  fps?: number;
  transitionSec?: number;
}

export interface TimelineBuildInput {
  cuts: readonly CreatorCut[];
  settings: TimelineProjectSettings;
  /** 컷의 실제 미디어 자산. 없으면(빈 컷·자산 없는 컷) null. */
  assetForCut?: (cut: CreatorCut) => TimelineAsset | null;
  /** 영상 목록 썸네일용 포스터 자산(선택). 없으면 문서에서 생략된다. */
  posterForCut?: (cut: CreatorCut) => TimelineAsset | null;
  /** `bgm === 'file'`일 때 올린 오디오 자산. */
  bgmAsset?: TimelineAsset | null;
  projectId?: string;
  /** 테스트·재현용으로 고정. 없으면 crypto.randomUUID를 쓰지 않고 호출부가 정한다. */
  createdAt?: string;
}

export interface DeserializeOptions {
  /** 자산 id → 브라우저가 열 수 있는 URL. 없으면 `asset:<id>`를 남긴다. */
  resolveAssetUrl?: (asset: TimelineAsset) => string;
  /** 포스터 자산 → data URL(편집기 썸네일 복원). */
  resolvePosterUrl?: (asset: TimelineAsset) => string | undefined;
}

export interface DeserializedTimeline {
  cuts: CreatorCut[];
  settings: TimelineProjectSettings;
  assets: TimelineAsset[];
  doc: TimelineDocument;
}

const DEFAULT_RENDER = {
  container: 'mp4',
  videoCodec: 'h264',
  videoBitrateKbps: 4000,
  audioCodec: 'aac',
  audioBitrateKbps: 128,
  crf: 18,
  preset: 'medium',
  pixelFormat: 'yuv420p',
  faststart: true,
} as const;

/** 문서 id는 무작위가 아니라 내용에서 만든다. fingerprint에는 들어가지 않는다. */
export function newTimelineId(seed: string): string {
  return `prj_${sha256Hex(seed).slice(0, 8)}`;
}

function assetFor(cut: CreatorCut, input: TimelineBuildInput): TimelineAsset | null {
  if (cut.kind === 'placeholder') return null;
  const asset = input.assetForCut?.(cut) ?? null;
  return asset;
}

/**
 * 편집 상태 → 검증 가능한 타임라인 문서.
 *
 * 컷 경계는 `buildCreatorTimeline`이 정한 값을 그대로 저장한다. 렌더러가 다시
 * 계산하지 않으므로 "미리보기 12.0초, 파일 11.97초" 같은 어긋남이 생기지 않는다.
 */
export function buildTimelineDocument(input: TimelineBuildInput): TimelineDocument {
  const { cuts, settings } = input;
  if (cuts.length === 0) {
    throw new Error('컷이 하나도 없습니다. 사진이나 영상을 먼저 넣어 주세요.');
  }
  const fps = Math.max(1, Math.min(60, Math.round(settings.fps ?? 30)));
  const font = getBundledFont(settings.font) ?? DEFAULT_FONT;
  const fontFace = primaryFace(font);
  const transitionSec = settings.transitionSec ?? DEFAULT_TRANSITION_SEC;
  const timeline = buildCreatorTimeline(cuts, { fps, transitionSec });

  const assets: TimelineAsset[] = [];
  const clips = timeline.segments.map((segment) => {
    const cut = segment.cut;
    const media = assetFor(cut, input);
    const poster = cut.poster ? input.posterForCut?.(cut) ?? null : null;
    if (media) assets.push(media);
    if (poster) assets.push(poster);
    return {
      id: cut.id,
      kind: cut.kind,
      startSec: segment.startSec,
      endSec: segment.endSec,
      durationSec: segment.durationSec,
      assetId: media?.id ?? null,
      posterAssetId: poster?.id ?? null,
      width: cut.width,
      height: cut.height,
      kenBurns: cut.kenBurns,
      caption: cut.caption,
      note: cut.note,
      captionPosition: cut.captionPosition,
      captionBackground: cut.captionBackground,
      transition: cut.transition,
      accent: cut.accent,
      trimStartSec: Math.max(0, cut.trimStartSec ?? 0),
      videoDurationSec: cut.videoDurationSec ?? null,
      meta: { name: cut.name, origin: cut.origin },
    } satisfies TimelineDocument['clips'][number];
  });

  const bgm =
    settings.bgm === 'none'
      ? { kind: 'none' as const, id: null, assetId: null, volume: settings.volume }
      : settings.bgm === 'file'
        ? {
            kind: 'file' as const,
            id: null,
            assetId: input.bgmAsset?.id ?? null,
            volume: settings.volume,
          }
        : { kind: 'loop' as const, id: settings.bgm, assetId: null, volume: settings.volume };
  if (input.bgmAsset) assets.push(input.bgmAsset);

  const doc: TimelineDocument = {
    version: TIMELINE_VERSION,
    id: input.projectId ?? newTimelineId(`${cuts.map((cut) => cut.id).join('|')}:${timeline.totalSec}:${input.createdAt ?? ''}`),
    canvas: {
      width: FRAME.width,
      height: FRAME.height,
      fps,
      transitionSec,
      durationSec: timeline.totalSec,
      frameCount: timeline.frameCount,
      background: '#0b1220',
    },
    theme: {
      handle: settings.handle,
      badge: settings.badge,
      disclosure: settings.disclosure,
      font: { family: font.family, file: fontFace.file, sha256: fontFace.sha256 },
    },
    audio: {
      bgm: {
        kind: bgm.kind,
        id: bgm.id,
        assetId: bgm.assetId,
        volume: Math.max(0, Math.min(1, settings.volume)),
      },
    },
    assets: dedupeAssets(assets),
    clips,
    render: { ...DEFAULT_RENDER },
  };
  if (input.createdAt) doc.createdAt = input.createdAt;
  return doc;
}

/**
 * 타임라인 문서 → 편집 상태.
 *
 * `src`는 자산 id를 해석한 URL이다. 해석기가 없으면 `asset:<id>`를 남겨 "이 컷은
 * 파일이 아니라 자산을 가리킨다"는 사실을 잃지 않는다. 폭·높이는 컷에 저장된
 * 값을 쓰고, 없으면 자산에서 가져온다(스키마상 항상 있으므로 실제로는 컷 값).
 */
export function deserializeTimeline(doc: TimelineDocument, options: DeserializeOptions = {}): DeserializedTimeline {
  const byId = new Map(doc.assets.map((asset) => [asset.id, asset]));
  const cuts: CreatorCut[] = doc.clips.map((clip) => {
    const media = clip.assetId ? byId.get(clip.assetId) : undefined;
    const poster = clip.posterAssetId ? byId.get(clip.posterAssetId) : undefined;
    const cut: CreatorCut = {
      id: clip.id,
      kind: clip.kind,
      src: media ? (options.resolveAssetUrl?.(media) ?? `asset:${media.id}`) : '',
      name: clip.meta?.name ?? media?.name ?? `컷 ${clip.id}`,
      width: clip.width || media?.width || FRAME.width,
      height: clip.height || media?.height || FRAME.height,
      durationSec: clip.durationSec,
      kenBurns: clip.kenBurns,
      caption: clip.caption,
      note: clip.note,
      captionPosition: clip.captionPosition,
      captionBackground: clip.captionBackground,
      transition: clip.transition,
      accent: clip.accent,
      origin: clip.meta?.origin ?? 'upload',
    };
    if (clip.videoDurationSec !== null) cut.videoDurationSec = clip.videoDurationSec;
    if (clip.trimStartSec > 0) cut.trimStartSec = clip.trimStartSec;
    if (poster) {
      const posterUrl = options.resolvePosterUrl?.(poster);
      if (posterUrl) cut.poster = posterUrl;
    }
    return cut;
  });

  const bgm = doc.audio.bgm;
  const settings: TimelineProjectSettings = {
    handle: doc.theme.handle,
    badge: doc.theme.badge,
    disclosure: doc.theme.disclosure,
    bgm:
      bgm.kind === 'none' ? 'none' : bgm.kind === 'file' ? 'file' : (bgm.id ?? 'none'),
    volume: bgm.volume,
    font: findBundledFont(doc.theme.font.family)?.id ?? DEFAULT_FONT_ID,
    fps: doc.canvas.fps,
    transitionSec: doc.canvas.transitionSec,
  };

  return { cuts, settings, assets: doc.assets, doc };
}

/* ─────────────────────────────────────────────────────────────
 * 지문(fingerprint) — "같은 입력이면 같은 파일"의 기준
 * ───────────────────────────────────────────────────────────── */

/** 키 순서에 흔들리지 않는 JSON. 배열 순서는 의미가 있으므로 그대로 둔다. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const item = source[key];
      if (item === undefined) continue;
      sorted[key] = sortValue(item);
    }
    return sorted;
  }
  return value;
}

/**
 * 지문 입력에서 빼는 것: 프로젝트 id·작성 시각·컷 메타(이름/출처).
 * 화면 픽셀과 인코딩 설정은 전부 남긴다. 폰트 해시는 theme.font.sha256에 이미 있다.
 */
export function normalizedFingerprintDocument(doc: TimelineDocument): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
  delete copy.id;
  delete copy.createdAt;
  const clips = copy.clips as Array<Record<string, unknown>>;
  for (const clip of clips) delete clip.meta;
  return copy;
}

/** 렌더 캐시 키. 같은 지문이면 같은 타임라인·폰트·인코더 설정이다. */
export function timelineFingerprint(doc: TimelineDocument): string {
  return sha256Hex(canonicalJson(normalizedFingerprintDocument(doc)));
}

/** 문서가 참조하는 모든 자산(미디어·포스터·BGM). */
export function referencedAssets(doc: TimelineDocument): TimelineAsset[] {
  const ids = new Set<string>();
  for (const clip of doc.clips) {
    if (clip.assetId) ids.add(clip.assetId);
    if (clip.posterAssetId) ids.add(clip.posterAssetId);
  }
  if (doc.audio.bgm.assetId) ids.add(doc.audio.bgm.assetId);
  return doc.assets.filter((asset) => ids.has(asset.id));
}

/** 렌더 번들에 실제로 있어야 하는 자산(포스터는 렌더에 필요 없어 제외). */
export function renderAssets(doc: TimelineDocument): TimelineAsset[] {
  const ids = new Set<string>();
  for (const clip of doc.clips) if (clip.assetId) ids.add(clip.assetId);
  if (doc.audio.bgm.assetId) ids.add(doc.audio.bgm.assetId);
  return doc.assets.filter((asset) => ids.has(asset.id));
}

export interface AssetPresence {
  id: string;
  fileName: string;
  present: boolean;
}

/** 자산 목록과 실제 파일 목록을 비교해 빠진 것을 알려 준다(영구 실패 판정용). */
export function checkAssetPresence(
  doc: TimelineDocument,
  fileNames: ReadonlySet<string>,
): { missing: AssetPresence[]; ok: boolean } {
  const missing: AssetPresence[] = [];
  for (const asset of renderAssets(doc)) {
    const fileName = assetFileName(asset);
    if (!fileNames.has(fileName)) missing.push({ id: asset.id, fileName, present: false });
  }
  return { missing, ok: missing.length === 0 };
}
