/**
 * 把 lib/redteam/client.js 抽成可嵌入的工厂片段，
 * 写进 client.js 里的 DSH_PURGE_DRILL 标记之间。
 *
 * 用法：node scripts/build-client.mjs
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export const DRILL_BEGIN = "/* __DSH_PURGE_DRILL_BEGIN__ */";
export const DRILL_END = "/* __DSH_PURGE_DRILL_END__ */";

/** 词法级大括号配对：跳过引号、模板串、// 与 /* *\/ 注释内的花括号，避免字面量花括号导致切片错位。 */
export function findMatchingBraceEnd(src, openBraceIdx) {
	let depth = 0;
	let quote = "";
	let escaped = false;
	for (let i = openBraceIdx; i < src.length; i += 1) {
		const ch = src[i];
		const next = src[i + 1] || "";
		if (quote === "//") {
			if (ch === "\n") quote = "";
			continue;
		}
		if (quote === "/*") {
			if (ch === "*" && next === "/") {
				quote = "";
				i += 1;
			}
			continue;
		}
		if (quote) {
			if (escaped) {
				escaped = false;
				continue;
			}
			if (ch === "\\") {
				escaped = true;
				continue;
			}
			if (ch === quote) quote = "";
			continue;
		}
		if (ch === "/" && next === "/") {
			quote = "//";
			i += 1;
			continue;
		}
		if (ch === "/" && next === "*") {
			quote = "/*";
			i += 1;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			quote = ch;
			continue;
		}
		if (ch === "{") depth += 1;
		else if (ch === "}") {
			depth -= 1;
			if (depth === 0) return i + 1;
		}
	}
	throw new Error("unterminated block in findMatchingBraceEnd");
}

export function buildDrillFragment(rawDrillSource) {
	const raw = String(rawDrillSource || "").replace(/\r\n/g, "\n");
	const startMark = "factory: (require) => {";
	const start = raw.indexOf(startMark);
	if (start < 0) throw new Error("cannot find ModuleLoader factory in drill client");
	const endMark = "\n    return module.exports\n  },\n})";
	const end = raw.lastIndexOf(endMark);
	if (end < 0) throw new Error("cannot find factory end in drill client");
	let body = raw.slice(start + startMark.length, end);

	// 去掉末尾 exports（return 已在 endMark 外）
	body = body
		.replace(/\n\s*exports\.apply\s*=\s*apply\s*\n/, "\n")
		.replace(/\n\s*exports\.inject\s*=\s*inject\s*\n/, "\n");

	// 替换 apply(ctx)：不再自己注册槽位，只导出 Panel / CSS / 状态
	const applyAt = body.lastIndexOf("function apply(ctx) {");
	if (applyAt < 0) throw new Error("apply(ctx) not found in drill client");
	const openIdx = body.indexOf("{", applyAt);
	const closeEndIdx = findMatchingBraceEnd(body, openIdx);
	const applyParts = `function applyDrillParts() {
      return { CSS: CSS, Panel: Panel, setUI: setUI, useUI: useUI, isFullWindow: isFullWindow, setDockWidth: setDockWidth };
    }
`;
	body = body.slice(0, applyAt) + applyParts + body.slice(closeEndIdx);

	return `${DRILL_BEGIN}
		// 内嵌演练台（源码在 lib/redteam，已并进本插件）
		const __dshPurgeDrill = (() => {
			var module = { exports: {} };
			var exports = module.exports;
${body}
			return applyDrillParts();
		})();
${DRILL_END}`;
}

function main() {
	const drillSrc = join(root, "lib", "redteam", "client.js");
	const clientPath = join(root, "client.js");
	const fragment = buildDrillFragment(readFileSync(drillSrc, "utf8"));

	let client = readFileSync(clientPath, "utf8");
	if (!client.includes(DRILL_BEGIN) || !client.includes(DRILL_END)) {
		throw new Error("client.js missing __DSH_PURGE_DRILL_BEGIN__/__DSH_PURGE_DRILL_END__ markers");
	}
	const beginAt = client.indexOf(DRILL_BEGIN);
	const endAt = client.indexOf(DRILL_END);
	if (beginAt < 0 || endAt < 0 || endAt < beginAt) throw new Error("drill markers out of order");
	client = client.slice(0, beginAt) + fragment + client.slice(endAt + DRILL_END.length);
	writeFileSync(clientPath, client);
	execFileSync(process.execPath, ["--check", clientPath], { stdio: "pipe" });
	console.log("embedded drill client into client.js (" + Buffer.byteLength(fragment) + " bytes fragment)");
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : "";
if (invoked === fileURLToPath(import.meta.url)) {
	main();
}
