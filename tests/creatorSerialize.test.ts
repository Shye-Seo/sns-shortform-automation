import { describe, expect, it } from 'vitest';
import {
  assetFileName as webAssetFileName,
  createAsset,
  dataUrlOf,
  type AssetDescriptor,
} from '../web/model/creator/assets';
import {
  buildTimelineDocument,
  canonicalJson,
  checkAssetPresence,
  deserializeTimeline,
  referencedAssets,
  renderAssets,
  timelineFingerprint,
} from '../web/model/creator/serialize';
import {
  parseTimelineDocument,
  safeParseTimelineDocument,
  TIMELINE_VERSION,
  TimelineDocumentError,
  timelineDocumentSchema,
} from '../web/model/creator/timeline.schema';
import { assetFileNameFor } from '../src/services/creator-render/bundle';
import { makeCut, type CreatorCut } from '../web/model/creator/types';
import { BUNDLED_FONT } from '../web/model/creator/fonts';

/**
 * 직렬화 계약 — cuts → timeline.json → cuts' 에서 값이 하나도 변하지 않아야 한다.
 * 렌더 결과가 미리보기와 달라지는 첫 번째 원인이 직렬화 손실이기 때문에, 이
 * 테스트는 필드 하나하나를 비교한다(PoC §9 "직렬화 왕복").
 */

const PNG_1PX =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function imageAsset(): { asset: AssetDescriptor; bytes: Uint8Array } {
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
  return {
    asset: createAsset({ bytes, mime: 'image/jpeg', width: 1200, height: 1600, role: 'media', name: 'kitchen.jpg' }),
    bytes,
  };
}

function videoAsset(): { asset: AssetDescriptor; bytes: Uint8Array } {
  const bytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  return {
    asset: createAsset({ bytes, mime: 'video/mp4', width: 720, height: 1280, durationSec: 4, role: 'media', name: 'clip.mp4' }),
    bytes,
  };
}

function audioAsset(): { asset: AssetDescriptor; bytes: Uint8Array } {
  const bytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]);
  return {
    asset: createAsset({ bytes, mime: 'audio/wav', role: 'bgm', name: 'bgm.wav' }),
    bytes,
  };
}

function projectCuts(): {
  cuts: CreatorCut[];
  assets: Map<string, AssetDescriptor>;
  poster: AssetDescriptor;
} {
  const image = imageAsset();
  const video = videoAsset();
  const poster = createAsset({
    bytes: new Uint8Array(20).fill(3),
    mime: 'image/jpeg',
    role: 'poster',
    name: 'poster',
  });

  const photo = makeCut({
    kind: 'image',
    src: 'blob:https://example/photo',
    name: 'kitchen.jpg',
    width: 1200,
    height: 1600,
    durationSec: 3,
    caption: '3평 주방, 이렇게 바꿨어요',
    note: '문 안쪽 10cm를 씁니다.',
    origin: 'upload',
  });
  photo.id = 'cut-photo';
  photo.kenBurns = 'left';
  photo.captionPosition = 'middle';
  photo.captionBackground = 'band';
  photo.transition = 'slide';
  photo.accent = '#2f5fa8';

  const clip = makeCut({
    kind: 'video',
    src: 'blob:https://example/clip',
    name: 'clip.mp4',
    width: 720,
    height: 1280,
    durationSec: 4,
    caption: '전후 비교',
    note: '정확히 4초.',
    origin: 'upload',
    videoDurationSec: 4,
    poster: PNG_1PX,
  });
  clip.id = 'cut-video';
  clip.kenBurns = 'none';
  clip.transition = 'cut';
  clip.trimStartSec = 0.5;
  clip.accent = '#1f7a68';

  const placeholder = makeCut({
    kind: 'placeholder',
    durationSec: 0.7,
    caption: '저장해두고 천천히',
    note: '오늘은 한 칸만.',
    origin: 'sample',
  });
  placeholder.id = 'cut-empty';
  placeholder.kenBurns = 'out';
  placeholder.transition = 'fade';
  placeholder.accent = '#a8622f';

  const assets = new Map<string, AssetDescriptor>([
    [photo.id, image.asset],
    [clip.id, video.asset],
  ]);
  return { cuts: [photo, clip, placeholder], assets, poster };
}

function buildFixture() {
  const { cuts, assets, poster } = projectCuts();
  const audio = audioAsset();
  const doc = buildTimelineDocument({
    cuts,
    settings: {
      handle: '@shye',
      badge: '주방 수납',
      disclosure: 'self',
      bgm: 'file',
      volume: 0.55,
      fps: 30,
      transitionSec: 0.4,
    },
    assetForCut: (cut) => assets.get(cut.id) ?? null,
    posterForCut: (cut) => (cut.poster ? poster : null),
    bgmAsset: audio.asset,
    projectId: 'prj_test',
    createdAt: '2026-12-03T06:40:00.000Z',
  });
  return { doc, cuts, assets, poster, audio };
}

describe('timeline.json 직렬화', () => {
  it('4개 필드 그룹(캔버스·테마·오디오·자산)과 클립이 문서에 모두 있다', () => {
    const { doc } = buildFixture();
    expect(doc.version).toBe(TIMELINE_VERSION);
    expect(doc.canvas).toMatchObject({ width: 1080, height: 1920, fps: 30, transitionSec: 0.4 });
    expect(doc.canvas.durationSec).toBeCloseTo(7.7, 3);
    expect(doc.canvas.frameCount).toBe(231);
    expect(doc.theme.font).toEqual({ family: BUNDLED_FONT.family, file: BUNDLED_FONT.file, sha256: BUNDLED_FONT.sha256 });
    expect(doc.audio.bgm).toMatchObject({ kind: 'file', volume: 0.55 });
    expect(doc.clips.map((clip) => clip.id)).toEqual(['cut-photo', 'cut-video', 'cut-empty']);
    expect(doc.clips[0]).toMatchObject({ startSec: 0, endSec: 3, durationSec: 3, kenBurns: 'left' });
    expect(doc.clips[1]).toMatchObject({ startSec: 3, endSec: 7, trimStartSec: 0.5, videoDurationSec: 4 });
    expect(doc.clips[2]).toMatchObject({ startSec: 7, endSec: 7.7, assetId: null });
  });

  it('자산은 내용 주소로만 참조하고, 문서에 blob: URL이 남지 않는다', () => {
    const { doc } = buildFixture();
    const json = JSON.stringify(doc);
    expect(json).not.toContain('blob:');
    for (const asset of doc.assets) expect(asset.id).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(doc.clips[0]!.assetId).toBe(doc.assets.find((asset) => asset.kind === 'image')!.id);
  });

  it('JSON 왕복에서 컷 필드가 전부 보존된다 (poster 포함)', () => {
    const { doc, cuts } = buildFixture();
    const parsed = parseTimelineDocument(JSON.parse(JSON.stringify(doc)));
    const restored = deserializeTimeline(parsed, {
      resolveAssetUrl: (asset) => `blob:https://restored/${asset.id.slice(7, 15)}`,
      resolvePosterUrl: () => 'data:image/png;base64,restored',
    });
    expect(restored.cuts).toHaveLength(cuts.length);
    restored.cuts.forEach((cut, index) => {
      const before = cuts[index]!;
      expect(cut.id).toBe(before.id);
      expect(cut.kind).toBe(before.kind);
      expect(cut.name).toBe(before.name);
      expect(cut.width).toBe(before.width);
      expect(cut.height).toBe(before.height);
      expect(cut.durationSec).toBeCloseTo(before.durationSec, 3);
      expect(cut.kenBurns).toBe(before.kenBurns);
      expect(cut.caption).toBe(before.caption);
      expect(cut.note).toBe(before.note);
      expect(cut.captionPosition).toBe(before.captionPosition);
      expect(cut.captionBackground).toBe(before.captionBackground);
      expect(cut.transition).toBe(before.transition);
      expect(cut.accent).toBe(before.accent);
      expect(cut.origin).toBe(before.origin);
      expect(cut.trimStartSec ?? 0).toBe(before.trimStartSec ?? 0);
      expect(cut.videoDurationSec ?? null).toBe(before.videoDurationSec ?? null);
    });
    expect(restored.cuts[1]!.poster).toBe('data:image/png;base64,restored');
    expect(restored.settings).toMatchObject({
      handle: '@shye',
      badge: '주방 수납',
      disclosure: 'self',
      bgm: 'file',
      volume: 0.55,
      fps: 30,
      transitionSec: 0.4,
    });
  });

  it('다시 문서로 만들면 바이트까지 같은 JSON이 나온다(왕복 무손실)', () => {
    const { doc, cuts, assets, poster } = buildFixture();
    const audio = doc.assets.find((asset) => asset.kind === 'audio')!;
    const rebuilt = buildTimelineDocument({
      cuts,
      settings: {
        handle: doc.theme.handle,
        badge: doc.theme.badge,
        disclosure: doc.theme.disclosure,
        bgm: 'file',
        volume: doc.audio.bgm.volume,
        fps: doc.canvas.fps,
        transitionSec: doc.canvas.transitionSec,
      },
      assetForCut: (cut) => assets.get(cut.id) ?? null,
      posterForCut: (cut) => (cut.poster ? poster : null),
      bgmAsset: audio,
      projectId: doc.id,
      createdAt: doc.createdAt,
    });
    expect(canonicalJson(JSON.parse(JSON.stringify(rebuilt)))).toBe(canonicalJson(JSON.parse(JSON.stringify(doc))));
  });

  it('본문 없이(안내 문구 없이) 해석해도 src는 자산 id를 잃지 않는다', () => {
    const { doc } = buildFixture();
    const restored = deserializeTimeline(doc);
    expect(restored.cuts[0]!.src.startsWith('asset:sha256:')).toBe(true);
    expect(restored.cuts[2]!.src).toBe('');
  });
});

describe('timeline.json 검증', () => {
  it('버전이 다르면 invalid_version으로 거부한다(재시도 무의미)', () => {
    const { doc } = buildFixture();
    const broken = { ...doc, version: 'shortform.timeline/0' };
    expect(() => parseTimelineDocument(broken)).toThrow(TimelineDocumentError);
    const result = safeParseTimelineDocument(broken);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('invalid_version');
  });

  it('컷이 끊기면 검증에서 걸린다', () => {
    const { doc } = buildFixture();
    const broken = JSON.parse(JSON.stringify(doc)) as typeof doc;
    broken.clips[1]!.startSec = 3.5;
    broken.clips[1]!.endSec = 7.5;
    broken.clips[1]!.durationSec = 4;
    broken.clips[2]!.startSec = 7.5;
    broken.clips[2]!.endSec = 8.2;
    broken.canvas.durationSec = 8.2;
    broken.canvas.frameCount = Math.round(8.2 * 30);
    const result = safeParseTimelineDocument(broken);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('끊겼습니다');
  });

  it('자산이 없는 사진 컷·선언되지 않은 자산 참조를 거부한다', () => {
    const { doc } = buildFixture();
    const noAsset = JSON.parse(JSON.stringify(doc)) as typeof doc;
    noAsset.clips[0]!.assetId = null;
    expect(timelineDocumentSchema.safeParse(noAsset).success).toBe(false);

    const badRef = JSON.parse(JSON.stringify(doc)) as typeof doc;
    badRef.clips[0]!.assetId = `sha256:${'0'.repeat(64)}`;
    expect(timelineDocumentSchema.safeParse(badRef).success).toBe(false);
  });

  it('fps·frameCount가 길이와 어긋나면 거부한다', () => {
    const { doc } = buildFixture();
    const broken = JSON.parse(JSON.stringify(doc)) as typeof doc;
    broken.canvas.frameCount = 300;
    expect(timelineDocumentSchema.safeParse(broken).success).toBe(false);
  });

  it('BGM file인데 자산이 없으면 거부한다', () => {
    const { doc } = buildFixture();
    const broken = JSON.parse(JSON.stringify(doc)) as typeof doc;
    broken.audio.bgm.assetId = null;
    expect(timelineDocumentSchema.safeParse(broken).success).toBe(false);
  });
});

describe('지문(fingerprint)', () => {
  it('키 순서가 달라도 같은 지문이다', () => {
    const { doc } = buildFixture();
    const shuffled = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
    const reordered: Record<string, unknown> = {};
    for (const key of Object.keys(shuffled).reverse()) reordered[key] = shuffled[key];
    expect(timelineFingerprint(reordered as never)).toBe(timelineFingerprint(doc));
  });

  it('id·작성 시각·컷 이름은 지문에 영향을 주지 않는다', () => {
    const { doc } = buildFixture();
    const variant = JSON.parse(JSON.stringify(doc)) as typeof doc;
    variant.id = 'prj_other';
    variant.createdAt = '2030-01-01T00:00:00.000Z';
    variant.clips[0]!.meta = { name: '다른 이름.jpg', origin: 'url' };
    expect(timelineFingerprint(variant)).toBe(timelineFingerprint(doc));
  });

  it('자막·길이·인코더 설정이 바뀌면 지문이 바뀐다', () => {
    const { doc } = buildFixture();
    const caption = JSON.parse(JSON.stringify(doc)) as typeof doc;
    caption.clips[0]!.caption = '다른 자막';
    expect(timelineFingerprint(caption)).not.toBe(timelineFingerprint(doc));

    const duration = JSON.parse(JSON.stringify(doc)) as typeof doc;
    duration.canvas.transitionSec = 0.5;
    expect(timelineFingerprint(duration)).not.toBe(timelineFingerprint(doc));

    const crf = JSON.parse(JSON.stringify(doc)) as typeof doc;
    crf.render.crf = 20;
    expect(timelineFingerprint(crf)).not.toBe(timelineFingerprint(doc));
  });
});

describe('자산 대조', () => {
  it('렌더에 필요한 자산만 골라낸다(포스터 제외)', () => {
    const { doc } = buildFixture();
    const all = referencedAssets(doc).map((asset) => asset.role).sort();
    expect(all).toEqual(['bgm', 'media', 'media', 'poster']);
    const needed = renderAssets(doc);
    expect(needed.map((asset) => asset.role).sort()).toEqual(['bgm', 'media', 'media']);
  });

  it('빠진 파일 이름을 알려 준다', () => {
    const { doc } = buildFixture();
    const present = new Set(renderAssets(doc).map((asset) => webAssetFileName(asset)));
    const first = [...present][0]!;
    present.delete(first);
    const result = checkAssetPresence(doc, present);
    expect(result.ok).toBe(false);
    expect(result.missing.map((item) => item.fileName)).toContain(first);
  });

  it('편집기(web)와 렌더 워커(src)가 같은 파일 이름 규칙을 쓴다', () => {
    const mimes = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm', 'audio/mpeg', 'audio/wav', 'application/octet-stream'];
    for (const mime of mimes) {
      const asset = createAsset({ bytes: new Uint8Array([1, 2, 3]), mime });
      expect(assetFileNameFor({ id: asset.id, mime: asset.mime })).toBe(webAssetFileName(asset));
    }
  });

  it('data URL 포스터를 자산으로 바꾼다', () => {
    const asset = createAsset({ bytes: new Uint8Array([9, 9, 9]), mime: 'image/png', role: 'poster' });
    const url = dataUrlOf('image/png', new Uint8Array([9, 9, 9]));
    expect(url.startsWith('data:image/png;base64,')).toBe(true);
    const restored = createAsset({ bytes: new Uint8Array([9, 9, 9]), mime: 'image/png', role: 'poster' });
    expect(restored.id).toBe(asset.id);
  });
});
