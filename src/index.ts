/**
 * 插件入口（Host half）。
 *
 * 装配顺序：状态目录 → 设置/运行器/调度 → HTTP 路由 → 工具 → 调度启动。
 * 业务代码全在 host/ 与 core/，这里只做「接线」，并且所有非硬依赖服务都惰性取
 * （`ctx.get`），缺一个不阻塞加载——只有 `webServer` 是硬依赖（`inject`）。
 */
import { Store } from './state.js';
import { Runner } from './host/runner.js';
import { readPluginInfo } from './host/plugin-info.js';
import { PKG_URL_FOR_UPDATE } from './host/plugin-info.js';
import { Scheduler } from './host/schedule.js';
import { createRoutes, ROUTE_PREFIX } from './host/routes.js';
import { ensureGithubFlow, type GithubAuthDeps } from './host/github-auth.js';
import { createUpdateService } from './host/update.js';
import { createTrendingHistoryTool, createTrendingRunTool } from './tools.js';
import { hostLocalePreference } from './host/host-locale.js';
export const name = 'dsh-github-trending';

/** 唯一硬依赖：没有 HTTP 载体就没有设置页与运行页。 */
export const inject = ['webServer'];

export interface PluginLogger {
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
  debug?: (message: string) => void;
}

interface TimerService {
  interval?: (fn: () => void, ms: number) => unknown;
  timeout?: (fn: () => void, ms: number) => unknown;
}

export interface PluginContext {
  get?: (name: string) => unknown;
  effect?: (factory: () => unknown, label?: string) => unknown;
  /** cordis 的服务就绪钩子：依赖被提供（或重提供）时回调，用于「晚到的服务」注册。 */
  inject?: (deps: string[], callback: (scope: PluginContext) => unknown) => unknown;
  logger?: PluginLogger;
  webServer?: { register: (options: { kind: 'prefix'; path: string; handler: unknown; auth?: 'anonymous' | 'required' | 'deny' }) => unknown };
  [key: string]: unknown;
}

function readVersion(): string {
  return readPluginInfo().version;
}

export const VERSION = readVersion();

export function apply(
  ctx: PluginContext,
  config: { stateDir?: string; corePath?: string; githubClientId?: string } = {},
): void {
  const env = process.env;
  const get = (key: string): unknown => (typeof ctx.get === 'function' ? ctx.get(key) : undefined);
  const log = (event: string, data?: Record<string, unknown>): void => {
    const suffix = data === undefined ? '' : ` ${JSON.stringify(data)}`;
    ctx.logger?.info?.(`[dsh-github-trending] ${event}${suffix}`);
  };

  const store = new Store({ env, ...(config.stateDir === undefined ? {} : { dir: config.stateDir }) });
  try {
    const migration = store.migrateLegacyState();
    if (migration.stateChanged || migration.historyMarked > 0) {
      log('state.migrated', {
        clearedDigest: migration.clearedDigest,
        clearedPendingPr: migration.clearedPendingPr,
        historyMarked: migration.historyMarked,
      });
    }
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-github-trending] 旧状态迁移失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (config.corePath !== undefined && config.corePath !== '') {
    const settings = store.readSettings();
    if (settings.corePath === '') store.writeSettings({ ...settings, corePath: config.corePath });
  }

  const runner = new Runner({
    store,
    get,
    env,
    logger: log,
    // 宿主语言偏好读取器：默认从 `ctx.get('settings')` 现取（惰性，不阻塞加载）；
    // 下面再用 ctx.inject(['settings'], …) 在服务就绪时补一个更可靠的读取器。
    hostLanguage: hostLocalePreference(get('settings')),
    onFinished: (summary) =>
      log('run.finished', { id: summary.id, ok: summary.ok, skipped: summary.skipped, files: summary.files }),
  });

  const scheduler = new Scheduler({
    store,
    isRunning: () => runner.busy,
    // DSH 0.4.0 起 timer 服务键是 `std:timer`（`v0.4.0-alpha.2/cordis-std-timer`）；
    // 旧键 `timer` 取不到，此时 Scheduler 会走 setInterval 兜底。
    getTimer: () => get('std:timer') as TimerService | undefined,
    run: async (job) => {
      const summary = await runner.run({
        trigger: 'schedule',
        period: job.period,
        date: job.localDate,
        slotAt: job.slotAt,
        periodKey: job.periodKey,
      });
      log('schedule.run', { period: job.period, date: job.localDate, ok: summary.ok, skipped: summary.skipped, error: summary.error?.code });
      if (!summary.ok) return { kind: 'failed' as const, summary };
      return { kind: summary.skipped ? ('skipped' as const) : ('delivered' as const), summary };
    },
    runReleases: async () => {
      const record = await runner.runReleases({ trigger: 'schedule' });
      log('schedule.release', { id: record.id, status: record.status, checked: record.checked, changed: record.changed });
    },
    onError: (error) =>
      ctx.logger?.warn?.(`[dsh-github-trending] 定时运行失败：${error instanceof Error ? error.message : String(error)}`),
  });

  const pluginInfo = readPluginInfo();
  // 浏览器 GitHub 登录：**等服务就绪再注册**。宿主按服务可用性激活插件，本插件只
  // inject webServer，apply 可能早于 authorization（它要等 credentials 的异步 init
  // 才可见），此时 ctx.get 返回 undefined；一次性尝试会永久丢掉注册。
  // ensureGithubFlow 幂等，HTTP 面读状态时还会再兜底一次（见 routes.statePayload）。
  const githubAuth = (resolve: (name: string) => unknown): GithubAuthDeps => ({
    get: resolve,
    logger: log,
    ...(config.githubClientId === undefined ? {} : { clientId: config.githubClientId }),
  });
  const registerAuth = (resolve?: (name: string) => unknown): void => {
    if (!ensureGithubFlow(githubAuth(resolve ?? get))) log('auth.flow.deferred', { reason: 'authorization-not-ready' });
  };
  if (typeof ctx.inject === 'function') {
    ctx.inject(['authorization'], (scope: PluginContext) => {
      registerAuth((name) => (typeof scope.get === 'function' ? scope.get(name) : undefined));
    });
  } else {
    registerAuth();
  }
  // 宿主语言偏好：`settings` 服务可能晚于 apply 就绪（和 authorization 一样），用 inject
  // 懒取。读 namespace `locale` 的 `preference`；读不到 → undefined → 解析回落 `zh`。
  const applyHostSettings = (resolve: (name: string) => unknown): void => {
    const settingsService = resolve('settings');
    if (settingsService !== undefined) runner.setHostLanguage(hostLocalePreference(settingsService));
  };
  if (typeof ctx.inject === 'function') {
    ctx.inject(['settings'], (scope: PluginContext) => {
      applyHostSettings((name) => (typeof scope.get === 'function' ? scope.get(name) : undefined));
    });
  } else {
    applyHostSettings(get);
  }
  const update = createUpdateService({
    get,
    env,
    meta: {
      name: pluginInfo.name,
      version: VERSION,
      // pkgUrl：让自更新引擎每次 check 现读磁盘已安装版本（是否落后的唯一真相）。
      pkgUrl: PKG_URL_FOR_UPDATE,
      ...(pluginInfo.repository === undefined ? {} : { repository: pluginInfo.repository }),
    },
    logger: log,
  });
  const handler = createRoutes({
    update,
    store,
    runner,
    scheduler,
    get,
    env,
    version: VERSION,
    pluginName: pluginInfo.name,
    ...(pluginInfo.repository === undefined ? {} : { repository: pluginInfo.repository }),
    ...(config.githubClientId === undefined ? {} : { githubClientId: config.githubClientId }),
    logger: log,
  });
  const register = (): unknown => {
    const webServer = ctx.webServer ?? (get('webServer') as PluginContext['webServer']);
    if (webServer === undefined || typeof webServer.register !== 'function') {
      throw new Error('webServer 服务不可用：插件需要它提供设置页与运行页');
    }
    return webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler, auth: 'required' });
  };
  if (typeof ctx.effect === 'function') ctx.effect(register, 'dsh-github-trending:routes');
  else register();

  scheduler.start();
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => scheduler.stop(), 'dsh-github-trending:scheduler');
  }

  void (async () => {
    const tools = get('tools') as { register?: (definition: unknown) => unknown } | undefined;
    if (tools === undefined || typeof tools.register !== 'function') return;
    try {
      const mod = (await import('@deepseek-ai/dsh-tools')) as { defineTool?: (definition: unknown) => unknown };
      if (typeof mod.defineTool !== 'function') return;
      tools.register(mod.defineTool(createTrendingRunTool(runner)));
      tools.register(mod.defineTool(createTrendingHistoryTool(store, scheduler)));
      log('tools.registered', { tools: ['trending_run', 'trending_history'] });
    } catch (error) {
      // 工具注册失败不能静默：历史上 schema 不被 defineTool 接受时只留一条 warn，
      // 结果两个工具从未出现而没人发现。用 error 级别并把原文带出来。
      ctx.logger?.error?.(
        `[dsh-github-trending] 工具注册失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  })();

  log('plugin.loaded', { version: VERSION, stateDir: store.dir });
}

export default { name, inject, apply };
