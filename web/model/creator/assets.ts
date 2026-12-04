import { sha256Bytes } from '../../../src/lib/hash';

/**
 * 자산 매니페스트 — 타임라인 밖에 있는 바이트를 내용 주소로 가리킨다.
 *
 * 컷의 `src`는 편집기 세션에서만 살아 있는 `blob:` URL이라 서버·CLI 렌더에서는
 * 열 수 없다. 그래서 렌더 입력(timeline.json)에는 URL 대신 **파일 내용의
 * sha256**만 남기고, 렌더 쪽은 같은 해시의 파일을 자기 디스크에서 찾는다.
 * 해시가 곧 이름이므로 같은 사진은 몇 번을 올려도 자산 하나이고, 렌더 전에
 * 바이트를 다시 해싱해 "다른 파일을 같은 이름으로 바꿔치기"를 잡아낼 수 있다.
 *
 * 이 파일은 브라우저와 Node에서 같은 코드로 돈다(해시는 src/lib/hash.ts의 순수
 * 구현, base64는 btoa/atob). 그래서 편집기와 렌더 워커가 같은 자산 id를 만든다.
 */

export type AssetKind = 'image' | 'video' | 'audio';

/** 자산이 문서에서 맡는 역할. 같은 파일이 미디어이자 포스터일 수는 없다. */
export type AssetRole = 'media' | 'poster' | 'bgm';

export interface AssetDescriptor {
  /** `sha256:<64 hex>` */
  id: string;
  kind: AssetKind;
  role: AssetRole;
  mime: string;
  width: number | null;
  height: number | null;
  bytes: number;
  durationSec: number | null;
  /** 사용자가 알아볼 파일 이름. 렌더 결과에는 영향이 없다. */
  name?: string;
}

export const ASSET_ID_PREFIX = 'sha256:';

/** 자산 id 형식. 스키마(zod)와 렌더러가 같은 규칙을 본다. */
export const ASSET_ID_PATTERN = /^sha256:[0-9a-f]{64}$/;

export function isAssetId(value: unknown): value is string {
  return typeof value === 'string' && ASSET_ID_PATTERN.test(value);
}

export function assetIdOf(bytes: Uint8Array): string {
  return `${ASSET_ID_PREFIX}${sha256Bytes(bytes)}`;
}

/** id에서 해시 부분만. 파일 이름을 만들 때 쓴다. */
export function assetHashOf(id: string): string {
  return id.startsWith(ASSET_ID_PREFIX) ? id.slice(ASSET_ID_PREFIX.length) : id;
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

const EXTENSION_MIMES: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
};

export function extensionForMime(mime: string): string {
  const normalized = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  for (const [candidate, extension] of MIME_EXTENSIONS) {
    if (candidate === normalized) return extension;
  }
  return 'bin';
}

export function mimeForExtension(extension: string): string | null {
  return EXTENSION_MIMES[extension.toLowerCase().replace(/^\./, '')] ?? null;
}

export function kindForMime(mime: string): AssetKind | null {
  const normalized = mime.toLowerCase();
  if (normalized.startsWith('image/')) return 'image';
  if (normalized.startsWith('video/')) return 'video';
  if (normalized.startsWith('audio/')) return 'audio';
  return null;
}

/** 번들 안 파일 이름: `<sha256>.jpg`. 같은 해시면 확장자만 다를 수 없다(내용이 같으므로). */
export function assetFileName(asset: Pick<AssetDescriptor, 'id' | 'mime'>): string {
  return `${assetHashOf(asset.id)}.${extensionForMime(asset.mime)}`;
}

/** 렌더 번들 안에서 자산이 놓이는 경로. */
export function assetBundlePath(asset: Pick<AssetDescriptor, 'id' | 'mime'>): string {
  return `assets/${assetFileName(asset)}`;
}

export interface AssetInput {
  bytes: Uint8Array;
  mime: string;
  width?: number | null;
  height?: number | null;
  durationSec?: number | null;
  role?: AssetRole;
  kind?: AssetKind;
  name?: string;
}

/** 바이트에서 자산 항목을 만든다. id는 항상 내용에서 계산한다(호출자가 정하지 않는다). */
export function createAsset(input: AssetInput): AssetDescriptor {
  const mime = input.mime.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
  const kind = input.kind ?? kindForMime(mime) ?? 'image';
  const asset: AssetDescriptor = {
    id: assetIdOf(input.bytes),
    kind,
    role: input.role ?? (kind === 'audio' ? 'bgm' : 'media'),
    mime,
    width: input.width ?? null,
    height: input.height ?? null,
    bytes: input.bytes.length,
    durationSec: input.durationSec ?? null,
  };
  if (input.name) asset.name = input.name;
  return asset;
}

/** 자산 항목의 해시가 바이트와 같은지. 렌더 전 검증에 쓴다. */
export function verifyAssetBytes(asset: Pick<AssetDescriptor, 'id' | 'bytes'>, bytes: Uint8Array): boolean {
  if (bytes.length !== asset.bytes) return false;
  return assetIdOf(bytes) === asset.id;
}

/* ─────────────────────────────────────────────────────────────
 * base64 — 포스터(data URL)와 프레임 전송에 쓴다.
 * ───────────────────────────────────────────────────────────── */

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunk));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export function dataUrlOf(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

export interface ParsedDataUrl {
  mime: string;
  bytes: Uint8Array;
}

export function parseDataUrl(dataUrl: string): ParsedDataUrl | null {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl.trim());
  if (!match) return null;
  return { mime: match[1]!, bytes: base64ToBytes(match[2]!) };
}

/** 영상 포스터(data URL)를 자산으로. 문서에 data URL을 넣지 않기 위한 경로다. */
export function assetFromDataUrl(
  dataUrl: string,
  extra: Omit<AssetInput, 'bytes' | 'mime'> = {},
): AssetDescriptor | null {
  const parsed = parseDataUrl(dataUrl);
  if (!parsed) return null;
  return createAsset({ bytes: parsed.bytes, mime: parsed.mime, role: 'poster', ...extra });
}

/** 자산 목록에서 같은 id는 하나만 남긴다(첫 항목이 이긴다). */
export function dedupeAssets(assets: readonly AssetDescriptor[]): AssetDescriptor[] {
  const seen = new Map<string, AssetDescriptor>();
  for (const asset of assets) {
    if (!seen.has(asset.id)) seen.set(asset.id, asset);
  }
  return [...seen.values()];
}

/** 자산을 참조하는 파일이 실제로 있는지 확인할 때 쓰는 키. */
export function assetKeyOf(asset: Pick<AssetDescriptor, 'id' | 'mime'>): string {
  return assetFileName(asset);
}

/** 텍스트 기반 매니페스트(assets/index.json) — 번들에 동봉해 사람이 읽을 수 있게. */
export function manifestJson(assets: readonly AssetDescriptor[], docId: string): string {
  return `${JSON.stringify({ version: 'shortform.assets/1', projectId: docId, assets }, null, 2)}\n`;
}

/** 배포·보관 정책 문구에 쓰는 해시 접두 표기. */
export function shortAssetId(asset: Pick<AssetDescriptor, 'id'>): string {
  return `${assetHashOf(asset.id).slice(0, 12)}…`;
}

/** 편집기가 파일 이름만 보고 kind를 고를 때(업로드 경로와 같은 규칙). */
export function assetExtensionOfName(name: string): string {
  const match = name.toLowerCase().match(/\.([a-z0-9]+)$/);
  return match?.[1] ?? '';
}
