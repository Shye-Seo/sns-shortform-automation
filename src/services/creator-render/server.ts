import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, join, resolve } from 'node:path';
import { CreatorRenderError } from './errors';

/**
 * 렌더 페이지만을 위한 로컬 정적 서버.
 *
 * `file://`로 열면 캔버스가 오염(taint)되어 toBlob이 막히고, 자산 fetch 규칙도
 * 브라우저마다 다르다. 127.0.0.1에 올려 **같은 출처**로 페이지·타임라인·자산을
 * 주면 그 문제가 사라지고, 외부 네트워크로 나가는 요청은 애초에 하나도 없다.
 * 포트는 0(임의)으로 열어 여러 렌더가 동시에 돌아도 부딪히지 않는다.
 */

export interface RenderServerOptions {
  /** web/render/out (render.html, render.js) */
  pageDir: string;
  /** web/render/fonts (PretendardVariable.woff2, manifest) */
  fontsDir: string;
  timelineJson: string;
  /** `/assets/<file>` → 바이트 */
  assets: Map<string, Buffer>;
}

export interface RenderServer {
  origin: string;
  close: () => Promise<void>;
}

const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

function mimeOf(file: string): string {
  const match = /\.[a-z0-9]+$/i.exec(file);
  return (match && MIME[match[0].toLowerCase()]) || 'application/octet-stream';
}

export async function startRenderServer(options: RenderServerOptions): Promise<RenderServer> {
  const pageDir = resolve(options.pageDir);
  const fontsDir = resolve(options.fontsDir);

  const server = createServer((request, response) => {
    void handle(request.url ?? '/', request.method ?? 'GET').then(
      ({ status, body, type }) => {
        response.writeHead(status, {
          'content-type': type,
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
        });
        response.end(body);
      },
      (error: unknown) => {
        response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        response.end(error instanceof Error ? error.message : 'render server error');
      },
    );
  });

  async function handle(url: string, method: string): Promise<{ status: number; body: Buffer | string; type: string }> {
    if (method !== 'GET' && method !== 'HEAD') return { status: 405, body: 'method not allowed', type: 'text/plain; charset=utf-8' };
    const path = new URL(url, 'http://127.0.0.1').pathname;

    if (path === '/timeline.json') {
      return { status: 200, body: options.timelineJson, type: MIME['.json']! };
    }
    if (path === '/' || path === '/render.html') {
      return { status: 200, body: await readFile(join(pageDir, 'render.html')), type: MIME['.html']! };
    }
    if (path === '/render.js') {
      return { status: 200, body: await readFile(join(pageDir, 'render.js')), type: MIME['.js']! };
    }
    if (path.startsWith('/fonts/')) {
      const file = basename(decodeURIComponent(path));
      try {
        const body = await readFile(join(fontsDir, file));
        return { status: 200, body, type: mimeOf(file) };
      } catch {
        throw new CreatorRenderError('font_unavailable', `폰트 파일을 읽지 못했습니다: ${file}`);
      }
    }
    if (path.startsWith('/assets/')) {
      const body = options.assets.get(path);
      if (!body) return { status: 404, body: 'asset not found', type: 'text/plain; charset=utf-8' };
      return { status: 200, body, type: mimeOf(path) };
    }
    return { status: 404, body: 'not found', type: 'text/plain; charset=utf-8' };
  }

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const address = server.address() as AddressInfo | null;
  if (!address) throw new CreatorRenderError('frame_capture_failed', '렌더 서버가 포트를 열지 못했습니다');

  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => (error ? rejectClose(error) : resolveClose()));
      }),
  };
}
