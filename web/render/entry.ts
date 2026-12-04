import { assetFileName } from '../model/creator/assets';
import { notesForLoop } from '../model/creator/bgm';
import { frameSpecOf, frameState, planRender, type FrameState, type RenderPlan } from '../model/creator/deterministic';
import { FALLBACK_FONT, fontRoute, fontStackFor, resolveBundledFont, type BundledFont } from '../model/creator/fonts';
import { drawFrame, FRAME, type Paint2D } from '../model/creator/render';
import { timelineFingerprint } from '../model/creator/serialize';
import { parseTimelineDocument, type TimelineAsset, type TimelineDocument } from '../model/creator/timeline.schema';
import { disclosureOf } from '../model/creator/types';

/**
 * 렌더 페이지 — 편집기 UI 없이 프레임 한 장만 그리는 최소 문서.
 *
 * 브라우저 워커(CDP)가 `captureFrame(k)`를 부르면 이 페이지는
 *   1) k번 프레임의 컷·진행률·전환을 **프레임 번호로** 계산하고(시계 없음),
 *   2) 영상 컷이면 그 프레임의 재생 위치로 seek한 뒤,
 *   3) 미리보기와 **같은** `drawFrame`으로 캔버스에 그리고,
 *   4) JPEG 바이트를 돌려준다.
 * 인코딩·먹싱은 Node 쪽 ffmpeg가 한다. 이 페이지는 네트워크를 쓰지 않는다
 * (타임라인 JSON·자산·폰트 모두 로컬 렌더 서버에서 온다).
 */

interface MediaEntry {
  asset: TimelineAsset;
  element: HTMLImageElement | HTMLVideoElement;
}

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

interface RenderInfo {
  ok: boolean;
  frameCount: number;
  fps: number;
  width: number;
  height: number;
  clipCount: number;
  font: { family: string; label: string; ok: boolean; probe: { bundled: number; fallback: number } };
  fingerprint: string;
  plan: string;
}

interface CreatorRenderApi {
  info: () => RenderInfo;
  captureFrame: (frame: number, quality?: number) => Promise<CaptureResult>;
  notes: () => ReturnType<typeof notesForLoop>;
  doc: () => TimelineDocument;
}

declare global {
  interface Window {
    __CREATOR_RENDER__?: CreatorRenderApi;
  }
}

const status = (text: string): void => {
  const element = document.getElementById('status');
  if (element) element.textContent = text;
  document.body.dataset.state = text;
};

function canvasToJpegBase64(canvas: HTMLCanvasElement, quality: number): Promise<string> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('캔버스를 JPEG로 만들지 못했습니다'));
          return;
        }
        void blob
          .arrayBuffer()
          .then((buffer) => {
            const bytes = new Uint8Array(buffer);
            let binary = '';
            const chunk = 0x8000;
            for (let offset = 0; offset < bytes.length; offset += chunk) {
              binary += String.fromCharCode(...bytes.subarray(offset, Math.min(bytes.length, offset + chunk)));
            }
            resolve(btoa(binary));
          })
          .catch(reject);
      },
      'image/jpeg',
      quality,
    );
  });
}

async function loadFontFaces(font: BundledFont): Promise<void> {
  for (const face of font.faces) {
    const loaded = new FontFace(font.family, `url(${fontRoute(face.file)})`, {
      weight: face.weight,
      style: 'normal',
    });
    await loaded.load();
    document.fonts.add(loaded);
  }
}

/**
 * 타임라인이 고른 폰트와 그 폴백(Pretendard)을 함께 등록한다.
 *
 * 선택한 폰트가 KS X 1001까지만 담은 디스플레이 폰트여도 드문 음절은 번들
 * Pretendard가 그린다 — 시스템 폰트로 떨어져 PC마다 폭이 달라지는 일을 막는다.
 */
async function loadTimelineFont(doc: TimelineDocument): Promise<RenderInfo['font']> {
  const font = resolveBundledFont(doc.theme.font);
  await loadFontFaces(font);
  if (font.id !== FALLBACK_FONT.id) await loadFontFaces(FALLBACK_FONT);
  await document.fonts.ready;

  // check()만으로는 시스템 폰트 대체(fallback)도 true가 될 수 있다. 같은 글자를
  // 번들 폰트와 일반 sans로 재어 폭이 실제로 다른지 본다 — 다르면 번들 폰트가
  // 쓰인 것이고, 같으면 대체된 것이다(PoC §3-3 D3).
  const probeCanvas = document.createElement('canvas');
  const ctx = probeCanvas.getContext('2d');
  let bundled = 0;
  let fallback = 0;
  if (ctx) {
    const text = '주방 수납 프레임 가나다라마바사';
    ctx.font = `700 74px "${font.family}"`;
    bundled = Math.round(ctx.measureText(text).width * 100) / 100;
    ctx.font = '700 74px sans-serif';
    fallback = Math.round(ctx.measureText(text).width * 100) / 100;
  }
  const loaded = document.fonts.check(`700 74px "${font.family}"`);
  const ok = loaded && bundled > 0 && Math.abs(bundled - fallback) > 0.5;
  return { family: font.family, label: font.label, ok, probe: { bundled, fallback } };
}

async function loadImagesAndVideos(doc: TimelineDocument): Promise<Map<string, MediaEntry>> {
  const media = new Map<string, MediaEntry>();
  // 포스터처럼 목록에만 있고 프레임에 그려지지 않는 자산은 받지 않는다.
  const needed = new Set(doc.clips.map((clip) => clip.assetId).filter((id): id is string => typeof id === 'string'));
  const assets = doc.assets.filter((asset) => needed.has(asset.id) && (asset.kind === 'image' || asset.kind === 'video'));
  await Promise.all(
    assets.map(async (asset) => {
      const url = `/assets/${assetFileName(asset)}`;
      if (asset.kind === 'image') {
        const image = new Image();
        image.decoding = 'sync';
        image.src = url;
        await image.decode();
        media.set(asset.id, { asset, element: image });
        return;
      }
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.src = url;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`영상을 읽는 데 시간이 너무 걸립니다: ${asset.name ?? asset.id}`)), 20_000);
        video.onloadeddata = () => {
          clearTimeout(timer);
          resolve();
        };
        video.onerror = () => {
          clearTimeout(timer);
          reject(new Error(`영상을 열지 못했습니다(코덱 미지원 가능성): ${asset.name ?? asset.id}`));
        };
      });
      media.set(asset.id, { asset, element: video });
    }),
  );
  return media;
}

function waitForVideoFrame(video: HTMLVideoElement): Promise<void> {
  return new Promise((resolve) => {
    type FrameCallbackVideo = HTMLVideoElement & {
      requestVideoFrameCallback?: (callback: () => void) => number;
    };
    const withCallback = video as unknown as FrameCallbackVideo;
    if (typeof withCallback.requestVideoFrameCallback === 'function') {
      const timer = setTimeout(resolve, 250);
      withCallback.requestVideoFrameCallback(() => {
        clearTimeout(timer);
        resolve();
      });
      return;
    }
    setTimeout(resolve, 30);
  });
}

async function seekVideo(video: HTMLVideoElement, timeSec: number): Promise<void> {
  const target = Math.max(0, timeSec);
  if (Math.abs(video.currentTime - target) < 1 / 240 && video.readyState >= 2) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      video.removeEventListener('seeked', onSeeked);
      reject(new Error(`영상 seek 시간 초과(${target.toFixed(3)}초)`));
    }, 10_000);
    const onSeeked = (): void => {
      clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      resolve();
    };
    video.addEventListener('seeked', onSeeked);
    video.currentTime = target;
  });
  await waitForVideoFrame(video);
}

async function boot(): Promise<void> {
  status('loading');
  const query = new URLSearchParams(location.search);
  const timelineUrl = query.get('timeline') ?? '/timeline.json';
  const response = await fetch(timelineUrl, { cache: 'no-store' });
  if (!response.ok) throw new Error(`timeline.json을 읽지 못했습니다 (HTTP ${response.status})`);
  const doc = parseTimelineDocument(await response.json());
  const plan: RenderPlan = planRender(doc);
  const fingerprint = timelineFingerprint(doc);

  status('font');
  const font = await loadTimelineFont(doc);
  if (!font.ok) {
    throw new Error(
      `번들 폰트(${font.family})를 쓰지 못했습니다 — 글자 폭이 PC마다 달라지므로 렌더를 멈춥니다`,
    );
  }
  const fontStack = fontStackFor(resolveBundledFont(doc.theme.font));

  status('media');
  const mediaMap = await loadImagesAndVideos(doc);

  const canvas = document.createElement('canvas');
  canvas.width = doc.canvas.width;
  canvas.height = doc.canvas.height;
  const ctx = canvas.getContext('2d', { alpha: false, colorSpace: 'srgb' });
  if (!ctx) throw new Error('2D 캔버스를 만들지 못했습니다');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const snapshot = document.createElement('canvas');
  snapshot.width = FRAME.width;
  snapshot.height = FRAME.height;
  const snapshotCtx = snapshot.getContext('2d', { alpha: false, colorSpace: 'srgb' });
  if (!snapshotCtx) throw new Error('스냅샷 캔버스를 만들지 못했습니다');

  const disclosure = disclosureOf(doc.theme.disclosure);
  const snapshotCache = new Map<number, HTMLCanvasElement>();
  const assetIdByClip = new Map(doc.clips.map((clip) => [clip.id, clip.assetId ?? null]));

  const mediaFor = (clipId: string): CanvasImageSource | null => {
    const assetId = assetIdByClip.get(clipId) ?? null;
    if (!assetId) return null;
    return mediaMap.get(assetId)?.element ?? null;
  };

  const seekForState = async (state: FrameState): Promise<void> => {
    if (state.mediaTimeSec === null) return;
    const entry = mediaMap.get(assetIdByClip.get(state.clip.id) ?? '');
    if (entry && entry.element instanceof HTMLVideoElement) {
      await seekVideo(entry.element, state.mediaTimeSec);
    }
  };

  /** 전환에 쓰는 앞 컷의 마지막 프레임을 컷당 한 번만 그려 캐시한다. */
  const snapshotFor = (frame: number, index: number): CanvasImageSource => {
    const cached = snapshotCache.get(index);
    if (cached) return cached;
    const state = frameState(plan, frame);
    // 전환 위에 얹히는 '앞 화면'은 완성된 한 장이어야 한다(전환 없이 그린다).
    drawFrame(
      snapshotCtx as unknown as Paint2D,
      frameSpecOf({ ...state, transition: 1 }, {
        media: (renderClip) => mediaFor(renderClip.id),
        previous: null,
        handle: doc.theme.handle,
        badge: doc.theme.badge,
        disclosure,
        fontStack,
      }),
    );
    snapshotCache.set(index, snapshot);
    return snapshot;
  };

  const captureFrame = async (frame: number, quality = 0.92): Promise<CaptureResult> => {
    if (!Number.isInteger(frame) || frame < 0 || frame >= plan.frameCount) {
      throw new Error(`프레임 번호가 범위를 벗어났습니다: ${frame} (0~${plan.frameCount - 1})`);
    }
    const state = frameState(plan, frame);
    await seekForState(state);

    let previous: CanvasImageSource | null = null;
    if (state.transition < 1 && state.previous) {
      const previousState = frameState(plan, state.previous.frame);
      await seekForState(previousState);
      previous = snapshotFor(state.previous.frame, state.previous.clip.index);
    }

    drawFrame(
      ctx as unknown as Paint2D,
      frameSpecOf(state, {
        media: (renderClip) => mediaFor(renderClip.id),
        previous,
        handle: doc.theme.handle,
        badge: doc.theme.badge,
        disclosure,
        fontStack,
      }),
    );
    const base64 = await canvasToJpegBase64(canvas, quality);
    return {
      frame,
      timeSec: state.timeSec,
      clipId: state.clip.id,
      progress: state.progress,
      transition: state.transition,
      mediaTimeSec: state.mediaTimeSec,
      base64,
      bytes: Math.floor((base64.length * 3) / 4),
    };
  };

  window.__CREATOR_RENDER__ = {
    info: () => ({
      ok: true,
      frameCount: plan.frameCount,
      fps: plan.fps,
      width: doc.canvas.width,
      height: doc.canvas.height,
      clipCount: plan.clips.length,
      font,
      fingerprint,
      plan: plan.clips.map((clip) => `${clip.id}:${clip.startFrame}-${clip.endFrame}`).join(','),
    }),
    captureFrame,
    notes: () => notesForLoop(doc.audio.bgm.kind === 'loop' ? (doc.audio.bgm.id ?? 'none') : 'none', doc.canvas.durationSec),
    doc: () => doc,
  };
  status('ready');
}

boot().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  status(`error: ${message}`);
  console.error(message);
});
