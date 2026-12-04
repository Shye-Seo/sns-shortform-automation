# 정밀 렌더(프레임 고정) — 1단계 구현 노트

- 작성일: 2026-12-03
- 구현 범위: PoC(`work/2ho-frame-renderer-poc.md`) §7-1의 **P1·P2·P3**(직렬화·자산 매니페스트·프레임 렌더 1편) + **P5 일부**(결정성 측정)
- 기본값은 그대로 **브라우저 실시간 녹화(MediaRecorder)** 다. 이 문서가 설명하는 경로는 사용자가
  "프레임 고정"을 **명시적으로 고를 때만** 쓰는 옵션이다.

## 1. 한 장 요약

| 질문 | 답 (2026-12-03 실측) |
| --- | --- |
| 같은 번들을 두 번 렌더하면 같은 파일이 나오나 | **예.** 두 번의 CLI 실행이 만든 MP4의 sha256이 동일(`40eeec41…`) |
| 프레임이 흔들리지 않나 | **아니오.** 프레임 0·180·359의 JPEG sha256이 3회 모두 동일 |
| 4컷 12초를 2코어에서 얼마나 걸리나 | **47~52초**(131~144ms/프레임). 캡처 113~126ms, ffmpeg 전달 7~8ms |
| 병목은 어디인가 | **캔버스 → JPEG**(headless Chromium). 인코더는 대기 시간의 6% 수준 |
| 화질·규격은 | 1080×1920 · 30fps · 360프레임 · 12.000초 · H.264 High `yuv420p(tv, bt709)` + AAC 48k mono · 1.55MB |
| 사진은 어디로 가나 | 편집기가 ZIP으로 묶기만 한다. **사용자가 그 ZIP을 렌더 머신에 넘길 때만** 이동 |

## 2. 구조

```
[브라우저 편집기]                         [렌더 머신 (Node)]
컷 편집
 └ "렌더 번들 만들기"
     ├ timeline.json   (컷·시간·자막·전환·BGM·인코더 설정)
     ├ assets/<sha256>.<ext>  (사진·영상 원본, 내용 주소)
     └ assets/index.json · README.txt
        ── ZIP 하나 ──▶  npm run render:creator -- --bundle bundle.zip --out out.mp4
                              │
                         1) ZIP/폴더 읽기 → 자산 해시 대조(불일치 = 영구 실패)
                         2) 127.0.0.1 정적 서버 (페이지·타임라인·자산·폰트)
                         3) headless Chromium 1개 (CDP, puppeteer 없음)
                              render.html?timeline=/timeline.json
                              for k in 0..N-1: captureFrame(k) → JPEG(base64)
                         4) ffmpeg: image2pipe(JPEG) + BGM WAV → libx264 + aac
                         5) 길이·해상도 검증 + sha256·프레임 지문 기록
```

### 왜 이렇게 나눴나

- **렌더 페이지는 편집기 UI를 로드하지 않는다.** `web/render/entry.ts`는 `render.ts`·`timeline.ts`·
  `deterministic.ts`만 번들한다(193KB). 화면과 파일이 같은 `drawFrame`을 쓰는 성질은 그대로 유지된다.
- **프레임은 파이프로 흘린다.** PNG 시퀀스를 디스크에 쌓으면 12초 영상이 500MB가 되어 동시 렌더 수를
  디스크가 정하게 된다. JPEG(q0.92)는 장면당 98~140KB, ffmpeg가 바로 디코드한다.
- **ffmpeg는 스레드 1개가 기본.** 2코어 컨테이너에서 aac/x264 스레드가 프로세스 한도에 걸렸고,
  스레드를 늘리면 바이트 재현성이 흔들릴 수 있다. `--threads N`으로 올릴 수 있다.

## 3. 실행

```bash
npm run build:render                     # web/render/out/{render.html,render.js}
npm run render:creator -- --bundle <zip|폴더> --out out.mp4 [--json metrics.json]

# Chromium/ffmpeg를 자동 탐색하지 못할 때
CHROME_PATH=/경로/chrome FFMPEG_PATH=/경로/ffmpeg npm run render:creator -- --bundle ... --out ...
```

| 옵션 | 기본 | 설명 |
| --- | --- | --- |
| `--quality` | 0.92 | 캔버스 JPEG 품질(최종 화질은 x264 CRF가 정한다) |
| `--threads` | 1 | x264 스레드. 1이면 바이트 재현성 우선 |
| `--no-audio` | - | 오디오 트랙 없이 렌더 |
| `--json` | - | 해시·프레임 지문·단계별 시간을 JSON으로 저장 |
| `--no-sandbox` | 자동 | 샌드박스가 막힌 컨테이너에서 자동으로 한 번 재시도한다 |

환경변수 없이 돌리려면 `CHROME_PATH`(Chromium/Chrome 실행 파일)와 `FFMPEG_PATH`(libx264 포함 ffmpeg)만 있으면 된다.
컨테이너에서 Chromium이 `libnspr4` 등을 못 찾으면 배포판 패키지를 설치해야 한다(이 검증 환경은 데비안 13 패키지를
로컬로 풀어 `LD_LIBRARY_PATH`로 연결했다).

## 4. 결정성 계약 (구현된 것)

| 규칙 | 어디에 있나 |
| --- | --- |
| **R1. 시간은 프레임 번호에서만** — `frame → timeSec = frame/fps`, 렌더 중 시계를 읽지 않음 | `web/model/creator/deterministic.ts` |
| **R2. 반올림은 한 곳** — 문서 초는 소수 셋째 자리, 경계는 `round(sec*fps)` 한 번 | `frameOf()`, `serialize.ts` |
| **R3. 자산은 내용 주소만** — `sha256:<hex>`, 렌더 시 네트워크 없음(로컬 서버) | `assets.ts`, `bundle.ts` |
| **R4. 폰트는 번들 안에서 고른 한 가족** — Pretendard·Jua·Gowun Batang·Galmuri11(매니페스트의 모든 얼굴 sha256 전수 대조). 문서의 `theme.font`가 가족·파일·해시로 그 얼굴을 가리키고, 드문 음절은 번들 Pretendard가 그린다 | `fonts.ts`, `render.ts`, `entry.ts` |
| **R5. 색은 sRGB 고정** — 캔버스 `alpha:false, colorSpace:'srgb'`, 출력은 full→tv 변환 + bt709 태그 | `entry.ts`, `ffmpeg.ts` |
| **R6. 인코더 설정 고정** — `libx264 -preset medium -crf 18 -profile:v high -level 4.0 -pix_fmt yuv420p`, `-map_metadata -1 -fflags +bitexact`, `-t`로 길이 고정 | `ffmpeg.ts` |
| **R7. 지문** — `sha256(정규화한 timeline)`(id·작성 시각·컷 이름 제외). 폰트는 `theme.font`(가족·파일·해시)로 지문에 들어가므로 폰트를 바꾸면 지문도 바뀐다 | `timelineFingerprint()` |

지문이 같은데 결과가 다르면 그 원인은 **엔진 버전**(Chromium/ffmpeg)이다. 그래서 `--json` 결과에
`engine.chrome`·`engine.ffmpeg`·`engine.font`를 함께 남긴다.

## 5. 실측 (2026-12-03 · 2 vCPU / 2.5GB · Debian 13)

측정 환경: HeadlessChrome 158.0.8127.18, ffmpeg n9.0.2 (libx264), Pretendard 1.3.9.

샘플: 4컷 = 사진 2장(1200×1600) + 영상 1개(720×1280, H.264, 3초) + 빈 컷 1개, 각 3초, 전환 0.4초, BGM `calm`.

| 항목 | 값 |
| --- | --- |
| 타임라인 | 4컷 · 12.00초 · 360프레임 · 30fps |
| timeline.json | 4,618B (자산 3개 선언) |
| 번들 크기 | 사진 48KB+50KB, 영상 1.03MB |
| 결과 | 1,623,125B · 12.000초 · 1080×1920 · H.264 High + AAC |
| 렌더 시간 | 47.2초 / 51.7초 (두 번) · 131.2 / 143.5 ms/프레임 |
| 그중 캡처(캔버스→JPEG) | 113.5 / 126.3 ms/프레임 |
| 그중 ffmpeg 전달 | 8.0 / 6.7 ms/프레임 |
| 시작 단계 | verify 43ms · prepare 19ms · server 6ms · browser 808ms · audio 107ms · probe 82ms |
| 프레임 지문(0/180/359) | `9663e85d…` / `f6d9eaf5…` / `5a941971…` — 3회 동일 |
| MP4 sha256 | `40eeec41114ddc72b3f0021525601be164175575f6bd7048ed9649f393a67f40` — 두 번 동일 |
| 폰트 | Pretendard 1.3.9 — `document.fonts.check` + 같은 문장을 Pretendard/일반 sans로 재어 폭이 다른지 비교(대체되면 렌더 중단). 다른 가족을 고르면 같은 방식으로 그 가족을 잰다 |

읽는 법: PoC는 Windows Chrome에서 JPEG 49.8ms를 쟀지만, 이 환경의 headless 캡처는 **113~126ms**였다.
화질 손실이 거의 없는 대신 느리다. 12초 영상 47초는 실시간 녹화(12초)보다 4배 느리므로, 이 경로는
"더 빠른 렌더"가 아니라 **같은 결과 + 탭을 닫아도 됨 + 예약·병렬**로 팔아야 한다(PoC §6-2의 결론 그대로).

## 6. 실패 분류

| 상황 | 코드 | 재시도 |
| --- | --- | --- |
| timeline.json 스키마·버전 위반 | `invalid_timeline` | 금지 |
| 자산 파일 없음 | `asset_missing` | 금지 |
| 자산 해시 불일치(파일 교체·ZIP 손상) | `asset_hash_mismatch` | 금지 |
| 렌더 페이지 미빌드 | `render_page_missing` | 금지 |
| Chromium 없음 | `browser_missing` | 금지 |
| 폰트 매니페스트/파일 불일치 | `font_unavailable` | 금지 |
| ffmpeg 없음(ENOENT) | `ffmpeg_missing` | 금지 |
| ffmpeg 비정상 종료·시작 실패(EAGAIN 등) | `ffmpeg_failed` | 허용 |
| 결과 길이·해상도 불일치 | `output_invalid` | 금지 |
| 페이지 준비 시간 초과·프레임 캡처 실패 | `timeout` / `frame_capture_failed` | 허용 |

## 7. 남은 일 (다음 단계)

1. **큐 연결(P4)** — `JobKind`에 `creator-render`를 추가하고 `WorkerPool`에 얹기. 지금은 CLI 단발 실행이다.
2. **자산 보관·삭제** — 서버에 올리는 경로를 만들 때 렌더 후 7일 삭제·즉시 삭제 API가 같이 있어야 한다(PoC §8-1).
   지금은 사용자가 만든 ZIP만 있으므로 서버 보관이 없다.
3. **영상 컷 정확도** — 현재 `currentTime` seek + `requestVideoFrameCallback`. 이 환경에서는 3회 프레임 지문이
   같았지만, 컷 경계에서 ±1프레임 여지는 남는다(PoC §8-5). 정확도가 중요한 컷만 ffmpeg 프레임 추출로 전환한다.
4. **WebCodecs 경로(B안)** — 캡처가 병목이므로 `VideoEncoder`가 있으면 프레임당 60ms대까지 내려갈 수 있다.
   단, 리눅스 Chromium은 빌드에 따라 H.264 인코더가 없다(이 환경의 headless shell은 `VideoEncoder` 자체가 없음).
5. **병렬 렌더** — `planRenderChunks`로 한 편을 2~4조각으로 나눠 concat. 처리량 2~3배(PoC §7-3).

## 8. 손댄 파일

| 구분 | 파일 |
| --- | --- |
| 신규(웹) | `web/model/creator/{timeline.schema,serialize,assets,deterministic,fonts,renderBundle}.ts`, `web/render/{entry.ts,index.html}`, `web/render/fonts/*`, `web/build-render.mjs` |
| 신규(Node) | `src/services/creator-render/{errors,timeline,bundle,audio,ffmpeg,server,browser,render,cli,index}.ts` |
| 수정 | `web/panels/CreatorStudioPanel.tsx`(모드·번들), `web/panels/creator/ExportCard.tsx`(모드 UI), `web/styles.css`, `package.json`(스크립트), `.gitignore` |
| 폰트 확장 | `web/render/fonts/*`(woff2 4가족 + 라이선스 4종 + `font-manifest.json`) · `web/model/creator/fonts.ts`(가족·얼굴·스택·해시 검증) · `web/render/entry.ts`(FontFace 다중 등록 + Pretendard 폴백) · `web/build.mjs`(`docs/fonts` 복사) |
| 손대지 않음 | `timeline.ts`, `videoExport.ts`, `videoCompositor.ts` — 미리보기·녹화·카드뉴스·정밀 렌더가 같은 그리기 함수(`drawFrame`·`drawCard`)를 쓴다(둘 다 `fontStack` 하나만 받는다) |
| 테스트 | `tests/creatorSerialize.test.ts`(17) · `creatorDeterministic.test.ts`(14) · `creatorRenderPipeline.test.ts`(23) · `creatorFonts.test.ts`(13) · `creatorRenderE2E.test.ts`(1, 환경변수로 켬) · `creatorPanel.test.tsx`(+3) |

## 9. 번들 폰트와 라이선스

자막 폰트는 네 가족이고, 모두 **SIL Open Font License 1.1**이라 이 저장소와 함께 재배포할 수 있다.
파일은 `web/render/fonts/`, 해시·출처·수록 범위는 `font-manifest.json`, 라이선스 전문은 같은 폴더에 있다.

| 폰트 | 파일 | 용도 | 출처 |
| --- | --- | --- | --- |
| Pretendard 1.3.9 (가변 45~930) | `PretendardVariable.woff2` | 기본 고딕 · 정보 전달형 자막·카드뉴스 | npm `pretendard@1.3.9` |
| Jua (400~900 한 얼굴) | `Jua-Regular.woff2` | 예능·타이틀 · 큰 자막과 후킹 문장 | Google Fonts `ofl/jua` |
| Gowun Batang (400·700) | `GowunBatang-{Regular,Bold}.woff2` | 감성 브이로그 · 명조 자막 | npm `@fontsource/gowun-batang@5.3.0` |
| Galmuri11 (400·700) | `Galmuri11{,-Bold}.woff2` | 레트로 도트 · Y2K·게임 감성 | github.com/quiple/galmuri |

- 편집기(`CreatorStudioPanel`)의 `3 · 문구 · 브랜드 → 자막 폰트`에서 고른다. 고른 가족은 미리보기·실시간 녹화·카드뉴스·정밀 렌더에 모두 적용된다.
- 렌더 쪽은 `renderTimeline`이 매니페스트의 **모든 얼굴** sha256을 디스크 파일과 대조한 뒤 시작한다. 문서가 가리키는 가족·파일·해시가 한 얼굴과 다르면 `font_unavailable`(재시도 금지)로 멈춘다.
- 스택은 `"고른 가족", "Pretendard", 시스템`. Jua는 KS X 1001 2,367자만 담아 드문 음절이 나오는데, 그 글자는 시스템 폰트가 아니라 번들 Pretendard가 그려 PC마다 폭이 달라지지 않는다(Jua·Galmuri11 매니페스트 `note` 참조).
- Pretendard GOV는 별도 저작권이라 쓰지 않았다.
