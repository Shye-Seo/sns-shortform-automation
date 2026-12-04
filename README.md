# shortform-engine

숏폼 콘텐츠를 **대본 → 자막 → 9:16 인코딩 → 멀티 플랫폼 예약 발행**까지 자동화하고, 다수 테넌트의 대량 예약을 플랫폼 쿼터 안에서 안정적으로 처리하는 분산 배포 파이프라인입니다.

- **웹 데모** <https://shye-seo.github.io/sns-shortform-automation/> — 설치 없이 스튜디오·기획 루프 전체를 사용
- **스택** TypeScript · Node 20 · ffmpeg · Redis · PHP 8.2 · MySQL 8.0 · Meta Graph API · NCP SENS
- **검증** Vitest 812건 (커버리지 86.2%), PHPUnit 185건, 네트워크·ffmpeg 없이 전부 통과

<p>
  <a href="https://shye-seo.github.io/sns-shortform-automation/"><img alt="Live demo" src="https://img.shields.io/badge/live_demo-GitHub_Pages-1F6FEB?style=flat-square&logo=githubpages&logoColor=white" /></a>
  <img alt="Tests" src="https://img.shields.io/badge/Vitest-812-4C9A2A?style=flat-square&logo=vitest&logoColor=white" />
  <img alt="PHP" src="https://img.shields.io/badge/PHP-8.2-777BB4?style=flat-square&logo=php&logoColor=white" />
  <img alt="Redis" src="https://img.shields.io/badge/Redis-queue_adapter-DC382D?style=flat-square&logo=redis&logoColor=white" />
</p>

## 한눈에

| 항목 | 내용 |
| --- | --- |
| 해결하는 문제 | 숏폼 1편 90분 중 60분이 자막 싱크·더킹·인코딩·규격 검증 → 코드로 자동화 |
| 한 단계 더 | 영상 1편 제작이 아니라 **다수 테넌트 · 수백 편 · 플랫폼 쿼터** 안에서의 안정적 운영 |
| 구성 | TypeScript 엔진(큐·워커·레이트리밋·텔레메트리) + PHP 8.2 서버 계층(영속 원장·웹훅·알림톡) |
| 화면 | 스튜디오 콘솔(렌더·발행·쿼터·DLQ), 실사용 스튜디오(브라우저 렌더), 기획 루프 4탭 |

## 풀려고 한 문제

| 문제 | 증상 | 해결 방식 |
| --- | --- | --- |
| 헤드오브라인 블로킹 | 대용량 렌더가 전체 대기열을 점유 | 우선순위 힙 큐 + 워커 풀 병렬 렌더 |
| 실패 유형 미분리 | 일시 장애(OOM·네트워크)와 규격 오류가 같이 취급됨 | 상태머신: 지수 백오프 3회 후 DLQ, 영구 오류는 즉시 실패 |
| 플랫폼 쿼터 | Meta 25건/일·YouTube 1,600 unit 초과로 403 | 일일 unit과 요청 버킷을 분리해 사전 차단 |
| 테넌트 간 간섭 | 한 고객사의 대량 요청이 다른 고객사 발행을 밀어냄 | 테넌트별 토큰 버킷 쿼터 격리 |
| 토큰 갱신 중복 | 동시 예약 작업이 만료 시점에 겹치면 갱신 API가 몰림 | Single-Flight 패턴으로 갱신 1회 병합 |

## 아키텍처

```
Studio API / CLI / 스케줄러(지터) ─▶ Job Queue (waiting · delayed · active · DLQ · completed)
                                        │
                                   Worker Pool × N (청크 렌더)
                                        │
              ┌─────────────────────────┼─────────────────────────┐
        테넌트 쿼터(버킷+일일)      OAuth 토큰 로테이터        텔레메트리 → 콘솔(Prometheus)
              │                         │
        Meta Graph API            YouTube Data API
```

원칙: **큐가 유일한 진실**(워커는 상태를 들지 않고, 죽으면 lease 만료로 회수), **부수효과는 전부 주입**(시계·난수·sleep·HTTP·토큰 리프레셔), **계산과 실행 분리**(렌더는 계획을 먼저, 실행은 워커에서만).

| 모듈 | 역할 |
| --- | --- |
| `src/lib/queue` · `src/queue` | 파일·Redis 어댑터. `WATCH` 원자성, 6노드 경합, 지연 승격, lease 회수 |
| `src/lib/workerPool` | CPU 코어 기반 동시성, 청크 진행률, 장애 복구 |
| `src/lib/rateLimit` | 버스트 버킷 + 일일 쿼터(unit·이동 창·캘린더 데이) |
| `src/lib/oauth` | Single-Flight 갱신, 로테이션, 영구 오류 분류 |
| `src/services/studio` | 스튜디오 콘솔 API·스냅숏·DLQ 재시도 |
| `src/core` · `src/pipeline` | 대본 → 자막 → 더킹 → 인코딩 → 게시 |
| `web/` | 브라우저 콘솔 (실사용 스튜디오, 기획 루프, 댓글 쿠폰) |
| `backend/` | PHP 8.2 워커·웹훅·발행 오케스트레이터·SENS 알림톡 |
| `database/` | MySQL 8.0 스키마 (`render_jobs`·`publish_logs`·`alimtalk_notifications`) |

## 주요 기능

| 영역 | 내용 |
| --- | --- |
| 분산 렌더 큐 | 상태머신·lease 기반 장애 복구, 파일/Redis 어댑터 동일 계약 |
| 플랫폼 보호 | Meta·YouTube 쿼터 사전 계산, 테넌트별 격리, 초과 시 발행 계획에서 지연(실패 아님) |
| 발행 스케줄러 | 지터로 같은 시각 몰림 완화, 슬롯·간격·우선순위 계산 |
| 훅 A/B | 3안 훅 발행 후 웹훅 성과를 집계해 가중치에 반영 |
| 인터랙티브 드롭 | 릴스 댓글 → **5초 안에 1회용 딥링크 쿠폰** (HMAC 서명·1회용·만료), 어뷰징 점수 |
| 크로스채널 기획 | 주제 하나 → 숏폼·롱폼·블로그(OSMU), 도메인별 4비트 + 앵글 변주 |
| 실사용 스튜디오 | 사진·영상·링크로 9:16 MP4/WebM과 4:5 카드뉴스 ZIP을 브라우저에서 렌더 |
| 기획 루프 | 채널 정체성 → 트렌드 보관함 → 합체 기획안 → 성과 로그 |
| 편집 패키지 | 자막 `.srt` + 컷 타임시트 `.csv`/`.txt` ZIP, 발행 전 규제·9:16 안전영역 스캐너 |

## 기술 스택

| 영역 | 사용 |
| --- | --- |
| 언어 | TypeScript (engine) · PHP 8.2 (server) |
| 런타임 | Node.js 20 · `php -S`/FPM |
| 큐·캐시 | 파일 큐, Redis 어댑터 |
| 미디어 | ffmpeg 6.x — 오디오 더킹, 키네틱 자막, 9:16 인코딩 |
| 데이터베이스 | MySQL 8.0 (`FOR UPDATE SKIP LOCKED` 선점) |
| 외부 API | Meta Graph API, YouTube Data API, NCP SENS 알림톡 |
| 테스트 | Vitest (jsdom 포함) · PHPUnit · Playwright |

## 실행

```bash
npm ci && npm run verify      # typecheck + lint + 812 tests (네트워크·ffmpeg 없이)
npm run cli -- studio         # 터미널 데모 콘솔
npm run dev:web               # 브라우저 콘솔 → http://127.0.0.1:4173
```

프레임 고정(정밀) 렌더 — 스튜디오 "내보내기 → 프레임 고정"에서 내려받은 번들을 렌더합니다.
Chromium과 libx264가 포함된 ffmpeg가 필요합니다(`CHROME_PATH`·`FFMPEG_PATH`로 지정).

```bash
npm run build:render
npm run render:creator -- --bundle render-bundle.zip --out out.mp4 --json metrics.json
```

기본값은 여전히 **브라우저 실시간 녹화**입니다(사진이 서버로 가지 않음). 정밀 렌더는 사용자가 고르는 옵션이며,
설계·결정성 계약·실측값은 [`docs/creator-precise-render.md`](docs/creator-precise-render.md)에 정리했습니다.

자막 폰트는 네 가족을 번들합니다 — Pretendard(기본 고딕) · Jua(예능·타이틀) · Gowun Batang(감성 명조) ·
Galmuri11(레트로 도트), 모두 SIL OFL 1.1. 스튜디오 `3 · 문구 · 브랜드 → 자막 폰트`에서 고르면 미리보기·
실시간 녹화·카드뉴스·정밀 렌더가 같은 파일(`web/render/fonts/`)을 쓰고, 렌더러는 매니페스트의 sha256을
전수 대조한 뒤 시작합니다.

서버 계층(정산 원장·알림톡)까지 보려면 `docker compose up -d mysql` 후 `backend/`에서 마이그레이션과 워커를 실행합니다.

## 검증

| 구분 | 결과 |
| --- | --- |
| Vitest | **812 passed** (51개 파일 · 1개 환경변수 스킵) |
| 커버리지 | 86.2% statements · 80.8% branches |
| PHPUnit | 185 passed (실 MySQL 연동 포함) |
| 원칙 | 외부 API는 fake HTTP, 재시도는 주입된 시계·sleep으로 검증해 CI에서 실제 대기 없음 |

## 한계

- Meta DM·SENS 실제 발송은 자격 증명이 없어 **어댑터·서명 벡터·실패 분류까지**를 검증 범위로 두었습니다.
- Redis는 실서버 대신 어댑터 계약과 원자성 시나리오로 검증했습니다.
- 브라우저 렌더 코덱은 브라우저별로 다르며, 서버 없이 되는 범위와 안 되는 범위를 README 하위 절에 구분해 두었습니다.

## 라이선스

© 2026 서승혜. All rights reserved. 코드·문서·설계 자료의 무단 복제·배포·상업적 이용을 허용하지 않습니다.
