#!/usr/bin/env node
/**
 * 测试用的假核心：只实现插件依赖的两个命令面。
 *
 *   version --json   → {version, commit, ipcSchema, digestSchema, contractVersion, supportedProviders}
 *   run --config X   → 读一遍配置（验证 FIFO/临时文件通道可用），再输出契约 v3 RunResult
 *
 * 行为全部由环境变量控制，测试里按用例设置：
 *   FAKE_IPC_SCHEMA      覆盖 ipcSchema（AC-P-07）
 *   FAKE_DIGEST_SCHEMA   覆盖 digestSchema
 *   FAKE_CONTRACT_VERSION 覆盖 contractVersion
 *   FAKE_EXIT            非 0 时以该码退出并在 stderr 打一条错误（AC-P-08）
 *   FAKE_STDERR          非 0 退出时打印的 stderr 文本
 *   FAKE_SLEEP           运行前睡多少毫秒（用于取消测试）
 *   FAKE_SKIPPED         输出 skipped: true（幂等）
 *   FAKE_SKIPPED_WITH_ARTIFACTS  '1' 时即使 skipped 也输出 artifacts + contentHash
 *                        （模拟 force 重跑但内容 unchanged：仍要能生成预览）
 *   FAKE_FORCE_ECHO      '1' 时把「是否收到 --force」回显到 warnings（断言 argv 透传）
 *   FAKE_VERSION         覆盖 version 输出的核心版本（force 版本闸门测试用）
 *   FAKE_GARBAGE         输出非 JSON（IPC_INVALID）
 *
 * 预览用例还要让「核心」真的在 temp repo 里写文件。默认行为不变（固定 artifact、不写盘）：
 *   FAKE_ARTIFACT_PATH        单个 artifact 的仓库内相对路径
 *   FAKE_ARTIFACT_CONTENT     文件内容（给空串也会真的写一个空文件）
 *   FAKE_ARTIFACT_SIZE        生成 N 个字符的内容（避免把 512 KB 塞进 env）
 *   FAKE_ARTIFACT_NUL         '1' 时在内容末尾追加 NUL 字节
 *   FAKE_ARTIFACT_SHA         覆盖 artifact.sha256（测 sha 不一致）
 *   FAKE_ARTIFACT_BYTES       覆盖 artifact.bytes
 *   FAKE_ARTIFACT_WRITE        '1' 时才真的写盘（默认不写：预览来自 RunResult.digest，不依赖工作树）
 *   FAKE_ARTIFACTS            JSON 数组，每项 {path, content?, size?, nul?, sha256?, bytes?}
 *
 * digest 回传（ipc v3）：
 *   FAKE_DIGEST               '0' 时不输出 digest（模拟纯发版/渲染前失败的核心）
 *   FAKE_DIGEST_PATH          覆盖 digest.path（默认取第一个有内容的 artifact，可造「不在 files 里」）
 *   FAKE_DIGEST_TEXT          覆盖 digest.text（与 bytes/sha 一起造跨字段不一致）
 *   FAKE_DIGEST_BYTES         覆盖 digest.bytes
 *   FAKE_DIGEST_SHA           覆盖 digest.sha256
 *
 * 发版订阅（契约 0.4.0）：
 *   FAKE_RELEASES              "repos,newReleases,tokens[,degraded,failed,skipped,checked,changed]"
 *   FAKE_REQUIRE_STAGES        '1' 时没有 `--stages releases` 就直接失败（守住只跑发版阶段）
 *   FAKE_SUBSCRIBE_ENVELOPE    '1' 时 list 把 subscriptions{repos,items} 放进信封（新核心形状）
 *   FAKE_SUBSCRIBE_ITEM_STATUS list items 的 status（默认 ok）
 *   FAKE_SUBSCRIBE_ITEM_URL    '1' 时 items 带 url
 *   FAKE_SUBSCRIBE_DOC_MD      releases 返回的 markdown 正文
 *   FAKE_SUBSCRIBE_DOC_MISSING '1' 时 releases 回「没有发版文档」
 *   FAKE_SUBSCRIBE_DOC_BAD     '1' 时 releases 回缺 markdown 的畸形文档（测 IPC_INVALID）
 *
 * 仓库路径从核心配置的 `repo.path` 解析（配置是插件生成的 YAML，字符串统一双引号）。
 *
 * 触发来源断言：
 *   FAKE_SKIP_REASON     skipped 时附带 skipReason（merged / pr-closed / unchanged）
 *   FAKE_ECHO_TRIGGER    把 TRENDRADAR_TRIGGER 回显到 warnings，断言触发来源
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readFileSync as readStdinSync } from 'node:fs';

const argv = process.argv.slice(2);
const command = argv[0];

/** 取 `--flag value` 的 value；缺省返回 '(none)'。用于 FAKE_ECHO_ARGS 断言 argv 透传。 */
function argValue(flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : '(none)';
}
function argEchoWarnings() {
  return [`stages=${argValue('--stages')}`, `date=${argValue('--date')}`];
}

// 契约 RunResult 的 contentHash 必须匹配 ^sha256:[0-9a-f]{64}$；用两串固定值区分
// 「配置里带密钥」与「不带密钥」两种路径。
const HASH_WITH_KEY = `sha256:${'a'.repeat(64)}`;
const HASH_NO_KEY = `sha256:${'b'.repeat(64)}`;
const DEFAULT_ARTIFACT = { path: 'trending/2026-10-30/all.md', content: '# default digest\n' };

/** 从插件生成的 YAML 配置里取 repo.path（唯一一个顶层 `path:`）。 */
function repoPathFromConfig(config) {
  const match = /^\s*path:\s*("(?:[^"\\]|\\.)*")\s*$/m.exec(config);
  if (match === null) return '';
  try {
    const value = JSON.parse(match[1]);
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

/**
 * 从配置里取 `language.outputLanguage`（模拟核心 0.12.0 读该字段）。
 * 匹配 YAML 里 `language:` 块下的 `outputLanguage: "..."`。取不到返回 ''。
 */
function outputLanguageFromConfig(config) {
  const block = /^\s*language:\s*\n((?:[ \t]+.*\n?)*)/m.exec(config);
  const scope = block === null ? config : block[1];
  const match = /^\s*outputLanguage:\s*("(?:[^"\\]|\\.)*")\s*$/m.exec(scope);
  if (match === null) return '';
  try {
    const value = JSON.parse(match[1]);
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

function contentOf(spec) {
  if (typeof spec.content === 'string') return spec.content;
  if (typeof spec.size === 'number' && spec.size > 0) return 'x'.repeat(spec.size);
  return undefined;
}

/** 把一个 spec 落成契约 FileArtifact；有 content 时真的写进 temp repo。 */
function artifactFromSpec(spec, repoPath) {
  const file = typeof spec.path === 'string' && spec.path !== '' ? spec.path : DEFAULT_ARTIFACT.path;
  let content = contentOf(spec);
  if (spec.nul === true || spec.nul === '1') content = `${content ?? ''}\0`;
  if (content !== undefined && process.env.FAKE_ARTIFACT_WRITE === '1') {
    if (repoPath === '') throw new Error('FAKE_ARTIFACT_CONTENT requires repo.path in config');
    const target = path.resolve(repoPath, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  const buffer = content === undefined ? undefined : Buffer.from(content, 'utf8');
  const bytes = Number.isFinite(Number(spec.bytes)) ? Number(spec.bytes) : buffer === undefined ? 0 : buffer.length;
  const sha256 =
    typeof spec.sha256 === 'string'
      ? spec.sha256
      : buffer === undefined
        ? `sha256:${createHash('sha256').update('').digest('hex')}`
        : `sha256:${createHash('sha256').update(buffer).digest('hex')}`;
  return { wire: { path: file, bytes, sha256 }, content };
}

/** 本用例要输出的 artifact 列表；默认保持「固定路径 + 固定 hash、不写盘」。 */
function artifactsFor(config, skipped) {
  // 幂等 skipped 默认无产物；给了 artifact 时仍输出（unchanged 也渲染过 digest）。
  if (skipped && process.env.FAKE_SKIPPED_WITH_ARTIFACTS !== '1') return [];
  if (typeof process.env.FAKE_ARTIFACTS === 'string' && process.env.FAKE_ARTIFACTS !== '') {
    const specs = JSON.parse(process.env.FAKE_ARTIFACTS);
    if (!Array.isArray(specs)) throw new Error('FAKE_ARTIFACTS must be a JSON array');
    const repoPath = repoPathFromConfig(config);
    return specs.map((spec) => artifactFromSpec(spec ?? {}, repoPath));
  }
  const custom =
    process.env.FAKE_ARTIFACT_PATH !== undefined ||
    process.env.FAKE_ARTIFACT_CONTENT !== undefined ||
    process.env.FAKE_ARTIFACT_SIZE !== undefined ||
    process.env.FAKE_ARTIFACT_NUL !== undefined ||
    process.env.FAKE_ARTIFACT_SHA !== undefined ||
    process.env.FAKE_ARTIFACT_BYTES !== undefined;
  if (!custom) return [artifactFromSpec(DEFAULT_ARTIFACT, repoPathFromConfig(config))];
  return [
    artifactFromSpec(
      {
        path: process.env.FAKE_ARTIFACT_PATH,
        content: process.env.FAKE_ARTIFACT_CONTENT,
        size: process.env.FAKE_ARTIFACT_SIZE === undefined ? undefined : Number(process.env.FAKE_ARTIFACT_SIZE),
        nul: process.env.FAKE_ARTIFACT_NUL,
        sha256: process.env.FAKE_ARTIFACT_SHA,
        bytes: process.env.FAKE_ARTIFACT_BYTES,
      },
      repoPathFromConfig(config),
    ),
  ];
}

/** 本次回传的 digest：默认取第一个有内容的 artifact，保证 text/bytes/sha 三者自洽。 */
function digestFor(sources, outputLanguage) {
  if (process.env.FAKE_DIGEST === '0') return undefined;
  const source = sources.find((item) => item.content !== undefined) ?? sources[0];
  if (source === undefined) return undefined;
  // 模拟核心按 `language.outputLanguage` 产出对应语言的摘要：en 时把正文换成英文标记，
  // 让 AC/测试能断言「显式/宿主 en → 英文摘要；其余 → 中文摘要」。
  const baseText =
    process.env.FAKE_DIGEST_TEXT !== undefined
      ? process.env.FAKE_DIGEST_TEXT
      : outputLanguage === 'en'
        ? '# GitHub Trending (English)\n\nWeekly digest generated in English.\n'
        : (source.content ?? '');
  const text = baseText;
  const buffer = Buffer.from(text, 'utf8');
  return {
    path: process.env.FAKE_DIGEST_PATH ?? source.wire.path,
    bytes: process.env.FAKE_DIGEST_BYTES !== undefined ? Number(process.env.FAKE_DIGEST_BYTES) : buffer.length,
    sha256: process.env.FAKE_DIGEST_SHA ?? `sha256:${createHash('sha256').update(buffer).digest('hex')}`,
    text,
  };
}

if (command === 'version') {
  process.stdout.write(
    JSON.stringify({
      version: process.env.FAKE_VERSION ?? '0.12.0',
      commit: 'test',
      ipcSchema: Number(process.env.FAKE_IPC_SCHEMA ?? '4'),
      digestSchema: Number(process.env.FAKE_DIGEST_SCHEMA ?? '3'),
      contractVersion: process.env.FAKE_CONTRACT_VERSION ?? '0.7.0',
      supportedProviders: ['openai-compatible', 'deepseek'],
    }) + '\n',
  );
  process.exit(0);
}

if (command === 'run') {
  const index = argv.indexOf('--config');
  const configPath = index >= 0 ? argv[index + 1] : '';
  let config = '';
  try {
    config = readFileSync(configPath, 'utf8');
  } catch (error) {
    process.stderr.write(`error: CONFIG_INVALID: cannot read config ${String(error?.message ?? error)}\n`);
    process.exit(1);
  }
  const sleep = Number(process.env.FAKE_SLEEP ?? '0');
  // 取消测试用：配置真的读到了才落标记，测试等它再取消，避免撞在「已 spawn、未读 FIFO」
  // 的窗口里（那里取消会让插件等满配置通道的 15 s 写超时）。
  const readyFile = process.env.FAKE_READY_FILE;
  if (readyFile !== undefined && readyFile !== '') writeFileSync(readyFile, 'ready');
  if (sleep > 0) {
    await new Promise((resolve) => setTimeout(resolve, sleep));
  }
  if (process.env.FAKE_GARBAGE === '1') {
    process.stdout.write('not json at all\n');
    process.exit(0);
  }
  const exit = Number(process.env.FAKE_EXIT ?? '0');
  if (exit !== 0) {
    process.stderr.write(`${process.env.FAKE_STDERR ?? 'error: INTERNAL: fake failure'}\n`);
    process.exit(exit);
  }
  const skipped = process.env.FAKE_SKIPPED === '1';
  // 发版运行必须带 `--stages releases`：打开这个开关就变成「参数不对直接失败」的核心。
  if (process.env.FAKE_REQUIRE_STAGES === '1') {
    const index = argv.indexOf('--stages');
    const value = index >= 0 ? argv[index + 1] : '';
    if (value !== 'releases') {
      process.stderr.write(`error: CONFIG_INVALID: expected --stages releases, got ${value || '(none)'}\n`);
      process.exit(1);
    }
  }
  // 单仓发版：FAKE_REQUIRE_REPO=<owner/repo> 时，--repo 必须等于该值（否则参数不对直接失败）。
  if (process.env.FAKE_REQUIRE_REPO !== undefined && process.env.FAKE_REQUIRE_REPO !== '') {
    const index = argv.indexOf('--repo');
    const value = index >= 0 ? argv[index + 1] : '';
    if (value !== process.env.FAKE_REQUIRE_REPO) {
      process.stderr.write(`error: CONFIG_INVALID: expected --repo ${process.env.FAKE_REQUIRE_REPO}, got ${value || '(none)'}\n`);
      process.exit(1);
    }
  }
  // 主模型 apiKey 是 YAML 标量（`apiKey: "…"`）；备选链以行内 JSON 数组序列化
  // （`"apiKey":"…"`），两种形态都算「配置里带了可用密钥」。
  const hasKey = /"?apiKey"?\s*:\s*"[^"]+"/.test(config);
  const now = new Date().toISOString();
  const outputLanguage = outputLanguageFromConfig(config);
  const sources = artifactsFor(config, skipped);
  // 模拟核心按 `language.outputLanguage` 产出对应语言：en 且未显式覆盖正文/产物时，把默认
  // 产物正文换成英文标记，保证 files 与 digest 的 text/bytes/sha256 自洽（否则会被插件判 IPC_INVALID）。
  if (
    outputLanguage === 'en' &&
    process.env.FAKE_DIGEST_TEXT === undefined &&
    process.env.FAKE_ARTIFACTS === undefined &&
    process.env.FAKE_ARTIFACT_CONTENT === undefined
  ) {
    const enText = '# GitHub Trending (English)\n\nWeekly digest generated in English.\n';
    for (const source of sources) {
      source.content = enText;
      const buf = Buffer.from(enText, 'utf8');
      source.wire.bytes = buf.length;
      source.wire.sha256 = `sha256:${createHash('sha256').update(buf).digest('hex')}`;
    }
  }
  const files = sources.map((item) => item.wire);
  const digest = digestFor(sources, outputLanguage);
  // 契约 0.4.0：可选 usage / releases 块；给了就按各自 schema 生成（releases 的
  // checked/changed 必填）。用 FAKE_USAGE_* / FAKE_RELEASES_* 控制。
  const usageSpec = process.env.FAKE_USAGE;
  let usage;
  if (usageSpec === 'unknown') {
    usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, usageKnown: false, calls: 0, retries: 0, batches: 0, cacheHits: 0 };
  } else if (usageSpec !== undefined && usageSpec !== '') {
    const total = Number(usageSpec);
    usage = { promptTokens: Math.floor(total * 0.8), completionTokens: Math.floor(total * 0.2), totalTokens: total, cachedTokens: 0, usageKnown: true, calls: 1, retries: 0, batches: 1, cacheHits: 0 };
  }
  const releasesSpec = process.env.FAKE_RELEASES;
  let releases;
  if (releasesSpec !== undefined && releasesSpec !== '') {
    if (releasesSpec === 'off') {
      releases = { enabled: false, repos: 0, checked: 0, changed: 0, newReleases: 0, durationMs: 0, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, usageKnown: false, calls: 0, retries: 0, batches: 0, cacheHits: 0 } };
    } else {
      // 形如 "repos,newReleases,tokens[,degraded,failed,skipped,checked,changed]"（契约 0.4.0 末尾两个计数）
      const [repos, newReleases, tokens, degraded, failed, skippedCount, checked, changed] = releasesSpec
        .split(',')
        .map((part) => Number(part));
      const rTotal = Number.isFinite(tokens) ? tokens : 0;
      releases = {
        enabled: true,
        repos,
        newReleases,
        ...(Number.isFinite(degraded) ? { degraded } : {}),
        ...(Number.isFinite(failed) ? { failed } : {}),
        ...(Number.isFinite(skippedCount) ? { skipped: skippedCount } : {}),
        // 契约 0.4.0 起 checked / changed 必填（核心 0.7.0 总是序列化）：缺省按「全查、未写」。
        checked: Number.isFinite(checked) ? checked : repos,
        changed: Number.isFinite(changed) ? changed : 0,
        summarized: newReleases,
        durationMs: 1000,
        usage: { promptTokens: Math.floor(rTotal * 0.8), completionTokens: Math.floor(rTotal * 0.2), totalTokens: rTotal, cachedTokens: 0, usageKnown: true, calls: 1, retries: 0, batches: 1, cacheHits: 0 },
      };
    }
  }
  process.stdout.write(
    JSON.stringify({
      ipcSchema: 4,
      ok: true,
      command: 'run',
      startedAt: now,
      finishedAt: now,
      skipped,
      ...(skipped && process.env.FAKE_SKIP_REASON ? { skipReason: process.env.FAKE_SKIP_REASON } : {}),
      files,
      ...(skipped
        ? process.env.FAKE_SKIPPED_WITH_ARTIFACTS === '1'
          ? { contentHash: hasKey ? HASH_WITH_KEY : HASH_NO_KEY }
          : {}
        : {
            branch: 'trending/2026-10-30',
            commit: 'deadbeef',
            prUrl: 'https://example.invalid/pr/1',
            contentHash: hasKey ? HASH_WITH_KEY : HASH_NO_KEY,
          }),
      ...(digest === undefined ? {} : { digest }),
      ...(usage === undefined ? {} : { usage }),
      ...(releases === undefined ? {} : { releases }),
      warnings: [
        ...(process.env.FAKE_ECHO_TRIGGER === '1' ? [`trigger=${process.env.TRENDRADAR_TRIGGER ?? ''}`] : []),
        ...(process.env.FAKE_FORCE_ECHO === '1' ? [`force=${argv.includes('--force') ? '1' : '0'}`] : []),
        ...(process.env.FAKE_ECHO_ARGS === '1' ? argEchoWarnings() : []),
        ...(process.env.FAKE_ECHO_LANGUAGE === '1' ? [`outputLanguage=${outputLanguage || '(empty)'}`] : []),
      ],
    }) + '\n',
  );
  process.exit(0);
}

if (command === 'subscribe') {
  // 读 RunRequest from stdin（`subscribe --json`）。
  let request = {};
  try {
    const raw = readStdinSync(0, 'utf8');
    request = raw.trim() === '' ? {} : JSON.parse(raw);
  } catch (error) {
    process.stderr.write(`error: CONFIG_INVALID: cannot read RunRequest: ${String(error?.message ?? error)}\n`);
    process.exit(1);
  }
  const action = request.action;
  const repoArg = request.repo;
  const configPath = typeof request.configPath === 'string' ? request.configPath : '';
  let config = '';
  try {
    config = readFileSync(configPath, 'utf8');
  } catch {
    config = '';
  }
  // 和真核心一样从配置推导数据仓里的订阅文件；缺省落到 configPath 同级，保证断得住。
  const repoRoot = repoPathFromConfig(config) || path.dirname(configPath || '.');
  const outMatch = /^\s*dir:\s*"((?:[^"\\]|\\.)*)"\s*$/m.exec(config);
  const outputDir = outMatch === null ? 'trending' : JSON.parse(`"${outMatch[1]}"`);
  const subsFile = path.join(repoRoot, outputDir, 'subscriptions.fake.json');
  const readList = () => {
    try {
      const value = JSON.parse(readFileSync(subsFile, 'utf8'));
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  };
  const writeList = (list) => {
    mkdirSync(path.dirname(subsFile), { recursive: true });
    writeFileSync(subsFile, JSON.stringify(list));
  };
  const now = new Date().toISOString();
  // 契约 0.4.0：payload 进信封（subscriptions / subscriptionDoc）。
  const envelope = (ok, errorCode, errorMessage, payload = {}) => {
    const out = { ipcSchema: 4, ok, command: 'subscribe', startedAt: now, finishedAt: now, skipped: false, files: [], ...payload };
    if (!ok) out.error = { code: errorCode, message: errorMessage, retriable: false };
    process.stdout.write(JSON.stringify(out) + '\n');
    process.exit(ok ? 0 : 1);
  };
  // 与真核心 config.Load 一致：subscribe 不调用模型，但仍要求 baseURL 非空。
  // 用来守住「代理模式（baseURL 为空）管理订阅」的回归。
  const baseURLMatch = /^\s*baseURL:\s*"((?:[^"\\]|\\.)*)"\s*$/m.exec(config);
  if (baseURLMatch === null || baseURLMatch[1] === '') {
    process.stderr.write('error: config invalid: baseURL为必填字段\n');
    envelope(false, 'INTERNAL', 'config invalid: baseURL为必填字段');
  }
  if (process.env.FAKE_SUBSCRIBE_FAIL === '1') {
    envelope(false, 'CONFIG_INVALID', 'fake subscribe failure');
  }
  if (action === 'list') {
    const list = readList();
    // 新核心（0.7.0）把列表放进信封；旧核心仍逐行打到信封前，两者都要能读。
    if (process.env.FAKE_SUBSCRIBE_ENVELOPE === '1') {
      envelope(true, undefined, undefined, {
        subscriptions: {
          repos: list,
          items: list.map((fullName) => ({
            fullName,
            status: process.env.FAKE_SUBSCRIBE_ITEM_STATUS ?? 'ok',
            ...(process.env.FAKE_SUBSCRIBE_ITEM_URL === '1' ? { url: `https://github.com/${fullName}` } : {}),
          })),
        },
      });
    }
    for (const repo of list) process.stdout.write(`${repo}\n`);
    envelope(true);
  }
  if (action === 'add') {
    const list = readList();
    if (!repoArg || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoArg)) {
      envelope(false, 'CONFIG_INVALID', `invalid repo ${repoArg ?? ''}`);
    }
    if (!list.includes(repoArg)) {
      list.push(repoArg);
      writeList(list);
    }
    envelope(true);
  }
  if (action === 'remove') {
    const list = readList();
    if (!list.includes(repoArg)) {
      envelope(false, 'CONFIG_INVALID', `repo ${repoArg ?? ''} not subscribed`);
    }
    writeList(list.filter((repo) => repo !== repoArg));
    envelope(true);
  }
  if (action === 'releases') {
    if (!repoArg || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoArg)) {
      envelope(false, 'CONFIG_INVALID', `subscribe releases requires repo`);
    }
    if (process.env.FAKE_SUBSCRIBE_DOC_MISSING === '1') {
      envelope(false, 'CONFIG_INVALID', `repo ${repoArg} has no release document`);
    }
    const volume = Number.isInteger(request.volume) ? request.volume : 1;
    if (process.env.FAKE_SUBSCRIBE_DOC_BAD === '1') {
      // 契约要求的 markdown 缺失：插件必须 IPC_INVALID，而不是把半份文档给界面。
      envelope(true, undefined, undefined, { subscriptionDoc: { fullName: repoArg, volume } });
    }
    const markdown = process.env.FAKE_SUBSCRIBE_DOC_MD ?? `# ${repoArg} 发版记录\n\n## 2026-W44\n\n- v1.2.0\n`;
    envelope(true, undefined, undefined, {
      subscriptionDoc: {
        fullName: repoArg,
        volume,
        volumes: [{ index: 1, file: `${repoArg.replace('/', '_')}.fake.md`, lines: markdown.split('\n').length }],
        updatedAt: now,
        markdown,
      },
    });
  }
  envelope(false, 'CONFIG_INVALID', `unknown subscribe action ${action}`);
}

process.stderr.write(`unknown command ${command}\n`);
process.exit(2);
