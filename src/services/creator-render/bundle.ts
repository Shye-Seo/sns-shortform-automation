import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { sha256Bytes } from '../../lib/hash';
import { CreatorRenderError } from './errors';
import { readRenderTimeline, type RenderTimeline, type RenderTimelineAsset } from './timeline';

/**
 * 렌더 번들 읽기 — 편집기가 내려준 ZIP 또는 풀어 놓은 폴더.
 *
 * 브라우저는 `timeline.json` + `assets/<sha256>.<ext>`를 ZIP 하나로 내려준다.
 * 여기서 그 ZIP을 풀어 ① 타임라인(최소 검사) ② 자산 바이트 맵을 만들고,
 * ③ 각 자산의 해시가 문서의 id와 같은지 확인한다. 해시가 다르면 재시도해도
 * 결과가 같으므로 **영구 실패**다(PoC §5-3).
 */

export interface LoadedBundle {
  doc: RenderTimeline;
  timelineJson: string;
  /** 번들 안 경로(`assets/xxxx.jpg`) → 바이트. */
  files: Map<string, Buffer>;
  source: 'dir' | 'zip';
  label: string;
}

/** web/model/creator/assets.ts의 assetFileName과 같은 규칙이어야 한다(테스트가 대조한다). */
export function assetFileNameFor(asset: Pick<RenderTimelineAsset, 'id' | 'mime'>): string {
  const hash = asset.id.replace(/^sha256:/, '');
  return `${hash}.${extensionForMime(asset.mime)}`;
}

const MIME_EXTENSIONS: ReadonlyArray<readonly [string, string]> = [
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/avif', 'avif'],
  ['image/heic', 'heic'],
  ['image/heif', 'heif'],
  ['video/mp4', 'mp4'],
  ['video/webm', 'webm'],
  ['video/quicktime', 'mov'],
  ['video/x-m4v', 'm4v'],
  ['audio/mpeg', 'mp3'],
  ['audio/mp4', 'm4a'],
  ['audio/aac', 'aac'],
  ['audio/wav', 'wav'],
  ['audio/x-wav', 'wav'],
  ['audio/ogg', 'ogg'],
  ['audio/webm', 'webm'],
];

export function extensionForMime(mime: string): string {
  const normalized = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  for (const [candidate, extension] of MIME_EXTENSIONS) {
    if (candidate === normalized) return extension;
  }
  return 'bin';
}

export async function loadBundle(path: string): Promise<LoadedBundle> {
  const info = await stat(path).catch(() => null);
  if (!info) throw new CreatorRenderError('asset_missing', `번들을 찾지 못했습니다: ${path}`);
  if (info.isDirectory()) return loadDirectory(path);
  return loadZip(path);
}

async function loadDirectory(dir: string): Promise<LoadedBundle> {
  const timelinePath = join(dir, 'timeline.json');
  let timelineJson: string;
  try {
    timelineJson = await readFile(timelinePath, 'utf8');
  } catch {
    throw new CreatorRenderError('invalid_timeline', `timeline.json이 없습니다: ${timelinePath}`);
  }
  const doc = readRenderTimeline(parseJson(timelineJson));
  const files = new Map<string, Buffer>();
  const assetsDir = join(dir, 'assets');
  const entries = await readdir(assetsDir).catch(() => null);
  if (entries) {
    for (const entry of entries) {
      const full = join(assetsDir, entry);
      const fileInfo = await stat(full).catch(() => null);
      if (!fileInfo?.isFile()) continue;
      files.set(`assets/${entry}`, await readFile(full));
    }
  }
  return { doc, timelineJson, files, source: 'dir', label: dir };
}

async function loadZip(path: string): Promise<LoadedBundle> {
  const buffer = await readFile(path);
  const entries = readZipEntries(buffer);
  const timelineEntry = entries.find((entry) => entry.name === 'timeline.json');
  if (!timelineEntry) {
    throw new CreatorRenderError('invalid_timeline', 'ZIP 안에 timeline.json이 없습니다');
  }
  const timelineJson = timelineEntry.bytes.toString('utf8');
  const doc = readRenderTimeline(parseJson(timelineJson));
  const files = new Map<string, Buffer>();
  for (const entry of entries) {
    if (entry.name.startsWith('assets/')) files.set(entry.name, entry.bytes);
  }
  return { doc, timelineJson, files, source: 'zip', label: path };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new CreatorRenderError('invalid_timeline', 'timeline.json을 JSON으로 읽을 수 없습니다');
  }
}

export interface ZipEntry {
  name: string;
  bytes: Buffer;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

/**
 * ZIP 읽기(store·deflate). 우리가 쓰는 ZIP은 무압축이지만, 사용자가 OS 기본
 * 압축으로 다시 묶어도 열리도록 deflate도 받는다. 암호화·ZIP64는 지원하지 않고
 * 만나면 이유를 밝혀 실패한다.
 */
export function readZipEntries(buffer: Buffer): ZipEntry[] {
  const eocd = findEocd(buffer);
  if (eocd < 0) throw new CreatorRenderError('invalid_timeline', 'ZIP 끝 구조(EOCD)를 찾지 못했습니다');
  const total = buffer.readUInt16LE(eocd + 10);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  if (total === 0xffff || directoryOffset === 0xffffffff) {
    throw new CreatorRenderError('invalid_timeline', 'ZIP64는 지원하지 않습니다');
  }
  const entries: ZipEntry[] = [];
  let cursor = directoryOffset;
  for (let index = 0; index < total; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new CreatorRenderError('invalid_timeline', 'ZIP 중앙 디렉터리가 손상되었습니다');
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor += 46 + nameLength + extraLength + commentLength;

    if ((flags & 0x0001) !== 0) {
      throw new CreatorRenderError('invalid_timeline', `암호화된 ZIP 항목은 열 수 없습니다: ${name}`);
    }
    if (buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new CreatorRenderError('invalid_timeline', `ZIP 항목 헤더가 손상되었습니다: ${name}`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = buffer.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) entries.push({ name, bytes: Buffer.from(data) });
    else if (method === 8) entries.push({ name, bytes: inflateRawSync(data) });
    else throw new CreatorRenderError('invalid_timeline', `지원하지 않는 ZIP 압축 방식(${method}): ${name}`);
  }
  return entries;
}

function findEocd(buffer: Buffer): number {
  const minimum = Math.max(0, buffer.length - 0xffff - 22);
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
  }
  return -1;
}

export interface BundleVerification {
  /** 문서가 요구하지만 번들에 없는 자산. */
  missing: string[];
  /** 바이트 해시가 id와 다른 자산(파일이 바뀐 경우). */
  mismatched: string[];
  /** 포스터처럼 렌더에 필요 없어 빠져도 되는 자산. */
  ignored: string[];
}

/** 렌더에 필요한 자산(미디어·BGM)만 검사한다. 포스터는 렌더에 쓰지 않는다. */
export function verifyBundleAssets(bundle: LoadedBundle): BundleVerification {
  const needed = new Set<string>();
  for (const clip of bundle.doc.clips) if (clip.assetId) needed.add(clip.assetId);
  if (bundle.doc.audio.bgm.assetId) needed.add(bundle.doc.audio.bgm.assetId);

  const result: BundleVerification = { missing: [], mismatched: [], ignored: [] };
  for (const asset of bundle.doc.assets) {
    const fileName = `assets/${assetFileNameFor(asset)}`;
    if (!needed.has(asset.id)) {
      if (!bundle.files.has(fileName)) result.ignored.push(asset.id);
      continue;
    }
    const bytes = bundle.files.get(fileName);
    if (!bytes) {
      result.missing.push(asset.id);
      continue;
    }
    const expected = asset.id.replace(/^sha256:/, '');
    if (bytes.length !== asset.bytes || sha256Bytes(new Uint8Array(bytes)) !== expected) {
      result.mismatched.push(asset.id);
    }
  }
  return result;
}

/** 검증 결과를 실패로 바꾼다(재시도 금지). */
export function assertBundleReady(verification: BundleVerification): void {
  if (verification.missing.length > 0) {
    throw new CreatorRenderError(
      'asset_missing',
      `번들에 없는 자산이 ${verification.missing.length}개 있습니다. 사진을 다시 내보내 주세요.`,
      { detail: verification.missing.slice(0, 5).map((id) => id.slice(0, 19)).join(', ') },
    );
  }
  if (verification.mismatched.length > 0) {
    throw new CreatorRenderError(
      'asset_hash_mismatch',
      `자산 내용이 문서의 해시와 다릅니다(${verification.mismatched.length}개). 파일이 바뀌었거나 ZIP이 손상되었습니다.`,
      { detail: verification.mismatched.slice(0, 5).map((id) => id.slice(0, 19)).join(', ') },
    );
  }
}

/** 렌더 서버가 내려줄 자산 경로 목록(내용은 메모리에 있다). */
export function assetRoutes(bundle: LoadedBundle): Map<string, Buffer> {
  const routes = new Map<string, Buffer>();
  for (const asset of bundle.doc.assets) {
    const fileName = `assets/${assetFileNameFor(asset)}`;
    const bytes = bundle.files.get(fileName);
    if (bytes) routes.set(`/${fileName}`, bytes);
  }
  return routes;
}
