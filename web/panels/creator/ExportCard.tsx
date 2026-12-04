import { Button, Pill } from '../../ui';
import { formatBytes } from '../../model/creator/media';

/**
 * 4단계: 내보내기.
 *
 * 영상은 실시간으로 녹화되므로 진행률이 곧 남은 시간이다. 끝나면 파일 크기와
 * 코덱을 적고, 결과를 <video>로 바로 재생해 "진짜 영상인지" 확인하게 한다.
 * 카드뉴스는 4:5 PNG 미리보기와 ZIP을 함께 준다.
 */

export type RenderState = 'idle' | 'rendering' | 'done' | 'error';
export type CardState = 'idle' | 'working' | 'done';

/**
 * 영상 저장 방식. 'live'는 이 브라우저에서 실시간 녹화(기본값, 사진이 서버로
 * 가지 않는다), 'precise'는 프레임 고정 렌더 번들을 만들어 ffmpeg CLI에 넘긴다.
 */
export type RenderMode = 'live' | 'precise';

export interface PreciseState {
  state: 'idle' | 'working' | 'done' | 'error';
  message?: string;
  fingerprint?: string;
  bytes?: number;
  name?: string;
  /** 컷·길이·자산 수 요약. */
  summary?: string;
  /** 원본을 읽지 못해 자산 없이 남은 컷 수. */
  skipped?: number;
}

export interface ExportCardProps {
  totalSec: number;
  cutCount: number;
  codecText: string | null;
  renderMode: RenderMode;
  onRenderMode: (mode: RenderMode) => void;
  renderState: RenderState;
  renderProgress: number;
  renderError: string;
  video: { url: string; name: string; bytes: number; mime: string; label: string } | null;
  onRender: () => void;
  onDownloadVideo: () => void;
  precise: PreciseState;
  onPrepareBundle: () => void;
  onDownloadBundle: () => void;
  cardState: CardState;
  cards: Array<{ name: string; url: string; bytes: number }>;
  onGenerateCards: () => void;
  onDownloadCards: () => void;
  onDownloadCard: (index: number) => void;
  caption: string;
  onCopyCaption: () => void;
  copied: boolean;
}

export function ExportCard(props: ExportCardProps) {
  const {
    totalSec,
    cutCount,
    codecText,
    renderMode,
    onRenderMode,
    renderState,
    renderProgress,
    renderError,
    video,
    onRender,
    onDownloadVideo,
    precise,
    onPrepareBundle,
    onDownloadBundle,
    cardState,
    cards,
    onGenerateCards,
    onDownloadCards,
    onDownloadCard,
    caption,
    onCopyCaption,
    copied,
  } = props;
  const rendering = renderState === 'rendering';

  return (
    <div className="stack" style={{ gap: 20 }}>
      <div>
        <div className="section-title">
          숏폼 영상 (9:16)
          <span className="section-note">
            {cutCount}컷 · {totalSec.toFixed(1)}초 · {renderMode === 'live' ? '실시간 녹화' : '프레임 고정 렌더'}
          </span>
        </div>

        <div className="mode-row" data-testid="creator-render-mode">
          <span className="small muted">저장 방식</span>
          <button
            type="button"
            className={renderMode === 'live' ? 'chip active' : 'chip'}
            onClick={() => onRenderMode('live')}
            data-testid="creator-mode-live"
          >
            실시간 녹화<span className="chip-sub">기본 · 브라우저</span>
          </button>
          <button
            type="button"
            className={renderMode === 'precise' ? 'chip active' : 'chip'}
            onClick={() => onRenderMode('precise')}
            data-testid="creator-mode-precise"
          >
            프레임 고정<span className="chip-sub">정밀 · FFmpeg</span>
          </button>
        </div>

        {renderMode === 'live' ? (
          <>
            <div className="row between" style={{ marginBottom: 10 }}>
              <span className="small muted">{codecText ?? '코덱 확인 중…'}</span>
              <Button primary onClick={onRender} disabled={rendering || cutCount === 0} testId="creator-render">
                {rendering ? `렌더링 ${Math.round(renderProgress * 100)}%` : renderState === 'done' ? '다시 렌더링' : '영상 렌더링'}
              </Button>
            </div>

            {rendering ? (
              <div className="render-progress" role="progressbar" aria-valuenow={Math.round(renderProgress * 100)} aria-valuemin={0} aria-valuemax={100}>
                <span style={{ width: `${Math.round(renderProgress * 100)}%` }} />
              </div>
            ) : null}

            {renderState === 'error' ? (
              <p className="notice bad" role="alert">
                {renderError}
              </p>
            ) : null}

            {video ? (
              <div className="render-result" data-testid="creator-render-result">
                <video src={video.url} className="render-video" controls playsInline preload="metadata" />
                <div className="render-meta">
                  <strong>{video.name}</strong>
                  <span className="small muted">
                    {formatBytes(video.bytes)} · {video.mime} · {video.label}
                  </span>
                  <Button small onClick={onDownloadVideo}>
                    다운로드
                  </Button>
                </div>
              </div>
            ) : (
              <p className="note" style={{ marginBottom: 0 }}>
                브라우저가 캔버스를 그리는 동안 MediaRecorder로 담습니다. 녹화 중에는 미리보기 화면이 실제 렌더 화면이 됩니다.
              </p>
            )}
          </>
        ) : (
          <div className="precise-panel" data-testid="creator-precise-panel">
            <p className="note" style={{ marginTop: 0 }}>
              프레임 번호로 정확히 그리고 <strong>ffmpeg</strong>가 H.264 MP4로 합성합니다. 이 버튼은 렌더가 아니라
              <strong> 렌더 번들</strong>(timeline.json + 사진 원본)을 만듭니다. 같은 번들은 같은 지문으로 렌더됩니다.
            </p>
            <div className="row between" style={{ marginBottom: 10 }}>
              <span className="small muted">
                {precise.state === 'done' ? precise.summary ?? '' : '사진은 ZIP으로 묶기만 하고, 넘길 때만 이동합니다'}
              </span>
              <Button
                small
                primary
                onClick={onPrepareBundle}
                disabled={precise.state === 'working' || cutCount === 0}
                testId="creator-precise-bundle"
              >
                {precise.state === 'working' ? '번들 만드는 중…' : precise.state === 'done' ? '다시 만들기' : '렌더 번들 만들기'}
              </Button>
            </div>

            {precise.state === 'error' ? (
              <p className="notice bad" role="alert">
                {precise.message ?? '번들을 만들지 못했습니다.'}
              </p>
            ) : null}

            {precise.state === 'done' ? (
              <div className="precise-result" data-testid="creator-precise-result">
                <div className="render-meta">
                  <strong>{precise.name}</strong>
                  <span className="small muted">{precise.bytes ? formatBytes(precise.bytes) : ''} · ZIP</span>
                  <span className="fingerprint" title="같은 지문이면 같은 렌더입니다">
                    지문 {precise.fingerprint}
                  </span>
                  {precise.skipped ? (
                    <span className="small muted">원본을 읽지 못한 컷 {precise.skipped}개는 자산 없이 들어갔습니다</span>
                  ) : null}
                  <Button small onClick={onDownloadBundle}>
                    ZIP 내려받기
                  </Button>
                </div>
                <code className="cmd">npm run render:creator -- --bundle &lt;내려받은.zip&gt; --out out.mp4</code>
              </div>
            ) : (
              <p className="note" style={{ marginBottom: 0 }}>
                준비: <code className="cmd-inline">npm run build:render</code> 후 저장소에서 위 명령을 실행합니다.
                Chromium·ffmpeg는 <code className="cmd-inline">CHROME_PATH</code>·<code className="cmd-inline">FFMPEG_PATH</code>로 지정할 수 있습니다.
              </p>
            )}

            <p className="note" style={{ marginBottom: 0 }}>
              기본값은 실시간 녹화입니다 — 프레임 고정 렌더는 사진 원본이 렌더 머신으로 가는 대신, 프레임 수·길이·해시가
              고정된 파일을 만듭니다.
            </p>
          </div>
        )}
      </div>

      <div className="divider" />

      <div>
        <div className="section-title">
          인스타 카드뉴스 (4:5)
          <span className="section-note">1080 × 1350 · 컷마다 한 장</span>
        </div>
        <div className="row between" style={{ marginBottom: 10 }}>
          <span className="small muted">
            {cards.length > 0 ? `${cards.length}장 · ${formatBytes(cards.reduce((sum, card) => sum + card.bytes, 0))}` : '사진과 한 줄 카피로 카드 세트를 만듭니다'}
          </span>
          <div className="row" style={{ gap: 8 }}>
            <Button small onClick={onGenerateCards} disabled={cardState === 'working' || cutCount === 0} testId="creator-cards">
              {cardState === 'working' ? '만드는 중…' : cards.length > 0 ? '다시 만들기' : '카드뉴스 만들기'}
            </Button>
            <Button small primary onClick={onDownloadCards} disabled={cards.length === 0}>
              ZIP 다운로드
            </Button>
          </div>
        </div>

        {cards.length > 0 ? (
          <div className="card-gallery" data-testid="creator-card-gallery">
            {cards.map((card, index) => (
              <button key={card.name} type="button" className="card-item" onClick={() => onDownloadCard(index)} title={`${card.name} 내려받기`}>
                <img src={card.url} alt={`카드뉴스 ${index + 1}`} />
                <span>{formatBytes(card.bytes)}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div className="divider" />

      <div>
        <div className="section-title">
          게시물 캡션
          <span className="section-note">
            {caption.includes('쿠팡파트너스') || caption.includes('제공받아') || caption.includes('원고료') || caption.includes('직접 구매')
              ? '공정위 문구 포함'
              : '공정위 문구는 위에서 고르면 자동으로 들어갑니다'}
          </span>
        </div>
        <textarea className="caption-out" readOnly value={caption} rows={5} data-testid="creator-caption" />
        <div className="row between" style={{ marginTop: 8 }}>
          <span className="small muted">{caption.length}자 / 2,200자</span>
          <Button small onClick={onCopyCaption} data-testid="creator-copy-caption">
            {copied ? '복사했습니다' : '캡션 복사'}
          </Button>
        </div>
      </div>

      <div className="row between">
        <Pill tone="ok">파일은 이 브라우저에서만 만들어집니다</Pill>
        <span className="small muted">업로드·녹화·압축 모두 로컬</span>
      </div>
    </div>
  );
}
