/**
 * 调度（FR-P-08 / 规格 §9）。
 *
 * 规格原本设想「复用宿主 schedule 服务」，但实测：宿主的 `ctx.schedule` 是 **会话本地**
 * 的提醒（rc.5 才引入，create 需要 sessionId，冷会话不投递），而本插件的运行完全不依赖会话。
 * 因此这里实现规格 §9 已经写明的兜底：宿主 `timer` 服务（或 `setInterval`）60 s tick、
 * 按 IANA 时区判当日、6 h 内补跑、同日不重复。
 *
 * 两条**互相独立**的行程共用同一个 tick：
 *   - 榜单（`schedule.*`）：按日/周/月周期产出。判定用「**业务期键高水位**」：
 *     每周期算出「最近一个已到点 slot」的期键（日=本地日、周=ISO 周、月=年月），
 *     与 `state.confirmedThrough` 比对，候选期键 ≤ 水位即跳过——因此错过几天开机也能补
 *     最近一期，且同一期内改时刻/换星期不会重复投递。`state.enabledSince` 挡住启用前的历史期。
 *   - 发版订阅（`releases.schedule.*`）：每周一次只跑 `--stages releases`，
 *     去重键是 ISO 周（`2026-W44`）。两者都可以单独关闭。
 *
 * 「下一次运行」也由同一份时区算术给出，界面与工具都用它。
 */
import { PERIODS } from '../config.js';
import type { Period, ReleaseScheduleSettings } from '../config.js';
import type { PluginState, Store } from '../state.js';

export interface ScheduleConfig {
  enabled: boolean;
  time: string;
  timezone: string;
  /** 周榜触发星期（ISO 1=周一 … 7=周日）；日/月榜不受影响。 */
  weekday: number;
  /** 自动产出的周期；每个周期只在「它自己的触发日」跑（日=每天、周=`weekday`、月=月末）。 */
  periods: Period[];
}

/** 每周发版行程的开关/时间点（纯插件概念，核心没有对应字段）。 */
export type ReleaseScheduleConfig = ReleaseScheduleSettings;

const MINUTE = 60_000;
/** 发版行程的补跑窗口：超过 6 h 就放弃本周（下一周那次会同时覆盖两周的内容）。 */
export const RELEASE_CATCH_UP_MINUTES = 6 * 60;
/** 同一 slot 失败后最多再试几次（含首次）。榜单换 slot 即重置计数。 */
const MAX_ATTEMPTS_PER_SLOT = 2;
/** 两次尝试之间的最小间隔，避免失败风暴烧模型。 */
const RETRY_GAP_MS = 5 * MINUTE;
/** 单个 slot 的调度结果标识（用于 tick 返回值合并与成功/失败区分）。 */
export type SlotJob = { period: Period; localDate: string; slotAt: string; periodKey: string };

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function partsOf(date: Date, timezone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const map = new Map<string, string>();
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') map.set(part.type, part.value);
  }
  return {
    year: Number(map.get('year')),
    month: Number(map.get('month')),
    day: Number(map.get('day')),
    hour: Number(map.get('hour')),
    minute: Number(map.get('minute')),
    second: Number(map.get('second')),
  };
}

/** 该时刻在目标时区的偏移（毫秒，东八区为 +8h）。 */
function offsetMs(date: Date, timezone: string): number {
  const parts = partsOf(date, timezone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** 目标时区的墙上时间 → UTC 时刻（按 DST 修正一次，够用且可测）。 */
export function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timezone: string,
): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  const first = new Date(guess - offsetMs(new Date(guess), timezone));
  return new Date(guess - offsetMs(first, timezone));
}

/**
 * 严格墙钟 → UTC（榜单专用；发版仍用上面那个宽松版）。
 *
 * DST 边缘 `zonedTimeToUtc` 会有两类问题：春进时「缺失的墙钟」被映射成错误的墙上时间
 *（如纽约 03-08 02:30 落到当地 01:30）；秋回时「重复的墙钟」可能取到第二次。
 * 这里枚举「用 before/after 两个偏移反推」得到的候选 UTC，**回投**（formatter 反算墙钟）
 * 只保留与原值完全一致的解：
 *   - 无解 = 缺失墙钟（返回 undefined，调用方顺延到相邻触发日）；
 *   - 两解 = 重复墙钟，取**较早的 UTC**（第一次）。
 * 秒级精度；与 `parseClock` 的秒对齐。
 */
export function strictZonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timezone: string,
): Date | undefined {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  const candidates = new Set<number>();
  for (const probeMs of [guess, guess - 86_400_000, guess + 86_400_000]) {
    const offset = offsetMs(new Date(probeMs), timezone);
    candidates.add(guess - offset);
  }
  const valid: number[] = [];
  for (const ms of candidates) {
    const back = partsOf(new Date(ms), timezone);
    if (
      back.year === year &&
      back.month === month &&
      back.day === day &&
      back.hour === hour &&
      back.minute === minute &&
      back.second === second
    ) {
      valid.push(ms);
    }
  }
  if (valid.length === 0) return undefined;
  return new Date(Math.min(...valid));
}

export function parseClock(time: string): { hour: number; minute: number; second: number } {
  const match = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(time.trim());
  if (match === null) throw new Error(`非法时间：${time}`);
  return {
    hour: Number(match[1]),
    minute: Number(match[2]),
    second: Number(match[3] ?? '0'),
  };
}

/** 目标时区下的本地日期串（YYYY-MM-DD）。 */
export function zonedDateString(date: Date, timezone: string): string {
  const parts = partsOf(date, timezone);
  return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

/** 下一次应当运行的时刻（严格晚于 now）。 */
export function nextOccurrence(now: Date, schedule: ScheduleConfig): Date {
  const { hour, minute, second } = parseClock(schedule.time);
  const today = partsOf(now, schedule.timezone);
  const candidate = zonedTimeToUtc(today.year, today.month, today.day, hour, minute, second, schedule.timezone);
  if (candidate.getTime() > now.getTime()) return candidate;
  // 明天的同一天墙时间：借 UTC 日期加一天再折回时区，避免自己处理月末/闰年
  const tomorrow = new Date(Date.UTC(today.year, today.month - 1, today.day) + 86_400_000);
  return zonedTimeToUtc(
    tomorrow.getUTCFullYear(),
    tomorrow.getUTCMonth() + 1,
    tomorrow.getUTCDate(),
    hour,
    minute,
    second,
    schedule.timezone,
  );
}

/**
 * 日历日 → ISO 周年/周键（周一为一周起点，形如 `2026-W44`）。
 *
 * 核心的发版文档按 ISO 周累积，插件的「本周是否已经跑过」必须用同一个键，
 * 否则跨年那一周会出现「文档写进 2026-W01、插件却以为 2025-W53 已经跑过」。
 */
function isoWeekOf(year: number, month: number, day: number): string {
  const d = new Date(Date.UTC(year, month - 1, day));
  // 以周四定年/周序：把日期挪到本周周四，再和「当年第一个周四」比周数。
  const dayIdx = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dayIdx + 3);
  const isoYear = d.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(isoYear, 0, 4));
  const firstIdx = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstIdx + 3);
  const week = 1 + Math.round((d.getTime() - firstThursday.getTime()) / (7 * 86_400_000));
  return `${isoYear}-W${String(week).padStart(2, '0')}`;
}

/** 某时刻在 `timezone` 下的 ISO 周键；发版周去重就用它。 */
export function isoWeekKey(date: Date, timezone: string): string {
  const parts = partsOf(date, timezone);
  return isoWeekOf(parts.year, parts.month, parts.day);
}

/** 该时刻在 `timezone` 下的 ISO 星期（1=周一 … 7=周日）。 */
function isoWeekdayOf(date: Date, timezone: string): number {
  const parts = partsOf(date, timezone);
  const day = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
  return day === 0 ? 7 : day;
}

/** 下一次发版运行时刻：ISO 星期匹配 `cfg.weekday`、当天的墙钟 `cfg.time`，严格晚于 now。 */
export function nextReleaseOccurrence(now: Date, cfg: ReleaseScheduleConfig): Date {
  const { hour, minute, second } = parseClock(cfg.time);
  const today = partsOf(now, cfg.timezone);
  const start = Date.UTC(today.year, today.month - 1, today.day);
  // 最多看 15 天：足够覆盖「今天已过点 → 下周同一星期」，也自动处理月末/闰年。
  for (let index = 0; index <= 15; index += 1) {
    const d = new Date(start + index * 86_400_000);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    const dayOfWeek = d.getUTCDay();
    const weekday = dayOfWeek === 0 ? 7 : dayOfWeek;
    if (weekday !== cfg.weekday) continue;
    const candidate = zonedTimeToUtc(year, month, day, hour, minute, second, cfg.timezone);
    if (candidate.getTime() > now.getTime()) return candidate;
  }
  // 理论不可达（weekday 合法时 7 天内必有一命中）；宁可报错也不返回一个错的时间。
  throw new Error(`无法计算下一次订阅运行时刻（weekday=${String(cfg.weekday)}）`);
}

/**
 * 发版行程此刻是否该跑：星期匹配、已过点、且迟到不超过 6 h。
 * 超过窗口就**放弃本周**——下周那次会同时覆盖两周的内容（核心按周累积，不需要补跑）。
 */
export function isReleaseDue(now: Date, cfg: ReleaseScheduleConfig): boolean {
  if (isoWeekdayOf(now, cfg.timezone) !== cfg.weekday) return false;
  const { hour, minute } = parseClock(cfg.time);
  const parts = partsOf(now, cfg.timezone);
  const late = parts.hour * 60 + parts.minute - (hour * 60 + minute);
  return late >= 0 && late <= RELEASE_CATCH_UP_MINUTES;
}

export function daysInMonth(year: number, month: number): number {
  // month 从 1 开始；下个月的第 0 天 = 本月最后一天。
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** ISO 星期（1=周一 … 7=周日）→ 该周期的期键。 */
export function periodKeyOf(period: Period, year: number, month: number, day: number): string {
  if (period === 'weekly') return isoWeekOf(year, month, day);
  if (period === 'monthly') return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** 纯日历判断（不涉及时区投影）：该 (年,月,日) 是否是该周期的结算日。 */
function isPeriodTriggerDate(period: Period, weekday: number, year: number, month: number, day: number): boolean {
  if (period === 'weekly') {
    // ISO 星期：1=周一 … 7=周日。用户配的 `weekday` 直接比。
    const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    return (dow === 0 ? 7 : dow) === weekday;
  }
  if (period === 'monthly') return day === daysInMonth(year, month);
  return true; // daily：每天都是结算日
}

/** 该时刻是否落在某个周期的结算日（按 timezone 的本地日历）。 */
export function isPeriodTriggerDay(period: Period, now: Date, timezone: string, weekday: number = 7): boolean {
  const parts = partsOf(now, timezone);
  return isPeriodTriggerDate(period, weekday, parts.year, parts.month, parts.day);
}

/** 某周期下一次触发时刻（触发日的墙钟 time，严格晚于 now；DST 缺失墙钟顺延到相邻触发日）。 */
export function nextOccurrenceFor(period: Period, now: Date, schedule: ScheduleConfig): Date {
  const { hour, minute, second } = parseClock(schedule.time);
  const today = partsOf(now, schedule.timezone);
  const start = Date.UTC(today.year, today.month - 1, today.day);
  for (let i = 0; i < 400; i += 1) {
    const d = new Date(start + i * 86_400_000);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    if (!isPeriodTriggerDate(period, schedule.weekday, year, month, day)) continue;
    const candidate = strictZonedTimeToUtc(year, month, day, hour, minute, second, schedule.timezone);
    if (candidate === undefined) continue; // DST 缺失墙钟：该触发日无有效时刻，顺延下一个触发日
    if (candidate.getTime() > now.getTime()) return candidate;
  }
  // 理论不可达（daily 最迟一天内命中）；兜底顺延到下一次日常时刻。
  return nextOccurrence(now, schedule);
}

export interface PeriodSlot {
  /** slot 的实际 UTC 时刻。 */
  slotAt: Date;
  /** slot 的本地日期串（YYYY-MM-DD）——作为核心 `--date` 传入，让补跑按该期归档。 */
  localDate: string;
  /** slot 的业务期键（daily=本地日 / weekly=ISO周 / monthly=YYYY-MM）。 */
  periodKey: string;
}

/**
 * 某周期「不晚于 now 的最近一个已到点 slot」。
 *
 * 往回最多看一个周期长度（daily 2 天、weekly 15 天、monthly ~62 天）找最近的有效触发日：
 * 在该日的墙钟 time ≤ now 时即为最近 slot；DST 缺失墙钟的触发日跳过、继续向更早看。
 * `enabledSinceMs` 给出启用下界（毫秒）：候选 slot 所属**期键**早于启用当刻所属期键时不再回溯
 * （返回 undefined），避免为「启用前已完成的历史期」硬造补跑候选；但**当前期**（启用当天/当周/
 * 当月）的 slot 即使已过点也允许补一次——这是「错过补最近一期」的应有之义。
 */
export function lastSlotFor(period: Period, now: Date, schedule: ScheduleConfig, enabledSinceMs?: number): PeriodSlot | undefined {
  const { hour, minute, second } = parseClock(schedule.time);
  const parts = partsOf(now, schedule.timezone);
  const todayStart = Date.UTC(parts.year, parts.month - 1, parts.day);
  // 启用当刻所属期键：候选期键 < 它即视为启用前的历史期，跳过。
  const sinceKey =
    enabledSinceMs === undefined
      ? undefined
      : ((): string => {
          const sp = partsOf(new Date(enabledSinceMs), schedule.timezone);
          return periodKeyOf(period, sp.year, sp.month, sp.day);
        })();
  const maxLookback = period === 'daily' ? 3 : period === 'weekly' ? 16 : 63;
  for (let i = 0; i <= maxLookback; i += 1) {
    const d = new Date(todayStart - i * 86_400_000);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    if (!isPeriodTriggerDate(period, schedule.weekday, year, month, day)) continue;
    const candidate = strictZonedTimeToUtc(year, month, day, hour, minute, second, schedule.timezone);
    if (candidate === undefined) continue; // DST 缺失墙钟触发日：无此 slot，继续向早看
    if (candidate.getTime() > now.getTime()) continue; // 该触发日尚未到点，继续向早看
    const key = periodKeyOf(period, year, month, day);
    if (sinceKey !== undefined && key < sinceKey) return undefined; // 启用前的历史期：不补
    return {
      slotAt: candidate,
      localDate: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
      periodKey: key,
    };
  }
  return undefined;
}

export interface SchedulerDeps {
  store: Store;
  /**
   * 跑一个 slot 的榜单产出。`job.localDate` 作为核心 `--date`（补跑按该期归档）；
   * 返回结果区分 成功投递 / 无变更跳过 / 失败，供调度判定是否算「ran」与推进水位。
   * `confirmedThrough` 由 Runner 在提交点写（state 唯一写者），调度不直接写。
   */
  run: (job: SlotJob) => Promise<{ kind: 'delivered' | 'skipped' | 'failed'; summary?: unknown }>;
  /** 每周发版行程：与榜单 `run` 共享 Runner 的单跑锁（Runner 自己会拒绝并发）。 */
  runReleases: (trigger: 'schedule') => Promise<unknown>;
  /** 是否已有运行占锁（active 或 batching）。 */
  isRunning: () => boolean;
  getTimer: () => { interval?: (fn: () => void, ms: number) => unknown; timeout?: (fn: () => void, ms: number) => unknown } | undefined;
  /** 注入时钟（测试可控）；缺省 `() => new Date()`。 */
  clock?: () => Date;
  onError?: (error: unknown) => void;
}

export class Scheduler {
  private readonly deps: SchedulerDeps;
  private timerHandle: unknown;
  private stopped = false;
  /** 每周期当前 slot 的尝试计数；换 slot 即整格替换（不扫全表）。只在内存，重启后重新计数。 */
  private readonly attempts = new Map<Period, { slotAt: string; count: number; lastAt: number }>();
  /** 发版行程的尝试计数（键 = ISO 周 + 本地日期）；理由同榜单：失败不能每分钟重试。 */
  private readonly releaseAttempts = new Map<string, { count: number; lastAt: number }>();

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
  }

  private now(): Date {
    return this.deps.clock !== undefined ? this.deps.clock() : new Date();
  }

  /**
   * 校准 `state.enabledSince`：给「当前启用但尚无启用下界」的周期补一个「现在」，
   * 从而挡住启用前的历史期不被追补。首装、升级迁移（旧 state 无该字段）、重新启用、
   * 新增周期都靠它。
   *
   * 只前进不后退：已有 `enabledSince` 的周期保持原值（改 time/weekday/timezone 不刷新下界，
   * 期键高水位负责不重复）。`confirmedThrough` 完全不动。
   *
   * 幂等：可在启动 / 每次配置保存后调用。
   */
  reconcileEnabledSince(now: Date = this.now()): void {
    const schedule = this.readSchedule();
    const state = this.deps.store.readState();
    const active = schedule.enabled
      ? schedule.periods.length > 0
        ? schedule.periods
        : (PERIODS as readonly Period[] as Period[])
      : [];
    const enabledSince: Partial<Record<Period, string>> = { ...(state.enabledSince ?? {}) };
    let changed = false;
    for (const period of active) {
      if (enabledSince[period] === undefined) {
        enabledSince[period] = now.toISOString();
        changed = true;
      }
    }
    if (changed) this.deps.store.writeState({ ...state, enabledSince });
  }

  start(): void {
    this.stopped = false;
    try {
      this.reconcileEnabledSince(); // 启动即建立启用下界（首装/迁移）
    } catch (error) {
      this.deps.onError?.(error);
    }
    const timer = this.deps.getTimer();
    const tick = (): void => {
      void this.tick();
    };
    if (timer !== undefined && typeof timer.interval === 'function') {
      this.timerHandle = timer.interval(tick, MINUTE);
    } else {
      const handle = setInterval(tick, MINUTE);
      handle.unref?.();
      this.timerHandle = handle;
    }
    // 启动先跑一次 tick：宿主刚起来时可能已经过了当天的时间点
    setTimeout(tick, 5000).unref?.();
  }

  stop(): void {
    this.stopped = true;
    const handle = this.timerHandle as { clear?: () => void } | number | undefined;
    if (typeof handle === 'object' && handle !== null && typeof handle.clear === 'function') handle.clear();
    else if (typeof handle === 'number' || handle !== undefined) clearInterval(handle as NodeJS.Timeout);
    this.timerHandle = undefined;
  }

  /**
   * 公开给测试：判断此刻是否该跑，并按需触发。
   *
   * 榜单与发版两条行程**各自 try/catch**：一条算 slot / 写 state 抛错不会阻断另一条。
   * 返回值合并规则保证老调用方不受影响：真的跑了 → `ran`；否则有人占着锁 → `busy`；
   * 再否则只要有一条行程是禁用状态就沿用旧的 `disabled`；都没有 → `skipped`。
   * 两条行程仍共享 Runner 单跑锁，不并行。
   */
  async tick(now: Date = this.now()): Promise<'skipped' | 'ran' | 'disabled' | 'busy'> {
    if (this.stopped) return 'skipped';
    let digest: 'skipped' | 'ran' | 'disabled' | 'busy' = 'skipped';
    try {
      digest = await this.tickDigest(now);
    } catch (error) {
      this.deps.onError?.(error);
    }
    let releases: 'skipped' | 'ran' | 'disabled' | 'busy' = 'skipped';
    try {
      releases = await this.tickReleases(now);
    } catch (error) {
      this.deps.onError?.(error);
    }
    if (digest === 'ran' || releases === 'ran') return 'ran';
    if (digest === 'busy' || releases === 'busy') return 'busy';
    if (digest === 'disabled' || releases === 'disabled') return 'disabled';
    return 'skipped';
  }

  /** 榜单行程。 */
  private async tickDigest(now: Date): Promise<'skipped' | 'ran' | 'disabled' | 'busy'> {
    const schedule = this.readSchedule();
    if (!schedule.enabled) return 'disabled';
    // 先补齐启用下界（首装/迁移/新增/重启用），再算 slot。幂等。
    this.reconcileEnabledSince(now);
    const periods = schedule.periods.length > 0 ? schedule.periods : (PERIODS as readonly Period[] as Period[]);
    let ran = false;
    for (const period of periods) {
      // 每个 period 前重取时钟与最新 state（前一周期若跑了很久，时间/已确认水位都可能变）。
      // 有注入 clock 时用真实时钟推进；否则沿用 tick 传入的 now（保证测试注入的 now 一致）。
      const now2 = this.deps.clock !== undefined ? this.now() : now;
      const state = this.deps.store.readState();
      const sinceMs = state.enabledSince?.[period] !== undefined ? Date.parse(state.enabledSince[period] as string) : undefined;
      const slot = lastSlotFor(period, now2, schedule, sinceMs);
      if (slot === undefined) continue;
      const slotIso = slot.slotAt.toISOString();
      // 单调高水位：候选期键 ≤ 已确认水位即跳过（回退/重复都不重跑）。
      const through = state.confirmedThrough?.[period];
      if (through !== undefined && slot.periodKey <= through) continue;
      // 同一 slot 的进程内限流。
      const attempt = this.attempts.get(period);
      if (attempt !== undefined && attempt.slotAt === slotIso) {
        if (attempt.count >= MAX_ATTEMPTS_PER_SLOT) continue;
        if (now2.getTime() - attempt.lastAt < RETRY_GAP_MS) continue;
      }
      if (this.deps.isRunning()) return 'busy'; // 不消耗额度
      const sameSlot = attempt !== undefined && attempt.slotAt === slotIso;
      this.attempts.set(period, { slotAt: slotIso, count: sameSlot ? (attempt?.count ?? 0) + 1 : 1, lastAt: now2.getTime() });
      try {
        const res = await this.deps.run({ period, localDate: slot.localDate, slotAt: slotIso, periodKey: slot.periodKey });
        if (res.kind === 'delivered' || res.kind === 'skipped') ran = true;
        else this.deps.onError?.(res.summary ?? new Error(`榜单运行失败：${period} ${slotIso}`));
      } catch (error) {
        this.deps.onError?.(error); // 单周期失败不阻断后续周期
      }
    }
    return ran ? 'ran' : 'skipped';
  }

  /**
   * 发版行程：每周一次、只跑 `--stages releases`。
   *
   * 跳过条件（全部满足才跑）：开启、星期/时间命中且迟到 ≤ 6 h、本周尚未成功过
   * （`state.lastReleaseWeek`）、当前没有别的运行占锁。
   * 失败**不锁本周**，但也只有 2 次机会（间隔 5 min）——否则一个坏 token 会在 6 h 的
   * 补跑窗口里每分钟 spawn 一次核心、白白打 GitHub API。
   */
  private async tickReleases(now: Date): Promise<'skipped' | 'ran' | 'disabled' | 'busy'> {
    const cfg = this.readReleaseSchedule();
    if (!cfg.enabled) return 'disabled';
    if (!isReleaseDue(now, cfg)) return 'skipped';
    const week = ((): string | undefined => {
      try {
        return isoWeekKey(now, cfg.timezone);
      } catch {
        return undefined;
      }
    })();
    if (week === undefined) return 'skipped';
    const state = this.deps.store.readState();
    if (state.lastReleaseWeek === week) return 'skipped';

    const key = `${week}:${zonedDateString(now, cfg.timezone)}`;
    // 只保留本周的尝试计数；跨周的旧键清掉。
    for (const existing of this.releaseAttempts.keys()) {
      if (!existing.startsWith(`${week}:`)) this.releaseAttempts.delete(existing);
    }
    const attempt = this.releaseAttempts.get(key);
    if (attempt !== undefined) {
      if (attempt.count >= MAX_ATTEMPTS_PER_SLOT) return 'skipped';
      if (now.getTime() - attempt.lastAt < RETRY_GAP_MS) return 'skipped';
    }
    if (this.deps.isRunning()) return 'busy';
    this.releaseAttempts.set(key, { count: (attempt?.count ?? 0) + 1, lastAt: now.getTime() });
    try {
      await this.deps.runReleases('schedule');
      return 'ran';
    } catch (error) {
      this.deps.onError?.(error);
      return 'skipped';
    }
  }

  private readSchedule(): ScheduleConfig {
    const settings = this.deps.store.readSettings();
    return {
      enabled: settings.schedule.enabled,
      time: settings.schedule.time,
      timezone: settings.schedule.timezone,
      weekday: settings.schedule.weekday,
      periods: settings.schedule.periods,
    };
  }

  /** 发版行程的节奏来自 `settings.releases.schedule`（与榜单 `schedule.*` 相互独立）。 */
  private readReleaseSchedule(): ReleaseScheduleConfig {
    const { schedule } = this.deps.store.readSettings().releases;
    return {
      enabled: schedule.enabled,
      weekday: schedule.weekday,
      time: schedule.time,
      timezone: schedule.timezone,
    };
  }

  /** 下一次运行（取所有已启用周期里最近的一次；禁用时为 undefined）。 */
  next(now: Date = this.now()): Date | undefined {
    const schedule = this.readSchedule();
    if (!schedule.enabled) return undefined;
    const periods = schedule.periods.length > 0 ? schedule.periods : (PERIODS as readonly Period[] as Period[]);
    try {
      let earliest: Date | undefined;
      for (const period of periods) {
        const occurrence = nextOccurrenceFor(period, now, schedule);
        if (earliest === undefined || occurrence.getTime() < earliest.getTime()) earliest = occurrence;
      }
      return earliest;
    } catch {
      return undefined;
    }
  }

  /** 下一次发版运行（禁用/非法时为 undefined）。 */
  nextRelease(now: Date = this.now()): Date | undefined {
    const cfg = this.readReleaseSchedule();
    if (!cfg.enabled) return undefined;
    try {
      return nextReleaseOccurrence(now, cfg);
    } catch {
      return undefined;
    }
  }

  describe(state: PluginState, now: Date = this.now()): {
    enabled: boolean;
    time: string;
    timezone: string;
    weekday: number;
    periods: Period[];
    nextRunAt?: string;
    lastRunDate?: string;
    source: 'timer';
    releaseEnabled: boolean;
    releaseWeekday: number;
    releaseTime: string;
    releaseTimezone: string;
    nextReleaseAt?: string;
    lastReleaseAt?: string;
    lastReleaseWeek?: string;
    releaseCatchUpMinutes: number;
  } {
    const schedule = this.readSchedule();
    const release = this.readReleaseSchedule();
    const next = schedule.enabled ? this.next(now) : undefined;
    const nextRelease = release.enabled ? this.nextRelease(now) : undefined;
    return {
      enabled: schedule.enabled,
      time: schedule.time,
      timezone: schedule.timezone,
      weekday: schedule.weekday,
      periods: schedule.periods,
      ...(next === undefined ? {} : { nextRunAt: next.toISOString() }),
      ...(state.lastRunAt === undefined ? {} : { lastRunDate: zonedDateString(new Date(state.lastRunAt), schedule.timezone) }),
      source: 'timer',
      // 发版行程的信息并列给出，界面/工具不必再去读设置才知道下一次何时跑。
      releaseEnabled: release.enabled,
      releaseWeekday: release.weekday,
      releaseTime: release.time,
      releaseTimezone: release.timezone,
      ...(nextRelease === undefined ? {} : { nextReleaseAt: nextRelease.toISOString() }),
      ...(state.lastReleaseAt === undefined ? {} : { lastReleaseAt: state.lastReleaseAt }),
      ...(state.lastReleaseWeek === undefined ? {} : { lastReleaseWeek: state.lastReleaseWeek }),
      releaseCatchUpMinutes: RELEASE_CATCH_UP_MINUTES,
    };
  }
}
