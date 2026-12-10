import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { schedule, state as stateModule } from '../lib/internal.js';

const SH = { enabled: true, time: '08:30:00', timezone: 'Asia/Shanghai' };

test('时区换算：上海 08:30 对应 UTC 00:30', () => {
  const next = schedule.nextOccurrence(new Date('2026-10-30T00:00:00Z'), SH);
  assert.equal(next.toISOString(), '2026-10-30T00:30:00.000Z');
});

test('已过点则顺延到次日', () => {
  const next = schedule.nextOccurrence(new Date('2026-10-30T01:00:00Z'), SH);
  assert.equal(next.toISOString(), '2026-10-31T00:30:00.000Z');
});

test('UTC 时区与跨月边界', () => {
  const utc = { enabled: true, time: '23:15', timezone: 'UTC' };
  const next = schedule.nextOccurrence(new Date('2026-10-31T22:00:00Z'), utc);
  assert.equal(next.toISOString(), '2026-10-31T23:15:00.000Z');
  const monthEnd = schedule.nextOccurrence(new Date('2026-10-31T23:30:00Z'), utc);
  assert.equal(monthEnd.toISOString(), '2026-11-01T23:15:00.000Z');
});

test('夏令时切换当天仍按墙上时间计算', () => {
  const ny = { enabled: true, time: '09:00', timezone: 'America/New_York' };
  const before = schedule.nextOccurrence(new Date('2026-11-01T05:00:00Z'), ny);
  // 2026-11-01 美东仍是 EDT（UTC-4）直到 06:00Z；09:00 墙上时间 = 13:00Z（EST）
  assert.equal(before.toISOString(), '2026-11-01T14:00:00.000Z');
});

test('lastSlotFor：最近一个已到点 slot（期键 + 本地日期）', () => {
  const cfg = { enabled: true, time: '08:30:00', timezone: 'Asia/Shanghai', weekday: 7, periods: ['daily', 'weekly', 'monthly'] };
  // 2026-11-01 周日 09:00 上海（01:00Z）：daily 最近 slot = 今天 08:30（00:30Z）
  const d = schedule.lastSlotFor('daily', new Date('2026-11-01T01:00:00Z'), cfg);
  assert.equal(d.slotAt.toISOString(), '2026-11-01T00:30:00.000Z');
  assert.equal(d.localDate, '2026-11-01');
  assert.equal(d.periodKey, '2026-11-01');
  // 周一 09:00（11-02T01:00Z）：daily 最近 slot 仍是今天 08:30；weekly 最近 slot = 昨天周日 08:30
  const w = schedule.lastSlotFor('weekly', new Date('2026-11-02T01:00:00Z'), cfg);
  assert.equal(w.slotAt.toISOString(), '2026-11-01T00:30:00.000Z');
  assert.equal(w.localDate, '2026-11-01');
  assert.equal(w.periodKey, '2026-W44');
  // 未到点回退：周日 08:00（00:00Z）→ daily 最近 slot = 昨天 08:30
  const before = schedule.lastSlotFor('daily', new Date('2026-11-01T00:00:00Z'), cfg);
  assert.equal(before.localDate, '2026-10-31');
  // 启用下界：slot 早于 enabledSince 则返回 undefined（这里 since 晚于上周日 slot）
  const since = Date.parse('2026-11-02T00:00:00Z');
  assert.equal(schedule.lastSlotFor('weekly', new Date('2026-11-02T01:00:00Z'), cfg, since), undefined);
});

test('monthly 月初补上月末：期键取 slot 所在月', () => {
  const cfg = { enabled: true, time: '08:30:00', timezone: 'Asia/Shanghai', weekday: 7, periods: ['monthly'] };
  // 2026-03-01 09:00 上海：最近 slot = 2026-02-28（平年）08:30
  const s = schedule.lastSlotFor('monthly', new Date('2026-03-01T01:00:00Z'), cfg);
  assert.equal(s.localDate, '2026-02-28');
  assert.equal(s.periodKey, '2026-02');
});

test('strictZonedTimeToUtc：DST 缺失返回 undefined、重复取较早', () => {
  // 纽约春进 2026-03-08 02:30 不存在 → undefined
  assert.equal(schedule.strictZonedTimeToUtc(2026, 3, 8, 2, 30, 0, 'America/New_York'), undefined);
  // 柏林秋回 2026-10-25 02:30 有两次，取较早（第一次 = 00:30Z）
  assert.equal(schedule.strictZonedTimeToUtc(2026, 10, 25, 2, 30, 0, 'Europe/Berlin').toISOString(), '2026-10-25T00:30:00.000Z');
  // 普通墙钟正常解析
  assert.equal(schedule.strictZonedTimeToUtc(2026, 10, 30, 8, 30, 0, 'Asia/Shanghai').toISOString(), '2026-10-30T00:30:00.000Z');
});

test('Scheduler.tick 同日只触发一次，禁用时不触发', async () => {
  const { state: stateModule } = await import('../lib/internal.js');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(tmpdir(), 'dshgt-sched-'));
  const store = new stateModule.Store({ dir });
  store.writeSettings({ schedule: { enabled: true, time: '08:30:00', timezone: 'Asia/Shanghai' } });

  let runs = 0;
  const scheduler = new schedule.Scheduler({
    store,
    isRunning: () => false,
    getTimer: () => undefined,
    // 模拟 Runner：成功投递后单调写 confirmedThrough
    run: async (job) => {
      runs += 1;
      const state = store.readState();
      const prev = state.confirmedThrough?.[job.period];
      const through = prev !== undefined && prev >= job.periodKey ? prev : job.periodKey;
      store.writeState({ ...state, confirmedThrough: { ...(state.confirmedThrough ?? {}), [job.period]: through } });
      return { kind: 'delivered' };
    },
    runReleases: async () => undefined,
  });
  const now = new Date('2026-10-30T00:35:00Z');
  assert.equal(await scheduler.tick(now), 'ran');
  assert.equal(runs, 1);
  assert.equal(await scheduler.tick(now), 'skipped');

  const disabled = new stateModule.Store({ dir: mkdtempSync(path.join(tmpdir(), 'dshgt-sched2-')) });
  disabled.writeSettings({ schedule: { enabled: false } });
  const off = new schedule.Scheduler({ store: disabled, isRunning: () => false, getTimer: () => undefined, run: async () => ({ kind: 'delivered' }), runReleases: async () => undefined });
  assert.equal(await off.tick(now), 'disabled');
  scheduler.stop();
  off.stop();
});

test('失败不锁本周：返回 failed 不推进水位，间隔后可重试，但最多 2 次', async () => {
  const { state: stateModule } = await import('../lib/internal.js');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(tmpdir(), 'dshgt-sched-retry-'));
  const store = new stateModule.Store({ dir });
  store.writeSettings({ schedule: { enabled: true, time: '08:30:00', timezone: 'Asia/Shanghai' } });

  let runs = 0;
  const scheduler = new schedule.Scheduler({
    store,
    isRunning: () => false,
    getTimer: () => undefined,
    run: async () => {
      runs += 1;
      return { kind: 'failed' }; // 生产路径：ok:false 不抛，返回 failed
    },
    runReleases: async () => undefined,
  });
  const first = new Date('2026-10-30T00:35:00Z');
  assert.equal(await scheduler.tick(first), 'skipped'); // 首次失败 → 未 ran
  assert.equal(runs, 1);

  // 间隔不足：不再尝试
  assert.equal(await scheduler.tick(new Date(first.getTime() + 60_000)), 'skipped');
  assert.equal(runs, 1);

  // 间隔够了：第二次尝试
  assert.equal(await scheduler.tick(new Date(first.getTime() + 6 * 60_000)), 'skipped');
  assert.equal(runs, 2);

  // 超过本 slot 上限：不再尝试
  assert.equal(await scheduler.tick(new Date(first.getTime() + 12 * 60_000)), 'skipped');
  assert.equal(runs, 2);
  scheduler.stop();
});

test('周/月触发日：周日与月末（本地时区）', () => {
  // 2026-11-01 是周日；2026-10-31 是周六/月末。
  assert.equal(schedule.isPeriodTriggerDay('weekly', new Date('2026-11-01T02:00:00Z'), 'Asia/Shanghai'), true);
  assert.equal(schedule.isPeriodTriggerDay('weekly', new Date('2026-10-31T02:00:00Z'), 'Asia/Shanghai'), false);
  assert.equal(schedule.isPeriodTriggerDay('monthly', new Date('2026-10-31T02:00:00Z'), 'Asia/Shanghai'), true);
  assert.equal(schedule.isPeriodTriggerDay('monthly', new Date('2026-10-30T02:00:00Z'), 'Asia/Shanghai'), false);
  assert.equal(schedule.isPeriodTriggerDay('daily', new Date('2026-10-30T02:00:00Z'), 'Asia/Shanghai'), true);
});

test('nextOccurrenceFor：周榜落在下一个周日、月榜落在月末', () => {
  const cfg = { enabled: true, time: '08:30:00', timezone: 'Asia/Shanghai', weekday: 7, periods: ['daily'] };
  // 2026-10-28（周三）出发 → 下一个周日 2026-11-01 08:30 上海 = 00:30Z
  assert.equal(schedule.nextOccurrenceFor('weekly', new Date('2026-10-28T02:00:00Z'), cfg).toISOString(), '2026-11-01T00:30:00.000Z');
  // 2026-10-15 出发 → 月末 2026-10-31 08:30 上海 = 00:30Z
  assert.equal(schedule.nextOccurrenceFor('monthly', new Date('2026-10-15T00:00:00Z'), cfg).toISOString(), '2026-10-31T00:30:00.000Z');
});

async function makeMultiScheduler(periods, scenarioNow, ran) {
  const { state: stateModule } = await import('../lib/internal.js');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const store = new stateModule.Store({ dir: mkdtempSync(path.join(tmpdir(), 'dshgt-sched-multi-')) });
  store.writeSettings({ schedule: { enabled: true, time: '08:30:00', timezone: 'Asia/Shanghai', periods } });
  const scheduler = new schedule.Scheduler({
    store,
    isRunning: () => false,
    getTimer: () => undefined,
    run: async (job) => {
      ran.push(job.period);
      const state = store.readState();
      const prev = state.confirmedThrough?.[job.period];
      const through = prev !== undefined && prev >= job.periodKey ? prev : job.periodKey;
      store.writeState({ ...state, confirmedThrough: { ...(state.confirmedThrough ?? {}), [job.period]: through } });
      return { kind: 'delivered' };
    },
    runReleases: async () => undefined,
  });
  return scheduler;
}

test('三周期并行：周日跑 daily+weekly，且同一周期当天不重复', async () => {
  const ran = [];
  const now = '2026-11-01T00:35:00Z';
  const scheduler = await makeMultiScheduler(['daily', 'weekly', 'monthly'], now, ran);
  assert.equal(await scheduler.tick(new Date(now)), 'ran');
  assert.deepEqual(ran.sort(), ['daily', 'weekly']); // 周日：非月末 → 无 monthly
  assert.equal(await scheduler.tick(new Date('2026-11-01T00:40:00Z')), 'skipped');
  assert.deepEqual(ran.sort(), ['daily', 'weekly']);
  scheduler.stop();
});

test('三周期并行：月末跑 daily+monthly', async () => {
  const ran = [];
  const now = '2026-10-31T00:35:00Z';
  const scheduler = await makeMultiScheduler(['daily', 'weekly', 'monthly'], now, ran);
  assert.equal(await scheduler.tick(new Date(now)), 'ran');
  assert.deepEqual(ran.sort(), ['daily', 'monthly']); // 月末：周六非周日 → 无 weekly
  scheduler.stop();
});

test('跨日补跑：错过多天后开机补最近一期，且不重复', async () => {
  const ran = [];
  const { state: stateModule } = await import('../lib/internal.js');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const store = new stateModule.Store({ dir: mkdtempSync(path.join(tmpdir(), 'dshgt-catchup-')) });
  store.writeSettings({ schedule: { enabled: true, time: '08:30:00', timezone: 'Asia/Shanghai', periods: ['weekly'], weekday: 7 } });
  const jobs = [];
  const scheduler = new schedule.Scheduler({
    store,
    isRunning: () => false,
    getTimer: () => undefined,
    run: async (job) => {
      jobs.push(job);
      const state = store.readState();
      const prev = state.confirmedThrough?.[job.period];
      const through = prev !== undefined && prev >= job.periodKey ? prev : job.periodKey;
      store.writeState({ ...state, confirmedThrough: { ...(state.confirmedThrough ?? {}), [job.period]: through } });
      return { kind: 'delivered' };
    },
    runReleases: async () => undefined,
  });
  // 在周日 11-01 08:00 启用（早于 08:30）。之后一直没开机。
  scheduler.reconcileEnabledSince(new Date('2026-11-01T00:00:00Z'));
  // 周三 11-04 09:00 才开机：应补上周日 11-01 的 slot，--date 为周日
  assert.equal(await scheduler.tick(new Date('2026-11-04T01:00:00Z')), 'ran');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].localDate, '2026-11-01');
  assert.equal(jobs[0].periodKey, '2026-W44');
  // 再次 tick：同一期已确认 → 不重复
  assert.equal(await scheduler.tick(new Date('2026-11-04T01:05:00Z')), 'skipped');
  assert.equal(jobs.length, 1);
  scheduler.stop();
});

test('改时间不重跑同一期：日榜 08:30 成功后改 10:00 当天不补', async () => {
  const { state: stateModule } = await import('../lib/internal.js');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const store = new stateModule.Store({ dir: mkdtempSync(path.join(tmpdir(), 'dshgt-reconf-')) });
  store.writeSettings({ schedule: { enabled: true, time: '08:30:00', timezone: 'Asia/Shanghai', periods: ['daily'], weekday: 7 } });
  let runs = 0;
  const scheduler = new schedule.Scheduler({
    store,
    isRunning: () => false,
    getTimer: () => undefined,
    run: async (job) => {
      runs += 1;
      const state = store.readState();
      const prev = state.confirmedThrough?.[job.period];
      const through = prev !== undefined && prev >= job.periodKey ? prev : job.periodKey;
      store.writeState({ ...state, confirmedThrough: { ...(state.confirmedThrough ?? {}), [job.period]: through } });
      return { kind: 'delivered' };
    },
    runReleases: async () => undefined,
  });
  scheduler.reconcileEnabledSince(new Date('2026-10-30T00:00:00Z'));
  assert.equal(await scheduler.tick(new Date('2026-10-30T00:35:00Z')), 'ran'); // 08:35 SH 跑 08:30 那期
  assert.equal(runs, 1);
  // 改时到 10:00（11:00 SH 才到点），tick 到 11:05 → 同日 daily 期键已确认 → 不重跑
  store.writeSettings({ schedule: { enabled: true, time: '10:00:00', timezone: 'Asia/Shanghai', periods: ['daily'], weekday: 7 } });
  assert.equal(await scheduler.tick(new Date('2026-10-30T03:05:00Z')), 'skipped');
  assert.equal(runs, 1);
  scheduler.stop();
});

test('weekday 可配：设周六则只在周六触发周榜', async () => {
  const ran = [];
  const { state: stateModule } = await import('../lib/internal.js');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const store = new stateModule.Store({ dir: mkdtempSync(path.join(tmpdir(), 'dshgt-weekday-')) });
  store.writeSettings({ schedule: { enabled: true, time: '08:30:00', timezone: 'Asia/Shanghai', periods: ['weekly'], weekday: 6 } });
  const scheduler = new schedule.Scheduler({
    store,
    isRunning: () => false,
    getTimer: () => undefined,
    run: async (job) => { ran.push(job.localDate); return { kind: 'delivered' }; },
    runReleases: async () => undefined,
  });
  scheduler.reconcileEnabledSince(new Date('2026-10-26T00:00:00Z')); // 周一启用
  // 2026-10-30 是周五 → 最近周六 slot 是 10-24（上周），早于启用周 → 不补
  assert.equal(await scheduler.tick(new Date('2026-10-30T01:00:00Z')), 'skipped');
  assert.equal(ran.length, 0);
  // 2026-10-31 是周六 09:00 SH → 触发，localDate 为周六
  assert.equal(await scheduler.tick(new Date('2026-10-31T01:00:00Z')), 'ran');
  assert.deepEqual(ran, ['2026-10-31']);
  scheduler.stop();
});

test('补跑隔离：定时运行按历史日期归档时只跑 trending+digest stage（不含 releases）', async () => {
  const { run: runModule } = await import('../lib/internal.js');
  const base = { dryRun: false, date: '2026-10-25', period: 'weekly' };
  // 有 stages 时带上 --stages trending,digest
  const withStages = runModule.buildCoreArgs('/tmp/x', { ...base, stages: ['trending', 'digest'] });
  assert.equal(withStages.includes('--stages'), true);
  assert.equal(withStages[withStages.indexOf('--stages') + 1], 'trending,digest');
  // 无 stages 时不传 --stages（同日定时运行 = 原行为）
  const without = runModule.buildCoreArgs('/tmp/x', base);
  assert.equal(without.includes('--stages'), false);
});

// ——— 每周发版行程（releases.schedule.*） ———

const RELEASE = { enabled: true, weekday: 1, time: '08:00:00', timezone: 'Asia/Shanghai' };

test('isoWeekKey：周一为一周起点，按目标时区取周键', () => {
  // 2026-10-26（周一）～ 2026-11-01（周日）同属 2026-W44。
  assert.equal(schedule.isoWeekKey(new Date('2026-10-26T02:00:00Z'), 'Asia/Shanghai'), '2026-W44');
  assert.equal(schedule.isoWeekKey(new Date('2026-11-01T02:00:00Z'), 'Asia/Shanghai'), '2026-W44');
  // 同一 UTC 时刻，上海已经跨到周一 → 下一周；UTC 仍算周日 → 本周。
  assert.equal(schedule.isoWeekKey(new Date('2026-11-01T20:00:00Z'), 'Asia/Shanghai'), '2026-W45');
  assert.equal(schedule.isoWeekKey(new Date('2026-11-01T20:00:00Z'), 'UTC'), '2026-W44');
  // ISO 周年：跨年那周归属上一年。
  assert.equal(schedule.isoWeekKey(new Date('2026-12-28T02:00:00Z'), 'Asia/Shanghai'), '2026-W53');
  assert.equal(schedule.isoWeekKey(new Date('2027-01-01T02:00:00Z'), 'Asia/Shanghai'), '2026-W53');
});

test('nextReleaseOccurrence：严格晚于 now 的下一个发版日', () => {
  // 周三 10:00 上海 → 下周一 08:00 上海 = 00:00Z
  assert.equal(schedule.nextReleaseOccurrence(new Date('2026-10-28T02:00:00Z'), RELEASE).toISOString(), '2026-11-02T00:00:00.000Z');
  // 正好在触发时刻：顺延到下周同一星期
  assert.equal(schedule.nextReleaseOccurrence(new Date('2026-11-02T00:00:00Z'), RELEASE).toISOString(), '2026-11-09T00:00:00.000Z');
  // 周日发版（ISO 7）
  assert.equal(
    schedule.nextReleaseOccurrence(new Date('2026-10-28T02:00:00Z'), { ...RELEASE, weekday: 7 }).toISOString(),
    '2026-11-01T00:00:00.000Z',
  );
  // 非法 weekday 不猜时间，直接抛
  assert.throws(() => schedule.nextReleaseOccurrence(new Date('2026-10-28T02:00:00Z'), { ...RELEASE, weekday: 9 }));
});

test('isReleaseDue：星期匹配 + 过点 + 6 h 补跑窗口', () => {
  assert.equal(schedule.RELEASE_CATCH_UP_MINUTES, 360);
  assert.equal(schedule.isReleaseDue(new Date('2026-11-02T00:00:00Z'), RELEASE), true); // 08:00 整
  assert.equal(schedule.isReleaseDue(new Date('2026-11-02T05:59:00Z'), RELEASE), true); // 13:59，迟到 359 min
  assert.equal(schedule.isReleaseDue(new Date('2026-11-02T06:01:00Z'), RELEASE), false); // 迟到 361 min
  assert.equal(schedule.isReleaseDue(new Date('2026-11-01T23:00:00Z'), RELEASE), false); // 周一 07:00，还没到点
  assert.equal(schedule.isReleaseDue(new Date('2026-11-01T01:00:00Z'), RELEASE), false); // 周日，星期不匹配
});

test('Scheduler.tick 每周只触发一次发版运行，成功后按 ISO 周去重', async () => {
  const store = new stateModule.Store({ dir: mkdtempSync(path.join(tmpdir(), 'dshgt-sched-release-')) });
  store.writeSettings({ schedule: { enabled: false }, releases: { schedule: RELEASE } });

  let releaseRuns = 0;
  const scheduler = new schedule.Scheduler({
    store,
    isRunning: () => false,
    getTimer: () => undefined,
    run: async () => {
      throw new Error('榜单行程已禁用，不该触发');
    },
    runReleases: async () => {
      releaseRuns += 1;
      store.writeState({ ...store.readState(), lastReleaseAt: new Date().toISOString(), lastReleaseWeek: '2026-W45' });
    },
  });

  // 2026-11-02 是周一，上海 08:05。
  assert.equal(await scheduler.tick(new Date('2026-11-02T00:05:00Z')), 'ran');
  assert.equal(releaseRuns, 1);
  // 同周再 tick（含下一次日间 tick）：已经成功过，不再跑。
  assert.equal(await scheduler.tick(new Date('2026-11-02T00:30:00Z')), 'disabled');
  assert.equal(releaseRuns, 1);
  // 下一周同一星期：lastReleaseWeek 不同 → 再跑。
  store.writeState({ ...store.readState(), lastReleaseWeek: '2026-W45' });
  assert.equal(await scheduler.tick(new Date('2026-11-09T00:05:00Z')), 'ran');
  assert.equal(releaseRuns, 2);

  const describe = scheduler.describe(store.readState(), new Date('2026-11-09T01:00:00Z'));
  assert.equal(describe.releaseEnabled, true);
  assert.equal(describe.releaseWeekday, 1);
  assert.equal(describe.releaseTime, '08:00:00');
  assert.equal(describe.releaseTimezone, 'Asia/Shanghai');
  assert.equal(describe.releaseCatchUpMinutes, 360);
  assert.equal(describe.nextReleaseAt, '2026-11-16T00:00:00.000Z');
  scheduler.stop();
});

test('Scheduler.tick：超过 6 h 补跑窗口不触发发版；禁用时不触发', async () => {
  const store = new stateModule.Store({ dir: mkdtempSync(path.join(tmpdir(), 'dshgt-sched-release2-')) });
  store.writeSettings({ schedule: { enabled: false }, releases: { schedule: RELEASE } });
  let releaseRuns = 0;
  const scheduler = new schedule.Scheduler({
    store,
    isRunning: () => false,
    getTimer: () => undefined,
    run: async () => undefined,
    runReleases: async () => {
      releaseRuns += 1;
    },
  });
  // 上海 14:30，迟到 6.5 h：本周这次放弃，等下周。
  await scheduler.tick(new Date('2026-11-02T06:30:00Z'));
  assert.equal(releaseRuns, 0);

  const disabledStore = new stateModule.Store({ dir: mkdtempSync(path.join(tmpdir(), 'dshgt-sched-release3-')) });
  disabledStore.writeSettings({ schedule: { enabled: false }, releases: { schedule: { ...RELEASE, enabled: false } } });
  const off = new schedule.Scheduler({
    store: disabledStore,
    isRunning: () => false,
    getTimer: () => undefined,
    run: async () => undefined,
    runReleases: async () => {
      releaseRuns += 1;
    },
  });
  assert.equal(await off.tick(new Date('2026-11-02T00:05:00Z')), 'disabled');
  assert.equal(releaseRuns, 0);
  scheduler.stop();
  off.stop();
});

test('Scheduler.tick：发版失败后 5 min 内不重试，且最多 2 次（不刷爆 GitHub/模型预算）', async () => {
  const store = new stateModule.Store({ dir: mkdtempSync(path.join(tmpdir(), 'dshgt-sched-release4-')) });
  store.writeSettings({ schedule: { enabled: false }, releases: { schedule: RELEASE } });
  let attempts = 0;
  const scheduler = new schedule.Scheduler({
    store,
    isRunning: () => false,
    getTimer: () => undefined,
    run: async () => undefined,
    runReleases: async () => {
      attempts += 1;
      throw new Error('boom');
    },
  });
  const first = new Date('2026-11-02T00:05:00Z');
  await scheduler.tick(first);
  await scheduler.tick(new Date(first.getTime() + 60_000)); // 间隔不足
  assert.equal(attempts, 1);
  await scheduler.tick(new Date(first.getTime() + 6 * 60_000)); // 第二次尝试
  assert.equal(attempts, 2);
  await scheduler.tick(new Date(first.getTime() + 12 * 60_000)); // 超过当日上限
  assert.equal(attempts, 2);
  scheduler.stop();
});

test('Scheduler.tick：有别的运行占锁时发版行程返回 busy，不抢跑', async () => {
  const store = new stateModule.Store({ dir: mkdtempSync(path.join(tmpdir(), 'dshgt-sched-release5-')) });
  store.writeSettings({ schedule: { enabled: false }, releases: { schedule: RELEASE } });
  let releaseRuns = 0;
  const scheduler = new schedule.Scheduler({
    store,
    isRunning: () => true,
    getTimer: () => undefined,
    run: async () => undefined,
    runReleases: async () => {
      releaseRuns += 1;
    },
  });
  assert.equal(await scheduler.tick(new Date('2026-11-02T00:05:00Z')), 'busy');
  assert.equal(releaseRuns, 0);
  scheduler.stop();
});
