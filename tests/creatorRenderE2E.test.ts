import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { renderTimeline } from '../src/services/creator-render/render';
import { buildTimelineDocument } from '../web/model/creator/serialize';
import { makeCut } from '../web/model/creator/types';

/**
 * 결정적 렌더 스모크 — 실제 Chromium·ffmpeg로 2컷(2초)을 렌더한다.
 *
 * 기본 `npm test`에서는 돌지 않는다(느리고, 브라우저·ffmpeg가 필요하다).
 *   npm run build:render
 *   CHROME_PATH=... FFMPEG_PATH=... CREATOR_RENDER_E2E=1 npx vitest run tests/creatorRenderE2E.test.ts
 *
 * 여기서 확인하는 것: 유효한 MP4가 나오고, 길이·해상도·프레임 지문이 계획과 맞는가.
 * "같은 번들 → 같은 MP4 바이트"는 CLI를 두 번 실행해 비교한다(한 프로세스에서
 * 브라우저를 두 번 띄우면 1GB 머신에서는 자원이 모자라 테스트가 흔들린다 —
 * 프로세스를 나누는 쪽이 실제 사용 방식과도 같다).
 */

const enabled = process.env.CREATOR_RENDER_E2E === '1';
const pageDir = resolve(process.cwd(), 'web/render/out');
const scratchRoots: string[] = [];

afterAll(async () => {
  for (const dir of scratchRoots) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

describe.skipIf(!enabled)('결정적 프레임 렌더(실제 실행)', () => {
  it(
    '2컷 타임라인을 렌더해 길이·해상도·프레임 지문이 계획과 맞는 MP4를 얻는다',
    async () => {
      if (!existsSync(join(pageDir, 'render.js'))) {
        throw new Error('렌더 페이지가 없습니다. 먼저 `npm run build:render`를 실행해 주세요.');
      }
      const dir = await mkdtemp(join(tmpdir(), 'creator-e2e-'));
      scratchRoots.push(dir);
      const bundleDir = join(dir, 'bundle');
      await mkdir(join(bundleDir, 'assets'), { recursive: true });

      const cuts = [0, 1].map((index) => {
        const cut = makeCut({
          kind: 'placeholder',
          durationSec: 2,
          caption: `스모크 컷 ${index + 1}`,
          note: '',
          origin: 'sample',
        });
        cut.id = `cut-${index + 1}`;
        cut.kenBurns = index === 0 ? 'in' : 'out';
        cut.captionBackground = index === 0 ? 'solid' : 'outline';
        return cut;
      });
      const doc = buildTimelineDocument({
        cuts,
        // 기본 폰트가 아닌 가족을 일부러 고른다 — 폰트 선택이 실제 렌더까지 가는지 본다.
        settings: { handle: '@smoke', badge: '스모크', disclosure: 'none', bgm: 'calm', volume: 0.4, fps: 30, font: 'jua' },
        projectId: 'prj_smoke',
        createdAt: '2026-12-03T06:40:00.000Z',
      });
      await writeFile(join(bundleDir, 'timeline.json'), JSON.stringify(doc));

      const metrics = await renderTimeline({ bundlePath: bundleDir, outPath: join(dir, 'render.mp4'), quality: 0.9 });

      expect(metrics.frameCount).toBe(120);
      expect(metrics.width).toBe(1080);
      expect(metrics.height).toBe(1920);
      expect(metrics.durationSec).toBeCloseTo(4, 1);
      expect(metrics.expectedDurationSec).toBeCloseTo(4, 5);
      expect(metrics.audio).toBe('loop');
      expect(metrics.frameDigests.first).toMatch(/^[0-9a-f]{64}$/);
      expect(metrics.frameDigests.first).not.toBe(metrics.frameDigests.last);
      expect(metrics.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(metrics.engine.font).toContain('Jua');
      expect(metrics.engine.font).toContain('Jua-Regular.woff2');

      const header = await readFile(join(dir, 'render.mp4'));
      expect(header.subarray(4, 8).toString('ascii')).toBe('ftyp');
      expect(header.subarray(8, 12).toString('ascii')).toBe('isom');
    },
    300_000,
  );
});
