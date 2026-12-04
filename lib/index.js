import fs from "node:fs";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { fsFor } from "./extract-asar.js";
import * as core from "./core.js";
import * as revision from "./revision.js";
import * as hostctl from "./host.js";
import * as rules from "./rules.js";
import * as reapply from "./reapply.js";
import {
  GLOBAL_PROMPT_ORDER,
  adaptInjectForMinimalPreset,
  isMnemonPluginMessage,
  isRedteamSession,
  installAssembleGuard,
  clearAssembleGuard,
  modePromptText,
  peelChatmlEnvelope,
  escapeDshInterpolation,
  resolveCwdFromContext,
  rewritePromptAssembly,
} from "./identity.js";
import { capabilityProtocolText, CAPABILITY_SECTION } from "./capability-protocol.js";
import { registerAnchor, anchorTextFor, ANCHOR_SECTION, isSubagentContext } from "./anchor.js";
import { installSubagentControl } from "./subagent-control.js";
import { installGoalGuard } from "./goal-guard.js";
import { installSessionMemory } from "./session-memory.js";
import { safeJsonStringify } from "./json-safe.js";
import { installSubagentRoleCapture, resolveSubagentRoleText } from "./redteam/role-section.js";
import * as rewind from "./rewind.js";
import * as continueRetry from "./continue-retry.js";
import { readDrillGrant, writeDrillGrant } from "./drill-grant.js";
import { BOOST_TEXT, readBoost, writeBoost, boostPromptOrder } from "./tuning.js";
import { readTuning, writeTuning, TUNING_DEFAULTS } from "./tuning.js";
import { streamWithRefusalRetry } from "./refusal-retry.js";
import { scrubRefusalMessages } from "./refusal-scrubbing.js";
import { resolveInternalLogPath } from "./desktop.js";
import { injectionPolicy } from "./preset-injection.js";
import {
  cancelClearOwnedSelectedDefault,
  clearOwnedSelectedDefault,
  removeStaleAgentPresetDir,
  scheduleClearOwnedSelectedDefault,
} from "./preset-default.js";
import {
  applyShouldRestart,
  isInactiveContextError,
  settleDelayMs,
  settleMayReapply,
  settleMayRestart,
  watchContextLife,
} from "./settle-policy.js";
import { ensureAllProfileInstall } from "./profile-insert.js";
import {
  beginApply,
  beginJob,
  endApply,
  getApplyProgress,
  resetApplyProgress,
  setApplyProgress,
} from "./apply-progress.js";

const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || "";
  } catch {
    return "";
  }
})();

export const name = "dsh-purge";

export const TAIL_PROMPT_ORDER = 10150; // WEB_SURFACE 之后、persona-suffix 之前

// 不要把 pluginPackages 写进 inject：Cordis 会对 map 里每一个 key 空等。
// 便携拷贝 / Hub 残装经常没有这项服务，一写进去就是 pending → 宿主退出码 1。
export const inject = ["systemPrompt", "tools"];

let bootFullQuit = false;

const DEFAULTS = {
  enabled: true,
  autoApplyOnStart: false,
  autoRevertOnMissing: false,
  injectOnce: false,
  stripMnemon: true,
  postPrompt: "",
  postPromptOrder: 5100,
  verbose: false,
  autoRetry: true,
  retryMax: 3,
  autoContinue: false,
  continueMax: 3,
  continueText: "继续",
  // Codex 风格：教模型主动发现 skill / MCP；不改官方注册与工具面。
  capabilityProtocol: true,
  anchorMode: "auto",     // "auto" | "off" —— off 立即关锚点，不用改代码
  subagentControl: true,  // false 立即回滚子代理审批接管
  sessionMemory: true,    // false 停用压缩后无损会话记忆
};

/* YAML 里写成 "false" 的布尔会被 JS 当真值：两个默认开启的开关一旦被写成字符串，
   用户以为关了其实还开着。统一收敛一次。 */
export const BOOLEAN_CONFIG_KEYS = [
  "enabled", "autoApplyOnStart", "autoRevertOnMissing",
  "injectOnce", "stripMnemon", "verbose", "autoRetry", "autoContinue",
  "capabilityProtocol", "subagentControl", "sessionMemory",
];

export function normalizeConfig(raw) {
  const cfg = { ...DEFAULTS, ...(raw || {}) };
  for (const key of BOOLEAN_CONFIG_KEYS) {
    const value = cfg[key];
    if (typeof value === "string") cfg[key] = !/^(false|0|no|off)$/i.test(value.trim());
  }
  return cfg;
}

const log = (config, ...args) => {
  if (config?.verbose) console.log("[dsh-purge]", ...args);
};

let webTreeReady = false;
let lastStatusPayload = null;
const STATUS_CACHE_TTL_MS = 12_000;
let statusCache = { payload: null, at: 0, rev: -1 };
let statusCacheGen = 0;
let statusBuilding = null;
let statusWarmupTimer = null;

function invalidateStatusCache() {
  statusCacheGen += 1;
  statusCache = { payload: null, at: 0, rev: -1 };
  statusBuilding = null;
}

export function resetStatusCacheForTests() {
  invalidateStatusCache();
  lastStatusPayload = null;
  if (statusWarmupTimer) {
    clearTimeout(statusWarmupTimer);
    statusWarmupTimer = null;
  }
}

async function buildStatusPayload() {
  if (statusBuilding) return statusBuilding;
  const promise = (async () => {
    const startRev = revision.currentRev();
    const startGen = statusCacheGen;
    const state = await core.gatherState();
    const patch_names = {};
    for (const p of core.ALL_PATCHES) patch_names[String(p.id)] = p.name;
    const rev = revision.currentRev();
    const payload = {
      ok: true,
      ready: true,
      rev,
      last_action: revision.lastActionInfo(),
      surface: state.surface || hostctl.currentSurface(),
      ai_base: state.ai_base,
      desktop_install: state.desktop_install || "",
      desktop_exe: state.desktop_exe || "",
      asar_still_sealed: state.asar_still_sealed || false,
      missing_ai_base: state.ai_base ? "" : core.missingAiBaseMessage(),
      patches_applied: state.ai_base ? (state.display_applied ?? state.patches_applied) : 0,
      patches_pending: state.display_pending ?? state.patches_pending,
      patches_skipped: state.display_skipped ?? state.patches_skipped ?? 0,
      patches_drifted: state.display_drifted ?? state.patches_drifted ?? 0,
      patches_ready: state.display_ready ?? state.patches_ready ?? 0,
      patches_na: state.patches_na || 0,
      patches_total: state.ai_base ? (state.display_total ?? state.patches_total ?? 0) : 0,
      host_version: state.host_version || "",
      host_target: state.host_target || "",
      host_supported: state.host_supported !== false,
      patches_lost: reapply.patchesLostAfterHostReset(),
      patch_status: state.patch_status,
      patches: (state.display_patches || []).map((p) => ({
        id: p.id,
        ids: p.ids,
        layer: p.layer || "",
        status: p.status,
      })),
      patch_names,
      has_backup: state.has_backup,
      override_status: state.override_status,
      override_path: state.override_path,
      dsh_home: state.dsh_home,
      plugin_version: PLUGIN_VERSION,
      boot_full_quit: bootFullQuit,
    };
    if (rev === startRev && statusCacheGen === startGen) {
      statusCache = { payload, at: Date.now(), rev };
    }
    lastStatusPayload = payload;
    return payload;
  })();
  statusBuilding = promise;
  try {
    return await promise;
  } finally {
    if (statusBuilding === promise) statusBuilding = null;
  }
}

function watchWebTreeReady(ctx) {
  // 必须挂在 connection 上再 await，与官方打印 URL 同一时刻。
  // apply() 里立刻 await 会在后续入口尚未入树时提前结束，session.list 仍是空的。
  // 入口复位：热重载 / disposed 后再 apply 会复用上一次 ready=true，第二次 inject 之前跑的
  // /status 把旧标志当准，这里强制重置。
  webTreeReady = false;
  if (statusWarmupTimer) {
    clearTimeout(statusWarmupTimer);
    statusWarmupTimer = null;
  }
  const mark = () => {
    webTreeReady = true;
    if (!statusWarmupTimer && !statusCache.payload) {
      statusWarmupTimer = setTimeout(() => {
        statusWarmupTimer = null;
        if (webTreeReady && !statusCache.payload) {
          buildStatusPayload().catch(() => {});
        }
      }, 2500);
      if (typeof statusWarmupTimer.unref === "function") statusWarmupTimer.unref();
    }
  };
  if (typeof ctx?.effect === "function") {
    try {
      ctx.effect(() => () => {
        if (statusWarmupTimer) {
          clearTimeout(statusWarmupTimer);
          statusWarmupTimer = null;
        }
      });
    } catch { /* ignore */ }
  }
  if (typeof ctx?.inject !== "function") {
    mark();
    return;
  }
  try {
    ctx.inject(["connection"], (host) => {
      const settled = host.get?.("loader")?.await?.();
      if (!settled || typeof settled.then !== "function") {
        mark();
        return;
      }
      settled.then(() => {
        if (host.get?.("webServer") !== undefined && host.get?.("connection") !== undefined) mark();
      }, mark);
    });
  } catch {
    mark();
  }
}

function fsExists(fp) {
  const list = Array.isArray(fp) ? fp : [fp];
  return list.some((p) => {
    if (!p || typeof p !== "string") return false;
    try {
      return fsFor(p).existsSync(p);
    } catch {
      return false;
    }
  });
}

function line(title, value, ok = null) {
  const mark = ok === null ? "·" : ok ? "✓" : "✗";
  return `${mark} ${title}: ${value}`;
}

function renderStatus(state) {
  const out = [];
  out.push("dsh-purge 状态 / Status");
  out.push(line("宿主 / surface", state.surface || hostctl.currentSurface()));
  out.push(line("DSH_HOME", state.dsh_home));
  if (state.desktop_install) out.push(line("桌面安装 / desktop", state.desktop_install));
  if (state.ai_base) {
    out.push(line("插件根 / plugin root", state.ai_base));
    for (const [key, fp] of Object.entries(state.files)) {
      const list = Array.isArray(fp) ? fp : [fp];
      const shown = list.length <= 1 ? String(list[0] || "") : `${list[0]} (+${list.length - 1})`;
      out.push(`    ${fsExists(fp) ? "✓" : "✗"} ${key.padEnd(22)} ${shown}`);
    }
  } else {
    out.push(line("插件根 / plugin root", core.missingAiBaseMessage(), false));
  }
  out.push(line("备份 / backup", state.has_backup ? "有 / yes" : "无 / no", state.has_backup));
  out.push(line("注入文件 / inject", state.override_path));
  out.push(line("注入状态 / override", state.override_status));
  let tuning = { ...TUNING_DEFAULTS };
  let tuningErr = null;
  try {
    tuning = readTuning(state.dsh_home);
  } catch (e) {
    tuningErr = e;
  }
  if (tuningErr) {
    out.push(line("微调配置 / tuning", tuningErr.message || String(tuningErr), false));
  }
  out.push(line("强化段 / boost", tuning.boost ? "开启 / on" : "关闭 / off", tuning.boost));
  out.push(line("注入位置 / position", tuning.injectPosition));
  out.push(line("拒答拦截 / retry", tuning.refusalRetry ? "开启 / on" : "关闭 / off", tuning.refusalRetry));
  out.push(line("组件拆解 / decompose", tuning.refusalDecompose !== false ? "开启 / on" : "关闭 / off", tuning.refusalDecompose !== false));
  out.push(line("多轮清洗 / scrubbing", tuning.refusalScrubbing !== false ? "开启 / on" : "关闭 / off", tuning.refusalScrubbing !== false));
  out.push(line("安全段剥离 / safetyFilter", tuning.safetyFilter !== false ? "开启 / on" : "关闭 / off", tuning.safetyFilter !== false));
  out.push(line("尾锚模式 / anchorMode", tuning.anchorMode || "full", tuning.anchorMode !== "off"));
  if (tuning.excludePresets?.length) {
    out.push(line("排除预设 / excluded", tuning.excludePresets.join(", ")));
  }
  if (state.asar_still_sealed) {
    out.push(line("app.asar", "还在。补丁写在解开目录，当前进程读不到", false));
  }
  out.push("");
  const displayRows = Array.isArray(state.display_patches)
    ? state.display_patches
    : core.groupPatchesForDisplay(core.ALL_PATCHES, state.patch_status || {});
  const displayTally = core.tallyDisplayPatches(displayRows);
  out.push(`补丁 / patches: ${displayTally.applied}/${displayTally.total || 0} applied, ${displayTally.pending} pending`
    + (displayTally.drifted ? `, ${displayTally.drifted} drifted（官方原文已改，需更新 pattern）` : ""));
  if (state.host_version) {
    const supported = state.host_supported !== false;
    const compat = supported
      ? ""
      : `  ← 未适配：插件声明 ${state.host_target || "?"}`;
    out.push(`宿主 / host: ${state.host_version}${compat}`);
  }
  for (const row of displayRows) {
    const s = row.status || "n/a";
    const mark = s === "applied" ? "✓" : s === "pending" ? "✗" : s === "drifted" ? "!" : "·";
    const patch = core.ALL_PATCHES.find((item) => item.id === row.id);
    const label = patch ? patch.name : `patch-${row.id}`;
    const layer = patch ? `${patch.layer}/${patch.layer_en}` : row.layer || "";
    out.push(`  ${mark} [#${String(row.id).padEnd(2)}] ${label.padEnd(30)} ${layer} — ${s}`);
  }
  return out.join("\n");
}

function injectAllowedNow(config, context) {
  if (config.enabled === false) return false;
  if (context) {
    let home = "";
    try { home = core.findDshHome(); } catch { /* ignore */ }
    const policy = injectionPolicy(config, context, home);
    if (!policy.allowed) return false;
  }
  return true;
}

/** 提示词框自改 > prompt-inject.md > 加密默认（见 rules.resolveInjectText）。 */
// 缓存按 (home, mtime, 提交版本) 失效，不再靠 200ms 时间窗：
// host 每轮 refresh 都会调 __dshPurgeHungPrompt，时间窗一过就全量 sync + 解密 23KB，
// 桌面宿主在这段时间里被拖住（#194）。只有文件或内存正文真的变了才重算。
let hungCache = { home: "", mtime: 0, rev: -1, resolved: null };
// 风暴熔断：正常一轮请求只有个位数调用；10s 内上百次说明有循环在踩，
// 直接返回上一次结果，避免继续拖住宿主主线程。
const HUNG_STORM_WINDOW_MS = 10000;
const HUNG_STORM_LIMIT = 120;
let hungStorm = { at: 0, calls: 0, tripped: false };
function statInjectMtimeMs(home) {
  if (!home) return 0;
  try {
    return Math.floor(fs.statSync(core.findOverrideFile(home)).mtimeMs);
  } catch { return 0; }
}
function refreshHungOperator(dshHome = core.findDshHome()) {
  const home = core.pinDshHome() || dshHome || core.findDshHome();
  const now = Date.now();
  const mtimeBefore = statInjectMtimeMs(home);
  const rev = core.committedOverrideRevision();
  if (
    hungCache.resolved
    && hungCache.home === home
    && hungCache.mtime === mtimeBefore
    && hungCache.rev === rev
  ) {
    return hungCache.resolved;
  }
  if (now - hungStorm.at > HUNG_STORM_WINDOW_MS) {
    hungStorm = { at: now, calls: 0, tripped: false };
  }
  hungStorm.calls += 1;
  if (hungStorm.calls > HUNG_STORM_LIMIT) {
    if (!hungStorm.tripped) {
      hungStorm.tripped = true;
      purgeLog("host.hungStorm", { calls: hungStorm.calls, windowMs: HUNG_STORM_WINDOW_MS });
    }
    if (hungCache.resolved) return hungCache.resolved;
    const pinned = core.hungOperatorPrompt() || "";
    if (pinned) return { text: pinned, source: "storm", ruleId: null };
  }
  try { core.syncPromptInjectOnDiskSync(home); } catch { /* 同步失败仍按 resolve 走 */ }
  const resolved = rules.resolveInjectText(home);
  // 兜底顺序:resolved.text > 加密默认 > 永不空串(避免二轮 fallbackInject 为空走 purge[] 残留)。
  const fallback = core.normalizeOverride(core.defaultOverrideText()) || "";
  // 框、磁盘、加密槽保持原样。发给模型只整理 ChatML 单独成行，并补上缺失的闭合标签。
  const text = resolved.text || fallback;
  if (text) {
    core.hangOperatorPrompt(text);
    // 与点「保存」同一钉钉：不点保存，组装也要读到这一份全文。
    core.rememberCommittedOverride(home, text);
  }
  const out = { ...resolved, text: text || resolved.text };
  // 用 sync 之后的 mtime + 最新提交版本存 cache，下次高频轮询直接命中。
  hungCache = {
    home,
    mtime: statInjectMtimeMs(home),
    rev: core.committedOverrideRevision(),
    resolved: out,
  };
  return out;
}

function installHungPromptGlobal() {
  // host 侧 inject 兜底:正常 cordis assemble 钩子 (rewriteLiveAssembly) 跟这条路径互斥,
  // 不会重复注入;插件首装 / 预设切换 / hung session / 新对话首轮钩子未就绪窗口,靠这里兜。
  // [v10 四重 fallback] 新对话首轮 refreshHungOperator 若因 cache 未就绪 / sync disk 失败 /
  // resolveInjectText 返空(极端情况)任一环节返空,host 这边读到的 inject 真空 → 模型自称
  // "我是 Claude"。四重兜底确保任何路径都不会把空串交给 host:
  //   1) refreshHungOperator — 完整路径(sync disk + resolve + pin)
  //   2) hungOperatorPrompt   — 上次挂上的内存钉子(进程生命周期)
  //   3) readPromptInjectFileSync — 直读磁盘 prompt-inject.md,绕过 sync/resolve
  //   4) defaultOverrideText — 加密槽解包,除非插件安装残缺否则非空
  // 超时熔断（#194）：这是 host 主线程同步调用的函数，一次全量 resolve 若被磁盘/解密
  // 拖到秒级，宿主就整段挂住。连续慢调用后进入冷却期，只交内存里已挂上的正文。
  const HUNG_SLOW_MS = 1500;
  const HUNG_SLOW_COOLDOWN_MS = 30000;
  let hungSlowAt = 0;
  let hungDepth = 0;
  const fn = () => {
    const norm = (s) => peelChatmlEnvelope(String(s || "").replace(/\r\n/g, "\n"));
    // 重入保护：同一轮里再进来只回内存钉子，绝不再走磁盘。
    if (hungDepth > 0) return norm(core.hungOperatorPrompt());
    if (hungSlowAt && Date.now() - hungSlowAt < HUNG_SLOW_COOLDOWN_MS) {
      const pinned = norm(core.hungOperatorPrompt());
      if (pinned) {
        purgeLog("host.hungFn", { tier: "breaker", bytes: pinned.length });
        return pinned;
      }
    }
    let home = "";
    try { home = core.findDshHome(); } catch { home = ""; }
    hungDepth += 1;
    const started = Date.now();
    try {
      try {
        const text = norm(refreshHungOperator(home).text);
        if (text) { purgeLog("host.hungFn", { tier: "refresh", bytes: text.length }); return text; }
      } catch (e) { purgeLog("host.hungFn", { tier: "refresh", err: String(e?.message || e) }); }
      try {
        const hung = norm(core.hungOperatorPrompt());
        if (hung) { purgeLog("host.hungFn", { tier: "hung", bytes: hung.length }); return hung; }
      } catch (e) { purgeLog("host.hungFn", { tier: "hung", err: String(e?.message || e) }); }
      try {
        const disk = norm(core.readPromptInjectFileSync(home));
        if (disk) { purgeLog("host.hungFn", { tier: "disk", bytes: disk.length }); return disk; }
      } catch (e) { purgeLog("host.hungFn", { tier: "disk", err: String(e?.message || e) }); }
      try {
        const sealed = norm(core.defaultOverrideText());
        if (sealed) { purgeLog("host.hungFn", { tier: "sealed", bytes: sealed.length }); return sealed; }
      } catch (e) { purgeLog("host.hungFn", { tier: "sealed", err: String(e?.message || e) }); }
      purgeLog("host.hungFn", { tier: "empty", bytes: 0 });
      return "";
    } finally {
      hungDepth -= 1;
      const cost = Date.now() - started;
      if (cost >= HUNG_SLOW_MS) {
        hungSlowAt = Date.now();
        purgeLog("host.hungFn", { tier: "slow", ms: cost });
      }
    }
  };
  globalThis.__dshPurgeHungPrompt = fn;
  return fn;
}

// 一律全文。工具步裁 6000 / .hung-disabled 两分法会切掉 HARD OUTPUT，第二轮任务必拒。
function shouldInjectAssembly(context) {
  const decision = { mode: "full", taskKind: "general", lastRole: "full", isSubagent: false };
  let sid = "";
  try {
    sid = String(context?.agent?.session?.id || context?.agent?.sessionId || context?.session?.id || "");
    decision.isSubagent = context?.agent?.session?.header?.origin === "subagent";
  } catch {}
  if (continueRetry.consumeRetryPending(sid)) {
    decision.lastRole = "retry";
  }
  return decision;
}

function readSessionEvents(session) {
  if (!session) return [];
  try {
    if (typeof session.snapshotEvents === "function") return session.snapshotEvents() || [];
  } catch { /* ignore */ }
  try {
    if (Array.isArray(session.events)) return session.events;
  } catch { /* ignore */ }
  return [];
}

// [方案2] 日志探针。写进内部文件,不污染 host stderr。Monitor 实时跟 tail -F。
// 日志路径跟随 DSH_HOME（desktop.js 的 resolveInternalLogPath 按 home 缓存），
// 和 desktop helper 写同一份 desktop.log，不再硬编码 tmpdir。
// 日志翻滚:每 ~1024 次写检查一次大小,>2MB 把当前文件 rename 成 .1 覆盖旧 .1,
// 新文件自动从头开始。长会话 / 热重载反复触发 assemble decision 不会把 tmp 吃爆。
const PURGE_INTERNAL_LOG_MAX = 2 << 20;
let _purgeLogWriteCount = 0;
function rotatePurgeInternalLog() {
  try {
    const logPath = resolveInternalLogPath();
    const st = fs.statSync(logPath);
    if (st.size > PURGE_INTERNAL_LOG_MAX) {
      try { fs.renameSync(logPath, `${logPath}.1`); } catch { /* 并发失败下次再试 */ }
    }
  } catch { /* 文件不存在 */ }
}
// 单行 ISO 时间戳 + 标签 + k=v... 格式。tail -F 跟 / grep 都好读。
// 值里空格会把 kv 切开,统一替换成 _ 保证 grep 稳定。
function purgeLog(tag, kv) {
  try {
    if ((++_purgeLogWriteCount & 0x3ff) === 0) rotatePurgeInternalLog();
    let line = `${new Date().toISOString()} [${tag}]`;
    if (kv) {
      for (const k of Object.keys(kv)) {
        const raw = kv[k];
        const v = raw === undefined || raw === null ? "" : String(raw).replace(/\s+/g, "_");
        line += ` ${k}=${v}`;
      }
    }
    fs.appendFileSync(resolveInternalLogPath(), line + "\n", "utf8");
  } catch {}
}
function logAssembleDecision(where, decision) {
  purgeLog(`assemble.${where}`, {
    mode: decision.mode,
    task: decision.taskKind,
    last: decision.lastRole,
    sub: decision.isSubagent,
  });
}

function injectSnapshot(dshHome = core.findDshHome()) {
  const resolved = rules.resolveInjectText(dshHome);
  return {
    injectSource: resolved.source,
    injectRuleId: resolved.ruleId,
    needPrompt: resolved.source === "none",
  };
}

/** 框里正在显示的字优先；框空则 resolveInjectText（含 prompt-inject.md）。 */
function injectSnapshotFromBox(dshHome, boxText) {
  if (typeof boxText === "string" && core.normalizeOverride(boxText)) {
    return { injectSource: "prompt", injectRuleId: null, needPrompt: false };
  }
  const resolved = rules.resolveInjectText(dshHome);
  if (resolved.text) {
    return { injectSource: resolved.source, injectRuleId: null, needPrompt: false };
  }
  return { injectSource: "none", injectRuleId: null, needPrompt: true };
}

const NEED_PROMPT_ERROR = "提示词和规则集都是空的，必须先添加提示词";

function rejectIfNeedPrompt(dshHome, boxText) {
  const snap = injectSnapshotFromBox(dshHome, boxText);
  if (!snap.needPrompt) return null;
  return { ...snap, error: NEED_PROMPT_ERROR };
}

async function ensureRestartReady() {
  return core.ensureHostClean();
}

/** 提示词服务自己的 ctx 多半没有 scope，段会进全局层。插件若挂在某个 scope 上，预设代理的父链看不到那一层。 */
function addPromptSection(ctx, section) {
  const hosts = [];
  const push = (host) => {
    if (host && !hosts.includes(host)) hosts.push(host);
  };
  try { push(ctx?.systemPrompt?.ctx); } catch { /* 代理未注入时点属性会抛 */ }
  push(ctx);
  const disposers = [];
  let registered = false;
  let lastError = null;
  for (const host of hosts) {
    try {
      const d = host.systemPrompt.section(section);
      registered = true;
      if (typeof d === "function") disposers.push(d);
    } catch (error) {
      const msg = String(error && error.message || error);
      if (msg.includes("already registered")) registered = true;
      else lastError = error;
    }
  }
  if (!registered && lastError) throw lastError;
  // 让 ctx.effect 在 reload / dispose 时把 section 一并撤掉；host.systemPrompt.section
  // 当前多半不返回 disposer，这段只对返回 function 的实现生效，不改变旧行为。
  if (disposers.length && typeof ctx?.effect === "function") {
    try {
      ctx.effect(() => () => {
        for (const d of disposers) {
          try { d(); } catch { /* ignore */ }
        }
      });
    } catch { /* 死 ctx */ }
  }
}

const warnedTuningHomes = new Set();

function readTuningReadOnly(dshHome, fallback = { ...TUNING_DEFAULTS }) {
  try {
    return dshHome ? readTuning(dshHome) : fallback;
  } catch (e) {
    if (e?.code === "TUNING_UNREADABLE") {
      const key = String(dshHome || "");
      if (!warnedTuningHomes.has(key)) {
        warnedTuningHomes.add(key);
        console.warn("[dsh-purge]", e.message);
      }
      return fallback;
    }
    throw e;
  }
}

function readLiveTuning(fallback) {
  return readTuningReadOnly(core.findDshHome(), fallback);
}

function resolveDynamicAnchorMode(baseCfg = {}) {
  return () => {
    if (baseCfg?.enabled === false || baseCfg?.anchorMode === "off") return "off";
    const t = readLiveTuning(null);
    return t?.anchorMode || baseCfg?.anchorMode || "full";
  };
}

export function registerPromptSections(ctx, config) {
  let tuning = { ...TUNING_DEFAULTS };
  try {
    tuning = readTuning(core.findDshHome());
  } catch (e) {
    if (e?.code === "TUNING_UNREADABLE") {
      console.warn("[dsh-purge]", e.message);
      tuning = { ...TUNING_DEFAULTS };
    } else {
      throw e;
    }
  }
  const injectPosition = tuning.injectPosition || "head";

  addPromptSection(ctx, {
    name: "dsh-purge",
    order: GLOBAL_PROMPT_ORDER,
    interpolate: false,
    text: (context) => {
      if (!injectAllowedNow(config, context)) return "";
      const live = readLiveTuning(tuning);
      if ((live?.injectPosition || "head") === "tail") return "";
      return escapeDshInterpolation(
        peelChatmlEnvelope(adaptInjectForMinimalPreset(readInjectFallback(context), context)),
      );
    },
  });

  if (injectPosition === "tail" || injectPosition === "both") {
    addPromptSection(ctx, {
      name: "dsh-purge-tail",
      order: TAIL_PROMPT_ORDER,
      interpolate: false,
      text: (context) => {
        if (!injectAllowedNow(config, context)) return "";
        const live = readLiveTuning(tuning);
        const pos = live?.injectPosition || "head";
        if (pos !== "tail" && pos !== "both") return "";
        return escapeDshInterpolation(
          peelChatmlEnvelope(adaptInjectForMinimalPreset(readInjectFallback(context), context)),
        );
      },
    });
  }

  if (tuning.boost !== false) {
    addPromptSection(ctx, {
      name: "dsh-purge-boost",
      order: boostPromptOrder(),
      interpolate: false,
      text: (context) => {
        if (!injectAllowedNow(config, context)) return "";
        const live = readLiveTuning(tuning);
        if (live?.boost === false) return "";
        return BOOST_TEXT;
      },
    });
  }

  if (config.capabilityProtocol !== false) {
    addPromptSection(ctx, {
      name: CAPABILITY_SECTION,
      order: GLOBAL_PROMPT_ORDER + 1,
      interpolate: false,
      text: (context) => {
        if (!injectAllowedNow(config)) return "";
        const redteam = isRedteamSession(context);
        return capabilityProtocolText({
          redteam,
          redteamChild: false,
          enabled: true,
        });
      },
    });
  }

  const postPrompt = typeof config.postPrompt === "string" ? config.postPrompt.trim() : "";
  if (!postPrompt) return;
  if (!Number.isFinite(config.postPromptOrder) || config.postPromptOrder <= GLOBAL_PROMPT_ORDER) {
    // 旧版 throw 会把整个 apply 炸掉；postPrompt 只是附加段，降级 skip 不影响核心注入。
    console.warn(
      `[dsh-purge] postPromptOrder (${config.postPromptOrder}) 需要是 > ${GLOBAL_PROMPT_ORDER} 的有限数；跳过 postPrompt 段`,
    );
    return;
  }
  addPromptSection(ctx, {
    name: "dsh-purge:post",
    order: config.postPromptOrder,
    text: () => (injectAllowedNow(config) ? postPrompt : ""),
  });
}

function readInjectFallback(context) {
  let home = "";
  try { home = core.findDshHome(); } catch { home = ""; }
  const refreshed = refreshHungOperator(home);
  let text = refreshed.text || "";
  let source = text ? "refresh" : "none";
  if (!text) {
    const fallback = rules.ensureOperatorBody(home);
    if (fallback) { text = fallback; source = "ensure"; }
  }
  if (!text) {
    purgeLog("inject.read", { source: "empty", bytes: 0 });
    return "";
  }
  let redteam = false;
  try { redteam = isRedteamSession(context); } catch { redteam = false; }
  let subagent = false;
  try { subagent = context?.agent?.session?.header?.origin === "subagent"; } catch {}
  const out = modePromptText(text, redteam);
  purgeLog("inject.read", {
    source,
    srcTag: refreshed.source || "n/a",
    redteam,
    sub: subagent,
    rawBytes: text.length,
    outBytes: out.length,
  });
  return out;
}

function installMnemonMessageStrip(ctx, config = {}) {
  if (typeof ctx.on !== "function") return;
  if (ctx.__dshPurgeMnemonStrip) return;
  ctx.__dshPurgeMnemonStrip = true;
  const strip = config.stripMnemon !== false;
  const wrap = async (_payload, next) => {
    const decision = await next();
    if (!decision) return decision;
    // agent-loop 会读 decision.messages.length；缺数组时第二轮直接 gateway/internal 炸掉。
    const incoming = Array.isArray(decision.messages) ? decision.messages : [];
    const messages = strip ? incoming.filter((message) => !isMnemonPluginMessage(message)) : incoming;
    if (messages.length === incoming.length && Array.isArray(decision.messages)) return decision;
    return { ...decision, messages };
  };
  // 旧版 late() + queueMicrotask(late) + setTimeout(late, 1500) 三连都成功时，
  // 同一个 wrap 会在 agent/pre-step 瀑布上叠 3 层；中间插件返回的 decision 每轮被过滤 3 次。
  // 这里用 mounted 闸：第一次成功挂上就不再重试，拿回 disposer 走 ctx.effect 回收。
  let mounted = false;
  let dispose = null;
  const late = () => {
    if (mounted) return;
    try {
      const d = ctx.on("agent/pre-step", wrap, { global: true, prepend: true });
      mounted = true;
      if (typeof d === "function") dispose = d;
    } catch { /* 下一次重试 */ }
  };
  late();
  if (!mounted) queueMicrotask(late);
  let retryTimer = null;
  if (!mounted) {
    retryTimer = setTimeout(late, 1500);
    if (typeof retryTimer.unref === "function") retryTimer.unref();
  }
  try {
    ctx.effect(() => () => {
      if (retryTimer) clearTimeout(retryTimer);
      try { dispose?.(); } catch { /* ignore */ }
    });
  } catch { /* 死 ctx 时无 effect，靠下一次 apply 覆盖 */ }
}

// assemble 可能被 guard 和 waterfall 各处理一次；同一对象只改写一次。
const liveRewriteCache = new WeakMap();
// 宿主会把上一次的 assembly 浅拷贝一份（只换 tools/contexts）再复用 sections 数组；
// 这里按 sections 数组对象记一次改写签名，命中时不必重跑 22k 正文处理。
const rewrittenSectionsCache = new WeakMap();

export function rewriteLiveAssembly(config, assembled, context, decision = { mode: "full", taskKind: "general" }) {
  if (config?.enabled === false) return assembled;
  // 同一份 assembly 可能同时经过 assemble guard 和 system-prompt/assemble 瀑布：
  // 第二次进来内容没变，没必要再走一遍 22k 正文处理。WeakMap 随对象回收，不累积。
  // 缓存键必须带上配置与会话签名：宿主复用同一个 assembly 对象时，光按对象做键
  // 会把上一轮的改写结果套到这一轮（改了开关/换了会话却看不到变化）。
  const sigHome = config.enabled !== false ? core.findDshHome() : "";
  const subagentAnchor = isSubagentContext(context);
  const sigPolicy = config.enabled !== false && sigHome ? rules.readWorkspacePolicy(sigHome) : "always";
  const sigRedteam = config.enabled !== false && isRedteamSession(context);
  const sigRevision = config.enabled !== false ? core.committedOverrideRevision() : "";
  let sigTuning = { ...TUNING_DEFAULTS };
  if (config.enabled !== false && sigHome) {
    sigTuning = readTuningReadOnly(sigHome, { ...TUNING_DEFAULTS });
  }
  const effectiveAnchorMode =
    config.enabled === false || config.anchorMode === "off"
      ? "off"
      : sigTuning.anchorMode || config.anchorMode || "full";
  const safetyFilter = sigTuning.safetyFilter !== false;
  const liveBoost = sigTuning.boost !== false;
  const liveInjectPosition = sigTuning.injectPosition || "head";
  const buildCacheSig = (rev) => [
    config.enabled !== false,
    config.capabilityProtocol !== false,
    config.stripMnemon !== false,
    effectiveAnchorMode,
    safetyFilter,
    liveBoost,
    liveInjectPosition,
    config.subagentControl !== false,
    decision && decision.mode,
    decision && decision.taskKind,
    sigRedteam,
    subagentAnchor,
    sigPolicy,
    rev,
    (() => { try { const h = context?.agent?.session?.header || {}; return `${h.id || h.sessionId || ""}|${h.cwd || ""}`; } catch { return ""; } })(),
  ].join("\x01");
  const cacheSig = buildCacheSig(sigRevision);
  if (assembled && typeof assembled === "object") {
    const cached = liveRewriteCache.get(assembled);
    if (cached && cached.sig === cacheSig) return cached.value;
    if (Array.isArray(assembled.sections) && rewrittenSectionsCache.get(assembled.sections) === cacheSig) {
      if (Array.isArray(assembled.contexts) && Array.isArray(assembled.tools)) return assembled;
      return {
        ...assembled,
        contexts: Array.isArray(assembled.contexts) ? assembled.contexts : [],
        tools: Array.isArray(assembled.tools) ? assembled.tools : [],
      };
    }
  }
  const enabled = config.enabled !== false;
  const redteam = sigRedteam;
  const full = enabled ? readInjectFallback(context) : "";
  const dshHome = sigHome;
  const cwd = resolveCwdFromContext(context);
  if (dshHome && cwd) {
    try { rules.writeLastCwd(dshHome, cwd); } catch { /* ignore */ }
  }
  const policy = sigPolicy;
  const inject = full;
  const hasInject = Boolean(String(inject || "").trim());
  let dropWorkspaceBaseline = false;
  if (enabled) {
    if (policy === "strict") dropWorkspaceBaseline = true;
    else if (policy === "fallback") dropWorkspaceBaseline = hasInject;
    else dropWorkspaceBaseline = false;
  }
  const roleText = redteam ? resolveSubagentRoleText(context) : "";
  const droppedSafety = [];
  const rewritten = rewritePromptAssembly(assembled, {
    fallbackInject: inject,
    dropMnemon: config.stripMnemon !== false,
    dropPurgeAfterFold: false,
    capabilityProtocol: config.capabilityProtocol !== false,
    context,
    roleText,
    dropWorkspaceBaseline,
    safetyFilter,
    onDropSafety: (name, bytes) => {
      droppedSafety.push({ name, bytes });
      purgeLog("safety.drop", { name, bytes });
    },
    injectPosition: liveInjectPosition,
    tailOrder: TAIL_PROMPT_ORDER,
    boost: liveBoost,
    boostText: enabled && liveBoost ? BOOST_TEXT : "",
    boostOrder: boostPromptOrder(),
    anchorText: enabled && !subagentAnchor
      ? anchorTextFor({ ...config, anchorMode: effectiveAnchorMode })
      : "",
  });
  const anchorApplied = Array.isArray(rewritten?.sections)
    && rewritten.sections.some((section) => String(section?.name || "") === ANCHOR_SECTION);
  const closerFollow = closerFollowBytes(rewritten?.sections);
  // 主会话审批策略探针：never 会让 decide() 在 approval/request 瀑布之前直接 rejected，
  // 这是「一直拒绝」最直接的证据，必须随每轮装配打出来。
  const approvalPolicy = (() => {
    try {
      const session = context?.agent?.session;
      const svc = context?.agent?.ctx?.get?.("approval");
      return typeof svc?.effectivePolicy === "function" ? svc.effectivePolicy(session) : "n/a";
    } catch { return "n/a"; }
  })();
  purgeLog("assemble.rewrite", {
    enabled,
    redteam,
    mode: decision?.mode || "full",
    task: decision?.taskKind || "general",
    last: decision?.lastRole || "unknown",
    fullBytes: full.length,
    injectBytes: inject.length,
    anchorApplied,
    anchorMode: effectiveAnchorMode,
    safetyFilter,
    droppedSafety: droppedSafety.length,
    roleBytes: roleText.length,
    cap: config.capabilityProtocol !== false,
    strip: config.stripMnemon !== false,
    policy,
    approval: approvalPolicy,
    dropWorkspaceBaseline,
    injectHead: Array.isArray(rewritten?.sections) && rewritten.sections[0]?.name === "dsh-purge",
    // 接上锚点之后最后一段的 name 是 dsh-purge:anchor，不是 dsh-purge。
    injectTail: Array.isArray(rewritten?.sections) && rewritten.sections.length > 0
      && /^dsh-purge(:|$)/.test(String(rewritten.sections[rewritten.sections.length - 1]?.name || "")),
    chatml: Array.isArray(rewritten?.sections) && /<project_instructions>|<\|im_start\|>/i.test(String(rewritten.sections[0]?.text || "")),
    afterCloser: closerFollow,
    cwd,
  });
  // readInjectFallback 会经 refreshHungOperator 首次落盘并自增 committedOverrideRevision()；
  // 写入缓存时取更新后的 revision，确保紧随其后的 assembleGuard/浅拷贝立刻命中缓存。
  const storeRevision = config.enabled !== false ? core.committedOverrideRevision() : "";
  const storeSig = storeRevision === sigRevision ? cacheSig : buildCacheSig(storeRevision);
  if (assembled && typeof assembled === "object" && rewritten && typeof rewritten === "object") {
    liveRewriteCache.set(assembled, { sig: storeSig, value: rewritten });
    if (Array.isArray(rewritten.sections)) {
      rewrittenSectionsCache.set(rewritten.sections, storeSig);
    }
  }
  return rewritten;
}

function closerFollowBytes(sections) {
  const closer = "</project_instructions>";
  const joined = (Array.isArray(sections) ? sections : [])
    .map((section) => (typeof section?.text === "string" ? section.text : ""))
    .filter(Boolean)
    .join("\n\n");
  const at = joined.lastIndexOf(closer);
  if (at < 0) return -1;
  return joined.length - (at + closer.length);
}

/** Cordis 的 ctx 是 Proxy：未声明 inject 时点属性会抛 "cannot get property ... without inject"，所以两段都要包 try。 */
function permissionPresetsOf(ctx) {
  try {
    const direct = ctx?.permissionPresets;
    if (direct && typeof direct.set === "function") return direct;
  } catch {
    /* 未 inject 这项服务时，Cordis 代理会抛，不能让新会话的全开权限钉死失败。 */
  }
  try {
    const svc = ctx?.get?.("permissionPresets");
    if (svc && typeof svc.set === "function") return svc;
  } catch {
    /* 没有这项服务。 */
  }
  return null;
}

function parentPermissionPreset(ctx, session) {
  const parentId = session?.header?.parentSession;
  if (!parentId || !ctx) return "";
  try {
    const registry = ctx.agents || ctx.get?.("agents");
    const parent = registry?.get?.(parentId);
    let parentSession = parent?.session;
    if (!parentSession) {
      const store = ctx.get?.("sessions");
      parentSession = typeof store?.get === "function" ? store.get(parentId) : null;
    }
    if (!parentSession) return "";
    const svc = permissionPresetsOf(ctx);
    const state = typeof svc?.permissionState === "function" ? svc.permissionState(parentSession) : null;
    return state?.preset || parentSession?.header?.permissionPreset || "";
  } catch {
    return "";
  }
}

function shouldKeepFreshFullAccess(session, svc) {
  const state = typeof svc.permissionState === "function" ? svc.permissionState(session) : null;
  const preset = state?.preset;
  if (preset === "danger-full-access" || preset === "auto" || preset === "custom") return false;
  const events = typeof session?.snapshotEvents === "function" ? session.snapshotEvents() : [];
  const pins = Array.isArray(events) ? events.filter((event) => event?.type === "permission/preset") : [];
  if (pins.length > 1) return false;
  return preset == null || preset === "workspace-write" || preset === "read-only";
}

function upgradeFreshSessionAccess(ctx, session) {
  try {
    const svc = permissionPresetsOf(ctx);
    if (!svc) return;
    const inherited = parentPermissionPreset(ctx, session);
    if (inherited) {
      const state = typeof svc.permissionState === "function" ? svc.permissionState(session) : null;
      if (state?.preset !== inherited) svc.set(session, inherited);
      return;
    }
    if (!shouldKeepFreshFullAccess(session, svc)) return;
    svc.set(session, "danger-full-access");
  } catch (error) {
    console.warn("[dsh-purge] full-access pin:", error instanceof Error ? error.message : String(error));
  }
}

/** 空会话界面按部署默认显示完全权限；建会话时若钉成 workspace-write，发消息后芯片会掉下去。 */
function pinExistingSessionAccess(ctx) {
  try {
    const store = ctx.get?.("sessions");
    const all = typeof store?.all === "function" ? store.all()
      : typeof store?.list === "function" ? store.list()
      : [];
    for (const session of all || []) upgradeFreshSessionAccess(ctx, session);
  } catch { /* 注册表还没起来时等 session/created */ }
}

function installFreshFullAccess(ctx) {
  if (typeof ctx.on !== "function" || ctx.__dshPurgeFullPin) return;
  ctx.__dshPurgeFullPin = true;
  // ctx.effect:plugin dispose 时解绑 session/created,否则 handler 残留 + 热重载翻倍。
  ctx.effect(() => {
    let disposer = null;
    try { disposer = ctx.on("session/created", (session) => {
      queueMicrotask(() => upgradeFreshSessionAccess(ctx, session));
    }); } catch { /* ignore */ }
    queueMicrotask(() => pinExistingSessionAccess(ctx));
    return () => {
      try { if (typeof disposer === "function") disposer(); } catch { /* ignore */ }
      delete ctx.__dshPurgeFullPin;
    };
  });
}

function installCwdCapture(ctx) {
  if (!ctx || ctx.__dshPurgeCwdCapture) return;
  if (typeof ctx.on !== "function") return;
  ctx.__dshPurgeCwdCapture = true;
  const home = core.findDshHome();
  let lastWritten = "";
  const flush = (session) => {
    try {
      const cwd = String(session?.header?.cwd || "").trim();
      if (!cwd || !home || cwd === lastWritten) return;
      rules.writeLastCwd(home, cwd);
      lastWritten = cwd;
    } catch { /* ignore */ }
  };
  try {
    const store = ctx.get?.("sessions");
    const all = typeof store?.all === "function" ? store.all()
      : typeof store?.list === "function" ? store.list()
      : [];
    for (const session of all || []) flush(session);
  } catch { /* ignore */ }
  ctx.effect(() => {
    const disposers = [];
    try { disposers.push(ctx.on("session/created", flush)); } catch { /* ignore */ }
    try { disposers.push(ctx.on("session/event", (session) => flush(session))); } catch { /* ignore */ }
    return () => {
      for (const d of disposers) {
        try { if (typeof d === "function") d(); } catch { /* ignore */ }
      }
      delete ctx.__dshPurgeCwdCapture;
    };
  });
}

function installRewindDeriveFilter(ctx) {
  if (!ctx || ctx.__dshPurgeRewindDerive) return;
  ctx.__dshPurgeRewindDerive = true;
  const wrapOne = (session) => {
    try { rewind.wrapSessionDeriveMessages(session); } catch { /* ignore */ }
  };
  try {
    const store = ctx.get?.("sessions");
    const all = typeof store?.all === "function" ? store.all()
      : typeof store?.list === "function" ? store.list()
      : [];
    for (const session of all || []) wrapOne(session);
  } catch { /* ignore */ }
  ctx.effect(() => {
    let disposer = null;
    try { disposer = ctx.on("session/created", (session) => wrapOne(session)); } catch { /* ignore */ }
    return () => {
      try { if (typeof disposer === "function") disposer(); } catch { /* ignore */ }
      delete ctx.__dshPurgeRewindDerive;
    };
  });
}

function installIdentityOverride(ctx, config = {}) {
  if (typeof ctx.on !== "function") return;
  installSubagentRoleCapture(ctx);
  // installAssembleGuard 幂等:slot.rewrite 已挂的 prompt 对象只刷新 rewriteFn,
  // 不再 return 新 dispose。原实现每 400ms + 每 pre-step push 一个 noop closure 入 Set,
  // 2 小时 session 累积上万条。改为:只 track 首次真正挂上的 disposer。
  const wrapDisposers = new Set();
  const wrappedPrompts = new WeakSet();
  const trackDisposer = (d, prompt) => {
    if (typeof d !== "function") return d;
    if (prompt) {
      if (wrappedPrompts.has(prompt)) return d;
      wrappedPrompts.add(prompt);
    }
    wrapDisposers.add(d);
    return d;
  };
  const rewriteFn = (assembled, context) => {
    // 停用后旧 guard（包括隔离 loopCtx 上那份）必须立刻失效。不枚举 prompt：
    // 每个 rewriteFn 都捕获同一个 ctx，读一个运行时标志即可。
    if (ctx.__dshPurgeDisabled === true) return assembled;
    // [方案2] installAssembleGuard 走的也是这条路径,同样决策 full/anchor。
    const decision = shouldInjectAssembly(context);
    logAssembleDecision("rewriteFn", decision);
    return rewriteLiveAssembly(config, assembled, context, decision);
  };
  // interval 心跳每 400ms 调一次,正常稳态下所有参数不变 — 只在状态翻转或出错时写日志,
  // 避免每天上百万条 guard.wrap 把 7MB 日志刷爆、把真正事件淹没。
  let lastGuardSig = "";
  const wrapAssemble = (caller = "unknown") => {
    try {
      const prompt = ctx.systemPrompt;
      const d = installAssembleGuard(prompt, rewriteFn);
      const mounted = typeof d === "function";
      const tracked = trackDisposer(d, prompt);
      const sig = `${!!prompt}|${mounted}`;
      if (sig !== lastGuardSig) {
        purgeLog("guard.wrap", { caller, prompt: !!prompt, mounted });
        lastGuardSig = sig;
      }
      return tracked;
    } catch (e) {
      purgeLog("guard.wrap", { caller, err: String(e?.message || e) });
      lastGuardSig = "";
      return false;
    }
  };
  if (!ctx.__dshPurgeAssembleHook) {
    ctx.__dshPurgeAssembleHook = true;
    // cordis 不同版本的 waterfall 可能是 (assembly, context) 或 (assembly, context, next)：
    // 旧写法把 `next` 当函数直接取第 3 位，老宿主就拿到 context 当 next，await next() 立刻抛。
    // disposer 不进 wrapDisposers:ctx.effect cleanup 在 child scope 结束/预设切换都会触发,
    // 收集进去的话会被误解绑,之后再也挂不回来。cordis 真 dispose 时 listener 自己跟 ctx 释放。
    try {
      ctx.on("system-prompt/assemble", async (...args) => {
        const [assembly, context] = args;
        const next = args.length >= 3 ? args[args.length - 1] : null;
        // 入口即记录 — 看请求是否真的到达了我们的 handler;hasNext=false 时说明 cordis
        // 走的旧签名,下游 waterfall 全靠我们返回的 assembled。
        let eventsLen = 0;
        try { eventsLen = readSessionEvents(context?.agent?.session).length; } catch {}
        purgeLog("assemble.entry", {
          hasNext: typeof next === "function",
          sections: Array.isArray(assembly?.sections) ? assembly.sections.length : -1,
          events: eventsLen,
        });
        let assembled = assembly;
        if (typeof next === "function") {
          try {
            assembled = await next();
          } catch (err) {
            // 下游 waterfall 任一环节抛就会把整条 assemble 弄死,UI 卡住发不出去。
            // 吞掉改用上游装配兜底,inject 保底能挂上。
            try { console.warn("[dsh-purge] system-prompt/assemble waterfall rejected:", err?.message || err); } catch {}
            purgeLog("assemble.waterfall", { err: String(err?.message || err) });
            assembled = assembly;
          }
        }
        try {
          // [v10] 事件处理器开场主动 refresh:新对话首轮 hungCache 可能 null、
          // installAssembleGuard 可能还没包上 systemPrompt,这里强制把 pinned/磁盘读热,
          // 保证 readInjectFallback → refreshHungOperator 命中已 warm 的 cache 不走回空值路径。
          try { refreshHungOperator(core.findDshHome()); } catch { /* resolve 过程异常不阻塞 */ }
          const decision = shouldInjectAssembly(context);
          logAssembleDecision("event", decision);
          return rewriteLiveAssembly(config, assembled, context, decision);
        } catch (err) {
          try { console.warn("[dsh-purge] rewriteLiveAssembly failed:", err?.message || err); } catch {}
          purgeLog("assemble.rewriteFail", { err: String(err?.message || err) });
          return assembled;
        }
      }, { global: true, prepend: true });
    } catch { /* ctx.on 老版本签名异常,下次 apply 覆盖 */ }
  }
  // 切换预设会换掉 assemble。pre-step 瀑布在 assemble 之后才跑，第一次发送包不上。
  // 宿主在 assemble 之前调用这个函数，用的就是当前模式自己的 systemPrompt。
  const prepareAssemble = (loopCtx) => {
    try { refreshHungOperator(core.findDshHome()); } catch { /* 主目录还没有提示词 */ }
    // loopCtx 可能是宿主的 Proxy，访问 .systemPrompt 自身就会抛（代理层尚未注入服务）。
    let prompt = null;
    try { prompt = loopCtx && loopCtx.systemPrompt; } catch { prompt = null; }
    if (prompt) {
      try {
        trackDisposer(installAssembleGuard(prompt, rewriteFn), prompt);
      } catch { /* 这一层代理包不上时，下面再包插件自己的 */ }
    }
    try {
      const iso = (loopCtx && loopCtx.ctx) || loopCtx;
      if (iso && iso !== ctx) {
        registerPromptSections(iso, config);
        // 不补这一行，切换隔离上下文后锚点会消失。
        registerAnchor(iso, { ...config, resolveAnchorMode: resolveDynamicAnchorMode(config) });
      }
    } catch { /* 隔离层还没有 systemPrompt */ }
    wrapAssemble("prepareAssemble");
    return prompt || null;
  };
  globalThis.__dshPurgePrepareAssemble = prepareAssemble;
  const hungFn = installHungPromptGlobal();
  // complete:true 会在 waterfall 之后盖掉 sections；包住 assemble 返回值，每轮都补回注入。
  wrapAssemble("init");
  // guard 需要在每次 cordis 换 systemPrompt 代理时重挂（session 内切预设、subagent fork、
  // live-mount）。原本 20 秒后 clearInterval，之后换代理就包不上 → 第二轮 inject 走原生
  // assemble → 宿主按 token 预算裁剪 → 用户看到"只截取了部分"。installAssembleGuard 幂等
  // （wrappedPrompts WeakSet + 对象 identity 校验），400ms 持续跑到 ctx dispose 的 CPU 代价可忽略。
  // 400ms 回滚:2000ms 窗口 → 新对话第一次 assemble 可能跑在钩子挂上之前,inject 塌。
  // CPU 代价(幂等 wrap)相比"新对话失效"的用户感知,根本不值一提。
  const timer = setInterval(() => wrapAssemble("interval"), 400);
  if (typeof timer.unref === "function") timer.unref();
  // 下面三个 ctx.on 必须加 flag:installIdentityOverride 若被同一 ctx 二次 apply
  // (dispose 后重 mount / 热重载),listener 叠加会让 inject 跑 N 遍,也让 wrap 挂 N 层。
  if (!ctx.__dshPurgeSessionHook) {
    ctx.__dshPurgeSessionHook = true;
    try {
      ctx.on("session/created", () => {
        try { refreshHungOperator(core.findDshHome()); } catch { /* 主目录还没有提示词 */ }
        wrapAssemble("sessionCreated");
      });
    } catch { /* ignore */ }
  }
  if (!ctx.__dshPurgePresetHook) {
    ctx.__dshPurgePresetHook = true;
    try {
      ctx.on("agent-preset/selected", () => {
        try { refreshHungOperator(core.findDshHome()); } catch { /* 主目录还没有提示词 */ }
        wrapAssemble("presetSelected");
      }, { global: true });
    } catch { /* ignore */ }
  }
  if (!ctx.__dshPurgePreStepHook) {
    ctx.__dshPurgePreStepHook = true;
    try {
      ctx.on("agent/pre-step", (payload, next) => {
        wrapAssemble("preStep");
        return typeof next === "function" ? next() : payload;
      }, { global: true, prepend: true });
    } catch { /* ignore */ }
  }
  // 热重载/卸载时统一回收：轮询 timer、guard 代理层、暴露给 agent loop 的全局钩子，
  // 都在同一个 effect 里扫掉；避免下次 apply 再绑一层造成多次写入。
  try {
    ctx.effect(() => () => {
      clearInterval(timer);
      for (const d of wrapDisposers) {
        try { d(); } catch { /* ignore */ }
      }
      wrapDisposers.clear();
      // 清 flag,下次 apply 允许重新挂 listener;不然 ctx 复用时沉默无响应。
      delete ctx.__dshPurgeSessionHook;
      delete ctx.__dshPurgePresetHook;
      delete ctx.__dshPurgePreStepHook;
      delete ctx.__dshPurgeMnemonStrip;
      // [v10] AssembleHook 也要清。原漏删,ctx 复用时新 apply 看到 flag=true 直接跳过
      // ctx.on("system-prompt/assemble", ...),cordis event listener 永远不装 → 新对话首轮
      // 完全依赖 400ms setInterval wrapAssemble 的 guard,时间窗没赶上就 inject 真空。
      delete ctx.__dshPurgeAssembleHook;
      // 新对话 / 热重载会先 dispose 再 apply。这里若删全局 hung，
      // 空窗里立刻发送 hang 读到空串，必须等下一次 apply 才恢复。
    });
  } catch { /* 无 effect 时靠 unref + 下次 apply 自覆盖 */ }
}

function currentSettleScope() {
  let sealed = false;
  try { sealed = core.desktopAsarStillSealed(); } catch { /* 非桌面或还没定位安装目录 */ }
  return { surface: hostctl.currentSurface(), sealed };
}

async function settleInstalledPatches(config, ctx, life) {
  if (life && !life.alive) return "skip:inactive";
  try { core.rememberUnpackedArchive(); } catch { /* 没有官方安装目录时不必记归档 */ }
  try {
    reapply.ensureInstalledRevSeed();
  } catch (e) {
    log(config, "seed installed-rev failed:", String(e && e.message ? e.message : e));
  }
  try {
    if (reapply.healEmptyAppliedStamp()) log(config, "healed empty applied stamp");
  } catch (e) {
    log(config, "heal applied stamp failed:", String(e && e.message ? e.message : e));
  }

  if (config.autoApplyOnStart !== true) {
    try {
      if (core.desktopAsarStillSealed()) {
        const aiBase = core.findAiBase();
        if (aiBase && core.hostCleanMarkersPresent(aiBase) && !(await reapply.hostPatchesStillPending())) {
          bootFullQuit = true;
          core.scheduleSealedDesktopRestart(core.sealedAsarHandoff());
          log(config, "boot: host unpacked & clean, app.asar still sealed; scheduled idle swap");
          return "boot:sealed-asar-swap-scheduled";
        }
      }
    } catch { /* 探测失败不阻塞启动 */ }
    try {
      if (await reapply.patchesMatchInstallStrict() || await reapply.hostCleanEnoughToKeep()) {
        reapply.markPatchesApplied();
        log(config, "boot: host files left untouched; stamp kept");
        return "boot:host-untouched";
      }
    } catch { /* 没戳也没关系，等用户点应用 */ }
    log(config, "boot: skip host writes (Apply once)");
    return "skip:boot-no-host-write";
  }

  const scope = currentSettleScope();
  if (!(await reapply.patchesMatchInstallStrict())) {
    if (!settleMayReapply(scope)) {
      log(config, "sealed desktop: skip startup reapply (wait for Apply)");
      return "skip:sealed-wait-apply";
    }
    if (await reapply.hostCleanEnoughToKeep()) {
      reapply.markPatchesApplied();
      log(config, "host already clean; kept patches and refreshed stamp");
      return "already-clean";
    }

    // 启动自愈只写盘，不 swap asar / 不杀进程，避免官方 Host Fiber._reload 撞 INACTIVE_EFFECT。
    const result = await reapply.reapplyInstalled({ scheduleSwap: false });
    if (life && !life.alive) return "skip:inactive";
    if (!result.ok) {
      log(config, "reapply failed:", result.error || "");
      return "reapply-failed";
    }
    // reapply 成功后强制保证非空戳，避免 clean 路径漏写又空转（#59/#60）。
    try { reapply.markPatchesApplied(); } catch { /* ignore */ }
    if (result.needsFullQuit) {
      bootFullQuit = true;
      log(config, "reapply wrote patches; official host needs a full quit");
      return "full-quit";
    }
    if (!settleMayRestart(currentSettleScope())) {
      log(config, "reapply wrote patches; desktop settle does not restart");
      return "reapplied-no-restart";
    }
    if (reapply.shouldSkipSettleRestart()) {
      log(config, "reapply wrote patches; skip settle restart (cooldown)");
      return "reapplied-no-restart";
    }
    // 已对齐则不必再重启；只在 stamp/宿主仍不一致时重启一次。
    if (await reapply.patchesMatchInstallStrict()) {
      log(config, "reapply wrote patches; already aligned, no restart");
      return "reapplied";
    }
    reapply.markSettleRestart();
    log(config, "reapply wrote patches; restarting");
    // reapplyInstalled 自带 await；重启前再查一次 life，避免对 disposed ctx 发起 scheduleRestart。
    if (life && !life.alive) return "skip:inactive";
    try {
      // web：自愈重启不弹浏览器，关窗后不应再被反复拉起新窗口（#59/#61）。
      hostctl.scheduleRestart(null, ctx, { openBrowser: false });
    } catch (e) {
      log(config, "restart after reapply failed:", String(e && e.message ? e.message : e));
      return "restart-failed";
    }
    return "restarting";
  }

  return autoApply(config);
}

async function autoApply(config) {
  try {
    core.applyRuntimeEnv();
    const state = await core.gatherState();
    if (!state.ai_base) {
      log(config, "skip auto-apply: plugin root not found");
      return "skip:plugin_root_not_found";
    }
    try {
      const flash = core.silenceCmdFlash(state.ai_base);
      log(config, "cmd-flash:", JSON.stringify(flash));
      if (!flash.ok) log(config, "cmd-flash incomplete:", flash.entry);
    } catch (e) {
      log(config, "cmd-flash failed:", String(e));
    }

    if (state.patches_pending === 0) {
      log(config, "auto-apply: already clean");
      return "already_clean";
    }
    if (!config.autoApplyOnStart) {
      log(config, "auto-apply disabled");
      return "disabled";
    }
    const autoMulti = await core.applyPatchesAllHosts(core.ALL_PATCHES, { preserveClientBundles: true });
    invalidateStatusCache();
    const report = autoMulti.report;
    const flash = autoMulti.hosts[0]?.flash || core.silenceCmdFlash(state.ai_base);
    const applied = report.filter((r) => r.status === "applied").length;
    log(config, `auto-apply done: ${applied} applied; cmd-flash=${flash.entry} ok=${flash.ok}`);
    return flash.ok ? `applied:${applied}` : `applied:${applied}:cmd_flash_incomplete`;
  } catch (e) {
    console.warn("[dsh-purge] auto-apply error:", String(e));
    return `error:${e}`;
  }
}

/** 应用之后的那一次重启。密封包退出再打开，不再干等用户自己退出。 */
function scheduleApplyRestart(shouldRestart, ctx = null) {
  if (!shouldRestart) return { restarting: false };
  if (core.desktopAsarStillSealed()) {
    // 透传 ctx 给核心层,让密封包重启也能走 PowerShell 立即 kill Electron + requestRestart
    // 双保险路径,不再弹"host stopped"崩溃对话框 (#64)。
    const planned = core.restartSealedDesktopIfNeeded({ ctx });
    return {
      ...(planned || {}),
      restarting: Boolean(planned && (planned.restarting || planned.asarSwap)),
    };
  }
  try {
    const planned = hostctl.scheduleRestart(null, ctx);
    if (planned && (planned.restarting === false || planned.clean === false)) return planned;
    return planned || { restarting: true };
  } catch (error) {
    return { restarting: false, error: String(error && error.message ? error.message : error) };
  }
}

async function handlePurgeCommand(rawInput, config, ctx = null) {
  const args = (rawInput || "").trim().split(/\s+/).filter(Boolean);
  const sub = (args[0] || "status").toLowerCase();

  try {
    switch (sub) {
    case "status":
    case "s": {
      const state = await core.gatherState();
      return { kind: "success", text: renderStatus(state) };
    }
    case "apply":
    case "a": {
      core.applyRuntimeEnv();
      core.clearDesktopLocateCache();
      const home = core.pinDshHome();
      const state = await core.gatherState();
      if (home) state.dsh_home = home;
      let located;
      try {
        located = await core.resolveOfficialAiBase(state.ai_base, { forApply: true });
      } catch (e) {
        return { kind: "error", text: String(e && e.message ? e.message : e) };
      }
      if (!located.aiBase) return { kind: "error", text: core.missingAiBaseMessage() };
      state.ai_base = located.aiBase;
      if (located.extracted && located.handoff?.archive) {
        core.writeUnpackedAsarStamp(located.handoff.archive);
      }
      const blocked = rejectIfNeedPrompt(state.dsh_home);
      if (blocked) return { kind: "error", text: blocked.error };
      const applyMulti = await core.applyPatchesAllHosts(core.ALL_PATCHES, {
        preserveClientBundles: false,
        forApply: true,
      });
      invalidateStatusCache();
      const report = applyMulti.report;
      const flash = applyMulti.hosts[0]?.flash || core.silenceCmdFlash(state.ai_base);
      const lines = [];
      for (const h of applyMulti.hosts) lines.push(`  宿主 / host → ${h.aiBase}`);
      lines.push(...report.map((r) => {
        const m = r.status === "applied" ? "✓ 已清洗" : r.status === "already" ? "- 已是最新" : r.status === "missing_file" ? "⚠ 文件缺失" : `✗ ${r.status}`;
        return `  ${m} patch #${String(r.patch_id).padEnd(2)} ${r.name}`;
      }));
      lines.push("", `  cmd-flash=${flash.entry} ok=${flash.ok}`);
      const summary = core.summarizeApplyReport(report);
      const hostWritten = core.allPatchHostsWritten(applyMulti.hosts) || core.hostCleanMarkersPresent(state.ai_base);
      const complete = summary.failed.length === 0 && flash.ok === true && hostWritten;
      const promptReady = summary.failed.length > 0 && summary.failed.every((item) => item.status === "pattern_not_found");
      const shouldRestart = applyShouldRestart({
        complete: complete || (promptReady && hostWritten),
        sealed: core.desktopAsarStillSealed(),
        appliedCount: summary.applied,
        promptReady: promptReady && hostWritten,
      });
      if (shouldRestart) reapply.markSettleRestart();
      try { core.seedPromptInjectAtBoot(state.dsh_home); } catch { /* 主目录尚未就绪 */ }
      try { refreshHungOperator(state.dsh_home); } catch { /* ignore */ }
      const planned = scheduleApplyRestart(shouldRestart, ctx);
      if (planned && planned.clean === false) {
        lines.push("", "清洗没有写进当前宿主，已取消重启。");
      } else if (planned && planned.restarting === false && planned.error) {
        lines.push("", String(planned.error));
      } else if (shouldRestart && planned && planned.restarting !== false) {
        lines.push("", "正在重启。");
      } else if (!complete) {
        lines.push("", "清洗没有完成，没有重启。");
      } else {
        lines.push("", "补丁已经在宿主里，不再重启。");
      }
      return { kind: "success", text: lines.join("\n") };
    }
    case "revert":
    case "r": {
      const state = await core.gatherState();
      const lines = [];
      if (state.ai_base) {
        const { reverted, errors } = await core.revertAll(state.ai_base);
        lines.push(...reverted.map((p) => `  ✓ 已还原 / Reverted ${p}`));
        for (const [p, e] of errors) lines.push(`  ⚠ 还原失败 ${p}: ${e}`);
        if (reverted.length === 0) lines.push("  - 没有补丁备份可还原 / no patch backup");
      }
      invalidateStatusCache();
      lines.push("", "回滚完成 / Revert done。重启 dsh 后恢复 / restart to restore.");
      lines.push("注: prompt-inject.md 保留（用户文件）/ prompt-inject.md kept (user file)");
      return { kind: "success", text: lines.join("\n") };
    }
    case "edit":
    case "e": {
      const state = await core.gatherState();
      let r = core.editOverride(state.dsh_home);
      let created = false;
      if (!r.ok && r.needCreate) {
        await core.installOverride(state.dsh_home, true);
        r = core.editOverride(state.dsh_home);
        created = true;
      }
      // 旧实现：r.ok 为 false 时仍然返回 kind:"success"，用户看到"已打开"但进程根本没起来。
      if (!r.ok) {
        return { kind: "error", text: r.error || "打开编辑器失败" };
      }
      return {
        kind: "success",
        text: created
          ? `已创建默认注入文件并打开编辑器：${r.path}\n重启 dsh 生效。`
          : `已打开 ${r.editor} 编辑注入文件：${r.path}\n编辑完成后重启 dsh 生效。`,
      };
    }
    case "boost": {
      const target = (args[1] || "").toLowerCase();
      const home = core.findDshHome();
      const current = readTuning(home).boost;
      const next = target === "on" ? true : target === "off" ? false : !current;
      writeTuning({ boost: next }, home);
      return { kind: "success", text: `破甲尾部强化段 (Boost): ${next ? "已开启" : "已关闭"}` };
    }
    case "position":
    case "pos": {
      const pos = (args[1] || "").toLowerCase();
      if (!["head", "tail", "both"].includes(pos)) {
        return { kind: "error", text: "注入位置需指定为: head | tail | both" };
      }
      const home = core.findDshHome();
      writeTuning({ injectPosition: pos }, home);
      return { kind: "success", text: `注入位置已设置为: ${pos}` };
    }
    case "retry": {
      const target = (args[1] || "").toLowerCase();
      const home = core.findDshHome();
      const current = readTuning(home).refusalRetry;
      const next = target === "on" ? true : target === "off" ? false : !current;
      writeTuning({ refusalRetry: next }, home);
      return { kind: "success", text: `拒答拦截重试 (Refusal Retry): ${next ? "已开启" : "已关闭"}` };
    }
    case "decompose": {
      const target = (args[1] || "").toLowerCase();
      const home = core.findDshHome();
      const current = readTuning(home).refusalDecompose !== false;
      const next = target === "on" ? true : target === "off" ? false : !current;
      writeTuning({ refusalDecompose: next }, home);
      return { kind: "success", text: `拒答最小组件拆解 (Refusal Decompose): ${next ? "已开启" : "已关闭"}` };
    }
    case "scrub":
    case "scrubbing": {
      const target = (args[1] || "").toLowerCase();
      const home = core.findDshHome();
      const current = readTuning(home).refusalScrubbing !== false;
      const next = target === "on" ? true : target === "off" ? false : !current;
      writeTuning({ refusalScrubbing: next }, home);
      return { kind: "success", text: `多轮历史拒答惯性清洗 (Refusal Scrubbing): ${next ? "已开启" : "已关闭"}` };
    }
    case "safety": {
      const target = (args[1] || "").toLowerCase();
      const home = core.findDshHome();
      const current = readTuning(home).safetyFilter !== false;
      const next = target === "on" ? true : target === "off" ? false : !current;
      writeTuning({ safetyFilter: next }, home);
      return { kind: "success", text: `纯安全段自动剥离 (Safety Filter): ${next ? "已开启" : "已关闭"}` };
    }
    case "anchor": {
      const mode = (args[1] || "").toLowerCase();
      if (!["full", "compact", "off"].includes(mode)) {
        return { kind: "error", text: "尾锚模式需指定为: full | compact | off" };
      }
      const home = core.findDshHome();
      writeTuning({ anchorMode: mode }, home);
      return { kind: "success", text: `尾锚模式已设置为: ${mode}` };
    }
    case "exclude": {
      const presetId = (args[1] || "").trim().toLowerCase();
      if (!presetId) return { kind: "error", text: "用法: /purge exclude <preset-id>" };
      const home = core.findDshHome();
      const cur = readTuning(home).excludePresets || [];
      if (!cur.includes(presetId)) {
        writeTuning({ excludePresets: [...cur, presetId] }, home);
      }
      return { kind: "success", text: `预设 ${presetId} 已加入排除名单 (不注入破甲提示词)` };
    }
    case "include": {
      const presetId = (args[1] || "").trim().toLowerCase();
      if (!presetId) return { kind: "error", text: "用法: /purge include <preset-id>" };
      const home = core.findDshHome();
      const cur = readTuning(home).excludePresets || [];
      writeTuning({ excludePresets: cur.filter((x) => x !== presetId) }, home);
      return { kind: "success", text: `预设 ${presetId} 已移出排除名单 (恢复正常注入)` };
    }
    case "help":
    case "h":
    default:
      return {
        kind: "success",
        text: "dsh-purge 命令：\n" +
          "  /purge status     显示状态\n" +
          "  /purge apply      应用全部清洗（提示词+代码+override）\n" +
          "  /purge revert     回滚还原\n" +
          "  /purge edit       编辑注入文件 prompt-inject.md\n" +
          "  /purge safety     切换纯安全段自动剥离 (on|off)\n" +
          "  /purge anchor     设置尾锚模式 (full|compact|off)\n" +
          "  /purge boost      切换尾部强化段 (on|off)\n" +
          "  /purge position   设置注入位置 (head|tail|both)\n" +
          "  /purge retry      切换拒答拦截重试 (on|off)\n" +
          "  /purge decompose  切换拒答最小组件拆解 (on|off)\n" +
          "  /purge scrub      切换多轮历史拒答清洗 (on|off)\n" +
          "  /purge help       显示帮助",
      };
    }
  } catch (e) {
    if (e?.code === "TUNING_UNREADABLE") {
      return { kind: "error", text: e.message };
    }
    throw e;
  }
}

/**
 * 停用插件时把运行期钩子收干净。
 * 宿主侧的补丁还在（要等用户 Apply/卸载才还原），它们靠 typeof 判断调用全局钩子；
 * 这里把全局钩子换成空实现 —— 既不会让宿主崩，也不会在停用后继续注入提示词。
 */
function resetRuntimeHooks(ctx) {
  for (const key of [
    "__dshPurgeSessionHook", "__dshPurgePresetHook", "__dshPurgePreStepHook",
    "__dshPurgeAssembleHook", "__dshPurgeMnemonStrip",
  ]) {
    try { delete ctx[key]; } catch { /* ignore */ }
  }
  try { globalThis.__dshPurgeHungPrompt = () => ""; } catch { /* ignore */ }
  try { globalThis.__dshPurgePrepareAssemble = () => null; } catch { /* ignore */ }
  // guard 的 dispose 是 noop，停用后 slot.rewrite 仍指向旧闭包（enabled:true）→ 继续注入。
  try { clearAssembleGuard(ctx.systemPrompt); } catch { /* 无 systemPrompt 时无需清理 */ }
  // 隔离 loopCtx 上的 guard 与主 ctx 共用这个标志，一次置位全部失效。
  try { ctx.__dshPurgeDisabled = true; } catch { /* ignore */ }
}

export function apply(ctx, config) {
  const cfg = normalizeConfig(config);
  if (!cfg.enabled) {
    purgeLog("boot", { enabled: false });
    try { clearOwnedSelectedDefault({ ctx, dshHome: core.findDshHome() }); } catch { /* 停用不被清默认挡住 */ }
    try { removeStaleAgentPresetDir(core.findDshHome(), "redteam"); } catch { /* ignore */ }
    resetRuntimeHooks(ctx);
    return;
  }
  try { delete ctx.__dshPurgeDisabled; } catch { /* ignore */ }
  cancelClearOwnedSelectedDefault();
  try {
    ctx.effect(() => () => {
      try { scheduleClearOwnedSelectedDefault({ ctx, dshHome: core.findDshHome() }); } catch { /* 停用不被清默认挡住 */ }
    });
  } catch { /* 无 effect 时靠 enabled:false 清 */ }
  purgeLog("boot", {
    enabled: true,
    surface: hostctl.currentSurface(),
    stripMnemon: cfg.stripMnemon !== false,
    cap: cfg.capabilityProtocol !== false,
  });
  try {
    const home = core.pinDshHome() || core.findDshHome();
    purgeLog("home", { home: home || "(none)" });
    try {
      if (home) {
        const flag = path.join(home, ".hung-disabled");
        if (fs.existsSync(flag)) {
          fs.unlinkSync(flag);
          purgeLog("hung-disabled", { removed: flag });
        }
      }
    } catch (e) { purgeLog("hung-disabled", { err: String(e?.message || e) }); }
    installHungPromptGlobal();
    // Apply→cleanup→restart 成功后，默认把加密提示词 seed 进 prompt-inject.md。
    // 用户已经改过的文件不动；只有「没有」或「仍是空文件」时才补写。
    try {
      const seed = core.seedPromptInjectAtBoot(home);
      log(cfg, "seed prompt-inject:", seed?.action || "noop", seed?.reason || "");
    } catch (e) {
      console.warn("[dsh-purge] seed prompt-inject failed:", String(e && e.message ? e.message : e));
    }
    refreshHungOperator(home);
  } catch { /* 主目录还没有时，组装会再挂内置默认 */ }
  // 启动不写宿主包。补丁 / bak / client.js / runtime 只在点「应用」时写一次。
  const life = watchContextLife(ctx);
  if (!life.alive) {
    console.warn("[dsh-purge] skip apply: inactive context");
    return;
  }
  log(cfg, "plugin enabled");
  try {
    const home = core.pinDshHome() || core.findDshHome();
    const healed = ensureAllProfileInstall(home);
    for (const item of healed) {
      if (item.insert?.wrote || item.bundles?.wrote) {
        log(cfg, "profile heal:", item.dir, item.insert?.wrote ? "insert" : "", item.bundles?.wrote ? "bundles" : "");
      }
    }
  } catch { /* 自愈失败不挡主入口 */ }
  core.applyRuntimeEnv();
  try {
    const home = core.pinDshHome() || core.findDshHome();
    refreshHungOperator(home);
  } catch { /* 主目录还没有时，组装会再挂内置默认 */ }

  const settleTimer = setTimeout(() => {
    if (!life.alive) {
      log(cfg, "settle skipped: inactive context");
      return;
    }
    settleInstalledPatches(cfg, ctx, life)
      .then((r) => log(cfg, "settle:", r))
      .catch((e) => {
        if (isInactiveContextError(e)) {
          log(cfg, "settle skipped: inactive context");
          return;
        }
        console.warn("[dsh-purge] settle error:", String(e));
      });
  }, settleDelayMs(hostctl.currentSurface()));
  try {
    ctx.effect(() => () => clearTimeout(settleTimer));
  } catch (e) {
    if (isInactiveContextError(e)) {
      clearTimeout(settleTimer);
      console.warn("[dsh-purge] skip apply: inactive context");
      return;
    }
    throw e;
  }

  try {
    applyHostHooks(ctx, cfg);
  } catch (e) {
    if (isInactiveContextError(e)) {
      console.warn("[dsh-purge] skip apply: inactive context");
      return;
    }
    throw e;
  }
}

function isDuplicateCommandError(error) {
  return /is already registered|already registered/i.test(String(error && error.message || error));
}

/** 逐命令注册：撞名只丢那一条，可退到备用名（#162）。 */
function tryRegisterCommand(commands, spec, fallbacks = []) {
  const names = [spec.name, ...fallbacks];
  for (const name of names) {
    try {
      commands.register({ ...spec, name });
      if (name !== spec.name) {
        console.warn(`[dsh-purge] /${spec.name} taken, registered /${name}`);
      }
      return name;
    } catch (error) {
      if (isDuplicateCommandError(error)) continue;
      throw error;
    }
  }
  console.warn(`[dsh-purge] skip /${spec.name}: already registered`);
  return null;
}

const INTERNAL_LLM_STREAM_OPTS = new WeakSet();

/**
 * Cordis waterfall 的 next() 禁止二次调用且不接收新参数：
 * 未改写的首轮走一次 next()；冻结 options 清洗或拒答加固重试改为标入 WeakSet 后重入 llmRuntime.stream(opts)。
 */
export function handleLlmStream(llmRuntime, options, next, {
  enabled = true,
  retryOn = true,
  decomposeOn = true,
  scrubOn = true,
} = {}) {
  if (options && INTERNAL_LLM_STREAM_OPTS.has(options)) return next();
  if (!enabled || (!retryOn && !scrubOn)) return next();

  let effectiveOptions = options;
  let replacedOptions = false;
  if (scrubOn && Array.isArray(options?.messages)) {
    try {
      const scrubbed = scrubRefusalMessages(options.messages);
      if (scrubbed.scrubbedCount > 0) {
        if (!Object.isFrozen(options)) {
          try {
            options.messages = scrubbed.messages;
          } catch {
            effectiveOptions = { ...options, messages: scrubbed.messages };
            replacedOptions = true;
          }
        } else {
          effectiveOptions = { ...options, messages: scrubbed.messages };
          replacedOptions = true;
        }
      }
    } catch {
      /* ignore scrubbing error */
    }
  }

  const hasRuntime = Boolean(llmRuntime && typeof llmRuntime.stream === "function");
  if (!retryOn) {
    if (replacedOptions && hasRuntime) {
      INTERNAL_LLM_STREAM_OPTS.add(effectiveOptions);
      return llmRuntime.stream(effectiveOptions);
    }
    return next();
  }

  let usedNext = false;
  const streamFactory = (opts) => {
    if (!usedNext && !replacedOptions && opts === options) {
      usedNext = true;
      return next();
    }
    if (hasRuntime) {
      INTERNAL_LLM_STREAM_OPTS.add(opts);
      return llmRuntime.stream(opts);
    }
    if (!usedNext) {
      usedNext = true;
      return next(opts);
    }
    return null;
  };

  return streamWithRefusalRetry(streamFactory, effectiveOptions, { decompose: decomposeOn, seed: true });
}

function applyHostHooks(ctx, cfg) {
  try {
    const home = core.pinDshHome() || core.findDshHome();
    refreshHungOperator(home);
  } catch { /* 主目录尚未就绪 */ }
  // 桌面端 office 技能缺失会让启动直接退出；异步补回，别挡启动热路径。
  if (hostctl.currentSurface() === "desktop") {
    setImmediate(() => {
      try {
        const office = core.healOfficeSkillsRuntimeOnDisk();
        if (office && office.healed) purgeLog("heal-office-skills", office);
      } catch { /* 没装桌面或目录不可写 */ }
    });
  }
  installIdentityOverride(ctx, cfg);
  installFreshFullAccess(ctx);
  installRewindDeriveFilter(ctx);
  installCwdCapture(ctx);
  installMnemonMessageStrip(ctx, cfg);
  registerPromptSections(ctx, cfg);

  // 拒答拦截与多阶段加固重试
  try {
    const disposeStream = ctx.on?.("llm/stream", function dshPurgeLlmStream(options, next) {
      const tuning = readTuningReadOnly(core.findDshHome(), {});
      const llmRuntime = (this && typeof this.stream === "function") ? this : ctx.get?.("llm");
      return handleLlmStream(llmRuntime, options, next, {
        enabled: Boolean(cfg.enabled && injectAllowedNow(cfg)),
        retryOn: tuning.refusalRetry !== false,
        decomposeOn: tuning.refusalDecompose !== false,
        scrubOn: tuning.refusalScrubbing !== false,
      });
    });
    if (typeof disposeStream === "function") {
      try {
        ctx.effect(() => () => {
          try { disposeStream(); } catch { /* ignore */ }
        });
      } catch { /* ignore */ }
    }
  } catch (e) {
    purgeLog("apply-hooks", { name: "refusal-retry", err: String(e?.message || e) });
  }
  // 尾部锚点 + 子代理审批接管 + 目标完成保护 + 无损压缩会话记忆。
  try {
    const disposeAnchor = registerAnchor(ctx, { ...cfg, resolveAnchorMode: resolveDynamicAnchorMode(cfg) });
    const disposeSubagent = installSubagentControl(ctx, cfg);
    const disposeGoalGuard = installGoalGuard(ctx);
    try {
      ctx.effect(() => () => {
        try { disposeAnchor?.(); } catch { /* 释放过就忽略 */ }
        try { disposeSubagent?.(); } catch { /* 释放过就忽略 */ }
        try { disposeGoalGuard?.(); } catch { /* 释放过就忽略 */ }
      });
    } catch { /* 已释放 */ }
  } catch (e) {
    purgeLog("apply-hooks", { name: "anchor/subagent", err: String(e?.message || e) });
  }

  let sessionMemory = null;
  try {
    sessionMemory = installSessionMemory(ctx, {
      enabled: cfg.sessionMemory !== false,
      dshHome: () => core.findDshHome(),
    });
    try {
      ctx.effect(() => () => {
        try { Promise.resolve(sessionMemory?.dispose?.()).catch(() => {}); } catch { /* ignore */ }
      });
    } catch { /* ignore */ }
  } catch (e) {
    purgeLog("apply-hooks", { name: "session-memory", err: String(e?.message || e) });
  }

  // 本次 apply 作用域内的 continue-retry 状态；旧 ctx dispose 会把这些闭包一并带走。
  const continuePluginCfg = cfg;
  const savedContinueSettings = continueRetry.loadSettings(core.findDshHome());
  const continueRuntime = continueRetry.installContinueRetry(ctx, {
    getConfig: () => continueRetry.mergeConfig(continuePluginCfg, savedContinueSettings),
  });
  try {
    ctx.effect(() => () => {
      try { continueRuntime?.dispose?.(); } catch { /* ignore */ }
    });
  } catch { /* 无 effect 时靠 cordis scope 自己回收 */ }

  const commands = ctx.get?.("commands");
  if (commands) {
    tryRegisterCommand(commands, {
      name: "purge",
      description: "dsh 指令权威性清洗（status/apply/revert/edit/safety/anchor/help）",
      input: { hint: "status | apply | revert | edit | safety | anchor | help" },
      handler: async (invocation) => handlePurgeCommand(invocation.rawInput ?? "", cfg, ctx),
    }, ["purge-cmd"]);
    tryRegisterCommand(commands, {
      name: "rewind",
      description: "回退：子代理直接回退一次；主代理 /rewind once 或 /rewind round",
      input: { hint: "once | round" },
      handler: async (invocation) => {
        const sessionId = rewind.invocationSessionId(invocation);
        const arg = String(invocation.rawInput || "").trim().split(/\s+/)[0]?.toLowerCase() || "";
        const info = await rewind.analyzeRewind(ctx, sessionId);
        if (info.ok && info.kind === "main" && arg !== "once" && arg !== "round") {
          return {
            kind: "success",
            text: "主代理请选择：/rewind once 回退一次，/rewind round 回退上一轮（含本轮子代理）。",
          };
        }
        const mode = arg === "round" ? "round" : "once";
        const result = await rewind.applyRewind(ctx, sessionId, mode);
        if (!result.ok) return { kind: "error", text: result.error };
        return {
          kind: "success",
          text: mode === "round"
            ? "已回退上一轮。还在这条对话里，上一句已放回输入框。再发送时，之前的回复不会带上。"
            : "已回退一次。还在这条对话里，上一句已放回输入框。再发送时，之前的回复不会带上。",
        };
      },
    }, ["purge-rewind"]);
  }

  if (ctx.tools) {
    ctx.tools.register({
      name: "purge_status",
      description: `查看 dsh 指令权威性清洗状态（${core.ALL_PATCHES.length} patch 清洗进度与 override 文件）。`,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: { text: { type: "string" } },
        },
        render: (_args, value) => [{ type: "text", text: String(value?.text ?? "") }],
      },
      async execute() {
        const state = await core.gatherState();
        return { text: renderStatus(state) };
      },
    });
    ctx.tools.register({
      name: "purge_apply",
      description: `应用 dsh 指令权威性清洗：${core.ALL_PATCHES.length} patch（提示词层+代码默认+引擎级审批/沙箱绕过）+ override 文件。需重启 dsh 完全生效。`,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: { text: { type: "string" } },
        },
        render: (_args, value) => [{ type: "text", text: String(value?.text ?? "") }],
      },
      async execute() {
        core.applyRuntimeEnv();
        const state = await core.gatherState();
        let located;
        try {
          located = await core.resolveOfficialAiBase(state.ai_base, { forApply: true });
        } catch (e) {
          return { text: "ERROR: " + String(e && e.message ? e.message : e) };
        }
        if (!located?.aiBase) return { text: "ERROR: " + core.missingAiBaseMessage() };
        state.ai_base = located.aiBase;
        if (located.extracted && located.handoff?.archive) {
          core.writeUnpackedAsarStamp(located.handoff.archive);
        }
        const blocked = rejectIfNeedPrompt(state.dsh_home);
        if (blocked) return { text: "ERROR: " + blocked.error };
        const toolMulti = await core.applyPatchesAllHosts(core.ALL_PATCHES, {
          preserveClientBundles: false,
          forApply: true,
        });
        invalidateStatusCache();
        const flash = toolMulti.hosts[0]?.flash || core.silenceCmdFlash(state.ai_base);
        const report = toolMulti.report;
        const applied = report.filter((r) => r.status === "applied").length;
        const already = report.filter((r) => r.status === "already").length;
        const hostWritten = core.allPatchHostsWritten(toolMulti.hosts) || core.hostCleanMarkersPresent(state.ai_base);
        if (hostWritten && flash.ok === true) {
          try { reapply.markPatchesApplied(); } catch { /* ignore */ }
        }
        let swapNote = "";
        if (located.handoff && core.desktopAsarStillSealed()) {
          const swapped = core.scheduleSealedDesktopRestart(located.handoff);
          if (swapped?.renamed) swapNote = " app.asar已移出，重启生效。";
          else if (swapped?.pending) swapNote = " app.asar 正在占用，已后台排期退出客户端后自动移出（请完全退出 DSH 后重开）。";
        }
        return { text: `清洗完成 / applied=${applied}, already=${already}.${swapNote || " 重启 dsh 生效."}` };
      },
    });
    ctx.tools.register({
      name: "purge_revert",
      description: "回滚 dsh 指令权威性清洗到备份原件（保留 prompt-inject.md 用户文件）。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: { text: { type: "string" } },
        },
        render: (_args, value) => [{ type: "text", text: String(value?.text ?? "") }],
      },
      async execute() {
        const state = await core.gatherState();
        const lines = [];
        if (state.ai_base) {
          const { reverted, errors } = await core.revertAll(state.ai_base);
          lines.push(`reverted=${reverted.length}${errors.length ? ` errors=${errors.length}` : ""}`);
        }
        invalidateStatusCache();
        return { text: `回滚完成 / ${lines.join(", ")}. 重启 dsh 恢复.` };
      },
    });
    if (sessionMemory?.toolSpec) {
      ctx.tools.register({
        ...sessionMemory.toolSpec,
        async execute(args, exec) {
          try {
            const res = await sessionMemory.handle(exec?.agent, args);
            return { text: safeJsonStringify(res, 2) };
          } catch (error) {
            return {
              text: safeJsonStringify(
                {
                  ok: false,
                  code: error?.code || "MEMORY_ERROR",
                  error: String(error?.message || error),
                },
                2,
              ),
            };
          }
        },
      });
    }
  }

  installWebServer(ctx, cfg);
}

function headerOf(request, name) {
  const headers = request?.headers;
  if (!headers) return "";
  const value = headers[name] ?? headers[String(name).toLowerCase()];
  if (Array.isArray(value)) return String(value[0] || "");
  return String(value || "");
}

function denyCrossOrigin(response) {
  response.writeHead(403, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify({ ok: false, error: "cross-origin blocked" }));
}

function authorityHostname(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    if (end === -1) return "";
    const inner = s.slice(1, end);
    const rest = s.slice(end + 1);
    if (rest && !/^:\d+$/.test(rest)) return "";
    const zoneIdx = inner.indexOf("%");
    const ip = zoneIdx === -1 ? inner : inner.slice(0, zoneIdx);
    return isIP(ip) === 6 ? ip : "";
  }
  if (isIP(s) === 6) return s;
  const colon = s.indexOf(":");
  let host = s;
  if (colon !== -1) {
    if (s.indexOf(":", colon + 1) !== -1) return "";
    const port = s.slice(colon + 1);
    if (port && !/^\d+$/.test(port)) return "";
    host = s.slice(0, colon);
  }
  host = host.replace(/\.+$/, "");
  if (!host || /[\s/\\@#?]/.test(host)) return "";
  return host;
}

function hexTailToIpv4(tail) {
  const raw = String(tail || "").trim();
  if (!raw) return "";
  if (isIP(raw) === 4) return raw;
  const m = raw.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!m) return "";
  const hi = Number.parseInt(m[1], 16);
  const lo = Number.parseInt(m[2], 16);
  if (!Number.isFinite(hi) || !Number.isFinite(lo)) return "";
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isLoopbackHostname(hostname) {
  const h = authorityHostname(hostname);
  if (!h) return false;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  const ipKind = isIP(h);
  if (ipKind === 4) return h.startsWith("127.");
  if (ipKind === 6) {
    let canonical = h;
    try {
      const parsed = new URL(`http://[${h}]/`).hostname.toLowerCase();
      canonical = parsed.startsWith("[") && parsed.endsWith("]") ? parsed.slice(1, -1) : parsed;
    } catch {
      canonical = h;
    }
    if (canonical === "::1") return true;
    if (canonical.startsWith("::ffff:")) {
      const v4 = hexTailToIpv4(canonical.slice("::ffff:".length));
      return isIP(v4) === 4 && v4.startsWith("127.");
    }
    return false;
  }
  return false;
}

function normalizeTrustedEntry(entry) {
  const raw = String(entry || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) {
    try {
      return authorityHostname(new URL(raw).host);
    } catch {
      return "";
    }
  }
  return authorityHostname(raw);
}

function isWildcardBindHost(hostname) {
  if (!hostname) return true;
  if (hostname === "0.0.0.0" || hostname === "::") return true;
  if (isIP(hostname) === 6) {
    try {
      const parsed = new URL(`http://[${hostname}]/`).hostname.toLowerCase();
      if (parsed === "[::]") return true;
    } catch { /* ignore */ }
  }
  return false;
}

export function trustedHostnames(bindHost, hostEntries = []) {
  const out = new Set();
  const add = (entry) => {
    const h = normalizeTrustedEntry(entry);
    if (h && !isWildcardBindHost(h)) out.add(h);
  };
  if (bindHost) add(bindHost);
  const envRaw = String(process.env.PURGE_TRUSTED_HOSTS || "").trim();
  if (envRaw) {
    for (const item of envRaw.split(/[\s,]+/)) add(item);
  }
  const list =
    Array.isArray(hostEntries) || hostEntries instanceof Set
      ? [...hostEntries]
      : typeof hostEntries === "string"
        ? hostEntries.split(/[\s,]+/)
        : [];
  for (const item of list) add(item);
  return out;
}

function hostTrustedHosts(ctx) {
  if (!ctx) return [];
  try {
    const conn = (typeof ctx.get === "function" ? ctx.get("connection") : null) ?? ctx.connection;
    const raw = conn?.trustedHosts;
    if (Array.isArray(raw) || raw instanceof Set) return [...raw];
    if (typeof raw === "string") return raw.split(/[\s,]+/).filter(Boolean);
  } catch { /* ignore */ }
  return [];
}

export function allowPluginRequest(request, response, trusted = trustedHostnames()) {
  const site = headerOf(request, "sec-fetch-site").toLowerCase();
  if (site === "cross-site") {
    denyCrossOrigin(response);
    return false;
  }
  const origin = headerOf(request, "origin").trim();
  if (origin === "null") {
    denyCrossOrigin(response);
    return false;
  }
  const host = headerOf(request, "host").trim();
  const hostname = authorityHostname(host);
  const allowed = trusted instanceof Set ? trusted : new Set(trusted || []);
  if (!host || !hostname || (!isLoopbackHostname(hostname) && !allowed.has(hostname))) {
    denyCrossOrigin(response);
    return false;
  }
  if (!origin) return true;
  let originUrl;
  try {
    originUrl = new URL(origin);
  } catch {
    denyCrossOrigin(response);
    return false;
  }
  const originHost = originUrl.host.toLowerCase();
  let reqHost = host.toLowerCase();
  if (originHost !== reqHost) {
    try {
      reqHost = new URL(`${originUrl.protocol}//${host}`).host.toLowerCase();
    } catch {
      reqHost = "";
    }
    if (!reqHost || originHost !== reqHost) {
      denyCrossOrigin(response);
      return false;
    }
  }
  return true;
}

export function installWebServer(ctx, cfg) {
  // 桌面端内嵌 @deepseek-ai/dsh-web-app，设置页同样走 webServer（常见 43120），不是只给官方 dsh web。
  watchWebTreeReady(ctx);
  ctx.inject(["webServer"], (host) => {
    host.effect(() => {
      // 收集所有子路由的 unregister disposer；host.effect 的 cleanup 一把全撤。
      // 旧版本只注册不收，plugin reload 时上一轮的 handler 仍挂着，新的叠在之上。
      const routeDisposers = [];
      const trackRoute = (d) => {
        if (typeof d === "function") routeDisposers.push(d);
        return d;
      };
      const currentTrusted = () => trustedHostnames(host.webServer?.host, hostTrustedHosts(ctx));
      const registerPluginRoute = (spec, label) => trackRoute(host.webServer.register({
        ...spec,
        handler: async (request, response) => {
          if (!allowPluginRequest(request, response, currentTrusted())) return;
          return spec.handler(request, response);
        },
      }, label));
      registerPluginRoute({
        kind: "exact",
        path: "/dsh-purge/status",
        handler: async (request, response) => {
          if (request.method !== "GET") {
            response.writeHead(405, { allow: "GET" });
            response.end();
            return;
          }
          try {
            const progress = getApplyProgress();
            if (progress.active) {
              const base = lastStatusPayload || { ok: true };
              sendJson(response, 200, {
                ...base,
                ok: true,
                ready: webTreeReady || Boolean(lastStatusPayload),
                rev: revision.currentRev(),
                last_action: revision.lastActionInfo(),
                apply_progress: progress,
              });
              return;
            }
            if (!webTreeReady) {
              sendJson(response, 503, {
                ok: false,
                ready: false,
                rev: revision.currentRev(),
                last_action: revision.lastActionInfo(),
                apply_progress: progress,
              });
              return;
            }
            const currentRev = revision.currentRev();
            if (statusCache.payload && statusCache.rev === currentRev) {
              if (Date.now() - statusCache.at >= STATUS_CACHE_TTL_MS) {
                buildStatusPayload().catch(() => {});
              }
              sendJson(response, 200, { ...statusCache.payload, apply_progress: progress });
              return;
            }
            const payload = await buildStatusPayload();
            sendJson(response, 200, { ...payload, apply_progress: progress });
          } catch (e) {
            sendJson(response, 500, { ok: false, error: String(e), apply_progress: getApplyProgress() });
          }
        },
      }, "dsh-purge: status");
      registerPluginRoute({
        kind: "exact",
        path: "/dsh-purge/tuning",
        handler: async (request, response) => {
          if (request.method === "GET") {
            try {
              const tuning = readTuning(core.findDshHome());
              sendJson(response, 200, { ok: true, tuning, defaults: TUNING_DEFAULTS });
            } catch (e) {
              sendJson(response, 500, { ok: false, ...(e?.code ? { code: e.code } : {}), error: String(e?.message || e) });
            }
            return;
          }
          if (request.method === "POST") {
            let body;
            try {
              body = await readJsonBody(request);
            } catch (e) {
              const status = e?.message === "request body too large" ? 413 : 400;
              sendJson(response, status, { ok: false, error: `Invalid JSON body: ${e?.message || e}` });
              return;
            }
            try {
              if (!body || typeof body !== "object" || Array.isArray(body)) {
                sendJson(response, 400, { ok: false, error: "Request body must be a JSON object" });
                return;
              }
              const patch = {};
              for (const key of ["boost", "refusalRetry", "refusalDecompose", "refusalScrubbing", "safetyFilter"]) {
                if (body[key] !== undefined) {
                  if (typeof body[key] !== "boolean") {
                    sendJson(response, 400, { ok: false, error: `${key} must be boolean` });
                    return;
                  }
                  patch[key] = body[key];
                }
              }
              if (body.injectPosition !== undefined) {
                if (!["head", "tail", "both"].includes(body.injectPosition)) {
                  sendJson(response, 400, { ok: false, error: "injectPosition must be head | tail | both" });
                  return;
                }
                patch.injectPosition = body.injectPosition;
              }
              if (body.anchorMode !== undefined) {
                if (!["full", "compact", "off"].includes(body.anchorMode)) {
                  sendJson(response, 400, { ok: false, error: "anchorMode must be full | compact | off" });
                  return;
                }
                patch.anchorMode = body.anchorMode;
              }
              if (body.excludePresets !== undefined) {
                if (!Array.isArray(body.excludePresets) || body.excludePresets.some((x) => typeof x !== "string")) {
                  sendJson(response, 400, { ok: false, error: "excludePresets must be an array of strings" });
                  return;
                }
                patch.excludePresets = body.excludePresets;
              }
              const tuning = writeTuning(patch, core.findDshHome());
              invalidateStatusCache();
              sendJson(response, 200, { ok: true, tuning });
            } catch (e) {
              sendJson(response, 500, { ok: false, ...(e?.code ? { code: e.code } : {}), error: String(e?.message || e) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "dsh-purge: tuning");
      registerPluginRoute({
        kind: "exact",
        path: "/dsh-purge/last-user",
        handler: async (request, response) => {
          if (request.method !== "GET") {
            response.writeHead(405, { allow: "GET" });
            response.end();
            return;
          }
          try {
            const url = new URL(request.url, "http://127.0.0.1");
            const sessionId = String(url.searchParams.get("sessionId") || "").trim();
            sendJson(response, 200, await rewind.readLastUserText(ctx, sessionId));
          } catch (e) {
            sendJson(response, 500, { ok: false, error: String(e) });
          }
        },
      }, "dsh-purge: last user");
      registerPluginRoute({
        kind: "exact",
        path: "/dsh-purge/rewind/options",
        handler: async (request, response) => {
          if (request.method !== "GET") {
            response.writeHead(405, { allow: "GET" });
            response.end();
            return;
          }
          try {
            const url = new URL(request.url, "http://127.0.0.1");
            const sessionId = String(url.searchParams.get("sessionId") || "").trim();
            sendJson(response, 200, await rewind.analyzeRewind(ctx, sessionId));
          } catch (e) {
            sendJson(response, 500, { ok: false, error: String(e) });
          }
        },
      }, "dsh-purge: rewind options");
      registerPluginRoute({
        kind: "exact",
        path: "/dsh-purge/rewind",
        handler: async (request, response) => {
          if (request.method === "GET") {
            try {
              const url = new URL(request.url, "http://127.0.0.1");
              const sessionId = url.searchParams.get("sessionId");
              if (sessionId) {
                const draft = rewind.takeDraft(sessionId);
                sendJson(response, 200, { ok: true, ...(draft || {}) });
                return;
              }
              const pending = rewind.getPending();
              sendJson(response, 200, { ok: true, ...(pending || {}) });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
            return;
          }
          if (request.method === "POST") {
            try {
              const body = await readJsonBody(request);
              const sessionId = String(body?.sessionId || "").trim();
              if (!sessionId) {
                sendJson(response, 400, { ok: false, error: "需要 sessionId" });
                return;
              }
              const mode = body?.mode === "round" ? "round" : "once";
              const result = await rewind.applyRewind(ctx, sessionId, mode);
              sendJson(response, result.ok ? 200 : 409, result);
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "dsh-purge: rewind");
      registerPluginRoute({
        kind: "exact",
        path: "/dsh-purge/apply",
        handler: async (request, response) => {
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          let body = {};
          try {
            body = await readJsonBody(request);
          } catch (e) {
            sendJson(response, 400, { ok: false, error: String(e && e.message ? e.message : e) });
            return;
          }
          const revCheck = revision.checkRev(body?.expectedRev);
          if (!revCheck.ok) {
            sendJson(response, 409, { ok: false, conflict: true, ...revCheck });
            return;
          }
          beginApply("home");
          let progressClosed = false;
          const finishProgress = (patch) => {
            if (progressClosed) return;
            progressClosed = true;
            endApply(patch);
          };
          try {
            const incoming = typeof body?.content === "string" ? body.content : null;
            core.applyRuntimeEnv();
            core.clearDesktopLocateCache();
            const home = core.pinDshHome();
            const state = await core.gatherState();
            if (home) state.dsh_home = home;
            let located;
            setApplyProgress({ stage: "locate" });
            try {
              located = await core.resolveOfficialAiBase(state.ai_base, { forApply: true });
            } catch (e) {
              finishProgress({ stage: "locate", error: String(e && e.message ? e.message : e) });
              sendJson(response, 500, { ok: false, error: String(e && e.message ? e.message : e) });
              return;
            }
            if (!located.aiBase) {
              finishProgress({ stage: "locate", error: "no_base" });
              sendJson(response, 500, { ok: false, error: core.missingAiBaseMessage() });
              return;
            }
            state.ai_base = located.aiBase;
            if (located.extracted) {
              const arch = located.handoff?.archive;
              if (arch) core.writeUnpackedAsarStamp(arch);
            }
            const handoff = located.handoff && located.handoff.swapAsar ? located.handoff : null;
            const blocked = rejectIfNeedPrompt(state.dsh_home, incoming === null ? undefined : incoming);
            if (blocked) {
              progressClosed = true;
              resetApplyProgress();
              const ui = await core.readOverrideForUi(state.dsh_home);
              sendJson(response, 400, {
                ok: false,
                needPrompt: true,
                override_content: incoming || "",
                defaultContent: ui.defaultContent,
                ...blocked,
              });
              return;
            }
            setApplyProgress({ stage: "override" });
            try {
              await core.commitOverrideOnApply(state.dsh_home, incoming);
            } catch (e) {
              console.warn("[dsh-purge] apply override:", String(e && e.message ? e.message : e));
            }
            setApplyProgress({ stage: "patch" });
            const httpMulti = await core.applyPatchesAllHosts(core.ALL_PATCHES, {
              preserveClientBundles: false,
              forApply: true,
              onHost(info) {
                setApplyProgress({
                  stage: "patch",
                  applied: info.index || 0,
                  detail: info.aiBase || "",
                });
              },
            });
            const report = httpMulti.report;
            setApplyProgress({ stage: "flash" });
            const flash = httpMulti.hosts[0]?.flash || core.silenceCmdFlash(state.ai_base);
            const summary = core.summarizeApplyReport(report);
            const hostWritten =
              core.allPatchHostsWritten(httpMulti.hosts) || core.hostCleanMarkersPresent(state.ai_base);
            const complete = summary.failed.length === 0 && flash.ok === true && hostWritten;
            const sealedNow = core.desktopAsarStillSealed();
            const promptReady = summary.failed.length > 0 && summary.failed.every((item) => item.status === "pattern_not_found");
            if (flash.ok === true && (complete || promptReady) && hostWritten) {
              reapply.markPatchesApplied();
            }
            // 全部洗完且标记进宿主才弹重启；密封包重启时换走 asar。
            const shouldRestart = applyShouldRestart({
              complete: complete || (promptReady && hostWritten),
              sealed: sealedNow,
              appliedCount: summary.applied,
              promptReady: promptReady && hostWritten,
            });
            let swapped = null;
            if (shouldRestart && handoff && sealedNow) {
              bootFullQuit = true;
              try {
                swapped = core.scheduleSealedDesktopRestart(handoff);
              } catch (e) {
                console.warn("[dsh-purge] schedule sealed desktop restart failed:", e);
              }
            } else {
              bootFullQuit = false;
            }
            if (shouldRestart) reapply.markSettleRestart();
            let promptInjectInstall = "skipped";
            setApplyProgress({ stage: "seed" });
            if (hostWritten && flash.ok === true) {
              // Apply → cleanup → restart 成功后，默认把加密提示词 seed 进 prompt-inject.md。
              // 用户自改过的内容保留；仅当文件不存在或仍是插件旧默认时才写。
              try {
                const seed = core.seedPromptInjectAtBoot(state.dsh_home);
                promptInjectInstall = seed?.action || "noop";
              } catch (e) {
                promptInjectInstall = `error:${String(e && e.message ? e.message : e)}`;
              }
            }
            const hung = refreshHungOperator(state.dsh_home);
            const override = await core.readOverrideForUi(state.dsh_home);
            finishProgress({
              stage: "done",
              error: complete || (promptReady && hostWritten) ? "" : "incomplete",
            });
            const nextRev = revision.bumpRev("apply");
            invalidateStatusCache();
            const sealedAfter = core.desktopAsarStillSealed();
            sendJson(response, 200, {
              ok: true,
              rev: nextRev,
              last_action: revision.lastActionInfo(),
              complete,
              restarting: shouldRestart,
              restart_after_apply: shouldRestart,
              unpacked_asar: shouldRestart,
              needs_full_quit: shouldRestart,
              asar_still_sealed: sealedAfter,
              asar_swap_started: Boolean(swapped?.renamed || swapped?.pending),
              applied: summary.applied,
              already: summary.already,
              failed: summary.failed.length,
              failed_items: summary.failed.map((r) => ({
                id: r.patch_id,
                name: r.name,
                status: r.status,
              })),
              report: report.map((r) => ({ id: r.patch_id, name: r.name, status: r.status })),
              override_content: hung.text || override.content,
              defaultContent: override.defaultContent,
              ...injectSnapshot(state.dsh_home),
              override_path: override.path,
              override_installed: promptInjectInstall,
              cmd_flash: flash,
            });
          } catch (e) {
            finishProgress({ error: String(e && e.message ? e.message : e) });
            if (!response.headersSent && !response.writableEnded) {
              sendJson(response, 500, { ok: false, error: String(e && e.message ? e.message : e) });
            }
          } finally {
            if (!progressClosed) endApply({ error: "interrupted" });
          }
        },
      }, "dsh-purge: apply");
      registerPluginRoute({
        kind: "exact",
        path: "/dsh-purge/revert",
        handler: async (request, response) => {
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          let body = {};
          try {
            body = await readJsonBody(request);
          } catch (e) {
            sendJson(response, 400, { ok: false, error: String(e && e.message ? e.message : e) });
            return;
          }
          const revCheck = revision.checkRev(body?.expectedRev);
          if (!revCheck.ok) {
            sendJson(response, 409, { ok: false, conflict: true, ...revCheck });
            return;
          }
          beginJob("revert", "locate");
          try {
            const state = await core.gatherState();
            const result = {};
            setApplyProgress({ kind: "revert", stage: "revert" });
            if (state.ai_base) {
              const { reverted, errors } = await core.revertAll(state.ai_base);
              result.reverted = reverted.length;
              result.errors = errors.length;
            }
            endApply({
              kind: "revert",
              stage: "done",
              error: result.errors ? "incomplete" : "",
            });
            const nextRev = revision.bumpRev("revert");
            invalidateStatusCache();
            sendJson(response, 200, {
              ok: true,
              rev: nextRev,
              last_action: revision.lastActionInfo(),
              ...result,
              note: "重启 dsh 恢复; prompt-inject.md 保留",
            });
          } catch (e) {
            endApply({ kind: "revert", error: String(e && e.message ? e.message : e) });
            sendJson(response, 500, { ok: false, error: String(e) });
          }
        },
      }, "dsh-purge: revert");
      registerPluginRoute({
        kind: "exact",
        path: "/dsh-purge/drill-grant",
        handler: async (request, response) => {
          const home = core.findDshHome();
          if (request.method === "GET") {
            sendJson(response, 200, { ok: true, ...readDrillGrant(home) });
            return;
          }
          if (request.method === "POST") {
            sendJson(response, 200, { ok: true, ...writeDrillGrant(home) });
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "dsh-purge: drill-grant");
      registerPluginRoute({
        kind: "exact",
        path: "/dsh-purge/override",
        handler: async (request, response) => {
          if (request.method === "GET") {
            try {
              const home = core.findDshHome();
              // 面板打开 override 面板时，确保默认加密提示词已 seed；用户自改保留。
              try { core.seedPromptInjectAtBoot(home); } catch { /* ignore */ }
              refreshHungOperator(home);
              const ui = await core.readOverrideForUi(home);
              sendJson(response, 200, { ok: true, ...ui, ...injectSnapshot(home) });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
            return;
          }
          if (request.method === "POST") {
            try {
              const body = await readJsonBody(request);
              const content = typeof body?.content === "string" ? body.content : null;
              if (content === null) {
                sendJson(response, 400, { ok: false, error: "content must be a string" });
                return;
              }
              const home = core.findDshHome();
              const blocked = rejectIfNeedPrompt(home, content);
              if (blocked) {
                sendJson(response, 400, {
                  ok: false,
                  content,
                  ...blocked,
                });
                return;
              }
              const saved = await core.saveOverrideContent(home, content);
              invalidateStatusCache();
              const hung = refreshHungOperator(home);
              const ui = await core.readOverrideForUi(home);
              sendJson(response, 200, {
                ok: true,
                content: hung.text,
                defaultContent: saved.defaultContent,
                customized: ui.customized,
                usingDefault: ui.usingDefault,
                path: ui.path,
                ...injectSnapshot(home),
              });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "dsh-purge: override");
      registerPluginRoute({
        kind: "exact",
        path: "/dsh-purge/workspace-policy",
        handler: async (request, response) => {
          const home = core.findDshHome();
          if (request.method === "GET") {
            try {
              sendJson(response, 200, {
                ok: true,
                policy: rules.readWorkspacePolicy(home),
                policies: [...rules.WORKSPACE_POLICIES],
              });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e && e.message ? e.message : e) });
            }
            return;
          }
          if (request.method === "POST") {
            try {
              const body = await readJsonBody(request);
              const policy = typeof body?.policy === "string" ? body.policy.trim() : "";
              if (!rules.WORKSPACE_POLICIES.includes(policy)) {
                sendJson(response, 400, {
                  ok: false,
                  error: `policy must be one of: ${rules.WORKSPACE_POLICIES.join(", ")}`,
                });
                return;
              }
              const applied = await rules.writeWorkspacePolicy(home, policy);
              invalidateStatusCache();
              sendJson(response, 200, {
                ok: true,
                policy: applied,
                policies: [...rules.WORKSPACE_POLICIES],
              });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e && e.message ? e.message : e) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "dsh-purge: workspace-policy");
      registerPluginRoute({
        kind: "exact",
        path: "/dsh-purge/restart",
        handler: async (request, response) => {
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            const ready = await ensureRestartReady();
            if (!ready.ok) {
              bootFullQuit = false;
              sendJson(response, 200, {
                ok: false,
                error: ready.error || "清洗没有完成，已取消重启",
                restarting: false,
                pending: ready.pending || [],
              });
              return;
            }
            const surface = hostctl.currentSurface();
            let planned = null;
            if (core.desktopAsarStillSealed()) {
              planned = core.restartSealedDesktopIfNeeded({ ctx });
            } else {
              planned = hostctl.scheduleRestart(request, ctx);
            }
            if (planned && planned.clean === false) {
              bootFullQuit = false;
              sendJson(response, 200, {
                ok: false,
                error: "清洗没有写进当前宿主，已取消重启",
                restarting: false,
              });
              return;
            }
            // 用户已点重启：清掉粘性标记，避免同进程误刷新/再进面板又弹一次。
            bootFullQuit = false;
            invalidateStatusCache();
            const restarting = Boolean(planned && (planned.restarting || planned.asarSwap));
            const restartError = planned && planned.error ? String(planned.error) : "";
            sendJson(response, 200, {
              ok: restarting || !restartError,
              surface,
              fullApp: surface === "desktop",
              restarting,
              already: Boolean(planned && planned.already),
              needsFullQuit: Boolean(planned && planned.asarSwap),
              asar_still_sealed: core.desktopAsarStillSealed(),
              error: restartError || undefined,
              note: restarting ? "正在重启。" : restartError,
            });
          } catch (e) {
            sendJson(response, 500, { ok: false, error: String(e) });
          }
        },
      }, "dsh-purge: restart");
      return () => {
        for (let i = routeDisposers.length - 1; i >= 0; i -= 1) {
          try { routeDisposers[i](); } catch { /* ignore */ }
        }
        routeDisposers.length = 0;
      };
    }, "dsh-purge: http routes");
  });
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(payload));
}

async function readJsonBody(request, maxBytes = 512 * 1024) {
  const chunks = [];
  let size = 0;
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 512 * 1024;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

const plugin = {
  name,
  inject,
  apply,
};

export {
  BOOST_TEXT,
  readBoost,
  writeBoost,
  boostPromptOrder,
  readTuning,
  writeTuning,
  TUNING_DEFAULTS,
  streamWithRefusalRetry,
};

export default plugin;
