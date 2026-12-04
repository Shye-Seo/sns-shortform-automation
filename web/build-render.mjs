/**
 * 렌더 페이지 빌드 — 편집기 UI 없이 `web/render/entry.ts`만 뽑는다.
 *
 * 왜 별도 엔트리인가: 서버 렌더는 1080×1920 캔버스 하나만 필요하고 React·패널·
 * 스타일은 한 바이트도 필요 없다. 스튜디오 번들(docs/app.js)과 분리해 두면
 * 렌더 페이지가 로드하는 것이 "타임라인 → 프레임"에 필요한 코드뿐임을 보장한다.
 * 산출물은 `web/render/out/`(gitignore). 렌더 CLI가 이 폴더를 렌더 페이지로 쓴다.
 */
import { build } from 'esbuild';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const renderDir = resolve(here, 'render');
const outDir = resolve(renderDir, 'out');

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const result = await build({
  absWorkingDir: root,
  entryPoints: [resolve(renderDir, 'entry.ts')],
  outfile: resolve(outDir, 'render.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  minify: false,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
  metafile: true,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  alias: {
    'node:fs/promises': resolve(here, 'shims', 'node-fs-promises.ts'),
    'node:path': resolve(here, 'shims', 'node-path.ts'),
    'node:child_process': resolve(here, 'shims', 'node-child-process.ts'),
    'node:crypto': resolve(here, 'shims', 'node-crypto.ts'),
  },
});

await copyFile(resolve(renderDir, 'index.html'), resolve(outDir, 'render.html'));

const bytes = Object.values(result.metafile?.outputs ?? {})[0]?.bytes ?? 0;
const manifest = JSON.parse(await readFile(resolve(renderDir, 'fonts', 'font-manifest.json'), 'utf8'));

await writeFile(
  resolve(outDir, 'build.json'),
  `${JSON.stringify({ builtAt: new Date().toISOString(), bundleBytes: bytes, fontSha256: manifest.sha256, fontFile: manifest.file }, null, 2)}\n`,
);

console.log(`web/render/out/render.js (${(bytes / 1024).toFixed(1)} KiB) + render.html`);
