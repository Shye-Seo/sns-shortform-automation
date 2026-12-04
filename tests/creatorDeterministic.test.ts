import { describe, expect, it } from 'vitest';
import { createAsset } from '../web/model/creator/assets';
import {
  boundaryReport,
  clipIndexForFrame,
  describePlan,
  frameOf,
  frameState,
  frameStates,
  planRender,
  progressOfFrame,
  renderPlanFrames,
  timeOf,
  videoTimeForFrame,
  type FrameState,
} from '../web/model/creator/deterministic';
import { buildTimelineDocument } from '../web/model/creator/serialize';
import { parseTimelineDocument, type TimelineDocument } from '../web/model/creator/timeline.schema';
import { makeCut, type CreatorCut } from '../web/model/creator/types';
import { disclosureOf } from '../web/model/creator/types';
import { frameSpecOf } from '../web/model/creator/deterministic';

/**
 * 결정적 프레임 계획 — 시계 없이 "k번째 프레임은 몇 초이며 어느 컷인가"만 계산한다.
 *
 * 여기서 고정하는 것: ① 경계는 프레임 번호로만 비교한다 ② 격자에 안 맞는 길이도
 * 일관되게 떨어진다 ③ 같은 문서는 몇 번을 계산해도 같은 순서를 낸다 ④ JSON을
 * 왕복해도 결과가 같다. 이 네 가지가 지켜져야 "프레임 해시 3회 동일"이 의미를 갖는다.
 */

function imageAsset(marker: number) {
  return createAsset({
    bytes: new Uint8Array([0xff, 0xd8, 0xff, marker, 1, 2, 3, 4]),
    mime: 'image/jpeg',
    width: 1200,
    height: 1600,
    role: 'media',
    name: `photo-${marker}.jpg`,
  });
}

function buildDoc(options: { durations?: number[] } = {}): TimelineDocument {
  const durations = options.durations ?? [3, 3, 3, 3];
  const kinds: CreatorCut['kind'][] = ['image', 'image', 'video', 'placeholder'];
  const assets = new Map<string, ReturnType<typeof imageAsset>>();
  const cuts = durations.map((durationSec, index) => {
    const kind = kinds[index] ?? 'image';
    const cut = makeCut({
      kind,
      durationSec,
      caption: `컷 ${index + 1}`,
      note: '',
      origin: 'upload',
      width: 1200,
      height: 1600,
      videoDurationSec: kind === 'video' ? 2.5 : undefined,
    });
    cut.id = `cut-${index + 1}`;
    cut.kenBurns = 'in';
    cut.transition = index % 2 === 0 ? 'fade' : 'cut';
    if (kind !== 'placeholder') assets.set(cut.id, imageAsset(index));
    return cut;
  });
  return buildTimelineDocument({
    cuts,
    settings: { handle: '@shye', badge: '테스트', disclosure: 'none', bgm: 'none', volume: 0.5, fps: 30, transitionSec: 0.4 },
    assetForCut: (cut) => assets.get(cut.id) ?? null,
    projectId: 'prj_det',
    createdAt: '2026-12-03T06:40:00.000Z',
  });
}

describe('프레임 계획', () => {
  it('프레임 수는 길이×fps이고 컷 경계가 프레임 번호로 떨어진다', () => {
    const plan = planRender(buildDoc());
    expect(plan.frameCount).toBe(360);
    expect(plan.clips.map((clip) => [clip.startFrame, clip.endFrame])).toEqual([
      [0, 90],
      [90, 180],
      [180, 270],
      [270, 360],
    ]);
    expect(plan.transitionFrames).toBe(12);
  });

  it('격자에 안 맞는 길이(0.7초)도 반올림 한 번으로 일관되게 처리한다', () => {
    const plan = planRender(buildDoc({ durations: [0.7, 0.7, 0.7] }));
    // 0.7초 × 30fps = 21프레임. 3컷 = 63프레임 = 2.1초.
    expect(plan.clips.map((clip) => clip.startFrame)).toEqual([0, 21, 42]);
    expect(plan.clips.map((clip) => clip.endFrame)).toEqual([21, 42, 63]);
    expect(plan.frameCount).toBe(63);
    expect(frameOf(0.7, 30)).toBe(21);
    expect(timeOf(21, 30)).toBeCloseTo(0.7, 10);
  });

  it('경계 프레임은 다음 컷에 속한다(끝은 제외, 시작은 포함)', () => {
    const plan = planRender(buildDoc());
    expect(clipIndexForFrame(plan, 0)).toBe(0);
    expect(clipIndexForFrame(plan, 89)).toBe(0);
    expect(clipIndexForFrame(plan, 90)).toBe(1);
    expect(clipIndexForFrame(plan, 179)).toBe(1);
    expect(clipIndexForFrame(plan, 180)).toBe(2);
    expect(clipIndexForFrame(plan, 359)).toBe(3);
    expect(clipIndexForFrame(plan, 10_000)).toBe(3);
  });

  it('전환은 컷 시작부터 transition 프레임 동안 0→1로 간다', () => {
    const plan = planRender(buildDoc());
    const start = frameState(plan, 90);
    expect(start.transition).toBe(0);
    const mid = frameState(plan, 96);
    expect(mid.transition).toBeCloseTo(0.5, 2);
    const done = frameState(plan, 102);
    expect(done.transition).toBeCloseTo(1, 10);
    expect(frameState(plan, 103).transition).toBe(1);
    // 첫 컷은 전환이 없다.
    expect(frameState(plan, 0).transition).toBe(1);
  });

  it('전환에 쓰는 앞 컷 화면은 앞 컷의 마지막 프레임이다', () => {
    const plan = planRender(buildDoc());
    const state = frameState(plan, 95);
    expect(state.previous?.clip.index).toBe(0);
    expect(state.previous?.frame).toBe(89);
    expect(state.previous!.progress).toBeGreaterThan(0.98);
    expect(frameState(plan, 0).previous).toBeNull();
  });

  it('진행률은 컷 안에서 0→1이고 마지막 프레임은 1에 근접한다', () => {
    const plan = planRender(buildDoc());
    const clip = plan.clips[0]!;
    expect(progressOfFrame(clip, 0, 30)).toBe(0);
    expect(progressOfFrame(clip, 45, 30)).toBeCloseTo(0.5, 5);
    expect(progressOfFrame(clip, 89, 30)).toBeGreaterThan(0.98);
    expect(progressOfFrame(clip, 200, 30)).toBe(1);
  });

  it('영상 컷은 재생 위치를 반복 계산하고 이미지 컷은 null이다', () => {
    const plan = planRender(buildDoc());
    const video = plan.clips[2]!;
    expect(video.cut.kind).toBe('video');
    expect(videoTimeForFrame(video, 180, 30)).toBeCloseTo(0, 5);
    expect(videoTimeForFrame(video, 195, 30)).toBeCloseTo(0.5, 5);
    // 2.5초 원본을 3초 쓰면 0.5초에서 한 번 돌아간다.
    expect(videoTimeForFrame(video, 255, 30)).toBeCloseTo(0, 5);
    expect(videoTimeForFrame(plan.clips[0]!, 10, 30)).toBeNull();
  });

  it('isLast는 마지막 컷에서만 참이다', () => {
    const plan = planRender(buildDoc());
    expect(frameState(plan, 269).isLast).toBe(false);
    expect(frameState(plan, 270).isLast).toBe(true);
  });
});

describe('결정성', () => {
  it('같은 문서를 두 번 계산하면 프레임 상태가 완전히 같다', () => {
    const plan = planRender(buildDoc());
    const first = [...frameStates(plan)];
    const second = [...frameStates(plan)];
    expect(second).toEqual(first);
    expect(first).toHaveLength(360);
  });

  it('JSON 왕복 후에도 프레임 상태가 같다', () => {
    const doc = buildDoc();
    const original = [...frameStates(planRender(doc))];
    const roundTripped = parseTimelineDocument(JSON.parse(JSON.stringify(doc)));
    const restored = [...frameStates(planRender(roundTripped))];
    expect(restored).toEqual(original);
  });

  it('렌더 루프는 프레임 수만큼, 시각이 단조 증가하는 순서로 그린다', () => {
    const plan = planRender(buildDoc());
    const drawn: FrameState[] = [];
    const count = renderPlanFrames(plan, (state) => drawn.push(state));
    expect(count).toBe(360);
    expect(drawn).toHaveLength(360);
    expect(drawn[0]!.timeSec).toBe(0);
    expect(drawn[359]!.timeSec).toBeCloseTo(359 / 30, 10);
    for (let index = 1; index < drawn.length; index += 1) {
      expect(drawn[index]!.timeSec).toBeGreaterThan(drawn[index - 1]!.timeSec);
      expect(drawn[index]!.frame).toBe(index);
    }
  });

  it('경계 보고는 격자에서 벗어난 컷과 프레임 합을 알려 준다', () => {
    const plan = planRender(buildDoc());
    const report = boundaryReport(plan);
    expect(report.misaligned).toHaveLength(0);
    expect(report.frameCountMatches).toBe(true);
    expect(report.clipFrames).toEqual([90, 90, 90, 90]);

    const uneven = planRender(buildDoc({ durations: [0.7, 2.35, 1.2] }));
    expect(boundaryReport(uneven).misaligned.length).toBeGreaterThan(0);
  });

  it('계획 요약은 컷별 프레임 수를 담는다', () => {
    expect(describePlan(planRender(buildDoc()))).toBe('4컷 · 360프레임 · 30fps (90f + 90f + 90f + 90f)');
  });
});

describe('drawFrame 입력 만들기', () => {
  it('프레임 상태를 그대로 FrameSpec으로 옮긴다(가이드·진행 바는 꺼짐)', () => {
    const plan = planRender(buildDoc());
    const state = frameState(plan, 95);
    const spec = frameSpecOf(state, {
      media: () => null,
      previous: null,
      handle: '@shye',
      badge: '테스트',
      disclosure: disclosureOf('self'),
    });
    expect(spec.index).toBe(1);
    expect(spec.total).toBe(4);
    expect(spec.progress).toBeCloseTo(state.progress, 10);
    expect(spec.transition).toBeCloseTo(state.transition, 10);
    expect(spec.media).toBeNull();
    expect(spec.showGuides).toBe(false);
    expect(spec.showProgress).toBe(false);
    expect(spec.isLast).toBe(false);
    expect(spec.cut.id).toBe('cut-2');
  });
});
