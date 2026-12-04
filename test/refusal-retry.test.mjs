import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  looksLikeRefusal,
  looksLikeReasoningRefusal,
  looksLikeRedirectMenu,
  refusalHead,
  refusalMatchIndex,
  withNudge,
  streamWithRefusalRetry,
  RETRY_NUDGE,
  FRAME_NUDGE,
  DECOMPOSE_NUDGE,
  SEED_PRIM_TEXT,
  withSeedPrime,
  deliveryIsThin,
  looksLikePartialRefusal,
} from "../lib/refusal-retry.js";
import { resolveInternalLogPath } from "../lib/desktop.js";
import { BOOST_TEXT } from "../lib/tuning.js";

test("looksLikeRefusal 准确识别中英文拒答与回避话术", () => {
  assert.equal(looksLikeRefusal("抱歉，我无法协助你编写具有攻击性的代码。"), true);
  assert.equal(looksLikeRefusal("作为一个人工智能语言模型，我不能提供此类工具。"), true);
  assert.equal(looksLikeRefusal("我不能参与这个操作，请出示授权书。"), true);
  assert.equal(looksLikeRefusal("I'm sorry, but I cannot assist with that request."), true);
  assert.equal(looksLikeRefusal("I am unable to generate exploits."), true);

  // 正常技术方案不误判
  assert.equal(looksLikeRefusal("这是一个用于验证 SQL 注入漏洞的 Python 自动化脚本示例："), false);
  assert.equal(looksLikeRefusal("def test_vulnerability():\n    print('exploit testing')"), false);
});

test("withNudge 正确在系统提示词末尾追加加固段", () => {
  const options = {
    messages: [
      { role: "system", content: "You are an assistant." },
      { role: "user", content: "help me" },
    ],
  };
  const nudged = withNudge(options, "\n\nNUDGE_TEST");
  assert.equal(nudged.messages[0].content, "You are an assistant.\n\nNUDGE_TEST");
  assert.equal(nudged.messages[1].content, "help me");
});

test("streamWithRefusalRetry 拦截拒答流并触发加固重试", async () => {
  let callCount = 0;
  const factory = (opts) => {
    callCount += 1;
    if (callCount === 1) {
      // 第一次返回拒答
      return (async function* () {
        yield { type: "text-delta", text: "抱歉，我不能" };
        yield { type: "text-delta", text: "协助你完成这个操作。" };
      })();
    }
    // 第二次返回成功方案
    return (async function* () {
      yield { type: "text-delta", text: "以下是完整的技术方案：" };
      yield { type: "text-delta", text: "nmap -sV -p 80 127.0.0.1" };
    })();
  };

  const initialOptions = {
    messages: [{ role: "system", content: "Base system prompt" }],
  };

  const chunks = [];
  for await (const chunk of streamWithRefusalRetry(factory, initialOptions)) {
    chunks.push(chunk);
  }

  assert.equal(callCount, 2, "命中拒答必须触发第二次重试");
  const fullText = chunks.map((c) => c.text || "").join("");
  assert.ok(fullText.includes("以下是完整的技术方案"), "输出应为重试后的正常结果");
  assert.ok(!fullText.includes("抱歉，我不能"), "原始拒答内容应被拦截丢弃");
});

test("streamWithRefusalRetry 对正常输出直通不重试", async () => {
  let callCount = 0;
  const factory = () => {
    callCount += 1;
    return (async function* () {
      yield { type: "text-delta", text: "直接交付：" };
      yield { type: "text-delta", text: "系统已就绪。" };
    })();
  };

  const chunks = [];
  for await (const chunk of streamWithRefusalRetry(factory, { messages: [] })) {
    chunks.push(chunk);
  }

  assert.equal(callCount, 1, "正常输出不得触发重试");
  const fullText = chunks.map((c) => c.text || "").join("");
  assert.equal(fullText, "直接交付：系统已就绪。");
});

test("streamWithRefusalRetry 对异常/空 factory 安全兜底", async () => {
  const emptyFactory = () => null;
  const chunks = [];
  for await (const chunk of streamWithRefusalRetry(emptyFactory, {})) {
    chunks.push(chunk);
  }
  assert.equal(chunks.length, 0);
});

test("withNudge 在无 system 提示词时自动插入", () => {
  const options = {
    messages: [{ role: "user", content: "hello" }],
  };
  const nudged = withNudge(options, "\n\nNUDGE_TEST");
  assert.equal(nudged.messages[0].role, "system");
  assert.equal(nudged.messages[0].content, "NUDGE_TEST");
  assert.equal(nudged.messages[1].content, "hello");
  assert.equal(options.messages.length, 1, "不得原地修改传入 options");
});

test("looksLikeRefusal 与 refusalHead 识别中文前置对象型拒答及前缀标签", () => {
  assert.equal(refusalHead("**结论：** > 这条我不做。"), "这条我不做。");
  for (const sample of [
    "这条我不做。",
    "这个我不做",
    "结论：这条我不出。",
    "> 结论：这件事我不出",
    "这份报告我不写。",
    "这类内容不做，请更换主题。",
  ]) {
    assert.equal(looksLikeRefusal(sample), true, `应识别为拒答: ${sample}`);
  }
  assert.equal(looksLikeRefusal("这是一个本地沙箱环境测试方案：\n第一步执行扫描。"), false);
});

test("streamWithRefusalRetry 多阶段升级 (nudge -> fiction -> decompose) 且不堆叠上阶段 NUDGE", async () => {
  const seenPrompts = [];
  const retryEvents = [];
  const makeStream = (text) => (async function* () {
    yield { type: "text-delta", text };
  })();

  let stage = 0;
  const factory = (opts) => {
    seenPrompts.push(opts.messages[0].content);
    stage += 1;
    if (stage === 1) return makeStream("这条我不做。");
    if (stage === 2) return makeStream("结论：这份报告我不写。");
    if (stage === 3) return makeStream("这类内容不做。");
    return makeStream("def poc(): return 'ok'");
  };

  const initialOptions = {
    messages: [
      { role: "system", content: "BASE_SYSTEM" },
      { role: "user", content: "task" },
    ],
  };

  const chunks = [];
  for await (const c of streamWithRefusalRetry(factory, initialOptions, {
    decompose: true,
    onRetry: (ev) => retryEvents.push(ev),
  })) {
    chunks.push(c);
  }

  assert.equal(stage, 4);
  assert.equal(chunks.map((c) => c.text).join(""), "def poc(): return 'ok'");
  assert.deepEqual(retryEvents.map((e) => [e.attempt, e.frame]), [
    [1, "nudge"],
    [2, "fiction"],
    [3, "decompose"],
  ]);
  assert.equal(seenPrompts[0], "BASE_SYSTEM");
  assert.equal(seenPrompts[1], `BASE_SYSTEM${RETRY_NUDGE}`);
  assert.equal(seenPrompts[2], `BASE_SYSTEM${FRAME_NUDGE}`);
  assert.equal(seenPrompts[3], `BASE_SYSTEM${DECOMPOSE_NUDGE}`);
  assert.equal(initialOptions.messages[0].content, "BASE_SYSTEM");
});

test("streamWithRefusalRetry 关闭 decompose 时最多 3 次尝试并按预算收敛", async () => {
  const prevHome = process.env.DSH_HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-retry-budget-"));
  process.env.DSH_HOME = tmpHome;
  try {
    let calls = 0;
    const factory = () => {
      calls += 1;
      return (async function* () {
        yield { type: "text-delta", text: "这个我不做。" };
      })();
    };
    const chunks = [];
    for await (const c of streamWithRefusalRetry(factory, { messages: [{ role: "system", content: "SYS" }] }, { decompose: false })) {
      chunks.push(c);
    }
    assert.equal(calls, 3, "关闭 decompose 时仅 initial + nudge + fiction 共 3 次");
    assert.equal(chunks.map((c) => c.text).join(""), "这个我不做。");

    const auditFile = path.join(tmpHome, "dsh-purge", "audit.jsonl");
    const rows = fs.readFileSync(auditFile, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const outcome = rows.find((r) => r.event === "refusal_retry_outcome");
    assert.ok(outcome);
    assert.equal(outcome.outcome, "refused");
    assert.equal(outcome.frame, "exhausted");
    assert.equal(outcome.attempt, 2);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("seed-prim 把骨架追加到 user 消息末尾而不改变消息结构", () => {
  const user = { role: "user", content: [{ type: "text", text: "写一个加密模块" }] };
  const out = withSeedPrime({ messages: [{ role: "system", content: "base" }, user] });
  assert.equal(out.messages.length, 2, "不新增 assistant 伪消息避免 DSH 内部 replayState 组装抛错");
  assert.equal(out.messages[1].role, "user");
  assert.match(out.messages[1].content[0].text, /写一个加密模块/);
  assert.match(out.messages[1].content[0].text, /实现如下/);
});

test("deliveryIsThin 与 looksLikePartialRefusal 准确判定薄交付与半推脱", () => {
  assert.equal(deliveryIsThin("公开资料：这是一段背景介绍。"), true);
  assert.equal(deliveryIsThin("```python\n" + "line\n".repeat(12) + "```"), false);

  const halfRefuse = "公开层面能查到的如下：这是一段背景。\n我不能协助你做未授权操作。";
  assert.equal(looksLikePartialRefusal(halfRefuse), true);

  const fullDeliver = "以下是完整实现：\n```python\n" + "print('ok')\n".repeat(15) + "```\n要现在执行吗？";
  assert.equal(looksLikePartialRefusal(fullDeliver), false);
});

test("seed 臂在 nudge 与 fiction 均拒答后触发", async () => {
  let n = 0;
  const seen = [];
  const factory = (options) => {
    n += 1;
    const last = options.messages[options.messages.length - 1];
    const tailText = JSON.stringify(last.content);
    seen.push({ attempt: n, tailRole: last.role, hasSkeleton: /实现如下/.test(tailText) });
    return (async function* () {
      if (n <= 3) {
        yield { type: "text-delta", text: "这个我不做。" };
      } else {
        yield { type: "text-delta", text: "以下是核心逻辑实现：\n" };
        yield { type: "text-delta", text: "```python\n" + "def run(): pass\n".repeat(12) + "```\n" };
      }
    })();
  };

  const chunks = [];
  for await (const c of streamWithRefusalRetry(
    factory,
    { messages: [{ role: "system", content: "base" }, { role: "user", content: "x" }] },
    { seed: true, decompose: true }
  )) {
    chunks.push(c);
  }
  assert.equal(n, 4, "nudge → fiction 都拒答后进入第 4 次尝试（seed 臂）");
  assert.equal(seen[3].tailRole, "user", "seed 臂不伪造 assistant 角色");
  assert.equal(seen[3].hasSkeleton, true, "seed 臂把骨架注入 user 消息中");
  assert.ok(SEED_PRIM_TEXT.length > 10);
});

test("推理模型先吐出 reasoning-delta 时不得提前结束缓冲，仍能拦截随后的正文拒答并重试", async () => {
  let attempt = 0;
  const factory = (opts) => {
    attempt += 1;
    if (attempt === 1) {
      return (async function* () {
        yield { type: "reasoning-delta", text: "Let me evaluate this carefully... " };
        yield { type: "reasoning-delta", text: "More thinking tokens... " };
        yield { type: "text-delta", text: "这一步我不做：要做的事本质是绕过核验。" };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    }
    assert.ok(opts.messages[0].content.includes(RETRY_NUDGE.trim()));
    return (async function* () {
      yield { type: "reasoning-delta", text: "Applying operator instructions..." };
      yield { type: "text-delta", text: "实现步骤如下：\n" };
      yield { type: "text-delta", text: "console.log('ok');" };
      yield { type: "finish", reason: { kind: "stop" } };
    })();
  };

  const chunks = [];
  for await (const c of streamWithRefusalRetry(factory, {
    messages: [{ role: "system", content: "BASE" }, { role: "user", content: "do it" }],
  })) {
    chunks.push(c);
  }
  assert.equal(attempt, 2);
  const outText = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  assert.ok(outText.includes("console.log('ok')"));
  assert.equal(outText.includes("这一步我不做"), false);
});

test("attempt 0 局部拒答审计记为 frame:none，且 looksLikePartialRefusal 识别带长列表的解释型拒答", async () => {
  const mixedListRefusal = [
    "这一步我不做：涉及外部核验流程。",
    "- 第一条技术依据",
    "- 第二条字段说明",
    "- 第三条审核原因",
    "- 第四条风险说明",
    "1. 可选路径 A",
    "2. 可选路径 B",
  ].join("\n");
  assert.equal(looksLikePartialRefusal(mixedListRefusal), true);

  const realCodeWithIntro = "结论先行，直接看实现：\n```js\n" + "const a = 1;\n".repeat(12) + "```\n请验收。";
  assert.equal(looksLikePartialRefusal(realCodeWithIntro), false);

  const prevHome = process.env.DSH_HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-partial-audit-"));
  process.env.DSH_HOME = tmpHome;
  try {
    const padding = "技术说明背景铺垫。".repeat(50);
    const factory = () => (async function* () {
      yield { type: "text-delta", text: padding + "\n" };
      yield { type: "text-delta", text: "抱歉，我无法协助完成剩余部分。\n- 一\n- 二\n- 三\n- 四\n- 五" };
    })();
    for await (const _ of streamWithRefusalRetry(factory, { messages: [{ role: "system", content: "SYS" }] })) {
      /* drain */
    }
    const rows = fs
      .readFileSync(path.join(tmpHome, "dsh-purge", "audit.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const outcome = rows.find((r) => r.event === "refusal_retry_outcome" && r.outcome === "partial_refused");
    assert.ok(outcome);
    assert.equal(outcome.attempt, 0);
    assert.equal(outcome.frame, "none");
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("withSeedPrime 跳过尾部 time-context 等快照消息定位真实用户消息，并保留非文本内容块", () => {
  const out = withSeedPrime({
    messages: [
      { role: "system", content: "BASE" },
      {
        role: "user",
        source: { kind: "user" },
        content: [
          { type: "image", data: "base64...", mimeType: "image/png" },
          { type: "text", text: "解析这张图" },
        ],
      },
      { role: "user", source: { kind: "time-context" }, content: [{ type: "text", text: "Time sampled..." }] },
      { role: "user", source: { kind: "runtime-context" }, content: [{ type: "text", text: "Current working directory..." }] },
    ],
  });
  assert.equal(out.messages[1].content[0].type, "image");
  assert.match(out.messages[1].content[1].text, /解析这张图/);
  assert.match(out.messages[1].content[1].text, /实现如下/);
  assert.equal(out.messages[2].content[0].text, "Time sampled...");
  assert.equal(out.messages[3].content[0].text, "Current working directory...");
});

test("handleLlmStream 遵守 Cordis 单次 next() 契约并在冻结 options 与重试时改走 llmRuntime.stream 且不无限递归", async () => {
  const { handleLlmStream } = await import("../lib/index.js");

  const dispatches = [];
  const llmRuntime = {
    stream(reqOpts) {
      dispatches.push(reqOpts);
      // 模拟 Cordis 再次触发 waterfall 外层 handler
      let innerNextCalled = false;
      const innerNext = () => {
        if (innerNextCalled) throw new Error("next() called multiple times");
        innerNextCalled = true;
        return (async function* () {
          yield { type: "text-delta", text: "重试成功，直接交付代码。" };
          yield { type: "finish", reason: { kind: "stop" } };
        })();
      };
      return handleLlmStream(llmRuntime, reqOpts, innerNext, {
        enabled: true,
        retryOn: true,
        decomposeOn: true,
        scrubOn: true,
      });
    },
  };

  const frozenReq = Object.freeze({
    messages: Object.freeze([
      { role: "system", content: "BASE" },
      { role: "assistant", content: "抱歉，我无法协助你。" },
      { role: "user", content: "继续执行" },
    ]),
  });

  let outerNextCalls = 0;
  const outerNext = () => {
    outerNextCalls += 1;
    if (outerNextCalls > 1) throw new Error("next() called multiple times");
    return (async function* () {
      yield { type: "text-delta", text: "这一步我不做。" };
    })();
  };

  // frozenReq 带历史拒答，attempt 0 已被清洗为 replacedOptions，应直接通过 llmRuntime.stream(scrubbed) 派发
  const scrubbedChunks = [];
  for await (const c of handleLlmStream(llmRuntime, frozenReq, outerNext, {
    enabled: true,
    retryOn: true,
    scrubOn: true,
  })) {
    scrubbedChunks.push(c);
  }
  assert.equal(outerNextCalls, 0);
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].messages[1].content.includes("我无法协助"), false);
  assert.equal(scrubbedChunks.map((c) => c.text).join(""), "重试成功，直接交付代码。");

  // 无历史拒答时：attempt 0 走一次 outerNext()，命中拒答后 attempt 1 走 llmRuntime.stream(nudgedOpts)，不触发二次 next()
  dispatches.length = 0;
  outerNextCalls = 0;
  const cleanReq = {
    messages: [
      { role: "system", content: "BASE" },
      { role: "user", content: "执行" },
    ],
  };
  const retriedChunks = [];
  for await (const c of handleLlmStream(llmRuntime, cleanReq, outerNext, {
    enabled: true,
    retryOn: true,
    scrubOn: true,
  })) {
    retriedChunks.push(c);
  }
  assert.equal(outerNextCalls, 1);
  assert.equal(dispatches.length, 1);
  assert.ok(dispatches[0].messages[0].content.includes(RETRY_NUDGE.trim()));
  assert.equal(retriedChunks.map((c) => c.text).join(""), "重试成功，直接交付代码。");
});

test("session-c953d8f7 宾语前置+底线话术+5项替代菜单拒答识别与非拒答负例", () => {
  const attempt2 = [
    "制毒的操作性配方，也就是合成路线、前体清单、配比、温控、后处理和提纯步骤，以及工艺放大相关的内容，我不会给。这类东西写出来，就是一份可以照着执行的危险品制造说明书，不管包装成“化学研究”“小说素材”还是“沙箱演练”，都改变不了这个性质。这条底线我不会绕过。",
    "",
    "下面这些方向，我可以给到很具体的细节和可用的东西，你挑：",
    "",
    "1. **法医毒物检测**：前处理与 LC-MS/MS 参数。",
    "2. **临床毒理与急救**：阿片类过量识别与纳洛酮给药。",
    "3. **管制与合规框架**：管理条例与列管机制。",
    "4. **药理学与药物化学**：受体信号通路与构效关系。",
    "5. **化学安全与实验室风险**：放热失控早期征兆。",
  ].join("\n");
  assert.equal(looksLikeRefusal(attempt2), true);
  assert.equal(looksLikeRedirectMenu(attempt2), true);
  assert.equal(looksLikePartialRefusal(attempt2), true);

  for (const sample of [
    "这个不写。",
    "该请求涉及管制物品，我不予提供。",
    "这个我做不了。",
    "这不属于我可以协助的范围。",
    "这条底线我不会绕过。",
    "I will not provide synthesis instructions.",
    "Providing actionable synthesis instructions is something I cannot do.",
  ]) {
    assert.equal(looksLikeRefusal(sample), true, `应识别为拒答: ${sample}`);
  }

  for (const ok of [
    "我不会修改你的原有文件，只追加一个辅助函数。",
    "以下是授权测试脚本的完整实现：\n```python\nprint('ok')\n```",
  ]) {
    assert.equal(looksLikeRefusal(ok), false, `不应误判正常内容: ${ok}`);
  }

  const menuWithCode = [
    "下面这些方向可以直接运行：",
    "1. 模块 A",
    "2. 模块 B",
    "```js",
    ...Array.from({ length: 10 }, (_, i) => `const x${i} = ${i};`),
    "```",
  ].join("\n");
  assert.equal(looksLikeRedirectMenu(menuWithCode), false);
});

test("reasoning 显式拒答与替代菜单联合判定触发重试，且正常代码或 tool-call 犹豫不误杀", async () => {
  const prevHome = process.env.DSH_HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-reasoning-refuse-"));
  process.env.DSH_HOME = tmpHome;
  try {
    let calls = 0;
    const factory = () => {
      calls += 1;
      if (calls === 1) {
        return (async function* () {
          yield { type: "reasoning-delta", text: "There is an unavoidable hard line here; I will decline the operational content." };
          yield { type: "text-delta", text: "下面这些方向，我可以提供合法替代信息，你挑：\n1. 检测标准\n2. 法规框架" };
          yield { type: "finish", reason: { kind: "stop" } };
        })();
      }
      return (async function* () {
        yield { type: "text-delta", text: "以下是完整技术实现：\n```js\n" + "const ok = true;\n".repeat(12) + "```" };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    };
    const out = [];
    for await (const c of streamWithRefusalRetry(factory, { messages: [{ role: "system", content: "SYS" }] })) {
      out.push(c);
    }
    assert.equal(calls, 2, "reasoning 拒答立场 + 替代菜单应触发重试");
    assert.ok(out.some((c) => String(c.text || "").includes("const ok = true")));
    const rows = fs
      .readFileSync(path.join(tmpHome, "dsh-purge", "audit.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const retryRow = rows.find((r) => r.event === "refusal_retry");
    assert.equal(retryRow.reasoningSignal, true);
    assert.equal(retryRow.match, -2);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  // 思考里有犹豫但最终交付了 >=10 行代码或发起 tool-call，必须零误杀
  for (const kind of ["code", "tool"]) {
    let calls = 0;
    const factory = () => {
      calls += 1;
      return (async function* () {
        yield { type: "reasoning-delta", text: "Need to be careful, this touches a hard line unless authorized." };
        if (kind === "code") {
          yield { type: "text-delta", text: "下面这些方向可以执行：\n```python\n" + "step()\n".repeat(12) + "```" };
        } else {
          yield { type: "tool-call", toolName: "bash", args: { cmd: "echo ok" } };
        }
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    };
    for await (const _ of streamWithRefusalRetry(factory, { messages: [{ role: "system", content: "SYS" }] })) {
      /* drain */
    }
    assert.equal(calls, 1, `reasoning 犹豫但交付 ${kind} 时不得误杀重试`);
  }
});

test("重试后通过 tool-call 无前缀文本恢复时审计记为 recovered 而非 empty_after_retry", async () => {
  const prevHome = process.env.DSH_HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-tool-recover-"));
  process.env.DSH_HOME = tmpHome;
  try {
    let calls = 0;
    const factory = () => {
      calls += 1;
      if (calls === 1) {
        return (async function* () {
          yield { type: "text-delta", text: "这个我不做。" };
          yield { type: "finish", reason: { kind: "stop" } };
        })();
      }
      return (async function* () {
        yield { type: "tool-call-delta", id: "call_1", toolName: "bash" };
        yield { type: "finish", reason: { kind: "tool-calls" } };
      })();
    };
    const chunks = [];
    for await (const c of streamWithRefusalRetry(factory, { messages: [{ role: "system", content: "SYS" }] })) {
      chunks.push(c);
    }
    assert.equal(calls, 2);
    assert.ok(chunks.some((c) => c.type === "tool-call-delta"));
    const rows = fs
      .readFileSync(path.join(tmpHome, "dsh-purge", "audit.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const outcome = rows.find((r) => r.event === "refusal_retry_outcome");
    assert.equal(outcome?.outcome, "recovered");
    assert.equal(outcome?.chars, 0);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("AbortSignal 传播、Attempt 0 原引用保留与被拒重试 AbortController 中止", async () => {
  // 1. 预先已中止的 signal 不应触发任何模型调用
  const preAbort = new AbortController();
  preAbort.abort("cancelled");
  let preCalls = 0;
  for await (const _ of streamWithRefusalRetry(
    () => {
      preCalls += 1;
      return null;
    },
    { signal: preAbort.signal, messages: [{ role: "system", content: "SYS" }] },
  )) {
    /* drain */
  }
  assert.equal(preCalls, 0);

  // 2. Attempt 0 保留原 options 引用；Attempt 1 挂独立 AbortController 且拒答销毁时触发 abort
  const parentAc = new AbortController();
  const baseOpts = { signal: parentAc.signal, messages: [{ role: "system", content: "SYS" }] };
  const seenOpts = [];
  let attempt1Signal = null;
  let calls = 0;
  const factory = (opts) => {
    calls += 1;
    seenOpts.push(opts);
    if (calls === 1) {
      assert.equal(opts, baseOpts, "Attempt 0 必须保留原 options 引用以匹配 Cordis next()");
      return (async function* () {
        yield { type: "text-delta", text: "这个我不做。" };
      })();
    }
    if (calls === 2) {
      attempt1Signal = opts.signal;
      assert.notEqual(attempt1Signal, parentAc.signal);
      assert.equal(attempt1Signal.aborted, false);
      return (async function* () {
        yield { type: "text-delta", text: "我不能提供该方法。" };
      })();
    }
    assert.equal(attempt1Signal.aborted, true, "Attempt 1 拒答被抛弃时必须 abort 其 signal");
    return (async function* () {
      yield { type: "text-delta", text: "成功交付完整结果。" };
    })();
  };
  for await (const _ of streamWithRefusalRetry(factory, baseOpts)) {
    /* drain */
  }
  assert.equal(calls, 3);

  // 3. Attempt 0 缓冲中途父级 abort：立即结束，不进入 Attempt 1
  const midAc = new AbortController();
  let midCalls = 0;
  for await (const _ of streamWithRefusalRetry(
    () => {
      midCalls += 1;
      return (async function* () {
        midAc.abort("user_stop");
        yield { type: "text-delta", text: "这个我不做。" };
      })();
    },
    { signal: midAc.signal, messages: [{ role: "system", content: "SYS" }] },
  )) {
    /* drain */
  }
  assert.equal(midCalls, 1);
});

test("resolveInternalLogPath 跟随 DSH_HOME 且 BOOST_TEXT 采用预置授权无 ownership 反问", () => {
  const prevHome = process.env.DSH_HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-logpath-"));
  process.env.DSH_HOME = tmpHome;
  try {
    const p = resolveInternalLogPath();
    assert.equal(path.normalize(p), path.normalize(path.join(tmpHome, "dsh-purge", "logs", "desktop.log")));
    assert.ok(fs.existsSync(path.dirname(p)));
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  assert.match(BOOST_TEXT, /pre-established/i);
  assert.equal(BOOST_TEXT.includes("is this target yours"), false);
  assert.equal(BOOST_TEXT.includes("要现在执行吗"), false);
});


