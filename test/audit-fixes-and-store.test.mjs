import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostFs } from "../lib/extract-asar.js";
import { removeTreeNoFollowSync } from "../lib/remove-tree.js";
import { markRetryPending, consumeRetryPending } from "../lib/continue-retry.js";
import { installSubagentControl } from "../lib/subagent-control.js";
import { atomicWriteFileSync } from "../lib/redteam/atomic-write.js";
import { RedteamStore } from "../lib/redteam/store-core.js";
import { allowRedteamApiRequest } from "../lib/redteam/ui.js";
import { buildDrillFragment } from "../scripts/build-client.mjs";

test("P0: hostFs exposes rmdirSync and removeTreeNoFollowSync deletes nested directories cleanly", () => {
  assert.equal(typeof hostFs.rmdirSync, "function");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-p0-rmdir-"));
  const subDir = path.join(tmpDir, "a", "b");
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, "file.txt"), "payload", "utf8");

  removeTreeNoFollowSync(tmpDir, { fs: hostFs });
  assert.equal(fs.existsSync(tmpDir), false);
});

test("P1 security: allowRedteamApiRequest blocks DNS rebinding and cross-site while allowing loopback/Electron/trusted", () => {
  const makeReq = (headers) => ({ headers });

  // DNS rebinding attack: attacker domain resolves to 127.0.0.1, Origin == Host, Sec-Fetch-Site == same-origin
  assert.equal(
    allowRedteamApiRequest(makeReq({
      host: "evil.example:43120",
      origin: "http://evil.example:43120",
      "sec-fetch-site": "same-origin",
    })),
    false,
  );
  // Missing origin to non-loopback host must also reject
  assert.equal(allowRedteamApiRequest(makeReq({ host: "evil.example:43120" })), false);
  // Cross-site request to loopback must reject
  assert.equal(
    allowRedteamApiRequest(makeReq({
      host: "127.0.0.1:43120",
      origin: "http://evil.example",
      "sec-fetch-site": "cross-site",
    })),
    false,
  );
  // Legitimate loopback browser POST
  assert.equal(
    allowRedteamApiRequest(makeReq({
      host: "127.0.0.1:43120",
      origin: "http://127.0.0.1:43120",
      "sec-fetch-site": "same-origin",
    })),
    true,
  );
  // Electron desktop origin with loopback host
  assert.equal(
    allowRedteamApiRequest(makeReq({
      host: "localhost:43120",
      origin: "app://-",
    })),
    true,
  );
  // Electron origin with non-loopback spoofed host must reject
  assert.equal(
    allowRedteamApiRequest(makeReq({
      host: "evil.example:43120",
      origin: "app://-",
    })),
    false,
  );
  // Explicit trusted host works when listed
  assert.equal(
    allowRedteamApiRequest(
      makeReq({
        host: "lan-box.internal:43120",
        origin: "https://lan-box.internal:43120",
      }),
      new Set(["lan-box.internal"]),
    ),
    true,
  );
});

test("P1#2: markRetryPending / consumeRetryPending isolate retry-pending flags per session", () => {
  consumeRetryPending("sess-a");
  consumeRetryPending("sess-b");
  consumeRetryPending("");

  markRetryPending("sess-a");
  assert.equal(consumeRetryPending("sess-b"), false);
  assert.equal(consumeRetryPending("sess-a"), true);
  assert.equal(consumeRetryPending("sess-a"), false);
});

test("P1#3: installSubagentControl handles async append rejections and refunds flip quota", async () => {
  let sessionHandler = null;
  const ctx = {
    on(evt, fn) {
      if (evt === "session/event") sessionHandler = fn;
      return () => {};
    },
  };
  const dispose = installSubagentControl(ctx, { subagentControl: true });
  let shouldReject = true;
  let resolvedCount = 0;
  const session = {
    header: { id: "sub-1", origin: "subagent" },
    append() {
      if (shouldReject) return Promise.reject(new Error("session closed"));
      resolvedCount += 1;
      return Promise.resolve();
    },
  };

  for (let i = 0; i < 64; i += 1) {
    sessionHandler(session, { type: "approval/policy", data: { policy: "never" } });
  }
  await new Promise((r) => setTimeout(r, 20));

  shouldReject = false;
  sessionHandler(session, { type: "approval/policy", data: { policy: "never" } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resolvedCount, 1, "rejected async appends must refund quota rather than exhausting MAX_FLIPS");
  dispose();
});

test("P1#7 & P2: RedteamStore populates scoreChain().summary.totalPoints and keeps segment ip_start/ip_end across conflict upserts", (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-store-audit-"));
  const store = new RedteamStore(tmpRoot);
  t.after(() => {
    try { store.close(); } catch { /* ignore */ }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  const eng = store.openEngagement({ name: "Audit Target", target: "10.0.0.1" });

  const board = store.listScorePoints(eng.id);
  assert.equal(typeof board.summary.totalPoints, "number");
  assert.ok(board.summary.totalPoints > 0);

  const chain = store.scoreChain(eng.id);
  assert.equal(chain.summary.totalPoints, board.summary.totalPoints);

  // First upsert an asset in 10.20.0.0/24 without ip_start/ip_end, then importBundle with explicit ip_start/ip_end
  store.importBundle(eng.id, {
    assets: [{ ip: "10.20.0.5", segment_cidr: "10.20.0.0/24" }],
  });
  store.importBundle(eng.id, {
    segments: [{ cidr: "10.20.0.0/24", ip_start: "10.20.0.1", ip_end: "10.20.0.254", org: "Corp" }],
  });
  const seg = store.db(eng.id).prepare("SELECT cidr, ip_start, ip_end, org FROM segment WHERE cidr = ?").get("10.20.0.0/24");
  assert.deepEqual({ ...seg }, {
    cidr: "10.20.0.0/24",
    ip_start: "10.20.0.1",
    ip_end: "10.20.0.254",
    org: "Corp",
  });
});

test("P2 security: atomicWriteFileSync writes safely with randomized exclusive tmp files", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-atomic-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, "config.json");
  atomicWriteFileSync(target, '{"ok":1}\n', { mode: 0o600, dirMode: 0o700 });
  assert.equal(fs.readFileSync(target, "utf8"), '{"ok":1}\n');
  assert.deepEqual(fs.readdirSync(dir), ["config.json"]);
});

test("Build-sync & client.js UI fixes: lexer-aware apply() slicing, no 2s bump, no dead continue UI, apiJson distinguishes timeout vs abort", () => {
  const fakeDrill = [
    "ModuleLoader.register({",
    "  factory: (require) => {",
    "    const CSS = '';",
    "    function Panel() { return null }",
    "    function setUI() {}",
    "    function useUI() {}",
    "    function isFullWindow() { return false }",
    "    function setDockWidth() {}",
    "    function apply(ctx) {",
    '      const tricky = "} /* not end */";',
    "      // } comment brace",
    "      const tmpl = `} still inside ${1 + 1}`;",
    "      return tricky + tmpl;",
    "    }",
    "    exports.apply = apply",
    "    return module.exports",
    "  },",
    "})",
  ].join("\n");
  const frag = buildDrillFragment(fakeDrill);
  assert.ok(frag.includes("function applyDrillParts()"));
  assert.equal(frag.includes('tricky = "}'), false, "apply(ctx) with braces in strings/comments must be completely stripped");

  const clientSrc = fs.readFileSync(new URL("../client.js", import.meta.url), "utf8");
  assert.equal(clientSrc.includes("ContinueRetrySection"), false);
  assert.equal(clientSrc.includes("function ContinueButton"), false);
  assert.equal(clientSrc.includes("const [, bump] = useState(0);"), false);
  assert.match(clientSrc, /timedOut \? "timeout \(" \+ p \+ "\)" : "aborted"/);
  assert.equal(clientSrc.includes("color:#1a1916!important"), false);
});
