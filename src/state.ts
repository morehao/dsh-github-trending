/**
 * 状态与运行记录：插件是这两份数据**唯一的写者**（ADR D-12）。
 *
 * - `state.json`：`{ lastRunAt, lastDigest, lastResult, pendingPr, releaseRuns }`，界面与工具读它；
 * - `history.json`：最近 90 条**榜单**记录（三周期共用），超出即裁掉最旧的；
 *   发版运行只进 `state.releaseRuns`（最近 30 条），不写这份历史；
 * - `runs/<id>.log`：单次核心 stderr（已脱敏），排障用。
 *
 * 写入一律「临时文件 + rename」，权限 0600：宿主崩溃时宁可丢最后一条，也不留半个 JSON。
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';

import { normalizeSettings, type Period, type Settings } from './config.js';
import { HISTORY_FILE, SETTINGS_FILE, STATE_FILE, dataDir } from './paths.js';

export const HISTORY_LIMIT = 90;

/** 预览副本上限：与 history 对齐，三周期混跑时也要留够 90 期。 */
export const PREVIEW_LIMIT = 90;

/** 一次预览只读这么多字节；超过的不复制，避免把大文件塞进状态目录。 */
export const PREVIEW_MAX_BYTES = 512 * 1024;

/** 契约 v2 的固定内容哈希算法；旧版状态没有这个字段，据此识别 legacy。 */
export const CONTENT_HASH_ALGO_V2 = 'jcs-sha256-v1';

/** 契约 v2 首次随核心 0.3.0 发布；比它更旧的核心产出的是 legacy 摘要。 */
const V2_CORE_MIN: [number, number, number] = [0, 3, 0];

export interface DigestIdentity {
  date: string;
  contentHash: string;
  /** 产出该 hash 的算法；v2 新写的一律是 jcs-sha256-v1。 */
  contentHashAlgo: string;
  coreVersion: string;
}

/**
 * 预览副本的元数据：只记「哪份文件、多大、内容 sha256」，正文进 previews/。
 * `file` 是仓库内相对路径，不落绝对路径（避免把用户目录写进状态）。
 */
export interface PreviewMeta {
  file: string;
  bytes: number;
  sha256: string;
  /** 只读接口截断时为 true；当前 512 KB 上限下正常不会出现。 */
  truncated?: boolean;
}

export interface RunRecord {
  id: string;
  at: string;
  kind: 'run' | 'dry-run';
  ok: boolean;
  skipped: boolean;
  /** `null` 表示没有错误。 */
  errorCode?: string;
  errorMessage?: string;
  /** push 等失败的机器可判定原因（stale-lease / non-fast-forward / auth ...）。 */
  errorReason?: string;
  /** 跳过原因：merged / pr-closed / unchanged。 */
  skipReason?: string;
  /** 本次是显式「强制重跑（忽略缓存）」；调度永不置位。仅用于展示与区分幂等。 */
  forced?: boolean;
  durationMs: number;
  files: number;
  /** 运行所属的调度时区日期（YYYY-MM-DD）；旧记录可能没有。 */
  date?: string;
  /** 本次产出周期（daily|weekly|monthly）；旧记录可能没有。 */
  period?: Period;
  contentHash?: string;
  branch?: string;
  commit?: string;
  prUrl?: string;
  preview?: PreviewMeta;
  coreVersion: string;
  model: { provider: string; model: string };
  languages: string[];
  warnings: string[];
  logFile?: string;
  /**
   * 本次任务 token 总量（= usage.totalTokens + releases.usage.totalTokens，含订阅阶段）。
   * 两个来源都缺省时该字段缺省（历史显示 `—`）。不拆维度。
   */
  tokens?: number;
  /** 发版订阅阶段摘要（只存展示需要的字段）；未启用/旧核心则缺省。 */
  releases?: ReleasesSummary;
  /**
   * 本次实际产出摘要的模型名（来自契约 0.7.1 `usage.usedModel`）。
   * 主模型成功时可与 `model.model` 相同；被备选模型接管时是备选名；降级原文/旧核心时缺省。
   */
  usedModel?: string;
  /** true = 契约 v1 时代留下的旧记录（contentHash 算法不同，不可与 v2 比较）。 */
  legacy?: boolean;
}

/** 发版订阅阶段在历史里保留的展示字段（来自契约 `ReleasesReport`）。 */
export interface ReleasesSummary {
  enabled: boolean;
  repos: number;
  newReleases: number;
  summarized?: number;
  degraded?: number;
  failed?: number;
  skipped?: number;
}

export interface PendingPr {
  url: string;
  createdAt: string;
  /** 该 PR 对应的 digest 日期（YYYY-MM-DD）；用于判断「同日重跑」是否真的会撞分支。 */
  date?: string;
}

/**
 * 一次发版订阅运行的记录（与榜单的 `RunRecord` 分开）。
 *
 * 为什么不复用 `history.json`：发版文档按周累积、一跑就是十几次 GitHub 请求 + 每周一次
 * 模型调用，它的失败/限流节奏与榜单完全无关；混在一起会污染「今天榜单有没有产出」的判断。
 * 计数语义由契约 `ReleasesReport` 定义：checked=检查过的仓库数，changed=真正写了文档的仓库数。
 */
export interface ReleaseRunRecord {
  id: string;
  /** ISO 时间（UTC）。 */
  startedAt: string;
  /** ISO 时间（UTC）。 */
  finishedAt: string;
  status: 'ok' | 'failed' | 'skipped' | 'cancelled';
  checked: number;
  /** 本轮该周期分支上解析到的订阅仓库总数（releases.repos）。用于区分「没订阅」与「无变化」。 */
  subscribed?: number;
  changed: number;
  newTags: number;
  summarized: number;
  degraded: number;
  failed: number;
  rateLimited: number;
  durationMs: number;
  tokens?: number;
  commit?: string;
  prUrl?: string;
  branch?: string;
  errorCode?: string;
  errorMessage?: string;
  coreVersion?: string;
  /** 单仓手动触发时记录该仓库（owner/repo）；全量运行缺省。仅展示用。 */
  scopeRepo?: string;
  /** 本次是否为「强制重新生成」（忽略缓存、重新调模型）；仅在用户显式点「重新生成」时为 true。 */
  forced?: boolean;
}

/** 发版运行记录上限：一周一次的话正好留半年，够复盘又不会让 state.json 膨胀。 */
export const RELEASE_RUN_LIMIT = 30;

export interface PluginState {
  lastRunAt?: string;
  /** 最近一次成功（ok=true，含 skipped，不含 dry-run）的运行时间；调度判重与工具读它。 */
  lastSuccessAt?: string;
  /** 各周期最近一次成功投递（不含 dry-run）的 ISO 时间；历史展示用，不再作为定时去重依据。 */
  periodSuccess?: Partial<Record<Period, string>>;
  /**
   * 各业务周期已确认到的最近期键高水位（单调前进，永不清空）：
   * daily=`YYYY-MM-DD`（本地日）、weekly=ISO 周（如 `2026-W44`）、monthly=`YYYY-MM`。
   * 定时运行成功后推进；调度用它判「同一期是否已产出」，候选期键 ≤ 此值一律跳过。
   */
  confirmedThrough?: Partial<Record<Period, string>>;
  /** 各周期 `confirmedThrough` 水位对应的 slot 时刻（ISO）；审计/展示，不参与判定。 */
  confirmedAt?: Partial<Record<Period, string>>;
  /**
   * 各周期启用下界（ISO 时刻）：slot 早于它则该期不补。仅在「周期新进入启用集合 / 首装 /
   * 重新启用」时设为当时刻；改 time/weekday/timezone 不动它。
   */
  enabledSince?: Partial<Record<Period, string>>;
  lastDigest?: DigestIdentity;
  lastResult?: RunRecord;
  pendingPr?: PendingPr;
  /** 最近 30 次发版运行，最新在前；旧 state 里没有这个字段。 */
  releaseRuns?: ReleaseRunRecord[];
  /** 最近一次发版运行结束时间（失败也算）。 */
  lastReleaseAt?: string;
  /** 最近一次**成功**发版运行所属的 ISO 周（如 `2026-W44`），周去重键。 */
  lastReleaseWeek?: string;
}

export interface HistoryFile {
  records: RunRecord[];
}

function readJson<T>(file: string, fallback: T): T {
  try {
    const text = readFileSync(file, 'utf8');
    const value: unknown = JSON.parse(text);
    if (typeof value === 'object' && value !== null) return value as T;
    return fallback;
  } catch {
    return fallback;
  }
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** 核心版本是否属于契约 v2（>= 0.3.0）。解析失败一律按 legacy 处理。 */
function coreVersionIsV2(coreVersion: unknown): boolean {
  if (typeof coreVersion !== 'string') return false;
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(coreVersion.trim());
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const [minMajor, minMinor, minPatch] = V2_CORE_MIN;
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

function digestIsV2(digest: DigestIdentity | undefined): boolean {
  return digest !== undefined && digest.contentHashAlgo === CONTENT_HASH_ALGO_V2 && coreVersionIsV2(digest.coreVersion);
}

/** 发版记录的读时守卫：只要求稳定字段在，计数缺省不补——脏行直接丢弃。 */
function isReleaseRunRecord(value: unknown): value is ReleaseRunRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    typeof record.startedAt === 'string' &&
    typeof record.finishedAt === 'string' &&
    (record.status === 'ok' || record.status === 'failed' || record.status === 'skipped' || record.status === 'cancelled')
  );
}

/** 读时清洗：legacy 的 lastDigest/pendingPr 不对外呈现，旧历史记录打 legacy 标。 */
function normalizeState(state: PluginState): PluginState {  const next: PluginState = { ...state };
  if (next.lastDigest !== undefined && !digestIsV2(next.lastDigest)) {
    delete next.lastDigest;
    delete next.pendingPr;
  }
  if (next.lastResult !== undefined && next.lastResult.legacy !== true && !coreVersionIsV2(next.lastResult.coreVersion)) {
    next.lastResult = { ...next.lastResult, legacy: true };
  }
  return next;
}

export interface LegacyMigrationResult {
  stateChanged: boolean;
  clearedDigest: boolean;
  clearedPendingPr: boolean;
  historyMarked: number;
}

/** 原子写：同目录临时文件写完再 rename，权限 0600。 */
export function writeJsonAtomic(file: string, value: unknown): void {
  ensureDir(path.dirname(file));
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

export interface StoreOptions {
  env?: NodeJS.ProcessEnv;
  /** 直接指定目录，测试用。 */
  dir?: string;
}

export class Store {
  readonly dir: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: StoreOptions = {}) {
    this.env = options.env ?? process.env;
    this.dir = options.dir ?? dataDir(this.env);
  }

  get settingsPath(): string {
    return path.join(this.dir, SETTINGS_FILE);
  }

  get statePath(): string {
    return path.join(this.dir, STATE_FILE);
  }

  get historyPath(): string {
    return path.join(this.dir, HISTORY_FILE);
  }

  get logsPath(): string {
    // 必须跟随 `dir`：测试与自定义数据目录都只应写在自己的目录下，绝不回落到真实 ~/.dsh。
    return path.join(this.dir, 'runs');
  }

  get previewsPath(): string {
    return path.join(this.dir, 'previews');
  }

  readSettings(): Settings {
    return normalizeSettings(readJson<unknown>(this.settingsPath, {}));
  }

  writeSettings(settings: Settings): void {
    writeJsonAtomic(this.settingsPath, settings);
  }

  readState(): PluginState {
    return normalizeState(readJson<PluginState>(this.statePath, {}));
  }

  writeState(state: PluginState): void {
    writeJsonAtomic(this.statePath, state);
  }

  /**
   * 把 v1 时代遗留的 state / history 一次性清洗落盘：清掉不可信的 lastDigest 与
   * 与之绑定的 pendingPr，并给旧历史记录打 legacy 标。插件启动时调用一次。
   */
  migrateLegacyState(): LegacyMigrationResult {
    const rawState = readJson<PluginState>(this.statePath, {});
    const nextState = normalizeState(rawState);
    const stateChanged = JSON.stringify(nextState) !== JSON.stringify(rawState);
    if (stateChanged) this.writeState(nextState);

    const rawHistory = readJson<HistoryFile>(this.historyPath, { records: [] });
    const records = Array.isArray(rawHistory.records) ? rawHistory.records : [];
    let historyMarked = 0;
    const nextRecords = records.map((record) => {
      if (record.legacy === true || coreVersionIsV2(record.coreVersion)) return record;
      historyMarked += 1;
      return { ...record, legacy: true };
    });
    if (historyMarked > 0) writeJsonAtomic(this.historyPath, { records: nextRecords });

    return {
      stateChanged,
      clearedDigest: rawState.lastDigest !== undefined && nextState.lastDigest === undefined,
      clearedPendingPr: rawState.pendingPr !== undefined && nextState.pendingPr === undefined,
      historyMarked,
    };
  }

  readHistory(): RunRecord[] {
    return this.readHistoryRaw().map((record) =>
      record.legacy === true || coreVersionIsV2(record.coreVersion) ? record : { ...record, legacy: true },
    );
  }

  /** 原始历史（不做 legacy 标注）：写入路径用它，避免把「读时标注」持久化。 */
  private readHistoryRaw(): RunRecord[] {
    const file = readJson<HistoryFile>(this.historyPath, { records: [] });
    return Array.isArray(file.records) ? file.records : [];
  }

  /** 记录一次运行：历史裁剪到 HISTORY_LIMIT 条，state 同步更新。 */
  recordRun(record: RunRecord, next: Partial<PluginState> = {}): void {
    const records = [record, ...this.readHistoryRaw()].slice(0, HISTORY_LIMIT);
    writeJsonAtomic(this.historyPath, { records });
    const state = this.readState();
    this.writeState({ ...state, ...next, lastResult: record });
  }

  /**
   * 记录一次发版运行：只写 `state.json`（不发版记录进 `history.json`，两者节奏不同）。
   * 记录裁剪到 RELEASE_RUN_LIMIT 条，`next` 用来顺带更新 lastReleaseAt/lastReleaseWeek。
   */
  appendReleaseRun(record: ReleaseRunRecord, next: Partial<PluginState> = {}): void {
    const state = this.readState();
    const runs = [record, ...(Array.isArray(state.releaseRuns) ? state.releaseRuns : [])].slice(0, RELEASE_RUN_LIMIT);
    this.writeState({ ...state, ...next, releaseRuns: runs });
  }

  /** 读发版运行记录；缺失/损坏（不是数组或行不是对象）一律按空数组处理，不让界面崩。 */
  readReleaseRuns(): ReleaseRunRecord[] {
    const state = this.readState();
    if (!Array.isArray(state.releaseRuns)) return [];
    return state.releaseRuns.filter(isReleaseRunRecord);
  }

  newLogPath(id: string): string {
    ensureDir(this.logsPath);
    return path.join(this.logsPath, `${id}.log`);
  }

  appendLog(file: string, line: string): void {
    ensureDir(path.dirname(file));
    appendFileSync(file, `${line}\n`, { mode: 0o600 });
  }

  hasLog(file: string): boolean {
    return existsSync(file);
  }

  readLog(file: string, maxBytes = 64 * 1024): string {
    try {
      const text = readFileSync(file, 'utf8');
      return text.length > maxBytes ? text.slice(text.length - maxBytes) : text;
    } catch {
      return '';
    }
  }

  /** 预览副本路径；写入前才建目录，读接口不会凭空创建目录。 */
  previewPath(id: string): string {
    return path.join(this.previewsPath, `${id}.md`);
  }

  /** 写预览副本：同目录临时文件 + rename、0600；写完裁到 30 份。 */
  writePreview(id: string, text: string): void {
    ensureDir(this.previewsPath);
    const file = this.previewPath(id);
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temp, text, { mode: 0o600 });
    renameSync(temp, file);
    this.prunePreviews();
  }

  /** 读预览副本；不存在/不可读返回 undefined，超过上限时截断。 */
  readPreview(id: string, maxBytes = PREVIEW_MAX_BYTES): { text: string; truncated: boolean } | undefined {
    const file = this.previewPath(id);
    try {
      const stat = statSync(file);
      if (!stat.isFile()) return undefined;
      const truncated = stat.size > maxBytes;
      const buffer = readFileSync(file);
      return {
        text: (truncated ? buffer.subarray(0, maxBytes) : buffer).toString('utf8'),
        truncated,
      };
    } catch {
      return undefined;
    }
  }

  /** 只保留最近 `keep` 份预览副本；按 mtime 倒序，任何错误都忽略。 */
  prunePreviews(keep = PREVIEW_LIMIT): void {
    let names: string[];
    try {
      names = readdirSync(this.previewsPath);
    } catch {
      return;
    }
    const entries: Array<{ file: string; mtimeMs: number }> = [];
    for (const name of names) {
      if (!name.endsWith('.md')) continue;
      const file = path.join(this.previewsPath, name);
      try {
        const stat = statSync(file);
        if (stat.isFile()) entries.push({ file, mtimeMs: stat.mtimeMs });
      } catch {
        // 并发删除/权限问题：跳过这一份，不影响其余裁剪。
      }
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const entry of entries.slice(keep)) {
      try {
        unlinkSync(entry.file);
      } catch {
        // 忽略：下次写入时还会再尝试裁剪。
      }
    }
  }
}

/** 运行 id：时间前缀便于按时间排序，随机后缀避免同毫秒撞车。 */
export function newRunId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  const random = Math.random().toString(36).slice(2, 8);
  return `${stamp}-${random}`;
}

/**
 * 历史里全部运行的 token 累计（不落盘，读时求和）。
 * 缺省 `tokens` 的旧记录按 0 计；全部都没有则返回 undefined（界面显示 `—`）。
 */
export function sumTokens(records: readonly RunRecord[]): number | undefined {
  let total = 0;
  let seen = false;
  for (const record of records) {
    if (typeof record.tokens === 'number' && Number.isFinite(record.tokens)) {
      total += record.tokens;
      seen = true;
    }
  }
  return seen ? total : undefined;
}
