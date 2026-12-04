import manifest from '../../render/fonts/font-manifest.json';

/**
 * 렌더·편집기가 함께 쓰는 번들 폰트 목록.
 *
 * 왜 저장소에 파일을 넣고 해시까지 비교하나: `FONT_STACK`이 시스템 폰트로 떨어지면
 * 같은 타임라인도 PC마다 글자 폭이 달라져 자막 줄바꿈이 바뀐다(그림은 맞는데 파일이
 * 다른 유일한 이유가 된다). 그래서 폰트 파일의 sha256을 매니페스트에 넣고, 렌더
 * 직전에 실제 파일 해시와 비교한다. 네 가족 모두 SIL OFL 1.1이라 소프트웨어와 함께
 * 재배포할 수 있다(고지 동봉).
 *
 * 폰트는 "가족(font)"과 "얼굴(face)"로 나뉜다. Jua처럼 굵기가 하나뿐인 폰트는 한
 * 얼굴이 400~900을 모두 맡고, 고운바탕·갈무리처럼 Regular/Bold가 따로 있는 폰트는
 * 얼굴 두 개를 등록한다. 타임라인 문서(`theme.font`)는 한 가족을 가리키고, 파일
 * 해시로 "이 저장소의 그 얼굴"임을 확인한다.
 */

export interface BundledFace {
  file: string;
  /** CSS font-weight 설명자. 단일 굵기 폰트는 "400 900"처럼 범위를 준다(가짜 굵기 합성 방지). */
  weight: string;
  sha256: string;
}

export interface BundledFont {
  id: string;
  family: string;
  /** 화면에 보이는 이름. */
  label: string;
  /** 어떤 자막에 어울리는지 한 줄. */
  use: string;
  style: 'sans' | 'display' | 'serif' | 'pixel';
  license: string;
  licenseFile: string;
  source: string;
  /** 글자 수록 범위 같은 주의. */
  note: string;
  faces: BundledFace[];
}

const manifestTyped = manifest as unknown as {
  defaultId: string;
  fallbackFamily: string;
  fonts: BundledFont[];
};

export const BUNDLED_FONTS: readonly BundledFont[] = manifestTyped.fonts;
export const DEFAULT_FONT_ID = manifestTyped.defaultId;
/** 번들 안에서 희귀 음절·빠진 글자를 받아 주는 가족. 항상 함께 로드한다. */
export const FALLBACK_FAMILY = manifestTyped.fallbackFamily;

const FALLBACK_STACK = '"Apple SD Gothic Neo", "Malgun Gothic", system-ui, sans-serif';

/** 화면 문구용 목록 — id·이름·용도만. */
export const FONT_CHOICES = BUNDLED_FONTS.map((font) => ({
  id: font.id,
  label: font.label,
  use: font.use,
  style: font.style,
}));

export function getBundledFont(id: string | null | undefined): BundledFont | undefined {
  if (!id) return undefined;
  return BUNDLED_FONTS.find((font) => font.id === id);
}

/** 없는 id는 조용히 기본값으로 넘기지 않고 바로 알린다(선택이 사라진 채 렌더되는 사고 방지). */
export function requireBundledFont(id: string | null | undefined): BundledFont {
  const font = getBundledFont(id) ?? BUNDLED_FONTS.find((item) => item.family === id);
  if (!font) {
    throw new Error(
      `번들에 없는 폰트입니다(${String(id)}). 쓸 수 있는 폰트: ${BUNDLED_FONTS.map((item) => item.id).join(', ')}`,
    );
  }
  return font;
}

export function findBundledFont(family: string): BundledFont | undefined {
  return BUNDLED_FONTS.find((font) => font.family === family);
}

/** 문서에 적는 대표 얼굴(첫 얼굴). */
export function primaryFace(font: BundledFont): BundledFace {
  const face = font.faces[0];
  if (!face) throw new Error(`폰트 ${font.id}에 파일이 없습니다`);
  return face;
}

export const DEFAULT_FONT = requireBundledFont(DEFAULT_FONT_ID);
export const FALLBACK_FONT = findBundledFont(FALLBACK_FAMILY) ?? DEFAULT_FONT;

/** 렌더 페이지가 폰트를 요청하는 경로. */
export function fontRoute(file: string, base = '/fonts'): string {
  return `${base}/${file}`;
}

/**
 * 캔버스에 넣을 font-family 스택.
 *
 * 선택한 가족 → 번들 Pretendard → 시스템. 두 번째를 번들 폰트로 두는 이유: Jua처럼
 * KS X 1001만 담은 폰트에서 드문 음절이 나와도 시스템 폰트(PC마다 다름)가 아니라
 * 저장소에 있는 Pretendard가 그려, 글자 폭이 PC마다 달라지지 않는다.
 */
export function fontStackFor(font: BundledFont): string {
  const families = [font.family];
  if (font.family !== FALLBACK_FONT.family) families.push(FALLBACK_FONT.family);
  return `${families.map((family) => `"${family}"`).join(', ')}, ${FALLBACK_STACK}`;
}

export function fontStackForId(id: string | null | undefined): string {
  return fontStackFor(getBundledFont(id) ?? DEFAULT_FONT);
}

/** 편집기 미리보기용 @font-face 규칙. 렌더 페이지는 FontFace API로 같은 파일을 쓴다. */
export function fontFaceCss(font: BundledFont, base = 'fonts'): string {
  return font.faces
    .map(
      (face) =>
        `@font-face {\n  font-family: "${font.family}";\n  src: url("${fontRoute(face.file, base)}") format("woff2");\n  font-weight: ${face.weight};\n  font-style: normal;\n  font-display: block;\n}`,
    )
    .join('\n');
}

/** 문서의 theme.font가 이 저장소의 한 얼굴과 정확히 같은지. */
export function matchesBundledFont(font: { family: string; file: string; sha256: string }): boolean {
  const entry = findBundledFont(font.family);
  if (!entry) return false;
  return entry.faces.some((face) => face.file === font.file && face.sha256 === font.sha256);
}

/** 문서의 폰트 참조 → 번들 항목. 다르면 어떤 얼굴이 있는지 알려 준다. */
export function resolveBundledFont(font: { family: string; file: string; sha256: string }): BundledFont {
  const entry = findBundledFont(font.family);
  if (!entry) {
    throw new Error(
      `타임라인이 번들에 없는 폰트를 요구합니다(${font.family}). 이 렌더러가 가진 폰트: ${BUNDLED_FONTS.map((item) => item.family).join(', ')}`,
    );
  }
  if (!matchesBundledFont(font)) {
    throw new Error(
      `타임라인의 폰트 파일이 번들(${entry.family})과 다릅니다(${font.file} / ${font.sha256.slice(0, 12)}…). 글자 폭이 PC마다 달라지므로 렌더를 멈춥니다.`,
    );
  }
  return entry;
}

export function assertBundledFont(font: { family: string; file: string; sha256: string }): void {
  resolveBundledFont(font);
}

/** 기본 폰트의 대표 얼굴 — `theme.font`의 기본값. */
export const BUNDLED_FONT = {
  family: DEFAULT_FONT.family,
  file: primaryFace(DEFAULT_FONT).file,
  sha256: primaryFace(DEFAULT_FONT).sha256,
  license: DEFAULT_FONT.license,
  licenseFile: DEFAULT_FONT.licenseFile,
} as const;

export const FONT_FAMILY_CSS = fontStackFor(DEFAULT_FONT);

export { manifestTyped as FONT_MANIFEST };
