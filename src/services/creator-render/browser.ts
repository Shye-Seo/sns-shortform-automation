import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreatorRenderError } from './errors';

/**
 * headless Chromium을 DevTools Protocol로 직접 몬다 — puppeteer 의존성 없이.
 *
 * 하는 일은 네 가지뿐이다: 페이지 열기, JS 한 줄 평가(await 허용), 결과(JSON)
 * 받기, 종료. puppeteer를 더하지 않은 이유는 렌더 파이프라인이 이 네 동작만
 * 쓰기 때문이고, 새 의존성은 공개 저장소의 설치 무게와 공급망 위험을 키운다.
 * Node 20+ 내장 WebSocket을 쓰고, 없으면 이유를 밝혀 실패한다.
 */

interface WsLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

interface WsCtor {
  new (url: string): WsLike;
}

export interface ChromeLaunchOptions {
  bin: string;
  /** 렌더 페이지 주소. 이 주소로 바로 이동한다. */
  url: string;
  timeoutMs?: number;
  /** 컨테이너에서 user namespace를 못 쓸 때만 false로 --no-sandbox를 붙인다. */
  sandbox?: boolean;
  extraArgs?: string[];
}

export interface RenderPage {
  browserVersion: string;
  url: string;
  /** 페이지 안에서 식(비동기 가능)을 평가하고 JSON 결과를 받는다. */
  evaluate: <T = unknown>(expression: string, timeoutMs?: number) => Promise<T>;
  close: () => Promise<void>;
}

/** 후보 경로를 순서대로 확인한다. 첫 번째로 실행 가능한 것을 쓴다. */
export function resolveChromeBin(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CHROME_PATH?.trim();
  if (configured) {
    if (existsSync(configured)) return configured;
    throw new CreatorRenderError('browser_missing', `CHROME_PATH가 가리키는 파일이 없습니다: ${configured}`);
  }
  const candidates = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ];
  // playwright/puppeteer 캐시는 버전 폴더가 계속 바뀌므로 최신 것부터 찾는다.
  candidates.unshift(...playwrightChromeCandidates());
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new CreatorRenderError(
      'browser_missing',
      'Chromium 실행 파일을 찾지 못했습니다. CHROME_PATH 환경 변수로 지정해 주세요.',
      { detail: '예: CHROME_PATH=~/.cache/ms-playwright/chromium_headless_shell-1254/chrome-headless-shell-linux64/chrome-headless-shell' },
    );
  }
  return found;
}

function playwrightChromeCandidates(): string[] {
  const cache = join(homedir(), '.cache', 'ms-playwright');
  if (!existsSync(cache)) return [];
  const folders = readdirSync(cache)
    .filter((name) => name.startsWith('chromium_headless_shell-') || name.startsWith('chromium-'))
    .sort()
    .reverse();
  const paths: string[] = [];
  for (const folder of folders) {
    paths.push(join(cache, folder, 'chrome-headless-shell-linux64', 'chrome-headless-shell'));
    paths.push(join(cache, folder, 'chrome-linux64', 'chrome'));
    paths.push(join(cache, folder, 'chrome-linux', 'chrome'));
  }
  return paths;
}

async function freePort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port ? resolvePort(port) : rejectPort(new Error('포트를 찾지 못했습니다'))));
    });
  });
}

async function waitForJson<T>(url: string, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return (await response.json()) as T;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 120));
  }
  throw new CreatorRenderError('browser_failed', `브라우저 DevTools에 연결할 수 없습니다: ${url}`, {
    detail: lastError instanceof Error ? lastError.message : String(lastError),
  });
}

interface DevToolsTarget {
  id: string;
  type: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

/**
 * 샌드박스는 기본으로 켠다. 다만 컨테이너(uid 1000, user namespace 차단)에서는
 * Chromium이 `No usable sandbox!`로 즉시 죽는다. 그 경우에만 --no-sandbox로 한 번
 * 더 시도하고, 다시 실패하면 이유를 그대로 올린다(조용히 약한 설정으로 도는 일 없음).
 */
export async function openRenderPage(options: ChromeLaunchOptions): Promise<RenderPage> {
  const attempts: boolean[] = options.sandbox === false ? [false] : [true, false];
  let failure: CreatorRenderError | null = null;
  for (const sandbox of attempts) {
    try {
      return await launchOnce({ ...options, sandbox });
    } catch (error) {
      failure =
        error instanceof CreatorRenderError
          ? error
          : new CreatorRenderError('browser_failed', error instanceof Error ? error.message : String(error));
      const text = `${failure.message} ${failure.detail ?? ''}`;
      const sandboxProblem = /no usable sandbox|suid sandbox|sandbox/i.test(text);
      if (!sandbox || !sandboxProblem) throw failure;
    }
  }
  throw failure ?? new CreatorRenderError('browser_failed', '브라우저를 시작하지 못했습니다');
}

async function launchOnce(options: ChromeLaunchOptions): Promise<RenderPage> {
  const WebSocketCtor = (globalThis as unknown as { WebSocket?: WsCtor }).WebSocket;
  if (typeof WebSocketCtor !== 'function') {
    throw new CreatorRenderError('browser_failed', '이 Node 런타임에는 WebSocket이 없습니다(Node 20+ 필요).');
  }

  const port = await freePort();
  const userDataDir = await mkdtemp(join(tmpdir(), 'shortform-render-'));
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--force-device-scale-factor=1',
    // 캔버스 글자의 서브픽셀 렌더링은 플래그에 따라 달라진다. 렌더 페이지는
    // 화면 표시가 목적이 아니므로 힌팅을 끄고 같은 픽셀을 얻는다.
    '--font-render-hinting=none',
    '--allow-insecure-localhost',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
  ];
  if (options.sandbox === false) args.push('--no-sandbox');
  if (options.extraArgs) args.push(...options.extraArgs);
  // headless shell은 시작 URL이 없으면 페이지 타깃을 만들지 않는다.
  args.push('about:blank');

  const child: ChildProcess = spawn(options.bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const stderrChunks: string[] = [];
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderrChunks.push(chunk);
    while (stderrChunks.join('').length > 8_000 && stderrChunks.length > 1) stderrChunks.shift();
  });

  const closed = new Promise<number | null>((resolveClosed) => {
    child.on('close', (code) => resolveClosed(code));
    child.on('error', () => resolveClosed(null));
  });

  let socket: WsLike | null = null;

  const shutdown = async (): Promise<void> => {
    try {
      socket?.close();
    } catch {
      // 이미 닫힌 소켓은 무시한다.
    }
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await Promise.race([closed, new Promise((resolveTimeout) => setTimeout(resolveTimeout, 3_000))]);
    }
    await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
  };

  try {
    const exitedEarly = closed.then((code) => {
      throw new CreatorRenderError('browser_failed', `브라우저가 시작 직후 종료했습니다(code ${String(code)})`, {
        detail: stderrChunks.join('').slice(-1500),
        retryable: true,
      });
    });
    const version = await Promise.race([
      waitForJson<{ Browser: string; webSocketDebuggerUrl: string }>(`http://127.0.0.1:${port}/json/version`, options.timeoutMs ?? 20_000),
      exitedEarly,
    ]);
    let targets = await waitForJson<DevToolsTarget[]>(`http://127.0.0.1:${port}/json/list`, 5_000);
    if (!targets.some((target) => target.type === 'page')) {
      await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }).catch(() => undefined);
      targets = await waitForJson<DevToolsTarget[]>(`http://127.0.0.1:${port}/json/list`, 5_000);
    }
    const page = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
    if (!page?.webSocketDebuggerUrl) {
      throw new CreatorRenderError('browser_failed', '브라우저에 페이지 타깃이 없습니다', {
        detail: stderrChunks.join('').slice(-500),
      });
    }

    socket = new WebSocketCtor(page.webSocketDebuggerUrl);
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
    let nextId = 0;
    socket.addEventListener('message', (event) => {
      const text = typeof event.data === 'string' ? event.data : '';
      if (text === '') return;
      let message: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(text) as typeof message;
      } catch {
        return;
      }
      if (typeof message.id !== 'number') return;
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message ?? 'CDP 오류'));
      else entry.resolve(message.result);
    });
    await new Promise<void>((resolveOpen, rejectOpen) => {
      socket?.addEventListener('open', () => resolveOpen());
      socket?.addEventListener('error', () => rejectOpen(new CreatorRenderError('browser_failed', 'CDP 소켓 연결 실패')));
    });

    const send = (method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<unknown> => {
      const id = (nextId += 1);
      return new Promise<unknown>((resolveSend, rejectSend) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectSend(new CreatorRenderError('timeout', `CDP ${method} 응답이 없습니다(${timeoutMs}ms)`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolveSend(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            rejectSend(error);
          },
        });
        socket?.send(JSON.stringify({ id, method, params }));
      });
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url: options.url }, 20_000);

    const evaluate = async <T = unknown>(expression: string, timeoutMs = 60_000): Promise<T> => {
      const result = (await send(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true, allowUnsafeEvalBlockedByCSP: false },
        timeoutMs,
      )) as {
        result?: { value?: unknown; description?: string };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      };
      if (result.exceptionDetails) {
        const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? '페이지 예외';
        throw new CreatorRenderError('frame_capture_failed', `렌더 페이지에서 오류: ${detail.split('\n')[0]}`, {
          detail: detail.slice(0, 1200),
        });
      }
      return result.result?.value as T;
    };

    return {
      browserVersion: version.Browser,
      url: options.url,
      evaluate,
      close: shutdown,
    };
  } catch (error) {
    await shutdown();
    if (error instanceof CreatorRenderError) throw error;
    throw new CreatorRenderError('browser_failed', '브라우저를 시작하지 못했습니다', {
      detail: stderrChunks.join('').slice(-800) || (error instanceof Error ? error.message : String(error)),
      retryable: true,
    });
  }
}

/** 렌더 페이지가 `ready`가 될 때까지 기다린다(오류 문구도 읽는다). */
export async function waitForRenderReady(page: RenderPage, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = 'booting';
  while (Date.now() < deadline) {
    const state = await page
      .evaluate<string>(`(document.body && document.body.dataset && document.body.dataset.state) || 'booting'`, 10_000)
      .catch(() => 'booting');
    if (state === 'ready') return;
    if (state.startsWith('error:')) {
      throw new CreatorRenderError('frame_capture_failed', `렌더 페이지가 준비되지 못했습니다: ${state.slice(7).trim()}`);
    }
    last = state;
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 150));
  }
  throw new CreatorRenderError('timeout', `렌더 페이지가 ${Math.round(timeoutMs / 1000)}초 안에 준비되지 않았습니다(마지막 상태: ${last})`, {
    retryable: true,
  });
}
