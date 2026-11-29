/**
 * 存档迁移（导入 / 导出）。
 *
 * 一个 .json 文件携带完整的本机用户数据：
 *   1. 游戏进度 —— 原样保留 FNV-1a 校验信封，导入时逐字节重算校验，损坏即拒绝；
 *   2. 个性化设置 —— GwSettings（localStorage）；
 *   3. 壁纸与自定义字体 —— IndexedDB Blob，转成 data URL 随包携带。
 *
 * 三种输入都接受：本工具导出的完整包、裸存档信封 {version,checksum,state}、
 * 以及只有 state 的纯进度 JSON（后两者只恢复游戏进度，不动本机设置与资源）。
 *
 * 导入完成后由设置页重新载入页面：这样 store、ThemeContext、壁纸/字体的
 * 运行时 URL 全部按同一份新数据重建，不会出现内存状态与磁盘不一致。
 */
import { SCHEMA_VERSION } from './constants';
import {
  beginSaveReplacement, fnv1aHash, hydrateState,
  makeSaveEnvelope, writeSaveEnvelope,
} from './storage';
import type { SaveEnvelope } from './storage';
import {
  DEFAULT_SETTINGS, clearAssets, getAsset, loadSettings,
  putAsset, saveSettings,
} from './settings';
import type { GwSettings } from './settings';
import type { WorkshopState } from './types';

export const SAVE_BUNDLE_FORMAT = 'graphite-cedar-save';
export const SAVE_BUNDLE_VERSION = 1;
/** 导入文件上限；正常存档远小于此，用于挡住误选的大文件或恶意输入。 */
export const MAX_IMPORT_BYTES = 32 * 1024 * 1024;

export interface AssetPayload {
  dataUrl: string;
  mime: string;
  name?: string;
}

export interface BundleAssets {
  wallpaper?: AssetPayload;
  customFont?: AssetPayload;
}

export interface GwSaveBundle {
  format: typeof SAVE_BUNDLE_FORMAT;
  formatVersion: number;
  exportedAt: string;
  app: { name: string; schemaVersion: number };
  game: SaveEnvelope | null;
  settings: GwSettings | null;
  assets: BundleAssets | null;
}

export interface ImportSummary {
  exportedAt: string | null;
  credits: number | null;
  totalPencilsCrafted: number | null;
  hasGame: boolean;
  hasSettings: boolean;
  hasWallpaper: boolean;
  hasFont: boolean;
  kind: '完整存档包' | '裸存档信封' | '纯进度 JSON';
}

export interface ParsedImport {
  game: SaveEnvelope | null;
  settings: GwSettings | null;
  /** null 表示包内不含资源段 —— 保持本机壁纸/字体原样，不删除。 */
  assets: BundleAssets | null;
  summary: ImportSummary;
}

// ---------------------------------------------------------------- Blob 编码

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('读取资源失败'));
    reader.readAsDataURL(blob);
  });
}

/** 不依赖 fetch(data:)，手动解 base64，兼容 Android System WebView。 */
function dataUrlToBlob(dataUrl: string): Blob {
  const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(dataUrl);
  if (!match) throw new Error('存档内的资源编码格式不正确');
  const mime = match[1] || 'application/octet-stream';
  if (match[2]) {
    let binary: string;
    try { binary = atob(match[3].replace(/\s/g, '')); }
    catch { throw new Error('存档内的资源 base64 已损坏'); }
    // 用 ArrayBuffer 而非 Uint8Array 直接喂 Blob：新版 TS 的
    // Uint8Array<ArrayBufferLike> 不一定是合法 BlobPart。
    const buffer = new ArrayBuffer(binary.length);
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([buffer], { type: mime });
  }
  return new Blob([decodeURIComponent(match[3])], { type: mime });
}

// ---------------------------------------------------------------- 导出

export async function buildSaveBundle(state: WorkshopState): Promise<GwSaveBundle> {
  const assets: BundleAssets = {};
  const slots: { key: string; slot: keyof BundleAssets }[] = [
    { key: 'wallpaper', slot: 'wallpaper' },
    { key: 'customFont', slot: 'customFont' },
  ];
  for (const { key, slot } of slots) {
    const blob = await getAsset(key).catch(() => null);
    if (blob && blob.size > 0) {
      assets[slot] = {
        dataUrl: await blobToDataUrl(blob),
        mime: blob.type || 'application/octet-stream',
        name: key,
      };
    }
  }
  // 进度取内存最新值；存档时间记为「导出这一刻」。
  // 内存 state.lastSavedAt 是本次会话启动时刻（saveWorkshopState 只写盘不回写内存），
  // 直接原样导出会让导入后按会话启动时间结算离线收益，语义不对。
  const exportState: WorkshopState = {
    ...state,
    schemaVersion: SCHEMA_VERSION,
    lastSavedAt: Date.now(),
  };
  return {
    format: SAVE_BUNDLE_FORMAT,
    formatVersion: SAVE_BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    app: { name: 'Graphite & Cedar', schemaVersion: SCHEMA_VERSION },
    game: makeSaveEnvelope(exportState),
    settings: loadSettings(),
    assets: Object.keys(assets).length > 0 ? assets : null,
  };
}

export function serializeSaveBundle(bundle: GwSaveBundle): string {
  return JSON.stringify(bundle, null, 2);
}

export function buildSaveFileName(date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `石墨工坊-存档-${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}`
    + `-${p(date.getHours())}${p(date.getMinutes())}.json`;
}

/** 触发浏览器 / WebView 下载；下载不可用时设置页仍提供文本通道兜底。 */
export function downloadSaveText(text: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  window.setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 4000);
}

// ---------------------------------------------------------------- 解析与校验

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeGame(raw: unknown): SaveEnvelope {
  const env = asObject(raw);
  const state = asObject(env?.state);
  if (!env || !state) throw new Error('存档包缺少游戏进度数据');
  const serialized = JSON.stringify(state);
  if (typeof env.checksum === 'string' && env.checksum.length > 0) {
    if (fnv1aHash(serialized) !== env.checksum) {
      throw new Error('FNV-1a 校验失败，文件可能被修改或已损坏');
    }
  }
  return {
    version: typeof env.version === 'number' ? env.version : SCHEMA_VERSION,
    checksum: typeof env.checksum === 'string' && env.checksum
      ? env.checksum
      : fnv1aHash(serialized),
    state: state as unknown as WorkshopState,
  };
}

function num(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** 设置做字段级白名单归一化，避免导入文件里的异常值把界面写坏。 */
function normalizeSettings(raw: unknown): GwSettings | null {
  const obj = asObject(raw);
  if (!obj) return null;
  const hex = typeof obj.accentHex === 'string' && /^#[0-9a-fA-F]{6}$/.test(obj.accentHex)
    ? obj.accentHex
    : DEFAULT_SETTINGS.accentHex;
  return {
    volume: num(obj.volume, DEFAULT_SETTINGS.volume, 0, 1),
    haptics: bool(obj.haptics, DEFAULT_SETTINGS.haptics),
    reducedMotion: bool(obj.reducedMotion, DEFAULT_SETTINGS.reducedMotion),
    wallpaperOn: bool(obj.wallpaperOn, DEFAULT_SETTINGS.wallpaperOn),
    wallpaperBlur: num(obj.wallpaperBlur, DEFAULT_SETTINGS.wallpaperBlur, 0, 40),
    wallpaperDim: num(obj.wallpaperDim, DEFAULT_SETTINGS.wallpaperDim, 0, 95),
    autoAccent: bool(obj.autoAccent, DEFAULT_SETTINGS.autoAccent),
    accentHex: hex,
    customFontOn: bool(obj.customFontOn, DEFAULT_SETTINGS.customFontOn),
    fontScale: num(obj.fontScale, DEFAULT_SETTINGS.fontScale, 0.9, 1.3),
    sparkleDensity: num(obj.sparkleDensity, DEFAULT_SETTINGS.sparkleDensity, 0.35, 2),
  };
}

function normalizeAssets(raw: unknown): BundleAssets | null {
  const obj = asObject(raw);
  if (!obj) return null;
  const out: BundleAssets = {};
  for (const slot of ['wallpaper', 'customFont'] as const) {
    const item = asObject(obj[slot]);
    if (item && typeof item.dataUrl === 'string' && item.dataUrl.startsWith('data:')) {
      out[slot] = {
        dataUrl: item.dataUrl,
        mime: typeof item.mime === 'string' ? item.mime : 'application/octet-stream',
        ...(typeof item.name === 'string' ? { name: item.name } : {}),
      };
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function looksLikeRawState(obj: Record<string, unknown>): boolean {
  return 'materials' in obj || 'stages' in obj || 'inventory' in obj
    || 'credits' in obj || 'techs' in obj;
}

export function parseSaveText(text: string): ParsedImport {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('文件内容为空');
  if (trimmed.length > MAX_IMPORT_BYTES) throw new Error('文件超过 32MB，疑似不是存档文件');

  let doc: unknown;
  try { doc = JSON.parse(trimmed); }
  catch { throw new Error('不是有效的 JSON 文件'); }
  const obj = asObject(doc);
  if (!obj) throw new Error('存档内容为空或格式不正确');

  let game: SaveEnvelope | null = null;
  let settings: GwSettings | null = null;
  let assets: BundleAssets | null = null;
  let exportedAt: string | null = null;
  let kind: ImportSummary['kind'];

  if (obj.format === SAVE_BUNDLE_FORMAT) {
    if (obj.formatVersion !== SAVE_BUNDLE_VERSION) {
      throw new Error(`存档包版本 v${String(obj.formatVersion)} 不兼容，请用对应版本导出`);
    }
    kind = '完整存档包';
    exportedAt = typeof obj.exportedAt === 'string' ? obj.exportedAt : null;
    game = obj.game ? normalizeGame(obj.game) : null;
    settings = normalizeSettings(obj.settings);
    assets = normalizeAssets(obj.assets);
    if (!game && !settings && !assets) throw new Error('存档包内没有任何可恢复的数据');
  } else if ('state' in obj && ('checksum' in obj || 'version' in obj)) {
    kind = '裸存档信封';
    game = normalizeGame(obj);
  } else if (looksLikeRawState(obj)) {
    kind = '纯进度 JSON';
    game = makeSaveEnvelope(hydrateState(obj as unknown as Partial<WorkshopState>));
  } else {
    throw new Error('无法识别的存档格式（需要完整存档包 / 存档信封 / 进度 JSON）');
  }

  const state = game?.state as Partial<WorkshopState> | undefined;
  return {
    game,
    settings,
    assets,
    summary: {
      exportedAt,
      credits: typeof state?.credits === 'number' ? state.credits : null,
      totalPencilsCrafted: typeof state?.totalPencilsCrafted === 'number'
        ? state.totalPencilsCrafted : null,
      hasGame: !!game,
      hasSettings: !!settings,
      hasWallpaper: !!assets?.wallpaper,
      hasFont: !!assets?.customFont,
      kind,
    },
  };
}

// ---------------------------------------------------------------- 写入

/**
 * 先把所有资源解码完成（失败则零写入），再加锁落地，最后写游戏存档。
 * 加锁后定时自动保存与 pagehide 保存都会被 storage.ts 拦住，不会覆盖导入结果。
 */
export async function applyImportedSave(parsed: ParsedImport): Promise<void> {
  const prepared: { key: string; blob: Blob }[] = [];
  if (parsed.assets) {
    if (parsed.assets.wallpaper) {
      prepared.push({ key: 'wallpaper', blob: dataUrlToBlob(parsed.assets.wallpaper.dataUrl) });
    }
    if (parsed.assets.customFont) {
      prepared.push({ key: 'customFont', blob: dataUrlToBlob(parsed.assets.customFont.dataUrl) });
    }
  }

  const unlock = beginSaveReplacement();
  try {
    if (parsed.settings) {
      const next = { ...parsed.settings };
      // 资源段会整体替换 IndexedDB；缺哪项就关掉对应开关，避免开关亮着却没有资源。
      if (parsed.assets) {
        if (!parsed.assets.wallpaper) next.wallpaperOn = false;
        if (!parsed.assets.customFont) next.customFontOn = false;
      }
      saveSettings(next);
    }
    if (parsed.assets) {
      await clearAssets().catch(() => {});
      for (const { key, blob } of prepared) await putAsset(key, blob);
    }
    // 游戏存档最后写：前面任何一步失败都不会留下"进度已换、资源没换"的半套状态。
    if (parsed.game) writeSaveEnvelope(parsed.game);
  } catch (err) {
    unlock();
    throw err;
  }
}

/** 文件选择器的兼容读取（不依赖 File.text()，老 WebView 也能用）。 */
export function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsText(file, 'utf-8');
  });
}

/** 剪贴板写入，file:// 与 http:// 都有降级路径。 */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(text); return true; }
    catch { /* 落到 execCommand */ }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}
