import type { CreatorCut, DisclosureInfo } from './types';
import { deserializeTimeline } from './serialize';
import type { FrameSpec } from './render';
import type { TimelineDocument } from './timeline.schema';

/**
 * 결정적 프레임 계획 — "몇 번째 프레임에 무엇이 보이는가"를 시계 없이 정한다.
 *
 * 이 파일에서 벽시계(`performance.now`, `Date.now`)와 난수를 쓰지 않는 것이
 * 계약이다. 렌더 도중 시간을 읽지 않고 `frame → timeSec → 컷/진행률`만 계산하면,
 * 두 번 렌더한 결과의 프레임 해시가 같은지로 결정성을 검사할 수 있다(PoC §3-3
 * D1·D2). 컷 경계는 초가 아니라 **프레임 번호**로 고정한다: 0.1초(30fps에서 3프레임)
 * 처럼 격자에 맞지 않는 길이도 반올림 한 번으로 일관되게 떨어진다.
 */

export interface RenderClip {
  index: number;
  id: string;
  cut: CreatorCut;
  startSec: number;
  endSec: number;
  durationSec: number;
  /** 포함. */
  startFrame: number;
  /** 제외(다음 컷의 startFrame). */
  endFrame: number;
  durationFrames: number;
}

export interface RenderPlan {
  doc: TimelineDocument;
  fps: number;
  frameCount: number;
  durationSec: number;
  transitionSec: number;
  transitionFrames: number;
  clips: RenderClip[];
}

export interface PreviousFrame {
  clip: RenderClip;
  frame: number;
  progress: number;
}

export interface FrameState {
  frame: number;
  /** `frame / fps`. 절대 시각을 쓰지 않는다. */
  timeSec: number;
  fps: number;
  clip: RenderClip;
  index: number;
  total: number;
  /** 컷 안에서의 진행률 0~1. */
  progress: number;
  /** 전환 진행률 0~1. 1이면 전환이 끝났다. */
  transition: number;
  /** 전환에 쓰는 앞 컷의 마지막 프레임. 첫 컷이면 null. */
  previous: PreviousFrame | null;
  /** 영상 컷이면 이 프레임에 맞출 원본 재생 위치(초). 이미지면 null. */
  mediaTimeSec: number | null;
  isLast: boolean;
}

export const MIN_CUT_FRAMES = 1;

/** 경계 반올림 단일 지점(R2). 초 단위 문서 값 → 프레임 번호. */
export function frameOf(sec: number, fps: number): number {
  return Math.round(sec * fps);
}

export function timeOf(frame: number, fps: number): number {
  return frame / fps;
}

/** 문서 → 프레임 계획. 컷 순서·경계는 문서 값을 그대로 쓰고 다시 계산하지 않는다. */
export function planRender(doc: TimelineDocument): RenderPlan {
  const fps = doc.canvas.fps;
  const restored = deserializeTimeline(doc);
  const clips: RenderClip[] = doc.clips.map((clip, index) => {
    const cut = restored.cuts[index];
    if (!cut) throw new Error(`컷 ${clip.id}를 복원하지 못했습니다`);
    const startFrame = frameOf(clip.startSec, fps);
    const endFrame = frameOf(clip.endSec, fps);
    return {
      index,
      id: clip.id,
      cut,
      startSec: clip.startSec,
      endSec: clip.endSec,
      durationSec: clip.durationSec,
      startFrame,
      endFrame,
      durationFrames: Math.max(MIN_CUT_FRAMES, endFrame - startFrame),
    };
  });

  return {
    doc,
    fps,
    frameCount: Math.max(1, doc.canvas.frameCount),
    durationSec: doc.canvas.durationSec,
    transitionSec: doc.canvas.transitionSec,
    transitionFrames: frameOf(doc.canvas.transitionSec, fps),
    clips,
  };
}

/** 이 프레임이 속한 컷. 프레임 번호 비교만 한다(부동소수 비교 없음). */
export function clipIndexForFrame(plan: RenderPlan, frame: number): number {
  const last = plan.clips.length - 1;
  if (last < 0) throw new Error('컷이 없습니다');
  if (frame <= plan.clips[0]!.startFrame) return 0;
  if (frame >= plan.clips[last]!.endFrame) return last;
  // 컷 수가 수백 개라 선형 탐색도 충분하지만, 경계는 단조라 이분 탐색으로 둔다.
  let low = 0;
  let high = last;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const clip = plan.clips[mid]!;
    if (frame < clip.startFrame) high = mid - 1;
    else if (frame >= clip.endFrame) low = mid + 1;
    else return mid;
  }
  return Math.min(last, Math.max(0, low));
}

/** 컷 안 진행률. 프레임의 시각에서 계산하며 0~1로 자른다. */
export function progressOfFrame(clip: RenderClip, frame: number, fps: number): number {
  if (clip.durationSec <= 0) return 0;
  const ratio = (timeOf(frame, fps) - clip.startSec) / clip.durationSec;
  return Math.min(1, Math.max(0, ratio));
}

export function transitionOfFrame(plan: RenderPlan, clip: RenderClip, frame: number): number {
  if (clip.index === 0 || plan.transitionSec <= 0) return 1;
  const elapsed = timeOf(frame, plan.fps) - clip.startSec;
  if (elapsed >= plan.transitionSec) return 1;
  return Math.min(1, Math.max(0, elapsed / plan.transitionSec));
}

/** 영상 컷의 재생 위치(초). 구간을 넘어가면 반복한다 — 미리보기와 같은 규칙. */
export function videoTimeForFrame(clip: RenderClip, frame: number, fps: number): number | null {
  const cut = clip.cut;
  if (cut.kind !== 'video') return null;
  const duration = cut.videoDurationSec ?? 0;
  const absolute = Math.max(0, cut.trimStartSec ?? 0) + Math.max(0, timeOf(frame, fps) - clip.startSec);
  if (!Number.isFinite(duration) || duration <= 0) return absolute;
  return absolute % duration;
}

export function frameState(plan: RenderPlan, frame: number): FrameState {
  const clamped = Math.max(0, Math.min(plan.frameCount - 1, Math.round(frame)));
  const index = clipIndexForFrame(plan, clamped);
  const clip = plan.clips[index]!;
  let previous: PreviousFrame | null = null;
  if (index > 0) {
    const before = plan.clips[index - 1]!;
    const previousFrame = Math.max(before.startFrame, before.endFrame - 1);
    previous = { clip: before, frame: previousFrame, progress: progressOfFrame(before, previousFrame, plan.fps) };
  }
  return {
    frame: clamped,
    timeSec: timeOf(clamped, plan.fps),
    fps: plan.fps,
    clip,
    index,
    total: plan.clips.length,
    progress: progressOfFrame(clip, clamped, plan.fps),
    transition: transitionOfFrame(plan, clip, clamped),
    previous,
    mediaTimeSec: videoTimeForFrame(clip, clamped, plan.fps),
    isLast: index === plan.clips.length - 1,
  };
}

/** 0..frameCount-1을 순서대로. 렌더 루프는 이 제너레이터만 소비한다. */
export function* frameStates(plan: RenderPlan): Generator<FrameState> {
  for (let frame = 0; frame < plan.frameCount; frame += 1) {
    yield frameState(plan, frame);
  }
}

/**
 * 렌더 루프 본체. `draw`는 프레임을 그리고, 끝나면 다음 프레임으로 넘어간다.
 * 이 함수 안에는 시간을 읽는 코드가 없다 — 프레임 수만큼 정확히 돈다.
 */
export function renderPlanFrames(plan: RenderPlan, draw: (state: FrameState) => void): number {
  let drawn = 0;
  for (const state of frameStates(plan)) {
    draw(state);
    drawn += 1;
  }
  return drawn;
}

export interface FrameSpecDeps {
  /** 이 컷에 그릴 사진/영상 요소. 없으면 그라데이션 자리 표시가 그려진다. */
  media: (clip: RenderClip) => CanvasImageSource | null;
  /** 전환용 앞 컷의 마지막 화면(스냅샷 캔버스). 없으면 null. */
  previous: CanvasImageSource | null;
  handle: string;
  badge: string;
  disclosure: DisclosureInfo;
  /** 자막 글꼴 스택. 없으면 drawFrame의 기본(Pretendard) 스택. */
  fontStack?: string;
  /** 렌더에는 절대 켜지 않는다(가이드·진행 바는 미리보기 전용). */
  showGuides?: boolean;
  showProgress?: boolean;
}

/** 프레임 상태 → drawFrame이 먹는 스펙. 미리보기와 렌더가 같은 함수를 쓴다. */
export function frameSpecOf(state: FrameState, deps: FrameSpecDeps): FrameSpec {
  return {
    cut: state.clip.cut,
    index: state.index,
    total: state.total,
    progress: state.progress,
    previous: deps.previous,
    transition: state.transition,
    media: deps.media(state.clip),
    handle: deps.handle,
    badge: deps.badge,
    disclosure: deps.disclosure,
    ...(deps.fontStack ? { fontStack: deps.fontStack } : {}),
    isLast: state.isLast,
    showGuides: deps.showGuides ?? false,
    showProgress: deps.showProgress ?? false,
  };
}

export interface BoundaryReport {
  fps: number;
  frameCount: number;
  /** 초 경계가 프레임 격자에 정확히 떨어지지 않는 컷. */
  misaligned: Array<{ clipId: string; startSec: number; frames: number }>;
  /** 프레임 계획의 합과 문서 frameCount가 다른지. */
  frameCountMatches: boolean;
  clipFrames: number[];
}

/** "이 타임라인이 프레임 격자에 맞는가"를 렌더 전에 보고한다(합격 기준 1의 근거). */
export function boundaryReport(plan: RenderPlan): BoundaryReport {
  const misaligned: BoundaryReport['misaligned'] = [];
  for (const clip of plan.clips) {
    const exact = clip.startSec * plan.fps;
    if (Math.abs(exact - Math.round(exact)) > 1e-6) {
      misaligned.push({ clipId: clip.id, startSec: clip.startSec, frames: exact });
    }
  }
  const clipFrames = plan.clips.map((clip) => clip.durationFrames);
  const sum = clipFrames.reduce((total, value) => total + value, 0);
  return {
    fps: plan.fps,
    frameCount: plan.frameCount,
    misaligned,
    frameCountMatches: sum === plan.frameCount,
    clipFrames,
  };
}

/** 로그 한 줄. 렌더 시작 전에 남겨 "무엇을 그렸는지"를 파일 옆에 둔다. */
export function describePlan(plan: RenderPlan): string {
  const parts = plan.clips.map((clip) => `${clip.durationFrames}f`);
  return `${plan.clips.length}컷 · ${plan.frameCount}프레임 · ${plan.fps}fps (${parts.join(' + ')})`;
}
