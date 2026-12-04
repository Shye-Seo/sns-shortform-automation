/**
 * 렌더 실패의 분류 — 재시도해서 달라질 수 있는가.
 *
 * 큐(JobQueue)에 얹을 때 이 구분이 없으면 잘못된 타임라인 하나가 워커를 세 번
 * 돌게 만들고, 자산이 지워진 작업은 DLQ까지 가서 사람이 손으로 지워야 한다.
 * PoC §5-3의 표를 코드로 옮긴 것이다.
 */
export type CreatorRenderErrorCode =
  | 'invalid_timeline'
  | 'asset_missing'
  | 'asset_hash_mismatch'
  | 'render_page_missing'
  | 'browser_missing'
  | 'browser_failed'
  | 'font_unavailable'
  | 'frame_capture_failed'
  | 'ffmpeg_missing'
  | 'ffmpeg_failed'
  | 'output_invalid'
  | 'timeout'
  | 'cancelled';

const PERMANENT: ReadonlySet<CreatorRenderErrorCode> = new Set<CreatorRenderErrorCode>([
  'invalid_timeline',
  'asset_missing',
  'asset_hash_mismatch',
  'render_page_missing',
  'browser_missing',
  'font_unavailable',
  'ffmpeg_missing',
  'output_invalid',
]);

export class CreatorRenderError extends Error {
  readonly code: CreatorRenderErrorCode;
  /** false면 같은 입력으로 다시 돌려도 같은 실패다(재시도 금지). */
  readonly retryable: boolean;
  readonly detail: string | undefined;

  constructor(code: CreatorRenderErrorCode, message: string, options: { detail?: string; retryable?: boolean } = {}) {
    super(message);
    this.name = 'CreatorRenderError';
    this.code = code;
    this.retryable = options.retryable ?? !PERMANENT.has(code);
    this.detail = options.detail;
  }
}

/** 어떤 오류든 렌더 결과로 쓸 수 있는 형태로 정리한다(CLI·큐 공통). */
export function toRenderFailure(error: unknown): { code: CreatorRenderErrorCode; message: string; retryable: boolean; detail?: string } {
  if (error instanceof CreatorRenderError) {
    const failure: { code: CreatorRenderErrorCode; message: string; retryable: boolean; detail?: string } = {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
    };
    if (error.detail) failure.detail = error.detail;
    return failure;
  }
  return {
    code: 'browser_failed',
    message: error instanceof Error ? error.message : String(error),
    retryable: true,
  };
}
