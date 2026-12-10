/**
 * 一次运行的编排：校验 → 定位 → 握手 → 取密钥/起代理 → spawn 核心 → 记状态。
 *
 * 这里是「谁在跑」的唯一入口：HTTP 路由、工具、定时器都走 `Runner.run()` /
 * `Runner.runReleases()`，因此**同一时刻最多一个运行**（两条路径共用 `active` 锁）。
 * 榜单运行写 history.json；发版运行只写 `state.releaseRuns`，两者节奏完全不同。
 */
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

import type { NotifyChannelKey, Period, Settings } from '../config.js';
import { PERIODS, validateSettings } from '../config.js';
import { areaOf, hintOf, reasonOf, redact } from '../errors.js';
import { IpcError, compareVersions, NOTIFY_TEST_MIN_CORE_VERSION, type RunOutcome } from '../ipc.js';
import { handshake, type HandshakeResult } from '../core/handshake.js';
import { locateCore } from '../core/locate.js';
import { runCore } from '../core/run.js';
import { notifyTest, type NotifyTestResult } from '../core/notify-test.js';
import {
  CONTENT_HASH_ALGO_V2,
  newRunId,
  PREVIEW_MAX_BYTES,
  type PreviewMeta,
  type ReleaseRunRecord,
  type ReleasesSummary,
  type RunRecord,
  type Store,
} from '../state.js';
import { inspectCore, type CoreStatus } from './core.js';
import { resolveOutputLanguage, type ResolvedOutputLanguage } from './host-language.js';
import type { HostLanguageReader } from './host-locale.js';
import { credentialServices, resolveGithubToken, resolveNotifyEnv } from './credentials.js';
import { resolveModelKey } from './quickfill.js';
import { preflightModel, preflightFallback } from './preflight.js';
import { ProxyPool, type ProxyTarget } from './proxy.js';
import { isoWeekKey, zonedDateString } from './schedule.js';
import { runSubscribe } from './subscribe.js';

export interface RunSummary {
  id: string;
  ok: boolean;
  skipped: boolean;
  dryRun: boolean;
  date?: string;
  /** 本次产出周期（daily|weekly|monthly）。 */
  period?: Period;
  durationMs: number;
  coreVersion: string;
  files: number;
  contentHash?: string;
  branch?: string;
  commit?: string;
  prUrl?: string;
  preview?: PreviewMeta;
  /** 核心给出的跳过原因（merged / pr-closed / unchanged）。 */
  skipReason?: string;
  /** 本次是显式「强制重跑（忽略缓存）」；调度永不置位。 */
  forced?: boolean;
  error?: {
    code: string;
    message: string;
    hint: string;
    area: string;
    retriable: boolean;
    inferred?: boolean;
    /** 机器可判定的细分原因（push 失败时由核心给出）。 */
    reason?: string;
  };
  warnings: string[];
  logFile?: string;
  channel?: 'fifo' | 'tmpfile';
  proxy?: boolean;
  /** 本次任务 token 总量（榜单 + 订阅阶段，含订阅）；两者都缺省则缺省。 */
  tokens?: number;
  /** 发版订阅阶段摘要；未启用/旧核心则缺省。 */
  releases?: ReleasesSummary;
  /** 本次实际产出摘要的模型名（契约 0.7.1 `usage.usedModel`）；旧核心/降级原文时缺省。 */
  usedModel?: string;
  /** 核心从哪来：env/settings 覆盖、缓存、还是本次下载。 */
  coreSource?: 'settings' | 'env' | 'cache' | 'download';
  coreTag?: string;
}

export interface RunRequestOptions {
  dryRun?: boolean;
  date?: string;
  /** 标的周期；缺省取 settings.trending.since（手动/工具运行）。 */
  period?: Period;
  /** 强制重跑：忽略摘要缓存、重新生成（核心 `run --force`）；仅手动/工具触发，调度永不设置。 */
  force?: boolean;
  /**
   * 定时运行确认的 slot 时刻（ISO）与业务期键：仅 `trigger==='schedule'` 且由调度传入时，
   * 成功后据此单调推进 `state.confirmedThrough[period]`。手动/工具/批量不透传。
   */
  slotAt?: string;
  periodKey?: string;
  trigger: 'manual' | 'schedule' | 'tool';
}

export interface RunnerDeps {
  store: Store;
  get: (name: string) => unknown;
  env?: NodeJS.ProcessEnv;
  /** 宿主语言偏好读取器（读 namespace 'locale' 的 preference）；缺省/读不到 → 回落 zh。 */
  hostLanguage?: HostLanguageReader;
  /** 运行结束（成功或失败）后回调，用于刷新调度/界面缓存。 */
  onFinished?: (summary: RunSummary) => void;
  /** 预览副本这类「可失败但不阻断运行」的事件走这里，不写进 warnings。 */
  logger?: (event: string, data?: Record<string, unknown>) => void;
  /** 预检用的 fetch 注入点（离线测试用）；缺省用全局 fetch。 */
  fetchImpl?: typeof fetch;
}

function repoProblem(repoPath: string): { code: string; message: string } | undefined {
  if (repoPath.trim() === '') return { code: 'CONFIG_INVALID', message: '还没有选择归档仓库' };
  if (!existsSync(repoPath)) return { code: 'REPO_NOT_GIT', message: `目录不存在：${repoPath}` };
  try {
    if (!statSync(repoPath).isDirectory()) return { code: 'REPO_NOT_GIT', message: `不是目录：${repoPath}` };
  } catch {
    return { code: 'REPO_NOT_GIT', message: `无法访问：${repoPath}` };
  }
  if (!existsSync(path.join(repoPath, '.git'))) {
    return { code: 'REPO_NOT_GIT', message: `不是 git 仓库：${repoPath}（插件不会替你 git init）` };
  }
  return undefined;
}

/**
 * 运行用哪一天：默认按调度时区算「今天」，而不是宿主机本地日期。
 * 核心 `run` 的 `--date` 默认取机器本地日期；宿主机时区与调度时区不一致时
 * 会生成错误日期/分支名，所以这里显式算好再透传。
 */
function runDate(settings: Settings, now: Date = new Date()): string {
  try {
    return zonedDateString(now, settings.schedule.timezone);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/**
 * 契约计数/时长取值：缺失或非数字一律按 0（旧核心没有 checked/changed）。
 * 入参是 unknown 是因为本地契约包还是 0.3.0，`ReleasesReport` 的索引签名认不出新字段。
 */
function counterOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * 从契约 `RunOutcome` 投影出「token 总量」与「发版摘要」：
 * - `tokens` = usage.totalTokens + releases.usage.totalTokens（含订阅阶段）；
 *   两个来源都缺省则 `tokens` 缺省（历史显示 `—`）。
 * - `releases` 只在 outcome 带 `releases` 块时才有（旧核心或 enabled=false 都无）。
 */
export function projectUsage(outcome: RunOutcome): { tokens?: number; releases?: ReleasesSummary; usedModel?: string } {
  const usageTokens = outcome.usage?.totalTokens;
  const releasesTokens = outcome.releases?.usage?.totalTokens;
  let tokens: number | undefined;
  if (typeof usageTokens === 'number' || typeof releasesTokens === 'number') {
    tokens = (typeof usageTokens === 'number' ? usageTokens : 0) + (typeof releasesTokens === 'number' ? releasesTokens : 0);
  }
  // 契约 0.7.1 起 usage 带 `usedModel`：本次实际产出摘要的模型名（主成功=主名、被备选接管=备选名、
  // 全失败降级原文时缺省）。旧核心没有该字段，缺省即不展示。
  const usedModel = typeof outcome.usage?.usedModel === 'string' && outcome.usage.usedModel !== '' ? outcome.usage.usedModel : undefined;
  const releases: ReleasesSummary | undefined =
    outcome.releases === undefined
      ? undefined
      : {
          enabled: outcome.releases.enabled,
          repos: outcome.releases.repos,
          newReleases: outcome.releases.newReleases,
          ...(outcome.releases.summarized === undefined ? {} : { summarized: outcome.releases.summarized }),
          ...(outcome.releases.degraded === undefined ? {} : { degraded: outcome.releases.degraded }),
          ...(outcome.releases.failed === undefined ? {} : { failed: outcome.releases.failed }),
          ...(outcome.releases.skipped === undefined ? {} : { skipped: outcome.releases.skipped }),
        };
  return {
    ...(tokens === undefined ? {} : { tokens }),
    ...(releases === undefined ? {} : { releases }),
    ...(usedModel === undefined ? {} : { usedModel }),
  };
}

export class Runner {
  private active: { id: string; controller: AbortController; startedAt: string } | undefined;
  /** 批量运行（一次触发跑多个周期）期间为 true，挡住外部并发触发。 */
  private batching = false;
  private readonly deps: RunnerDeps;
  /** 宿主语言偏好读取器（可被 setHostLanguage 在 settings 服务就绪后替换）。 */
  private hostLanguageReader: HostLanguageReader;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
    this.hostLanguageReader = deps.hostLanguage ?? (() => undefined);
  }

  /** settings 服务晚到时替换语言偏好读取器（幂等，懒注册）。 */
  setHostLanguage(reader: HostLanguageReader): void {
    this.hostLanguageReader = reader;
  }

  /**
   * 解析本次运行的输出语言：显式 settings > 宿主 locale > zh（中英外回落 zh）。
   * 每次运行都现读宿主偏好，用户改宿主语言后无需重启插件。
   */
  resolveOutputLanguage(settings: Settings): ResolvedOutputLanguage {
    let hostPref: string | undefined;
    try {
      hostPref = this.hostLanguageReader();
    } catch {
      hostPref = undefined;
    }
    return resolveOutputLanguage(settings.outputLanguage, hostPref);
  }

  get running(): { id: string; startedAt: string } | undefined {
    return this.active === undefined ? undefined : { id: this.active.id, startedAt: this.active.startedAt };
  }

  /** 是否已有运行占锁：单跑（active）或批量（batching）。调度据此判 busy，不猜私有字段。 */
  get busy(): boolean {
    return this.active !== undefined || this.batching;
  }

  cancel(): boolean {
    if (this.active === undefined) return false;
    this.active.controller.abort();
    return true;
  }

  async run(options: RunRequestOptions, _internal = false): Promise<RunSummary> {
    const env = this.deps.env ?? process.env;
    const store = this.deps.store;
    const settings = store.readSettings();
    const credentials = credentialServices(this.deps.get);

    if (!_internal && (this.active !== undefined || this.batching)) {
      throw new IpcError('CONFIG_INVALID', `已有一次运行在进行中（${this.active?.id ?? '批量运行'}），请先等待或取消`);
    }

    const problems = validateSettings(settings);
    if (problems.length > 0) {
      const first = problems[0];
      throw new IpcError(first?.code ?? 'CONFIG_INVALID', `配置不完整：${first?.message ?? '未知问题'}`);
    }
    const repoIssue = repoProblem(settings.repo.path);
    if (repoIssue !== undefined) throw new IpcError(repoIssue.code, repoIssue.message);

    const dryRun = options.dryRun === true;
    const date = options.date !== undefined && options.date !== '' ? options.date : runDate(settings);
    const period: Period = options.period ?? settings.trending.since;

    // 补跑隔离：定时运行若按历史日期归档（catch-up，date ≠ 今天），只跑榜单相关 stage
    //（trending+digest），不让历史日期流进 releases stage（核心 releasewatch 用 --date 算周）。
    // 同日定时运行维持原行为（跑全部已启用 stage，含订阅合并）。
    const isHistoricalCatchUp = options.trigger === 'schedule' && date !== runDate(settings);
    const stages = isHistoricalCatchUp ? ['trending', 'digest'] : undefined;

    const id = newRunId();
    const controller = new AbortController();
    const startedAt = new Date().toISOString();
    this.active = { id, controller, startedAt };
    const logFile = store.newLogPath(id);
    const startedMs = Date.now();
    let proxyPool: ProxyPool | undefined;

    try {
      const core = await locateCore({ settings, env, allowDownload: settings.coreAutoDownload });
      if (core.downloaded === true) {
        store.appendLog(logFile, `[core] 已下载核心 ${core.tag ?? ''} → ${core.path}`);
      }
      const handshakeResult: HandshakeResult = await handshake(core, { signal: controller.signal });
      if (!handshakeResult.supportedProviders.includes(settings.model.provider)) {
        throw new IpcError(
          'MODEL_PROVIDER_UNSUPPORTED',
          `核心不支持 provider「${settings.model.provider}」；可用：${handshakeResult.supportedProviders.join(' / ')}`,
        );
      }

      // `--force` 随 ipc v3 一起成为无条件下限（握手已要求核心 0.9.0+），不再按版本降级。
      const effectiveForce = options.force === true;

      const model = await this.openModelChannel({ settings, credentials, env, logFile });
      const apiKey = model.apiKey;
      proxyPool = model.pool;

      // P0：运行前模型可达性预检，避免「模型全挂 → 核心静默降级 → 发一条烂推送」。
      // 主模型可用直接放行；主挂但备选可用则记录回落后继续（核心会自行按链回落）；
      // 主与全部备选都不可用时，非 dryRun 直接拒绝本次运行（dryRun 仅告警，便于试跑排障）。
      const reachability = await this.checkModelReachability({ settings, credentials, env, logFile, dryRun });
      if (!reachability.usable) {
        throw new IpcError('MODEL_UNAVAILABLE', `所有模型均不可用，已拒绝运行：${reachability.summary}`);
      }

      const github = await resolveGithubToken(credentials, settings.github.authMode, settings.github.tokenRef, { env });
      if (github.token === undefined) {
        store.appendLog(logFile, '[github] 未找到 token：push/PR 会失败并返回 GITHUB_AUTH（dryRun 不受影响）');
      }

      // 通知渠道 ${VAR} 解析为真实值并注入子进程 env（核心从 env 展开 ${VAR}）。
      const notifyEnv = await resolveNotifyEnv(credentials, model.effectiveSettings.notify.channels, env);
      const notifySecrets = Object.values(notifyEnv);

      const result = await runCore({
        core,
        version: handshakeResult.version,
        settings: model.effectiveSettings,
        apiKey,
        fallbackApiKeys: model.fallbackApiKeys,
        ...(github.token === undefined ? {} : { token: github.token }),
        date,
        period,
        dryRun,
        ...(stages === undefined ? {} : { stages }),
        trigger: options.trigger === 'schedule' ? 'schedule' : 'manual',
        resolvedOutputLanguage: this.resolveOutputLanguage(settings).language,
        ...(effectiveForce ? { force: true } : {}),
        ...(model.baseURLOverride === undefined ? {} : { baseURLOverride: model.baseURLOverride }),
        signal: controller.signal,
        timeoutMs: settings.run.timeoutMs,
        ...(Object.keys(notifyEnv).length === 0 ? {} : { notifyEnv }),
        secrets: [apiKey, ...model.fallbackApiKeys, github.token, ...notifySecrets],
        onStderr: (line) => store.appendLog(logFile, line),
      });
      const outcome: RunOutcome = result.outcome;
      const summary = this.summarize({
        id,
        outcome,
        dryRun,
        date,
        period,
        logFile,
        channel: result.channelKind,
        proxy: proxyPool !== undefined,
        coreSource: core.source,
        ...(core.tag === undefined ? {} : { coreTag: core.tag }),
        ...(effectiveForce ? { forced: true } : {}),
      });
      // 预览直接来自 RunResult.digest（ipc v3）：不再读用户仓库，合并后切 base / 删分支都不影响。
      const preview = this.capturePreview({ id, outcome, secrets: [apiKey, ...model.fallbackApiKeys, github.token] });
      if (preview !== undefined) summary.preview = preview;
      this.record(summary, settings, options);
      return summary;
    } catch (error) {
      const cancelled = controller.signal.aborted || (error instanceof IpcError && error.code === 'CORE_CANCELLED');
      const summary = this.failureSummary({
        id,
        error: cancelled && !(error instanceof IpcError && error.code === 'CORE_CANCELLED')
          ? new IpcError('CORE_CANCELLED', '运行已取消：核心进程已终止，未提交任何状态')
          : error,
        dryRun,
        date,
        period,
        logFile,
        durationMs: Date.now() - startedMs,
      });
      this.record(summary, settings);
      return summary;
    } finally {
      if (proxyPool !== undefined) {
        const proxyCount = proxyPool.size;
        await proxyPool.closeAll();
        this.deps.store.appendLog(logFile, `[proxy] 已关闭全部回环代理（${proxyCount} 个）`);
      }
      this.active = undefined;
    }
  }

  /**
   * 批量运行：按顺序对多个周期各跑一次（手动/工具触发时默认产出日/周/月三榜）。
   * 每次内部独享 id / 日志 / 摘要；整个批次期间置 `batching`，挡住外部并发触发。
   * 取消只中止当前周期，批次继续跑后续周期（用户取消单次即可）。
   */
  async runMany(options: RunRequestOptions & { periods?: Period[] }): Promise<RunSummary[]> {
    if (this.active !== undefined || this.batching) {
      throw new IpcError('CONFIG_INVALID', `已有一次运行在进行中（${this.active?.id ?? '批量运行'}），请先等待或取消`);
    }
    const periods = options.periods !== undefined && options.periods.length > 0 ? options.periods : [...PERIODS];
    this.batching = true;
    const summaries: RunSummary[] = [];
    try {
      for (const period of periods) {
        summaries.push(await this.run({ ...options, period }, true));
      }
    } finally {
      this.batching = false;
      this.active = undefined;
    }
    return summaries;
  }

  /**
   * 只跑发版订阅阶段（`run --stages releases`）。
   *
   * 与榜单运行共用同一把 `active` 锁：两条路径都会写同一份产物、读同一份订阅，
   * 并发跑会互相踩分支。和 `run()` 的区别只有三点：不带 dryRun、写完只落
   * `state.releaseRuns`（不碰 history.json）、自己**不**合并订阅 pending 队列
   * （`--stages releases` 让核心跳过那一步，合并只在完整 run 里发生）。
   */
  async runReleases(options: { trigger: 'manual' | 'schedule'; repo?: string; force?: boolean }): Promise<ReleaseRunRecord> {
    const env = this.deps.env ?? process.env;
    const store = this.deps.store;
    const settings = store.readSettings();
    const credentials = credentialServices(this.deps.get);

    if (this.active !== undefined || this.batching) {
      throw new IpcError('CONFIG_INVALID', '已有一次运行在进行中');
    }
    // 与 run() 同样的前置校验：配置/仓库不可用时直接抛，不落一条「假失败」记录。
    const problems = validateSettings(settings);
    if (problems.length > 0) {
      const first = problems[0];
      throw new IpcError(first?.code ?? 'CONFIG_INVALID', `配置不完整：${first?.message ?? '未知问题'}`);
    }
    const repoIssue = repoProblem(settings.repo.path);
    if (repoIssue !== undefined) throw new IpcError(repoIssue.code, repoIssue.message);

    const id = newRunId();
    const controller = new AbortController();
    const startedAt = new Date().toISOString();
    const startedMs = Date.now();
    this.active = { id, controller, startedAt };
    const logFile = store.newLogPath(id);
    let proxyPool: ProxyPool | undefined;
    // 单仓意图（options.repo）在 try/catch 都要用到：catch 里记录失败也要带上 scopeRepo。
    // 实际是否传 --repo 取决于核心版本闸门（见 try 内 effectiveRepo）。
    const requestedRepo = options.repo !== undefined && options.repo !== '' ? options.repo : undefined;
    // force 只允许手动触发（显式「重新生成」）；调度路径永不 force，避免定时任务反复重调模型。
    const effectiveForce = options.trigger === 'manual' && options.force === true;

    try {
      const core = await locateCore({ settings, env, allowDownload: settings.coreAutoDownload });
      if (core.downloaded === true) {
        store.appendLog(logFile, `[core] 已下载核心 ${core.tag ?? ''} → ${core.path}`);
      }
      const handshakeResult: HandshakeResult = await handshake(core, { signal: controller.signal });
      if (!handshakeResult.supportedProviders.includes(settings.model.provider)) {
        throw new IpcError(
          'MODEL_PROVIDER_UNSUPPORTED',
          `核心不支持 provider「${settings.model.provider}」；可用：${handshakeResult.supportedProviders.join(' / ')}`,
        );
      }

      // `--repo` 同样随 ipc v3 成为无条件下限（握手已要求核心 0.9.0+）。
      const effectiveRepo = requestedRepo;

      const model = await this.openModelChannel({ settings, credentials, env, logFile });
      proxyPool = model.pool;

      const github = await resolveGithubToken(credentials, settings.github.authMode, settings.github.tokenRef, { env });
      if (github.token === undefined) {
        store.appendLog(logFile, '[github] 未找到 token：拉取 Release 会失败并返回 GITHUB_AUTH');
      }

      // 订阅数只服务于把 `auto` 并发/预算解析成数字；读不到按 0（最保守的并发），
      // 绝不因为「数不清订阅」而让整次发版运行失败。
      const repoCount = await this.subscriptionCount(core.path, env);
      const notifyEnvRelease = await resolveNotifyEnv(credentials, model.effectiveSettings.notify.channels, env);
      const result = await runCore({
        core,
        version: handshakeResult.version,
        settings: model.effectiveSettings,
        apiKey: model.apiKey,
        fallbackApiKeys: model.fallbackApiKeys,
        ...(github.token === undefined ? {} : { token: github.token }),
        // 按发版调度时区算「今天」：与 lastReleaseWeek 的去重口径必须是同一天历。
        date: this.releaseDate(settings),
        period: settings.trending.since,
        dryRun: false,
        trigger: options.trigger === 'schedule' ? 'schedule' : 'manual',
        stages: ['releases'],
        ...(effectiveRepo === undefined ? {} : { repo: effectiveRepo }),
        ...(effectiveForce ? { force: true } : {}),
        repoCount,
        ...(model.baseURLOverride === undefined ? {} : { baseURLOverride: model.baseURLOverride }),
        signal: controller.signal,
        timeoutMs: settings.run.timeoutMs,
        ...(Object.keys(notifyEnvRelease).length === 0 ? {} : { notifyEnv: notifyEnvRelease }),
        secrets: [model.apiKey, ...model.fallbackApiKeys, github.token, ...Object.values(notifyEnvRelease)],
        onStderr: (line) => store.appendLog(logFile, line),
      });
      return this.recordReleaseRun({
        id,
        outcome: result.outcome,
        settings,
        startedAt,
        logFile,
        cancelled: controller.signal.aborted,
        ...(requestedRepo === undefined ? {} : { scopeRepo: requestedRepo }),
        ...(effectiveForce ? { forced: true } : {}),
      });
    } catch (error) {
      const aborted = controller.signal.aborted || (error instanceof IpcError && error.code === 'CORE_CANCELLED');
      return this.recordReleaseFailure({ id, error, aborted, settings, startedAt, startedMs, logFile, ...(requestedRepo === undefined ? {} : { scopeRepo: requestedRepo }) });
    } finally {
      if (proxyPool !== undefined) {
        const proxyCount = proxyPool.size;
        await proxyPool.closeAll();
        this.deps.store.appendLog(logFile, `[proxy] 已关闭全部回环代理（${proxyCount} 个）`);
      }
      this.active = undefined;
    }
  }

  /** 发版运行用哪一天：发版调度时区下的「今天」（不是榜单调度时区，两者可独立配置）。 */
  private releaseDate(settings: Settings, now: Date = new Date()): string {
    try {
      return zonedDateString(now, settings.releases.schedule.timezone);
    } catch {
      return now.toISOString().slice(0, 10);
    }
  }

  /**
   * 试发单渠道 webhook（或全部已启用渠道）：真实发送一条测试消息，返回逐渠道结果。
   *
   * 与 `run` 的区别：不抓取/不调模型/不碰仓库，不占用单运行并发锁（轻量、可并发）。
   * 核心从 env 展开 `${VAR}`，故这里同样解析并注入 `notifyEnv`（否则 `${VAR}` 配置拿不到地址）。
   */
  async testNotify(options: { channel?: NotifyChannelKey } = {}): Promise<NotifyTestResult> {
    const env = this.deps.env ?? process.env;
    const settings = this.deps.store.readSettings();
    const credentials = credentialServices(this.deps.get);

    const core = await locateCore({ settings, env, allowDownload: settings.coreAutoDownload });
    const handshakeResult = await handshake(core);
    if (compareVersions(handshakeResult.version.version, NOTIFY_TEST_MIN_CORE_VERSION) < 0) {
      throw new IpcError(
        'CORE_INCOMPATIBLE',
        `当前核心 ${handshakeResult.version.version} 不支持 webhook 试发：需要 trendradar ≥ ${NOTIFY_TEST_MIN_CORE_VERSION}。请在设置页「核心」点「下载核心」升级后再试。`,
      );
    }

    const notifyEnv = await resolveNotifyEnv(credentials, settings.notify.channels, env);
    return notifyTest({
      core,
      settings,
      ...(options.channel === undefined ? {} : { channel: options.channel }),
      ...(Object.keys(notifyEnv).length === 0 ? {} : { notifyEnv }),
    });
  }

  /** 订阅仓库数（best-effort，只影响 auto 解析）：任何失败都当 0，不阻塞发版运行。 */
  private async subscriptionCount(corePath: string, env: NodeJS.ProcessEnv): Promise<number> {
    try {
      const result = await runSubscribe({ action: 'list' }, { store: this.deps.store, env, corePath });
      return result.ok ? result.repos.length : 0;
    } catch {
      return 0;
    }
  }

  /**
   * P0：运行前模型可达性预检。
   *
   * 目的：核心在「模型不可用 + allowDegraded」时会静默降级（规则式兜底），把一次模型失效
   * 藏进「运行成功」里。插件在这里**主动**探一次，把失效暴露成明确结果：
   *   - 主模型可达 → `usable: true`；
   *   - 主挂、但备选链中任一可达 → `usable: true`，并写日志说明「主模型不可用(原因)，已回落备选 #n」；
   *   - 主与全部备选都不可用 → `usable: false`（非 dryRun 时由调用方拒绝本次运行）。
   *
   * 复用 `preflight.ts` 的判定（它已区分 unauthorized / not-found / rate-limited / timeout，
   * 代理模式走 `ctx.llm.stream`）。dryRun 时即便全挂也只告警不拦截（试跑不应被模型拦住），
   * 但仍会写日志，方便排障。整个预检不改变任何落盘状态、不消耗模型额度（1 token 级）。
   */
  private async checkModelReachability(input: {
    settings: Settings;
    credentials: ReturnType<typeof credentialServices>;
    env: NodeJS.ProcessEnv;
    logFile: string;
    dryRun: boolean;
  }): Promise<{ usable: boolean; summary: string }> {
    const { settings, credentials, env, logFile, dryRun } = input;
    // 预检的代理分支只需要宿主 llm 的 `stream`（与 openModelChannel 一致），
    // 不能用 listProviders 门控的 llmServices——否则只实现 stream 的宿主会被误判为「无 llm」。
    const llm = this.deps.get('llm') as Parameters<typeof preflightModel>[0]['llm'];
    const fetchImpl = this.deps.fetchImpl;
    const main = await preflightModel({ settings, credentials, llm, env, ...(fetchImpl === undefined ? {} : { fetchImpl }) });
    const mainLabel = `${settings.model.provider}${settings.model.hostProvider === '' ? '' : `→${settings.model.hostProvider}`}/${settings.model.model}`;
    if (main.ok) {
      this.deps.store.appendLog(logFile, `[model] 预检通过：主模型 ${mainLabel} 可达（${main.durationMs} ms）`);
      return { usable: true, summary: '主模型可达' };
    }
    const reason = main.code === undefined ? main.message ?? '未知' : `${main.code}：${main.message ?? ''}`.trim();
    this.deps.store.appendLog(logFile, `[model] 预检失败：主模型 ${mainLabel} 不可达（${reason}）`);
    const fallbacks = settings.model.fallbacks ?? [];
    for (let index = 0; index < fallbacks.length; index += 1) {
      const entry = fallbacks[index];
      if (entry === undefined) continue;
      const fb = await preflightFallback({ settings, index, credentials, llm, env, ...(fetchImpl === undefined ? {} : { fetchImpl }) });
      const fbLabel = `${entry.provider}${entry.hostProvider === '' ? '' : `→${entry.hostProvider}`}/${entry.model}`;
      if (fb.ok) {
        this.deps.store.appendLog(logFile, `[model] 主模型不可用（${reason}），已回落备选 #${index + 1} ${fbLabel}（${fb.durationMs} ms）`);
        return { usable: true, summary: `已回落备选 #${index + 1} ${fbLabel}` };
      }
      const fbReason = fb.code === undefined ? fb.message ?? '未知' : `${fb.code}：${fb.message ?? ''}`.trim();
      this.deps.store.appendLog(logFile, `[model] 预检失败：备选 #${index + 1} ${fbLabel} 不可达（${fbReason}）`);
    }
    const summary = `主模型 ${mainLabel} 不可用（${reason}）${fallbacks.length === 0 ? '，且未配置备选模型' : '，备选链全部不可用'}`;
    if (dryRun) {
      this.deps.store.appendLog(logFile, `[model] ${summary}；这是试跑，继续执行但内容可能降级`);
      return { usable: true, summary };
    }
    return { usable: false, summary };
  }

  /**
   * 解析模型钥匙并为每个 proxy 目标起回环代理（按 provider/model 复用）。
   *
   * 榜单运行与发版运行共用这一段，保证代理的一次性 token 语义只写一次。
   *
   * 备选链（设计 §4.4）：
   *   - 主模型与每个 fallback 项**各自**的 `mode` 独立：direct 项按各自 `apiKeyRef` 独立解析
   *     （主 key 失效不影响备选）；proxy 项按 `hostProvider || provider` 起／复用一个回环代理。
   *   - 仅 direct 但取不到密钥的备选项：密钥为空串——核心拿到空 key 会判定该项不可用并回落下一项，
   *     这正是「该备选本身没配置好」的期望行为，不阻断其它项。
   *   - 返回 `effectiveSettings`：其中 proxy 备选的 `baseURL` 已被替换成对应回环代理地址，
   *     因为它只存在于运行时、绝不在 settings 里持久化。
   *   - 返回 `fallbackApiKeys`：与 fallbacks 同序；proxy 项塞代理一次性 token（核心用空 key
   *     会被当「没凭据」而跳过该项，所以必须给非空 token）。
   *
   * 生命周期：所有代理都进 `pool`，由调用方在 finally 里 `pool.closeAll()`。
   */
  private async openModelChannel(input: {
    settings: Settings;
    credentials: ReturnType<typeof credentialServices>;
    env: NodeJS.ProcessEnv;
    logFile: string;
  }): Promise<{
    apiKey: string;
    baseURLOverride?: string;
    /** 注入了 proxy 备选 baseURL 的设置副本（供 toCoreConfig 用）；无 proxy 备选时与入参同一对象。 */
    effectiveSettings: Settings;
    fallbackApiKeys: string[];
    pool?: ProxyPool;
  }> {
    const { settings, env, logFile } = input;
    const modelKey = await resolveModelKey(settings, input.credentials, env);
    const fallbackApiKeys = [...modelKey.fallbackApiKeys];
    const fallbacks = settings.model.fallbacks ?? [];

    // 有任一目标需要回环代理（主模型 proxy，或任一备选 proxy）时才建池/取宿主 ctx.llm。
    const needsProxy = modelKey.mode === 'proxy' || fallbacks.some((entry) => entry.mode === 'proxy');

    if (!needsProxy) {
      // 全 direct：主 key 可用则直接走。主 key 缺失但备选链里有可用 key 时，不在这里判死——
      // 把空主 key 交给核心，核心会判主模型不可用并回落备选（正是兜底场景）。
      if (modelKey.apiKey === undefined || modelKey.apiKey === '') {
        if (!fallbackApiKeys.some((key) => key !== '')) {
          throw new IpcError('MODEL_KEY_MISSING', `没有解析到模型密钥（引用 ${settings.model.apiKeyRef}）`);
        }
        this.deps.store.appendLog(logFile, '[model] 主模型密钥缺失，交由核心按备选链回落');
      }
      return { apiKey: modelKey.apiKey ?? '', effectiveSettings: settings, fallbackApiKeys };
    }

    if (modelKey.mode === 'direct' && (modelKey.apiKey === undefined || modelKey.apiKey === '')) {
      // 主模型 direct 但没有 key：若备选链里有可用项，仍可交由核心回落——但主模型本身无 key 时
      // 核心会把它当「不可用」并尝试备选，这正是兜底场景；这里不因主 key 缺失而整体失败。
      // 只有当「主模型 direct 无 key 且没有任何可用备选」时才真正无路可走，交给核心报错更准确。
      if (!fallbacks.some((entry, index) => entry.mode === 'proxy' || fallbackApiKeys[index] !== '')) {
        throw new IpcError('MODEL_KEY_MISSING', `没有解析到模型密钥（引用 ${settings.model.apiKeyRef}）`);
      }
      this.deps.store.appendLog(logFile, '[model] 主模型密钥缺失，交由核心按备选链回落');
    }

    const llm = this.deps.get('llm') as { stream?: unknown } | undefined;
    if (llm === undefined || typeof llm.stream !== 'function') {
      throw new IpcError('MODEL_KEY_MISSING', '该模型需要回环代理，但宿主没有可用的 ctx.llm 服务');
    }
    const pool = new ProxyPool(llm as unknown as ConstructorParameters<typeof ProxyPool>[0], (event) => {
      // P1：把代理转发过程写进运行日志（仅事件与 code/message，prompt/token 不外泄）。
      if (event.kind === 'recv') return; // 收到请求的量在 ok/fail 里体现，避免每次两行噪音
      if (event.kind === 'ok') {
        this.deps.store.appendLog(logFile, `[model] ${event.provider}/${event.model} 转发成功（${event.durationMs ?? 0} ms）`);
        return;
      }
      const detail = event.message === undefined ? '' : `：${event.message}`;
      this.deps.store.appendLog(logFile, `[model] ${event.provider}/${event.model} 转发失败（${event.code ?? 'unknown'}）${detail}`);
    });
    const routeOf = (entry: { mode: 'direct' | 'proxy'; hostProvider: string; provider: string; model: string; temperature: number; maxTokens: number }): ProxyTarget => ({
      // 代理转发到宿主 provider 路由：优先 hostProvider（proxy 模式下填的就是路由 id），退回落 provider。
      provider: entry.hostProvider !== '' ? entry.hostProvider : entry.provider,
      model: entry.model,
      temperature: entry.temperature,
      maxTokens: entry.maxTokens,
      timeoutMs: 120_000,
    });

    // 1) 主模型 proxy：起/复用代理，主 key = 代理 token，baseURL 用代理地址。
    let apiKey = modelKey.apiKey ?? '';
    let baseURLOverride: string | undefined;
    if (modelKey.mode === 'proxy') {
      const primary = await pool.acquire(routeOf(settings.model));
      apiKey = primary.token;
      baseURLOverride = primary.url;
      this.deps.store.appendLog(
        logFile,
        `[proxy] 主模型回环代理已启动：127.0.0.1:${primary.port}（一次性 token，运行结束即关闭）`,
      );
    }

    // 2) 备选链 proxy 项：逐个起/复用代理，注入 baseURL 与代理 token。
    let effectiveSettings = settings;
    for (let index = 0; index < fallbacks.length; index += 1) {
      const entry = fallbacks[index];
      if (entry === undefined || entry.mode !== 'proxy') continue;
      const handle = await pool.acquire(routeOf(entry));
      fallbackApiKeys[index] = handle.token;
      if (effectiveSettings === settings) effectiveSettings = { ...settings, model: { ...settings.model, fallbacks: [...fallbacks] } };
      const list = effectiveSettings.model.fallbacks;
      const target = list[index];
      if (target !== undefined) list[index] = { ...target, baseURL: handle.url };
      this.deps.store.appendLog(
        logFile,
        `[proxy] 备选 #${index + 1}（${entry.hostProvider || entry.provider}）回环代理已启动：127.0.0.1:${handle.port}`,
      );
    }

    return {
      apiKey,
      ...(baseURLOverride === undefined ? {} : { baseURLOverride }),
      effectiveSettings,
      fallbackApiKeys,
      pool,
    };
  }

  /** 把 `run --json` 的发版阶段结果投影成一条发版运行记录并落盘。 */
  private recordReleaseRun(input: {
    id: string;
    outcome: RunOutcome;
    settings: Settings;
    startedAt: string;
    logFile: string;
    cancelled: boolean;
    scopeRepo?: string;
    forced?: boolean;
  }): ReleaseRunRecord {
    const { outcome, settings } = input;
    // 契约里 skipped 的信封 ok 也是 true，所以 skipped 必须先于 ok 判断，否则永远判不出「跳过」。
    const status: ReleaseRunRecord['status'] = input.cancelled
      ? 'cancelled'
      : outcome.skipped
        ? 'skipped'
        : outcome.ok
          ? 'ok'
          : 'failed';
    const releases = outcome.releases;
    const record: ReleaseRunRecord = {
      id: input.id,
      startedAt: input.startedAt,
      finishedAt: new Date().toISOString(),
      status,
      checked: counterOf(releases?.checked),
      ...(releases === undefined ? {} : { subscribed: counterOf(releases.repos) }),
      changed: counterOf(releases?.changed),
      newTags: counterOf(releases?.newReleases),
      summarized: counterOf(releases?.summarized),
      degraded: counterOf(releases?.degraded),
      failed: counterOf(releases?.failed),
      rateLimited: counterOf(releases?.rateLimited),
      durationMs: counterOf(releases?.durationMs),
      ...(releases?.usage === undefined ? {} : { tokens: releases.usage.totalTokens }),
      ...(outcome.commit === undefined ? {} : { commit: outcome.commit }),
      ...(outcome.prUrl === undefined ? {} : { prUrl: outcome.prUrl }),
      ...(outcome.branch === undefined ? {} : { branch: outcome.branch }),
      ...(outcome.error === undefined
        ? input.cancelled
          // 取消发生在信封解析之后（例如 SIGTERM 与正常返回撞车）：记录仍要说清
          // 为什么 cancelled，否则面板只能显示一个没有原因的「已取消」。
          ? { errorCode: 'CORE_CANCELLED', errorMessage: '运行已取消：核心进程已终止，未提交任何状态' }
          : {}
        : { errorCode: outcome.error.code, errorMessage: redact(outcome.error.message) }),
      ...(outcome.coreVersion === '' ? {} : { coreVersion: outcome.coreVersion }),
      ...(input.scopeRepo === undefined ? {} : { scopeRepo: input.scopeRepo }),
      ...(input.forced === true ? { forced: true } : {}),
    };
    this.persistReleaseRun(record, settings, input.logFile, { advanceWeek: input.scopeRepo === undefined });
    return record;
  }

  /** 运行在拿到信封之前就失败（定位/握手/模型/代理/超时/取消）：也要留一条可复盘记录。 */
  private recordReleaseFailure(input: {
    id: string;
    error: unknown;
    aborted: boolean;
    settings: Settings;
    startedAt: string;
    startedMs: number;
    logFile: string;
    scopeRepo?: string;
  }): ReleaseRunRecord {
    const code = input.aborted ? 'CORE_CANCELLED' : input.error instanceof IpcError ? input.error.code : 'INTERNAL';
    const message = redact(input.error instanceof Error ? input.error.message : String(input.error));
    const record: ReleaseRunRecord = {
      id: input.id,
      startedAt: input.startedAt,
      finishedAt: new Date().toISOString(),
      status: input.aborted ? 'cancelled' : 'failed',
      checked: 0,
      changed: 0,
      newTags: 0,
      summarized: 0,
      degraded: 0,
      failed: 0,
      rateLimited: 0,
      durationMs: Date.now() - input.startedMs,
      errorCode: code,
      errorMessage: message,
      ...(input.scopeRepo === undefined ? {} : { scopeRepo: input.scopeRepo }),
    };
    // 单仓失败同样不推进 lastReleaseWeek（避免把本周标记成已跑），但仍记一条可复盘的失败。
    this.persistReleaseRun(record, input.settings, input.logFile, { advanceWeek: input.scopeRepo === undefined });
    return record;
  }

  /**
   * 落盘发版运行：只写 state（history.json 是榜单的），顺带推进 lastReleaseAt；
   * 只有 ok/skipped 才锁 `lastReleaseWeek`——失败不锁，调度下一 tick 才有机会重试。
   * `advanceWeek=false`（单仓手动触发）时：仍写 releaseRuns 与 lastReleaseAt，但**不**锁
   * lastReleaseWeek——否则会把本周标记为已检查，导致周调度跳过本周真正的检查。
   */
  private persistReleaseRun(record: ReleaseRunRecord, settings: Settings, logFile: string, opts: { advanceWeek?: boolean } = {}): void {
    const store = this.deps.store;
    const advanceWeek = opts.advanceWeek !== false;
    const succeeded = record.status === 'ok' || record.status === 'skipped';
    let week: string | undefined;
    if (succeeded && advanceWeek) {
      try {
        week = isoWeekKey(new Date(record.finishedAt), settings.releases.schedule.timezone);
      } catch {
        // 时区非法时 validateSettings 已经拦过；这里只是不让写状态这一步反过来炸掉。
        week = undefined;
      }
    }
    store.appendReleaseRun(record, {
      lastReleaseAt: record.finishedAt,
      ...(week === undefined ? {} : { lastReleaseWeek: week }),
    });
    store.appendLog(
      logFile,
      `[release] ${record.status} checked=${record.checked} changed=${record.changed} newTags=${record.newTags} ` +
        `summarized=${record.summarized} degraded=${record.degraded} failed=${record.failed} ` +
        `rateLimited=${record.rateLimited} durationMs=${record.durationMs}`,
    );
    this.deps.logger?.('release.finished', {
      id: record.id,
      status: record.status,
      checked: record.checked,
      changed: record.changed,
      coreVersion: record.coreVersion ?? null,
    });
  }

  private summarize(input: {
    id: string;
    outcome: RunOutcome;
    dryRun: boolean;
    date?: string;
    period?: Period;
    logFile: string;
    channel?: 'fifo' | 'tmpfile';
    proxy: boolean;
    coreSource?: RunSummary['coreSource'];
    coreTag?: string;
    forced?: boolean;
  }): RunSummary {
    const { outcome } = input;
    const error =
      outcome.error === undefined
        ? undefined
        : (() => {
            const message = redact(outcome.error.message);
            const reason = reasonOf(outcome.error.code, message, outcome.error.details);
            return {
              code: outcome.error.code,
              message,
              ...(reason === undefined ? {} : { reason }),
              hint: hintOf(outcome.error.code, message, reason),
              area: areaOf(outcome.error.code),
              retriable: outcome.error.retriable,
              inferred: outcome.error.details?.inferred === true,
            };
          })();
    return {
      id: input.id,
      ok: outcome.ok,
      skipped: outcome.skipped,
      dryRun: input.dryRun,
      ...(input.date === undefined ? {} : { date: input.date }),
      ...(input.period === undefined ? {} : { period: input.period }),
      durationMs: outcome.durationMs,
      coreVersion: outcome.coreVersion,
      files: outcome.files.length,
      ...(outcome.contentHash === undefined ? {} : { contentHash: outcome.contentHash }),
      ...(outcome.branch === undefined ? {} : { branch: outcome.branch }),
      ...(outcome.commit === undefined ? {} : { commit: outcome.commit }),
      ...(outcome.prUrl === undefined ? {} : { prUrl: outcome.prUrl }),
      ...(outcome.skipReason === undefined ? {} : { skipReason: outcome.skipReason }),
      ...(error === undefined ? {} : { error }),
      ...projectUsage(outcome),
      warnings: outcome.warnings,
      logFile: input.logFile,
      ...(input.channel === undefined ? {} : { channel: input.channel }),
      proxy: input.proxy,
      ...(input.coreSource === undefined ? {} : { coreSource: input.coreSource }),
      ...(input.coreTag === undefined ? {} : { coreTag: input.coreTag }),
      ...(input.forced === true ? { forced: true } : {}),
    };
  }

  private failureSummary(input: { id: string; error: unknown; dryRun: boolean; date?: string; period?: Period; logFile: string; durationMs?: number }): RunSummary {
    const code = input.error instanceof IpcError ? input.error.code : 'INTERNAL';
    const message = redact(input.error instanceof Error ? input.error.message : String(input.error));
    return {
      id: input.id,
      ok: false,
      skipped: false,
      dryRun: input.dryRun,
      ...(input.date === undefined ? {} : { date: input.date }),
      ...(input.period === undefined ? {} : { period: input.period }),
      durationMs: input.durationMs ?? 0,
      coreVersion: '',
      files: 0,
      error: { code, message, hint: hintOf(code, message), area: areaOf(code), retriable: false },
      warnings: [],
      logFile: input.logFile,
    };
  }

  /**
   * 把本次运行渲染的 digest 原文写进 previews/（ipc v3 起由核心随 RunResult 回传）。
   *
   * 这里**不再读用户仓库**：分支可能在运行结束前就被合并、切回 base 并删除，
   * 任何「事后去工作树里找文件」的做法都会读到旧版或空。文本、字节数与 sha256
   * 的跨字段一致性已在 `parseRunResult` 里校验过；这里只做展示侧的防御：
   * - 上限 512 KB（与预览读取上限一致）、拒绝 NUL；
   * - 落盘前统一 `redact()`，避免把密钥写进预览文件；
   * - 任何一步失败都只记日志，返回 undefined；运行结果不受影响。
   */
  private capturePreview(input: {
    id: string;
    outcome: RunOutcome;
    secrets: Array<string | undefined>;
  }): PreviewMeta | undefined {
    const { outcome, id } = input;
    if (!outcome.ok || outcome.dryRun) return undefined;
    const skip = (reason: string, extra: Record<string, unknown> = {}): undefined => {
      this.deps.logger?.('preview.skip', { id, reason, ...extra });
      return undefined;
    };
    const digest = outcome.digest;
    if (digest === undefined) return skip('no-digest');

    const buffer = Buffer.from(digest.text, 'utf8');
    if (buffer.length > PREVIEW_MAX_BYTES) return skip('too-large', { path: digest.path, bytes: buffer.length });
    if (buffer.includes(0)) return skip('contains-nul', { path: digest.path });

    const text = redact(digest.text, input.secrets);
    const stored = Buffer.from(text, 'utf8');
    try {
      this.deps.store.writePreview(id, text);
    } catch {
      return skip('write-failed', { path: digest.path });
    }
    return {
      file: digest.path,
      bytes: stored.length,
      sha256: createHash('sha256').update(stored).digest('hex'),
    };
  }

  /** 写历史与状态；同一天的 skipped 运行不覆盖 lastDigest。 */
  private record(summary: RunSummary, settings: Settings, slotContext?: { trigger: 'manual' | 'schedule' | 'tool'; slotAt?: string; periodKey?: string }): void {
    const store = this.deps.store;
    const record: RunRecord = {
      id: summary.id,
      at: new Date().toISOString(),
      kind: summary.dryRun ? 'dry-run' : 'run',
      ok: summary.ok,
      skipped: summary.skipped,
      ...(summary.error === undefined
        ? {}
        : {
            errorCode: summary.error.code,
            errorMessage: summary.error.message,
            ...(summary.error.reason === undefined ? {} : { errorReason: summary.error.reason }),
          }),
      ...(summary.skipReason === undefined ? {} : { skipReason: summary.skipReason }),
      ...(summary.forced === true ? { forced: true } : {}),
      durationMs: summary.durationMs,
      files: summary.files,
      ...(summary.date === undefined ? {} : { date: summary.date }),
      ...(summary.period === undefined ? {} : { period: summary.period }),
      ...(summary.contentHash === undefined ? {} : { contentHash: summary.contentHash }),
      ...(summary.branch === undefined ? {} : { branch: summary.branch }),
      ...(summary.commit === undefined ? {} : { commit: summary.commit }),
      ...(summary.prUrl === undefined ? {} : { prUrl: summary.prUrl }),
      ...(summary.preview === undefined ? {} : { preview: summary.preview }),
      ...(summary.tokens === undefined ? {} : { tokens: summary.tokens }),
      ...(summary.releases === undefined ? {} : { releases: summary.releases }),
      ...(summary.usedModel === undefined ? {} : { usedModel: summary.usedModel }),
      coreVersion: summary.coreVersion,
      model: { provider: settings.model.provider, model: settings.model.model },
      languages: settings.trending.languages,
      warnings: summary.warnings,
      logFile: summary.logFile,
    };
    const state = store.readState();
    const periodSuccess = { ...(state.periodSuccess ?? {}) };
    // 只有真正走完投递路径的运行才占用「当天该周期」名额：试跑（dryRun）只抓取与渲染、
    // 不提交不投递，不得写成去重标记，否则会让当天该周期的定时投递被静默跳过
    // （succeededToday 读 periodSuccess / lastSuccessAt 判重）。lastRunAt 仍无条件写，
    // 它表示「最近一次尝试」，不是去重键。
    const delivered = summary.ok && summary.dryRun !== true;
    if (delivered && summary.period !== undefined) periodSuccess[summary.period] = record.at;
    // 定时榜单去重水位：仅「定时 + 已投递(含无变更跳过) + 非 dryRun + 有 slot 期键」时，
    // 单调推进 confirmedThrough[period] = max(旧, 本期键)。从 record() 刚读的最新 state 合并，
    // 避免整张 map 覆盖并发字段；失败/手动/工具/dryRun 都不写。
    const confirmSchedule =
      slotContext !== undefined &&
      slotContext.trigger === 'schedule' &&
      delivered &&
      slotContext.periodKey !== undefined &&
      slotContext.slotAt !== undefined &&
      summary.period !== undefined;
    let confirmedThrough = state.confirmedThrough;
    let confirmedAt = state.confirmedAt;
    if (confirmSchedule) {
      const period = summary.period as Period;
      const prevThrough = state.confirmedThrough?.[period];
      const nextThrough = prevThrough !== undefined && prevThrough >= (slotContext.periodKey as string) ? prevThrough : (slotContext.periodKey as string);
      confirmedThrough = { ...(state.confirmedThrough ?? {}), [period]: nextThrough };
      confirmedAt = { ...(state.confirmedAt ?? {}), [period]: slotContext.slotAt };
    }
    const next: Parameters<Store['recordRun']>[1] = {
      lastRunAt: record.at,
      ...(delivered ? { lastSuccessAt: record.at } : {}),
      ...(delivered && summary.period !== undefined ? { periodSuccess } : {}),
      ...(confirmSchedule ? { confirmedThrough, confirmedAt } : {}),
      ...(summary.ok && summary.prUrl !== undefined
        ? { pendingPr: { url: summary.prUrl, createdAt: record.at, ...(summary.date === undefined ? {} : { date: summary.date }) } }
        : {}),
      // 幂等：内容未变（skipped）通常不刷新 lastDigest；但显式 force 时即便 core 判定
      // unchanged，也要把本次作为最新展示（contentHash 仍是真实 hash，不伪造）。
      ...(summary.ok && summary.contentHash !== undefined && (!summary.skipped || summary.forced === true)
        ? {
            lastDigest: {
              date: summary.date ?? new Date().toISOString().slice(0, 10),
              contentHash: summary.contentHash,
              contentHashAlgo: CONTENT_HASH_ALGO_V2,
              coreVersion: summary.coreVersion,
            },
            ...(state.pendingPr !== undefined && summary.prUrl === undefined ? { pendingPr: state.pendingPr } : {}),
          }
        : {}),
    };
    store.recordRun(record, next);
    this.deps.onFinished?.(summary);
  }

  /** 给设置页/工具用的「核心现在什么状态」。 */
  async coreStatus(fresh = false): Promise<CoreStatus> {
    const settings = this.deps.store.readSettings();
    return inspectCore(settings, { env: this.deps.env ?? process.env, fresh });
  }
}
