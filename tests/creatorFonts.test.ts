import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUNDLED_FONTS,
  DEFAULT_FONT,
  DEFAULT_FONT_ID,
  FALLBACK_FAMILY,
  FONT_CHOICES,
  findBundledFont,
  fontFaceCss,
  fontStackFor,
  fontStackForId,
  getBundledFont,
  matchesBundledFont,
  primaryFace,
  requireBundledFont,
  resolveBundledFont,
} from '../web/model/creator/fonts';
import { buildTimelineDocument, deserializeTimeline, timelineFingerprint } from '../web/model/creator/serialize';
import { parseTimelineDocument } from '../web/model/creator/timeline.schema';
import { drawFrame, type FrameSpec, type Paint2D } from '../web/model/creator/render';
import { disclosureOf, makeCut } from '../web/model/creator/types';

/**
 * 번들 폰트 계약.
 *
 * 폰트는 "취향"이 아니라 렌더 결과의 일부다 — 파일이 바뀌면 같은 타임라인도 다른
 * 그림이 된다. 그래서 여기서는 ① 매니페스트와 디스크 파일의 sha256이 같은지,
 * ② 문서가 고른 가족을 정확히 해석하는지, ③ 선택이 실제 캔버스 font 문자열까지
 * 도달하는지를 고정한다.
 */

const FONT_DIR = join(process.cwd(), 'web/render/fonts');

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

class RecordingPaint implements Paint2D {
  fillStyle: string | CanvasGradient | CanvasPattern = '';
  strokeStyle: string | CanvasGradient | CanvasPattern = '';
  lineWidth = 1;
  lineJoin: CanvasLineJoin = 'round';
  font = '700 16px sans-serif';
  textAlign: CanvasTextAlign = 'left';
  textBaseline: CanvasTextBaseline = 'alphabetic';
  globalAlpha = 1;
  texts: Array<{ text: string; font: string }> = [];

  save(): void {}
  restore(): void {}
  beginPath(): void {}
  closePath(): void {}
  moveTo(): void {}
  lineTo(): void {}
  arc(): void {}
  rect(): void {}
  fill(): void {}
  stroke(): void {}
  clip(): void {}
  fillRect(): void {}
  strokeRect(): void {}
  fillText(text: string): void {
    this.texts.push({ text, font: this.font });
  }
  strokeText(): void {}
  measureText(text: string): { width: number } {
    const match = this.font.match(/([\d.]+)px/);
    const size = match ? Number(match[1]) : 16;
    return { width: text.length * size * 0.95 };
  }
  drawImage(): void {}
  createLinearGradient(): CanvasGradient {
    return { addColorStop: () => undefined } as unknown as CanvasGradient;
  }
}

function spec(overrides: Partial<FrameSpec> = {}): FrameSpec {
  return {
    cut: makeCut({ kind: 'placeholder', caption: '주방 수납 프레임 가나다라마바사', note: '설명', durationSec: 3 }),
    index: 0,
    total: 2,
    progress: 0.4,
    previous: null,
    transition: 1,
    media: null,
    handle: '@shye',
    badge: '주방 수납',
    disclosure: disclosureOf('none'),
    isLast: false,
    showGuides: false,
    showProgress: false,
    ...overrides,
  };
}

describe('번들 폰트 매니페스트', () => {
  it('가족이 네 개 이상이고 id가 겹치지 않는다', () => {
    expect(BUNDLED_FONTS.length).toBeGreaterThanOrEqual(4);
    const ids = BUNDLED_FONTS.map((font) => font.id);
    expect(new Set(ids).size).toBe(ids.length);
    const families = BUNDLED_FONTS.map((font) => font.family);
    expect(new Set(families).size).toBe(families.length);
    expect(getBundledFont(DEFAULT_FONT_ID)).toBe(DEFAULT_FONT);
    expect(findBundledFont(FALLBACK_FAMILY)).toBeTruthy();
  });

  it('모든 얼굴 파일이 저장소에 있고 매니페스트의 sha256과 같다', async () => {
    for (const font of BUNDLED_FONTS) {
      expect(font.faces.length).toBeGreaterThan(0);
      for (const face of font.faces) {
        const bytes = await readFile(join(FONT_DIR, face.file));
        expect({ font: font.id, file: face.file, sha256: sha256(bytes) }).toEqual({
          font: font.id,
          file: face.file,
          sha256: face.sha256,
        });
      }
    }
  });

  it('파일은 woff2이고 100KB 이상이다(깨진 다운로드 방지)', async () => {
    for (const font of BUNDLED_FONTS) {
      for (const face of font.faces) {
        const bytes = await readFile(join(FONT_DIR, face.file));
        expect(bytes.subarray(0, 4).toString('latin1')).toBe('wOF2');
        expect((await stat(join(FONT_DIR, face.file))).size).toBeGreaterThan(100 * 1024);
      }
    }
  });

  it('라이선스 고지가 함께 들어 있고 SIL OFL 전문이다', async () => {
    for (const font of BUNDLED_FONTS) {
      expect(font.license).toBe('SIL OFL 1.1');
      const text = await readFile(join(FONT_DIR, font.licenseFile), 'utf8');
      expect(text).toContain('SIL OPEN FONT LICENSE');
      expect(text.length).toBeGreaterThan(1000);
    }
  });

  it('화면에 보여 줄 이름·용도·출처가 비어 있지 않다', () => {
    for (const font of BUNDLED_FONTS) {
      expect(font.label.trim().length).toBeGreaterThan(0);
      expect(font.use.trim().length).toBeGreaterThan(0);
      expect(font.source.trim().length).toBeGreaterThan(0);
      expect(font.note.trim().length).toBeGreaterThan(0);
    }
    expect(FONT_CHOICES.map((choice) => choice.id)).toEqual(BUNDLED_FONTS.map((font) => font.id));
  });
});

describe('폰트 선택 해석', () => {
  it('id로도 family로도 찾고, 없는 값은 조용히 넘기지 않는다', () => {
    expect(requireBundledFont('jua').family).toBe('Jua');
    expect(requireBundledFont('Jua').id).toBe('jua');
    expect(getBundledFont('nope')).toBeUndefined();
    expect(() => requireBundledFont('nope')).toThrow(/번들에 없는 폰트/);
  });

  it('스택은 선택 가족 → Pretendard → 시스템 순서다', () => {
    const jua = requireBundledFont('jua');
    const stack = fontStackFor(jua);
    expect(stack.startsWith('"Jua", "Pretendard"')).toBe(true);
    expect(stack).toContain('system-ui');
    // 기본 폰트는 자기 자신을 두 번 넣지 않는다.
    expect(fontStackFor(DEFAULT_FONT).match(/Pretendard/g)).toHaveLength(1);
    expect(fontStackForId(undefined)).toBe(fontStackFor(DEFAULT_FONT));
  });

  it('@font-face 규칙이 얼굴마다 파일·굵기를 담는다', () => {
    const gowun = requireBundledFont('gowun-batang');
    const css = fontFaceCss(gowun);
    expect(css).toContain('font-family: "Gowun Batang"');
    for (const face of gowun.faces) {
      expect(css).toContain(`fonts/${face.file}`);
      expect(css).toContain(`font-weight: ${face.weight}`);
    }
    // 단일 굵기 디스플레이 폰트는 범위로 선언해 가짜 굵기 합성을 피한다.
    expect(fontFaceCss(requireBundledFont('jua'))).toContain('font-weight: 400 900');
  });

  it('문서의 폰트 참조는 가족·파일·해시 세 값이 모두 같아야 통과한다', () => {
    const jua = requireBundledFont('jua');
    const face = primaryFace(jua);
    const ref = { family: jua.family, file: face.file, sha256: face.sha256 };
    expect(matchesBundledFont(ref)).toBe(true);
    expect(resolveBundledFont(ref).id).toBe('jua');
    expect(matchesBundledFont({ ...ref, sha256: 'a'.repeat(64) })).toBe(false);
    expect(matchesBundledFont({ ...ref, file: 'Other.woff2' })).toBe(false);
    expect(() => resolveBundledFont({ ...ref, sha256: 'a'.repeat(64) })).toThrow(/글자 폭/);
    expect(() => resolveBundledFont({ ...ref, family: 'Noto Sans KR' })).toThrow(/번들에 없는 폰트/);
  });
});

describe('타임라인·캔버스까지 전달', () => {
  const cuts = [
    makeCut({ kind: 'placeholder', caption: '주방 수납 프레임', note: '설명', durationSec: 3 }),
    makeCut({ kind: 'placeholder', caption: '두 번째 컷', note: '설명', durationSec: 3 }),
  ];

  function build(font?: string) {
    return buildTimelineDocument({
      cuts,
      settings: { handle: '@shye', badge: '주방 수납', disclosure: 'none', bgm: 'calm', volume: 0.4, font },
      projectId: 'prj_font',
      createdAt: '2026-12-04T02:00:00.000Z',
    });
  }

  it('settings.font를 세 값(가족·파일·해시)으로 문서에 적고 그대로 복원한다', () => {
    const doc = build('jua');
    const jua = requireBundledFont('jua');
    const face = primaryFace(jua);
    expect(doc.theme.font).toEqual({ family: 'Jua', file: face.file, sha256: face.sha256 });
    expect(parseTimelineDocument(doc).theme.font).toEqual(doc.theme.font);
    expect(deserializeTimeline(doc).settings.font).toBe('jua');
    // 폰트를 지정하지 않은 문서는 기본 폰트로 돌아온다.
    expect(build().theme.font.family).toBe(DEFAULT_FONT.family);
    expect(() => build('nope')).not.toThrow();
    expect(build('nope').theme.font.family).toBe(DEFAULT_FONT.family);
  });

  it('폰트가 다르면 지문도 다르다(캐시가 다른 폰트를 재사용하지 않는다)', () => {
    const a = timelineFingerprint(build('jua'));
    const b = timelineFingerprint(build('gowun-batang'));
    const c = timelineFingerprint(build('jua'));
    expect(a).not.toBe(b);
    expect(a).toBe(c);
  });

  it('drawFrame이 고른 폰트 스택으로 자막을 그린다', () => {
    const stack = fontStackFor(requireBundledFont('galmuri11'));
    const paint = new RecordingPaint();
    drawFrame(paint, spec({ fontStack: stack }));
    const caption = paint.texts.find((entry) => entry.text.includes('주방 수납 프레임'));
    expect(caption).toBeTruthy();
    expect(caption!.font.endsWith(stack)).toBe(true);
    expect(caption!.font.startsWith('700 ')).toBe(true);
    expect(caption!.font).toContain('"Galmuri11"');
    expect(caption!.font).toContain('"Pretendard"');
  });

  it('fontStack을 주지 않으면 기본 스택으로 그린다', () => {
    const paint = new RecordingPaint();
    drawFrame(paint, spec());
    const caption = paint.texts.find((entry) => entry.text.includes('주방 수납 프레임'));
    expect(caption!.font).toContain('"Pretendard"');
    expect(caption!.font).not.toContain('Galmuri11');
  });
});
