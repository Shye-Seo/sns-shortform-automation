import { z } from 'zod';
import { ASSET_ID_PATTERN, type AssetDescriptor } from './assets';

/**
 * `timeline.json` 스키마 — 렌더러의 유일한 입력.
 *
 * 원칙(PoC §4-2):
 *  - 시간은 문서에 소수 셋째 자리까지 저장하고, 렌더 중에는 다시 반올림하지 않는다.
 *  - 자산은 내용 주소(sha256)로만 참조하고, 렌더 시점에 네트워크를 쓰지 않는다.
 *  - fps·전환 길이·인코더 설정처럼 결과를 바꾸는 값은 문서에 남긴다(fingerprint 입력).
 *
 * 여기서는 "모양"만 검증하고, 클립이 끊기지 않는지·자산이 모두 있는지 같은
 * 의미 검증은 `superRefine`과 `serialize.ts`가 맡는다.
 */

export const TIMELINE_VERSION = 'shortform.timeline/1' as const;

/** 렌더 결과를 바꾸는 폰트는 문서마다 가족 한 개다. 파일 해시를 문서에 박아 PC가 달라져도 같은 글꼴을 쓰게 한다. */
export const TIMELINE_FONT = {
  family: 'Pretendard',
  file: 'PretendardVariable.woff2',
  license: 'SIL OFL 1.1',
} as const;

export const MEDIA_KINDS = ['image', 'video', 'placeholder'] as const;
export const ASSET_KINDS = ['image', 'video', 'audio'] as const;
export const ASSET_ROLES = ['media', 'poster', 'bgm'] as const;

const assetIdSchema = z
  .string()
  .regex(ASSET_ID_PATTERN, 'asset id는 sha256:<64 hex> 형식이어야 합니다');
const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, '색은 #RRGGBB 형식이어야 합니다');

export const timelineAssetSchema = z.object({
  id: assetIdSchema,
  kind: z.enum(ASSET_KINDS),
  role: z.enum(ASSET_ROLES),
  mime: z.string().min(1).max(120),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  bytes: z.number().int().nonnegative(),
  durationSec: z.number().nonnegative().nullable(),
  name: z.string().max(200).optional(),
});

export const timelineCanvasSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().int().min(1).max(60),
  /** 컷 사이 전환(겹침) 길이. 컷 길이는 줄이지 않는다. */
  transitionSec: z.number().min(0).max(2),
  durationSec: z.number().positive(),
  frameCount: z.number().int().positive(),
  background: hexColorSchema,
});

export const timelineThemeSchema = z.object({
  handle: z.string().max(60),
  badge: z.string().max(60),
  disclosure: z.enum(['none', 'self', 'sponsored', 'paid', 'coupang']),
  font: z.object({
    family: z.string().min(1).max(60),
    file: z.string().min(1).max(120),
    sha256: z.string().regex(/^[0-9a-f]{64}$/, '폰트 해시는 64자 hex여야 합니다'),
  }),
  /** 스타일 프리셋 자리(v2). 지금은 항상 'default'. */
  preset: z.string().max(60).optional(),
});

export const timelineAudioSchema = z
  .object({
    bgm: z.object({
      kind: z.enum(['none', 'loop', 'file']),
      /** loop일 때 내장 루프 id. */
      id: z.enum(['upbeat', 'calm', 'lofi']).nullable(),
      /** file일 때 자산 id. */
      assetId: assetIdSchema.nullable(),
      volume: z.number().min(0).max(1),
    }),
  })
  .superRefine((audio, ctx) => {
    if (audio.bgm.kind === 'loop' && audio.bgm.id === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bgm', 'id'], message: 'loop BGM에는 id가 필요합니다' });
    }
    if (audio.bgm.kind === 'file' && audio.bgm.assetId === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bgm', 'assetId'], message: 'file BGM에는 자산이 필요합니다' });
    }
  });

export const timelineClipSchema = z
  .object({
    id: z.string().min(1).max(120),
    kind: z.enum(MEDIA_KINDS),
    startSec: z.number().nonnegative(),
    endSec: z.number().positive(),
    durationSec: z.number().positive().max(60),
    assetId: assetIdSchema.nullable(),
    posterAssetId: assetIdSchema.nullable().optional(),
    /** 컷이 들고 있는 원본 크기. 자산이 있으면 자산 값이 우선한다. */
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    kenBurns: z.enum(['none', 'in', 'out', 'left', 'right']),
    caption: z.string().max(400),
    note: z.string().max(2000),
    captionPosition: z.enum(['top', 'middle', 'bottom']),
    captionBackground: z.enum(['solid', 'band', 'outline']),
    transition: z.enum(['fade', 'cut', 'slide']),
    accent: hexColorSchema,
    trimStartSec: z.number().nonnegative(),
    videoDurationSec: z.number().positive().nullable(),
    /** 디버깅용 메타. 렌더 결과에는 영향이 없다. */
    meta: z
      .object({
        name: z.string().max(200),
        origin: z.enum(['upload', 'url', 'topic', 'sample']),
      })
      .optional(),
  })
  .superRefine((clip, ctx) => {
    if (Math.abs(clip.endSec - clip.startSec - clip.durationSec) > 0.002) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['durationSec'],
        message: 'durationSec이 endSec - startSec과 다릅니다',
      });
    }
    if (clip.kind !== 'placeholder' && clip.assetId === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['assetId'], message: '사진·영상 컷에는 자산이 필요합니다' });
    }
    if (clip.kind === 'video' && clip.videoDurationSec !== null && clip.trimStartSec >= clip.videoDurationSec) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['trimStartSec'], message: '자르기 시작이 영상 길이를 넘었습니다' });
    }
  });

export const timelineRenderSchema = z.object({
  container: z.literal('mp4'),
  /** H.264. level 4.0은 1080×1920@30을 담는다. */
  videoCodec: z.literal('h264'),
  videoBitrateKbps: z.number().int().min(500).max(50_000),
  audioCodec: z.literal('aac'),
  audioBitrateKbps: z.number().int().min(64).max(512),
  /** ffmpeg x264 설정. 여기 값이 바뀌면 fingerprint도 바뀐다. */
  crf: z.number().int().min(0).max(51),
  preset: z.enum(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow']),
  pixelFormat: z.literal('yuv420p'),
  faststart: z.boolean(),
});

export const timelineDocumentSchema = z
  .object({
    version: z.literal(TIMELINE_VERSION),
    id: z.string().min(1).max(120),
    createdAt: z.string().optional(),
    canvas: timelineCanvasSchema,
    theme: timelineThemeSchema,
    audio: timelineAudioSchema,
    assets: z.array(timelineAssetSchema).max(500),
    clips: z.array(timelineClipSchema).min(1).max(300),
    render: timelineRenderSchema,
  })
  .superRefine((doc, ctx) => {
    const tolerance = 0.002;
    if (Math.abs(doc.clips[0]!.startSec) > tolerance) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['clips', 0, 'startSec'], message: '첫 컷은 0초에서 시작해야 합니다' });
    }
    for (let index = 1; index < doc.clips.length; index += 1) {
      const previous = doc.clips[index - 1]!;
      const current = doc.clips[index]!;
      if (Math.abs(current.startSec - previous.endSec) > tolerance) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['clips', index, 'startSec'],
          message: `컷이 끊겼습니다(앞 컷 ${previous.endSec}초, 이 컷 ${current.startSec}초)`,
        });
      }
    }
    const last = doc.clips[doc.clips.length - 1]!;
    if (Math.abs(last.endSec - doc.canvas.durationSec) > tolerance) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['canvas', 'durationSec'],
        message: 'canvas.durationSec이 마지막 컷의 끝과 다릅니다',
      });
    }
    const expectedFrames = Math.max(1, Math.round(doc.canvas.durationSec * doc.canvas.fps));
    if (Math.abs(expectedFrames - doc.canvas.frameCount) > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['canvas', 'frameCount'],
        message: 'frameCount가 길이×fps와 다릅니다',
      });
    }

    const declared = new Set<string>();
    for (const [index, asset] of doc.assets.entries()) {
      if (declared.has(asset.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['assets', index, 'id'], message: '같은 자산이 두 번 들어 있습니다' });
      }
      declared.add(asset.id);
    }
    for (const [index, clip] of doc.clips.entries()) {
      if (clip.assetId !== null && !declared.has(clip.assetId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['clips', index, 'assetId'],
          message: 'assets[]에 없는 자산을 가리킵니다',
        });
      }
      if (clip.posterAssetId && !declared.has(clip.posterAssetId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['clips', index, 'posterAssetId'],
          message: 'assets[]에 없는 포스터를 가리킵니다',
        });
      }
    }
    const bgmAsset = doc.audio.bgm.assetId;
    if (bgmAsset !== null) {
      const asset = doc.assets.find((item) => item.id === bgmAsset);
      if (!asset) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['audio', 'bgm', 'assetId'], message: 'BGM 자산이 없습니다' });
      } else if (asset.kind !== 'audio') {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['audio', 'bgm', 'assetId'], message: 'BGM 자산이 오디오가 아닙니다' });
      }
    }
  });

export type TimelineAsset = z.infer<typeof timelineAssetSchema>;
export type TimelineCanvas = z.infer<typeof timelineCanvasSchema>;
export type TimelineTheme = z.infer<typeof timelineThemeSchema>;
export type TimelineAudio = z.infer<typeof timelineAudioSchema>;
export type TimelineClip = z.infer<typeof timelineClipSchema>;
export type TimelineRenderSettings = z.infer<typeof timelineRenderSchema>;
export type TimelineDocument = z.infer<typeof timelineDocumentSchema>;

/** 자산 항목이 스키마 모양과 맞는지(디스크에서 읽은 index.json 검증용). */
export type TimelineAssetDescriptor = TimelineAsset & AssetDescriptor;

export class TimelineDocumentError extends Error {
  readonly code: 'invalid_version' | 'invalid_document';

  constructor(code: TimelineDocumentError['code'], message: string) {
    super(message);
    this.name = 'TimelineDocumentError';
    this.code = code;
  }
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 6)
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
    .join(' / ');
}

/**
 * JSON(문자열 또는 객체) → 검증된 타임라인.
 *
 * 버전을 먼저 확인해 "옛 문서를 새 렌더러로 그리는" 사고를 막는다. 버전이 다르면
 * 재시도해도 결과가 같으므로 호출부는 이 오류를 영구 실패로 다뤄야 한다.
 */
export function parseTimelineDocument(input: unknown): TimelineDocument {
  let value: unknown = input;
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input);
    } catch {
      throw new TimelineDocumentError('invalid_document', 'timeline.json을 JSON으로 읽을 수 없습니다');
    }
  }
  if (typeof value !== 'object' || value === null) {
    throw new TimelineDocumentError('invalid_document', 'timeline.json이 객체가 아닙니다');
  }
  const version = (value as { version?: unknown }).version;
  if (version !== TIMELINE_VERSION) {
    throw new TimelineDocumentError(
      'invalid_version',
      `지원하지 않는 타임라인 버전입니다(받은 값: ${String(version)}, 기대: ${TIMELINE_VERSION})`,
    );
  }
  const parsed = timelineDocumentSchema.safeParse(value);
  if (!parsed.success) {
    throw new TimelineDocumentError('invalid_document', `타임라인 검증 실패 — ${formatIssues(parsed.error)}`);
  }
  return parsed.data;
}

/** 던지지 않고 결과를 돌려주는 형태(CLI가 오류 코드를 분류할 때). */
export function safeParseTimelineDocument(
  input: unknown,
): { ok: true; doc: TimelineDocument } | { ok: false; error: TimelineDocumentError } {
  try {
    return { ok: true, doc: parseTimelineDocument(input) };
  } catch (error) {
    if (error instanceof TimelineDocumentError) return { ok: false, error };
    return { ok: false, error: new TimelineDocumentError('invalid_document', error instanceof Error ? error.message : '알 수 없는 오류') };
  }
}
