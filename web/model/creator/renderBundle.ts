import { buildZip } from '../../../src/services/editPackage';
import { assetFileName, assetFromDataUrl, createAsset, manifestJson, parseDataUrl, type AssetDescriptor } from './assets';
import { buildTimelineDocument, timelineFingerprint, type TimelineProjectSettings } from './serialize';
import type { TimelineDocument } from './timeline.schema';
import type { CreatorCut } from './types';

/**
 * 정밀 렌더 번들 — 브라우저가 만드는 "렌더 서버가 먹는 한 덩어리".
 *
 * 편집 상태를 timeline.json으로 굳히고, 컷의 원본 바이트를 sha256 이름으로 함께
 * 담아 ZIP 하나로 만든다. 이 ZIP이 곧 결정적 렌더의 입력이며, 같은 ZIP이면 같은
 * 지문(fingerprint)이 나온다. 사진은 여기서 **브라우저 밖으로 나가지 않는다** —
 * 사용자가 이 파일을 직접 렌더 머신(또는 자기 서버)에 넘길 때만 이동한다.
 */

export interface CutAssetBytes {
  bytes: Uint8Array;
  mime: string;
}

export interface RenderBundleInput {
  cuts: readonly CreatorCut[];
  settings: TimelineProjectSettings;
  /** 컷의 원본 바이트(blob: URL → fetch). 없으면 null(그 컷은 자산 없이 남는다). */
  readAsset: (cut: CreatorCut) => Promise<CutAssetBytes | null>;
  /** `settings.bgm === 'file'`일 때 올린 오디오. */
  bgmFile?: { name: string; bytes: Uint8Array; mime: string } | null;
  /** 영상 목록 썸네일용 포스터도 자산으로 담을지(기본 false — 렌더에 필요 없다). */
  includePosters?: boolean;
  /** ZIP에 함께 넣을 안내문. 기본 문구를 덮어쓴다. */
  readme?: string;
}

export interface RenderBundleResult {
  doc: TimelineDocument;
  fingerprint: string;
  fileName: string;
  zip: Uint8Array;
  files: Array<{ name: string; bytes: Uint8Array }>;
  /** 렌더에 필요한 자산(포스터 제외). */
  assets: AssetDescriptor[];
  /** 읽지 못해 자산 없이 남은 컷 id. */
  skipped: string[];
}

export const RENDER_BUNDLE_README = `shortform 결정적 프레임 렌더 번들
=====================================

이 ZIP은 편집기에서 만든 타임라인과 사진 원본을 담고 있습니다.
렌더는 이 저장소의 CLI가 합니다(사진은 이 파일을 넘긴 곳에서만 열립니다).

1) 준비
   npm run build:render

2) 렌더
   npm run render:creator -- --bundle <이 파일.zip> --out out.mp4

  Chromium/ffmpeg를 자동으로 찾지 못하면:
   CHROME_PATH=/경로/chrome FFMPEG_PATH=/경로/ffmpeg \\
     npm run render:creator -- --bundle <이 파일.zip> --out out.mp4

3) 확인
   같은 ZIP을 두 번 렌더하면 프레임 지문(frameDigests)이 같아야 합니다.
   timeline.json의 assets[].id는 파일 내용의 sha256입니다 — 파일이 바뀌면 렌더가 실패합니다.
`;

function safeFileBase(input: string): string {
  const cleaned = input
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned.slice(0, 40) || 'shortform';
}

/** 컷·설정 → ZIP 번들. 템플릿을 읽는 동안 컷이 지워져도 실패하지 않게 스냅숏을 쓴다. */
export async function buildRenderBundle(input: RenderBundleInput): Promise<RenderBundleResult> {
  const cuts = input.cuts.map((cut) => ({ ...cut }));
  if (cuts.length === 0) throw new Error('컷이 없습니다. 사진이나 영상을 먼저 넣어 주세요.');

  const assetByCut = new Map<string, AssetDescriptor>();
  const posterByCut = new Map<string, AssetDescriptor>();
  const bytesByAsset = new Map<string, Uint8Array>();
  const skipped: string[] = [];

  for (const cut of cuts) {
    if (cut.kind === 'placeholder' || cut.src === '') continue;
    const source = await input.readAsset(cut);
    if (!source) {
      skipped.push(cut.id);
      continue;
    }
    const asset = createAsset({
      bytes: source.bytes,
      mime: source.mime,
      width: cut.width,
      height: cut.height,
      durationSec: cut.kind === 'video' ? cut.videoDurationSec ?? null : null,
      role: 'media',
      name: cut.name,
    });
    assetByCut.set(cut.id, asset);
    bytesByAsset.set(asset.id, source.bytes);

    if (input.includePosters && cut.poster) {
      const poster = assetFromDataUrl(cut.poster);
      if (poster) {
        posterByCut.set(cut.id, poster);
        const posterBytes = bytesOfDataUrl(cut.poster);
        if (posterBytes) bytesByAsset.set(poster.id, posterBytes);
      }
    }
  }

  let bgmAsset: AssetDescriptor | null = null;
  if (input.settings.bgm === 'file' && input.bgmFile) {
    bgmAsset = createAsset({
      bytes: input.bgmFile.bytes,
      mime: input.bgmFile.mime,
      role: 'bgm',
      name: input.bgmFile.name,
    });
    bytesByAsset.set(bgmAsset.id, input.bgmFile.bytes);
  }

  const doc = buildTimelineDocument({
    cuts,
    settings: input.settings,
    assetForCut: (cut) => assetByCut.get(cut.id) ?? null,
    posterForCut: (cut) => posterByCut.get(cut.id) ?? null,
    bgmAsset,
  });

  // 문서에 실린 자산 중 바이트를 가진 것만 담는다. 렌더에 필요한 것(미디어·BGM)은
  // 전부 여기 있고, 포스터는 includePosters일 때만 들어온다.
  const assets: AssetDescriptor[] = [];
  for (const asset of doc.assets) {
    if (bytesByAsset.has(asset.id)) assets.push(asset);
  }

  const encoder = new TextEncoder();
  const timelineJson = `${JSON.stringify(doc, null, 2)}\n`;
  const indexJson = manifestJson(doc.assets, doc.id);
  const bundleFiles: Array<{ name: string; bytes: Uint8Array }> = [
    { name: 'timeline.json', bytes: encoder.encode(timelineJson) },
    { name: 'assets/index.json', bytes: encoder.encode(indexJson) },
    ...assets.map((asset) => ({ name: `assets/${assetFileName(asset)}`, bytes: bytesByAsset.get(asset.id)! })),
    { name: 'README.txt', bytes: encoder.encode(input.readme ?? RENDER_BUNDLE_README) },
  ];

  const zip = buildZip(bundleFiles);
  const fingerprint = timelineFingerprint(doc);
  return {
    doc,
    fingerprint,
    fileName: `${safeFileBase(doc.id)}-render-bundle.zip`,
    zip,
    files: bundleFiles,
    assets,
    skipped,
  };
}

function bytesOfDataUrl(dataUrl: string): Uint8Array | null {
  return parseDataUrl(dataUrl)?.bytes ?? null;
}

/** 번들 ZIP을 파일로 저장할 때 쓰는 MIME. */
export const RENDER_BUNDLE_MIME = 'application/zip';

/** 편집기 화면에 보여 줄 한 줄 요약. */
export function describeBundle(result: RenderBundleResult): string {
  const total = result.files.reduce((sum, file) => sum + file.bytes.length, 0);
  const mb = (total / (1024 * 1024)).toFixed(1);
  return `${result.doc.clips.length}컷 · ${result.doc.canvas.durationSec.toFixed(1)}초 · 자산 ${result.assets.length}개 · ${mb}MB`;
}
