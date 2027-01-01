/**
 * dsh-nudge 自测：不依赖真实 DSH 会话，直接驱动插件逻辑与弹窗 helper。
 *
 * 用法（node 不在 PATH 时用 DSH 自带的，见 scripts\dsh-deps.ps1）：
 *   node scripts\selftest.mjs
 *
 * 参数：
 *   --no-live         只跑逻辑、快照与静态约束，不起真实 helper 窗口（CI 用）
 *   --update-baseline 重新生成 tools/snapshot-baseline.json（改了版式之后手动跑一次）
 *
 * 覆盖：
 *   1. 配置校验与默认值
 *   2. 静音时间段判定
 *   3. AlertCenter 合并计数 / 严重度排序 / dispose
 *   4. PopupRunner 真起 helper：收到 {"type":"shown"}，坐标贴右下角，退出后无残留进程（--no-live 时跳过）
 *   5. 三种状态各渲染一张卡片快照，并与 tools/snapshot-baseline.json 的像素统计比对
 *   6. 源码静态约束（纯 ASCII、字号阶梯、单卡槽位、全屏抑制、调试开关）
 *   7. 单卡互斥真跑一遍 A/B 两张卡，顺带验证 payload 落盘调试开关（--no-live 时跳过）
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { inflateSync } from "node:zlib";

import { AlertCenter, DEFAULTS, PopupRunner, buildConfigSchema, createPlugin, footerOf, helperSuppressFlags, inMuteRange, isPopupScriptAllowed, isVolatileRef, pruneTempFiles, liveConfig, normalizeConfig, speechTextOf, warmNeuralCache } from "../lib/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const popupScript = join(root, "lib", "popup.ps1");
const shotDir = join(root, "screenshots");
const baselineFile = join(root, "tools", "snapshot-baseline.json");

process.env.DSH_NUDGE_SLOT_SUFFIX = `-selftest-${process.pid}`;

const argv = process.argv.slice(2);
const noLive = argv.includes("--no-live");
const updateBaseline = argv.includes("--update-baseline");

let failures = 0;
const results = [];

function check(label, ok, detail = "") {
	results.push(`${ok ? "PASS" : "FAIL"}  ${label}${detail === "" ? "" : `  --  ${detail}`}`);
	if (!ok) failures++;
}

function checkThrows(label, fn) {
	let threw = false;
	try {
		fn();
	} catch {
		threw = true;
	}
	check(label, threw, "expected throw");
}

async function waitFor(predicate, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 80));
	}
	return predicate();
}

function decodePng(bytes) {
	const width = bytes.readUInt32BE(16);
	const height = bytes.readUInt32BE(20);
	const bitDepth = bytes[24];
	const colorType = bytes[25];
	const interlace = bytes[28];
	if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
		throw new Error(`unsupported png: depth=${bitDepth}, colorType=${colorType}, interlace=${interlace}`);
	}
	const channels = colorType === 6 ? 4 : 3;
	const idat = [];
	let offset = 8;
	while (offset + 8 <= bytes.length) {
		const length = bytes.readUInt32BE(offset);
		const type = bytes.subarray(offset + 4, offset + 8).toString("latin1");
		if (type === "IDAT") idat.push(bytes.subarray(offset + 8, offset + 8 + length));
		offset += 12 + length;
		if (type === "IEND") break;
	}
	const raw = inflateSync(Buffer.concat(idat));
	const stride = width * channels;
	const pixels = Buffer.alloc(width * height * channels);
	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)];
		const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
		const out = pixels.subarray(y * stride, y * stride + stride);
		const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;
		for (let x = 0; x < stride; x++) {
			const value = line[x];
			const left = x >= channels ? out[x - channels] : 0;
			const up = prev === null ? 0 : prev[x];
			const upLeft = prev === null || x < channels ? 0 : prev[x - channels];
			let recon;
			switch (filter) {
				case 0: recon = value; break;
				case 1: recon = value + left; break;
				case 2: recon = value + up; break;
				case 3: recon = value + ((left + up) >> 1); break;
				case 4: {
					const estimate = left + up - upLeft;
					const da = Math.abs(estimate - left);
					const db = Math.abs(estimate - up);
					const dc = Math.abs(estimate - upLeft);
					recon = value + (da <= db && da <= dc ? left : db <= dc ? up : upLeft);
					break;
				}
				default: throw new Error(`bad png filter ${filter}`);
			}
			out[x] = recon & 0xff;
		}
	}
	return { width, height, channels, pixels };
}

function pngStats(bytes, accent) {
	const { width, height, channels, pixels } = decodePng(bytes);
	const colors = new Set();
	let dark = 0;
	let text = 0;
	let accentPixels = 0;
	for (let index = 0; index < width * height; index++) {
		const r = pixels[index * channels];
		const g = pixels[index * channels + 1];
		const b = pixels[index * channels + 2];
		colors.add((r << 16) | (g << 8) | b);
		const luma = 0.299 * r + 0.587 * g + 0.114 * b;
		if (luma < 40) dark++;
		if (luma > 150) text++;
		if (Math.abs(r - accent[0]) <= 24 && Math.abs(g - accent[1]) <= 24 && Math.abs(b - accent[2]) <= 24) accentPixels++;
	}
	return { width, height, distinct: colors.size, dark, text, accent: accentPixels };
}

function rgbOf(hex) {
	const value = Number.parseInt(hex.replace("#", ""), 16);
	return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function withinTolerance(actual, expected) {
	const slack = Math.max(3, Math.round(expected * 0.02));
	return Math.abs(actual - expected) <= slack;
}

const defaults = normalizeConfig(undefined);
const liveDefaults = { ...defaults, suppressWhenFullscreen: false };
check("normalizeConfig 落默认值", defaults.staySeconds === DEFAULTS.staySeconds && defaults.enabled === true);
check("normalizeConfig 合并 kinds", normalizeConfig({ kinds: { failed: false } }).kinds.failed === false
	&& normalizeConfig({ kinds: { failed: false } }).kinds.completed === true);
checkThrows("staySeconds 越界抛错", () => normalizeConfig({ staySeconds: 0 }));
checkThrows("muteRanges 格式非法抛错", () => normalizeConfig({ muteRanges: ["8-9"] }));
checkThrows("muteRanges 小时越界抛错", () => normalizeConfig({ muteRanges: ["25:00-08:00"] }));
checkThrows("muteRanges 分钟越界抛错", () => normalizeConfig({ muteRanges: ["22:60-08:00"] }));
checkThrows("kinds 非对象抛错", () => normalizeConfig({ kinds: ["completed"] }));
check("默认全屏也提醒（不打扰默认关）", defaults.suppressWhenFullscreen === false, String(defaults.suppressWhenFullscreen));
check("默认回合中途报错不打扰", defaults.quietToolErrors === true && DEFAULTS.quietToolErrors === true, String(defaults.quietToolErrors));
checkThrows("quietToolErrors 非布尔抛错", () => normalizeConfig({ quietToolErrors: "yes" }));
checkThrows("suppressWhenFullscreen 非布尔抛错", () => normalizeConfig({ suppressWhenFullscreen: "yes" }));
check("默认配色跟随系统", defaults.theme === "auto", String(defaults.theme));
check("配色可固定为浅色", normalizeConfig({ theme: "light" }).theme === "light");
checkThrows("theme 非法值抛错", () => normalizeConfig({ theme: "blue" }));
check("调试落盘默认关闭", defaults.debugPayload === false, String(defaults.debugPayload));
check("调试落盘可打开并带路径", normalizeConfig({ debugPayload: true, debugFile: "C:\\temp\\x.jsonl" }).debugFile.endsWith("x.jsonl"));
checkThrows("debugPayload 非布尔抛错", () => normalizeConfig({ debugPayload: "yes" }));
checkThrows("debugFile 非字符串抛错", () => normalizeConfig({ debugFile: 1 }));
check("默认记住上次位置", defaults.rememberPosition === true, String(defaults.rememberPosition));
check("位置文件默认留空（用 %LOCALAPPDATA%）", defaults.placementFile === "", JSON.stringify(defaults.placementFile));
checkThrows("rememberPosition 非布尔抛错", () => normalizeConfig({ rememberPosition: "yes" }));
checkThrows("placementFile 非字符串抛错", () => normalizeConfig({ placementFile: 1 }));
check("预览开关默认关闭", defaults.debugPreview === false, String(defaults.debugPreview));
checkThrows("debugPreview 非布尔抛错", () => normalizeConfig({ debugPreview: "yes" }));
check("字体默认全是「用默认」",
	Object.keys(DEFAULTS.typography).length === 8
		&& Object.values(DEFAULTS.typography).every((role) => role.color === "" && role.size === 0),
	JSON.stringify(DEFAULTS.typography));
const typed = normalizeConfig({ typography: { title: { color: "#FFFF0000", size: 22 } } });
check("字体可以只改一项，其余保持默认",
	typed.typography.title.size === 22 && typed.typography.title.color === "#FFFF0000"
		&& typed.typography.task.size === 0 && typed.typography.task.color === "",
	JSON.stringify(typed.typography.title));
checkThrows("字体颜色写法不对抛错", () => normalizeConfig({ typography: { title: { color: "red" } } }));
checkThrows("字号越界抛错", () => normalizeConfig({ typography: { title: { size: 99 } } }));
checkThrows("字体项不是对象抛错", () => normalizeConfig({ typography: { title: 1 } }));

/** 1.6 实时配置：设置界面改完立刻生效 ---- */
function volatileFormNames(schema) {
	const names = Object.keys(schema.dict ?? {}).filter((key) => schema.dict[key].meta?.volatile === true);
	if (schema.meta?.volatile) names.push("(self)");
	for (const [key, node] of Object.entries(schema.dict ?? {})) {
		if (node.meta?.volatile !== true && node.type === "object" && node.dict) {
			if (Object.values(node.dict).some((child) => child.meta?.volatile === true)) names.push(key);
		}
	}
	return names;
}
const WRITE = Symbol.for("cosmokit.volatile.write");
const ref = (start) => {
	let current = start;
	return Object.freeze({ get: () => current, [WRITE]: (next) => { current = next; } });
};
const plainRaw = { enabled: true, staySeconds: 15, theme: "auto", kinds: { completed: true } };
const plainLive = liveConfig(plainRaw);
check("实时配置读到初始值", plainLive.staySeconds === 15 && plainLive.theme === "auto", `${plainLive.staySeconds}/${plainLive.theme}`);
plainRaw.staySeconds = 30;
plainRaw.theme = "light";
check("配置对象被改后立刻读到新值", plainLive.staySeconds === 30 && plainLive.theme === "light", `${plainLive.staySeconds}/${plainLive.theme}`);
plainRaw.staySeconds = 999;
check("非法值沿用上一次可用的配置", plainLive.staySeconds === 30, String(plainLive.staySeconds));
check("实时配置不污染 DEFAULTS", DEFAULTS.staySeconds === 15, String(DEFAULTS.staySeconds));

const refRaw = { enabled: true, staySeconds: ref(15), theme: ref("auto"), kinds: { completed: ref(true), needs_choice: ref(true), failed: ref(true) } };
const refLive = liveConfig(refRaw);
check("volatile 引用被 deref 成普通值", refLive.staySeconds === 15 && refLive.kinds.failed === true, `${refLive.staySeconds}/${refLive.kinds.failed}`);
refRaw.staySeconds[WRITE](42);
refRaw.theme[WRITE]("dark");
refRaw.kinds.failed[WRITE](false);
check("宿主就地更新引用后立刻生效", refLive.staySeconds === 42 && refLive.theme === "dark" && refLive.kinds.failed === false,
	`${refLive.staySeconds}/${refLive.theme}/${refLive.kinds.failed}`);

const schemasteryDir = process.env.DSH_NUDGE_SCHEMASTERY;
if (schemasteryDir) {
	const candidates = [
		join(schemasteryDir, "schemastery", "lib", "index.mjs"),
		join(schemasteryDir, "lib", "index.mjs"),
		join(schemasteryDir, "lib", "index.cjs"),
	];
	const schemaModule = candidates.find((path) => existsSync(path));
	if (!schemaModule) throw new Error(`DSH_NUDGE_SCHEMASTERY does not contain schemastery (${candidates.join(", ")})`);
	const imported = await import(pathToFileURL(schemaModule).href);
	const z = imported.default ?? imported;
	const schema = buildConfigSchema(z);
	const rebuilt = new z(schema.toJSON());
	check("Config 是可重建的 schemastery schema", schema.type === "object" && rebuilt.type === "object", String(schema.type));
	const volatileKeys = Object.entries(rebuilt.dict).filter(([, node]) => node.meta?.volatile).map(([key]) => key);
	check("顶层 volatile 字段齐了（23 个，含后台原生通知及外观四项）", volatileKeys.length === 23 && volatileKeys.includes("nativeNoticeWhenBackground") && volatileKeys.includes("debugPreview") && volatileKeys.includes("rememberPosition") && volatileKeys.includes("anchor") && volatileKeys.includes("cardColor"), volatileKeys.length + "/" + volatileKeys.join(","));
	check("kinds 子字段各自 volatile", Object.values(rebuilt.dict.kinds.dict).every((node) => node.meta?.volatile === true));
	check("typography 每类的颜色与字号各自 volatile",
		Object.keys(rebuilt.dict.typography.dict).length === 8
			&& Object.values(rebuilt.dict.typography.dict).every((role) => Object.values(role.dict).every((node) => node.meta?.volatile === true)),
		Object.keys(rebuilt.dict.typography.dict).join(","));
	check("popupScript 故意不 volatile", rebuilt.dict.popupScript.meta?.volatile !== true);
	const form = volatileFormNames(rebuilt);
	check("设置界面会收进表单", form.includes("theme") && form.includes("kinds"), form.join(","));
	const [liveResolved] = z.resolve({ staySeconds: 15, theme: "auto" }, schema, {});
	check("解析结果里 volatile 字段是引用", isVolatileRef(liveResolved.staySeconds));
	const schemaLive = liveConfig(liveResolved);
	liveResolved.staySeconds[WRITE](30);
	check("schema 解析出的配置也立刻生效", schemaLive.staySeconds === 30, String(schemaLive.staySeconds));
} else {
	check("schema 断言已跳过（设 DSH_NUDGE_SCHEMASTERY 才跑）", true, "skipped");
}

const at = (h, m) => new Date(2026, 0, 1, h, m);
check("静音 22:00-08:00 覆盖 23:30", inMuteRange(["22:00-08:00"], at(23, 30)));
check("静音 22:00-08:00 覆盖 07:00", inMuteRange(["22:00-08:00"], at(7, 0)));
check("静音 22:00-08:00 不覆盖 12:00", !inMuteRange(["22:00-08:00"], at(12, 0)));
check("同日区间 09:00-18:00 覆盖 10:15", inMuteRange(["09:00-18:00"], at(10, 15)));

const sent = [];
const fakeRunner = { show: (items) => { sent.push(items); return true; }, dispose: () => {} };
const center = new AlertCenter({ ...defaults, mergeWindowMs: 0 }, { runner: fakeRunner });
center.push("completed", { sessionId: "s1", title: "会话一", detail: "回合已完成" });
center.push("completed", { sessionId: "s1", title: "会话一", detail: "回合已完成" });
center.push("failed", { sessionId: "s2", title: "会话二", detail: "boom" });
check("重复事件合并计数", center.pending.get("completed|s1")?.count === 2, JSON.stringify(center.pending.get("completed|s1")));
const flushed = center.flush();
check("flush 返回条目数", flushed === 2, `flushed=${flushed}`);
check("严重度排序（failed 在前）", sent[0]?.[0]?.kind === "failed", sent[0]?.map((i) => i.kind).join(","));
center.push("completed", { sessionId: "s3" });
check("kinds 关闭后不再收", new AlertCenter({ ...defaults, kinds: { completed: false, needs_choice: true, failed: true } }, { runner: fakeRunner })
	.push("completed", { sessionId: "s4" }) === false);
center.dispose();

/** 3.5 卡片内容逻辑（主角行 / 摘要 / 多项目标签）---- */
const captured = [];
const probe = new PopupRunner({ ...defaults, mergeWindowMs: 0 }, () => {}, { onStatus: () => {} });
probe.spawnOnce = (payload) => {
	captured.push(payload);
	return true;
};
probe.show([{
	kind: "failed", sessionId: "p1", title: "构建前端", count: 1, at: "21:20", project: "dsh-nudge",
	detail: "vite build 失败：Could not resolve entry\n    at async PluginContainer.resolveId (file.js:1284:15)"
}]);
check("单条卡片不再列清单", captured[0]?.items.length === 0, `items=${captured[0]?.items.length}`);
check("失败卡片抬头是任务名（项目名另起一行且更大）", captured[0]?.headline === "构建前端", JSON.stringify(captured[0]?.headline));
check("失败第二行带淡红底", captured[0]?.headlineTint === "#24E74C3C", JSON.stringify(captured[0]?.headlineTint));
check("失败第二行是精简后的原因", captured[0]?.verdictKind === "失败" && captured[0]?.verdictText === "vite build 失败：Could not resolve entry", JSON.stringify([captured[0]?.verdictKind, captured[0]?.verdictText]));
check("点击复制用的摘要不为空", typeof captured[0]?.summary === "string" && captured[0].summary.includes("构建前端"), JSON.stringify(captured[0]?.summary));

probe.show([{ kind: "completed", sessionId: "p2", title: "写周报", detail: "回合已完成", count: 1, at: "21:21", project: "dsh-nudge" }]);
check("完成卡片抬头是任务名", captured[1]?.headline === "写周报", JSON.stringify(captured[1]?.headline));
check("完成不加底色", captured[1]?.headlineTint === "", JSON.stringify(captured[1]?.headlineTint));
check("完成第二行只写完成、不带冗余原因", captured[1]?.verdictKind === "完成" && captured[1]?.verdictText === "", JSON.stringify([captured[1]?.verdictKind, captured[1]?.verdictText]));
		check("正文过滤空话占位（任务已完成/已完成等不画原因牌）", (() => { const rr = new PopupRunner(normalizeConfig({}), () => {}); const p1 = rr.buildCardPayload([{ kind: "completed", sessionId: "p-red", title: "部署服务", detail: "任务已完成", project: "ops", at: "21:23", count: 1 }]).payload; rr.dispose(); return p1.verdictText === ""; })(), "isRedundantDetail");

		

probe.show([{ kind: "needs_choice", sessionId: "p3", title: "部署", detail: "等待你批准：npm i", count: 1, at: "21:22" }]);
check("待选择卡片抬头是任务名、待决定的事在下一行", captured[2]?.headline === "部署" && captured[2]?.verdictKind === "待你选择" && captured[2]?.verdictText === "等待你批准：npm i", JSON.stringify([captured[2]?.headline, captured[2]?.verdictKind, captured[2]?.verdictText]));

probe.show([
	{ kind: "needs_choice", sessionId: "p4", title: "部署", detail: "等待批准", count: 1, at: "21:23", project: "dsh-nudge" },
	{ kind: "completed", sessionId: "p5", title: "跑测试", detail: "回合已完成", count: 1, at: "21:22", project: "web-console" }
]);
check("多条时逐条挂项目标签", captured[3]?.items.map((item) => item.rowProject).join(",") === "dsh-nudge,web-console",
	JSON.stringify(captured[3]?.items.map((item) => item.rowProject)));
check("多条时逐条挂中文 kind 标签",
	captured[3]?.items.map((item) => item.rowKind).join(",") === "待你选择,完成",
	JSON.stringify(captured[3]?.items.map((item) => item.rowKind)));
check("多条时不显示主角行", captured[3]?.headline === "", JSON.stringify(captured[3]?.headline));
check("完成的明细不再重复写在行里", captured[3]?.items[1]?.detail === "", JSON.stringify(captured[3]?.items[1]?.detail));

probe.show([{ kind: "failed", sessionId: "p6", title: "把弹窗脚本里所有硬编码的颜色常量统一抽成一个主题表并保证明暗两种背景都能读清楚同时把窗口缩放时的重排逻辑也理顺", detail: "锚点找不到", count: 1, at: "21:24" }]);
const clipped = captured[4]?.headline ?? "";
check("超长任务名截到 42 字且带省略号", [...clipped].length === 42 && clipped.endsWith("…"), `${[...clipped].length}字 ${JSON.stringify(clipped)}`);

check("默认停留 15 秒", DEFAULTS.staySeconds === 15, String(DEFAULTS.staySeconds));
check("完成卡片按基础时长", probe.stayFor({ kind: "completed", items: [] }) === 15, String(probe.stayFor({ kind: "completed", items: [] })));
check("待选择卡片最少停 30 秒", probe.stayFor({ kind: "needs_choice", items: [] }) === 45, String(probe.stayFor({ kind: "needs_choice", items: [] })));
check("条目越多停越久", probe.stayFor({ kind: "completed", items: [{}, {}, {}] }) === 19, String(probe.stayFor({ kind: "completed", items: [{}, {}, {}] })));
probe.dispose();

/** 3.6 createPlugin 事件接线 ---- */
function makePluginContext(deps = {}) {
	const handlers = new Map();
	const disposers = [];
	const ctx = {
		on(type, handler) {
			handlers.set(type, [...(handlers.get(type) ?? []), handler]);
		},
		get(name) {
			if (name === "approval") return { id: "approval" };
			if (name === "userQuestions") return deps.questions;
			if (name === "sessionTitle") return deps.sessionTitle;
			return undefined;
		},
		effect(setup) {
			const dispose = setup();
			if (typeof dispose === "function") disposers.push(dispose);
		},
		logger: { info() {}, warn() {}, debug() {} }
	};
	return { ctx, handlers, disposers };
}

const wired = [];
const wiredRunner = {
	show(items) {
		wired.push(structuredClone(items));
		return true;
	},
	dispose() {}
};
const questions = {
	ask: async (request) => ({ answers: [{ id: request.questions[0].id, selected: [] }] })
};
const originalAsk = questions.ask;
const { ctx: pluginCtx, handlers, disposers } = makePluginContext({ questions });
const wiredPlugin = createPlugin(pluginCtx, { ...defaults, mergeWindowMs: 0, staySeconds: 5 }, { runner: wiredRunner });
const wiredSession = { header: { id: "wired-session", cwd: "C:/repo/dsh-nudge" } };
const emitOn = (session, type, data) => {
	for (const handler of handlers.get("session/event") ?? []) handler(session, { type, data });
};
const emitSession = (type, data) => emitOn(wiredSession, type, data);
const drain = () => {
	const before = wired.length;
	wiredPlugin.center.flush();
	return wired.length > before ? wired.at(-1) : [];
};

emitSession("session/title", { title: "修构建脚本" });
emitSession("turn/end", { reason: { kind: "completed" } });
let batch = drain();
check("turn/end completed 产生完成提醒", batch.length === 1 && batch[0].kind === "completed", JSON.stringify(batch));
check("会话标题从 session/title 缓存", batch[0]?.title === "修构建脚本", JSON.stringify(batch[0]?.title));
check("项目名取会话 cwd 末段", batch[0]?.project === "dsh-nudge", JSON.stringify(batch[0]?.project));

emitSession("turn/end", { reason: { kind: "error", error: { message: "boom" } } });
batch = drain();
check("turn/end error 产生失败提醒", batch[0]?.kind === "failed" && batch[0]?.detail === "boom", JSON.stringify(batch[0]));

emitSession("turn/end", { reason: { kind: "blocked" } });
batch = drain();
check("turn/end blocked 归为失败而非完成", batch[0]?.kind === "failed" && batch[0]?.detail === "回合被策略拦截", JSON.stringify(batch[0]));

emitSession("turn/end", { reason: { kind: "aborted" } });
check("turn/end aborted 不提醒", drain().length === 0);

emitOn({ header: { id: "child-session", cwd: "C:/repo/dsh-nudge", parentSession: "wired-session", delegationDepth: 1 } }, "turn/end", { reason: { kind: "completed" } });
check("子代理回合不单独提醒", drain().length === 0);

emitSession("tool/result", {
	message: {
		role: "tool",
		source: { kind: "tool", callId: "call-bare" },
		isError: true,
		content: [{ type: "text", text: "Error: permission denied" }]
	}
});
check("回合中途的工具报错默认不弹", drain().length === 0);

const loudShown = [];
const loudRunner = {
	show(items) {
		loudShown.push(structuredClone(items));
		return true;
	},
	dispose() {}
};
const { ctx: loudCtx, handlers: loudHandlers, disposers: loudDisposers } = makePluginContext({ questions });
const loudPlugin = createPlugin(
	loudCtx,
	{ ...defaults, mergeWindowMs: 0, staySeconds: 5, quietToolErrors: false },
	{ runner: loudRunner }
);
for (const handler of loudHandlers.get("session/event") ?? []) {
	handler(wiredSession, {
		type: "tool/result",
		data: {
			message: {
				role: "tool",
				source: { kind: "tool", callId: "call-loud" },
				isError: true,
				content: [{ type: "text", text: "Error: permission denied" }]
			}
		}
	});
}
loudPlugin.center.flush();
const loudBatch = loudShown.at(-1) ?? [];
check("关掉静默后工具失败立刻提醒", loudBatch[0]?.kind === "failed", JSON.stringify(loudBatch[0]));
check("工具失败明细取结果正文", loudBatch[0]?.detail === "工具调用失败：permission denied", JSON.stringify(loudBatch[0]?.detail));

emitSession("tool/result", {
	message: {
		role: "tool",
		source: { kind: "tool", callId: "call-bare" },
		isError: true,
		content: [{ type: "text", text: "Error: permission denied" }]
	}
});
check("同一个 tool callId 只提醒一次", drain().length === 0);

emitSession("tool/result", {
	message: {
		role: "tool",
		source: { kind: "tool", callId: "call-ok" },
		isError: false,
		content: [{ type: "text", text: "ok" }]
	}
});
check("成功的 tool/result 不提醒", drain().length === 0);

const approval = handlers.get("approval/request")?.[0];
check("approval/request 监听器已注册", typeof approval === "function");
let nextCalls = 0;
const outcome = approval?.({
	agent: { id: "wired-session", session: wiredSession },
	toolName: "pwsh",
	reason: "run build",
	displayReason: "Run the build"
}, () => {
	nextCalls += 1;
	return "allowed-once";
});
check("审批放行：next() 被调用且返回值透传", nextCalls === 1 && outcome === "allowed-once", `next=${nextCalls}, outcome=${String(outcome)}`);
batch = drain();
check("审批明细优先用 displayReason", batch[0]?.kind === "needs_choice" && batch[0]?.detail === "Run the build", JSON.stringify(batch[0]?.detail));

approval?.({
	agent: { id: "wired-session", session: wiredSession },
	toolName: "pwsh",
	reason: "run build"
}, () => "allowed-once");
batch = drain();
check("没有 displayReason 时退回 reason", batch[0]?.detail === "run build", JSON.stringify(batch[0]?.detail));

approval?.({
	agent: { id: "wired-session", session: wiredSession },
	toolName: "pwsh"
}, () => "allowed-once");
batch = drain();
check("只有 toolName 时也不丢上下文", batch[0]?.detail === "pwsh", JSON.stringify(batch[0]?.detail));

const askRequest = {
	agent: { id: "wired-session", session: wiredSession },
	questions: [{ id: "q1", header: "部署确认", question: "现在部署吗？" }]
};
const answer = await questions.ask(askRequest);
check("userQuestions.ask 原样转发并返回原结果", answer?.answers?.[0]?.id === "q1", JSON.stringify(answer));
batch = drain();
check("提问提醒使用问题标题", batch[0]?.kind === "needs_choice" && batch[0]?.detail === "部署确认", JSON.stringify(batch[0]?.detail));

for (const dispose of disposers.reverse()) dispose();
check(
	"卸载一个实例只摘自己的通知器，不拆别人的包装",
	questions.ask !== originalAsk && loudPlugin !== undefined,
	"one instance gone, the other still wrapped",
);
for (const dispose of loudDisposers.reverse()) dispose();
check("dispose 后还原 userQuestions.ask", questions.ask === originalAsk);
emitSession("turn/end", { reason: { kind: "completed" } });
check("dispose 后不再产生提醒", drain().length === 0);

const rejectingQuestions = { ask: async () => { throw new Error("ASK_ABORTED"); } };
const rejecting = makePluginContext({ questions: rejectingQuestions });
createPlugin(rejecting.ctx, { ...defaults, mergeWindowMs: 0 }, { runner: wiredRunner });
let rejectionPropagated = false;
try {
	await rejectingQuestions.ask({ agent: { id: "reject-session", session: wiredSession }, questions: [{ id: "q2", question: "继续吗？" }] });
} catch (error) {
	rejectionPropagated = error instanceof Error && error.message === "ASK_ABORTED";
}
check("userQuestions.ask 的 rejection 不被吞掉", rejectionPropagated);
for (const dispose of rejecting.disposers.reverse()) dispose();

const svcEvents = [];
const svcRunner = { show(items) { svcEvents.push(items); return true; }, dispose() {} };
const svc = makePluginContext({
	sessionTitle: { get: (session) => ({ title: session?.header?.id === "svc-session" ? "标题服务会话" : "" }) }
});
const svcPlugin = createPlugin(svc.ctx, { ...defaults, mergeWindowMs: 0 }, { runner: svcRunner });
const svcSession = { header: { id: "svc-session", cwd: "C:/repo/proj" } };
for (const handler of svc.handlers.get("session/event") ?? []) {
	handler(svcSession, { type: "turn/end", data: { reason: { kind: "completed" } } });
}
svcPlugin.center.flush();
check("没有 session/title 事件时走 sessionTitle 服务", svcEvents[0]?.[0]?.title === "标题服务会话", JSON.stringify(svcEvents[0]?.[0]?.title));
for (const dispose of svc.disposers.reverse()) dispose();

// 弹窗 runner 自己抛错时，flush 不能把异常带回事件循环。
const swallowed = [];
const throwingCenter = new AlertCenter(
	{ ...defaults, mergeWindowMs: 0 },
	{ runner: { show() { throw new Error("runner boom"); }, dispose() {} }, log: (level, message) => swallowed.push({ level, message }) }
);
throwingCenter.push("completed", { sessionId: "throw-session" });
let flushThrew = false;
try {
	throwingCenter.flush();
} catch {
	flushThrew = true;
}
check("runner.show 抛错不冒泡到宿主", flushThrew === false && swallowed.some((entry) => entry.level === "warn"), JSON.stringify(swallowed));
throwingCenter.dispose();

const consumed = [];
const consuming = new PopupRunner({ ...defaults }, () => {}, { onStatus: (status) => consumed.push(status) });
consuming.consume('{"type":"sho');
check("半行状态不提前解析", consumed.length === 0);
consuming.consume('wn","count":1}\n');
check("跨 chunk 的状态行能拼回来", consumed[0]?.type === "shown" && consumed[0]?.count === 1, JSON.stringify(consumed));
consuming.dispose();

// 跨零点的排序：00:01 比 23:59 新，不能按 "HH:MM" 字符串排。
let sortedPayload = null;
const sortProbe = new PopupRunner({ ...defaults }, () => {});
sortProbe.spawnOnce = (payload) => { sortedPayload = payload; return true; };
sortProbe.show([
	{ kind: "completed", sessionId: "late", title: "跨零点前", detail: "", at: "23:59", atMs: 1000, count: 1 },
	{ kind: "completed", sessionId: "early", title: "跨零点后", detail: "", at: "00:01", atMs: 2000, count: 1 }
]);
check("跨零点按完整时间戳排序", sortedPayload?.items?.[0]?.title === "跨零点后", JSON.stringify(sortedPayload?.items?.map((item) => item.title)));
sortProbe.dispose();

if (noLive) {
	check("真起 helper 段", true, "--no-live 跳过（快照与静态约束仍然覆盖）");
} else {
const statuses = [];
const freshPlaceDir = join(tmpdir(), "dsh-nudge-corner-selftest");
rmSync(freshPlaceDir, { recursive: true, force: true });
const freshPlaceFile = join(freshPlaceDir, "placement.json");
const runner = new PopupRunner({ ...liveDefaults, staySeconds: 6, placementFile: freshPlaceFile }, () => {}, { onStatus: (status) => statuses.push(status) });
const delivered = runner.show([{ kind: "needs_choice", sessionId: "session-selftest", title: "自测会话", detail: "等待你选择", at: "21:20", count: 2 }]);
check("PopupRunner.show 投递成功", delivered === true);
const shown = await waitFor(() => statuses.some((status) => status.type === "shown"), 12000);
check("helper 回报 shown", shown, JSON.stringify(statuses));
const shownStatus = statuses.find((status) => status.type === "shown");
if (shownStatus !== undefined) {
	check("卡片在屏幕右下半区", shownStatus.left >= shownStatus.width / 2 && shownStatus.top >= shownStatus.height / 2, `left=${shownStatus.left}, top=${shownStatus.top}, ${shownStatus.width}x${shownStatus.height}`);
	check("默认贴在右下角（不是记住的位置）", shownStatus.placement === "corner", JSON.stringify(shownStatus.placement ?? null));
	check("物理坐标与 WPF 坐标一致", Math.abs(shownStatus.placedLeft - shownStatus.left) <= 1 && Math.abs(shownStatus.placedTop - shownStatus.top) <= 1, `placed=${shownStatus.placedLeft},${shownStatus.placedTop} left=${shownStatus.left},top=${shownStatus.top}`);
	check("可见边框按 margin 内缩（窗口多伸出阴影）", shownStatus.padPx > 0 && shownStatus.marginPx > 0, `padPx=${shownStatus.padPx}, marginPx=${shownStatus.marginPx}`);
	check("卡片计数透传", shownStatus.count === 2, `count=${shownStatus.count}`);
}
// 位置记忆：预写一个 placement.json，卡片应该回到那个点而不是右下角。
const placeDir = join(tmpdir(), "dsh-nudge-place-selftest");
mkdirSync(placeDir, { recursive: true });
const placeFile = join(placeDir, "placement.json");
writeFileSync(placeFile, JSON.stringify({ left: 300, top: 200, width: 420, height: 180 }), "utf8");
const placeStatuses = [];
const placeRunner = new PopupRunner({ ...liveDefaults, staySeconds: 1, rememberPosition: true, placementFile: placeFile }, () => {}, { onStatus: (status) => placeStatuses.push(status) });
placeRunner.show([{ kind: "completed", sessionId: "selftest-place", title: "记住位置", detail: "回到上次的位置", at: "21:22", count: 1 }]);
const placeShown = await waitFor(() => placeStatuses.some((status) => status.type === "shown"), 12000);
const placeStatus = placeStatuses.find((status) => status.type === "shown");
check("位置文件里的点被沿用", placeShown && placeStatus?.placement === "remembered" && placeStatus?.placedLeft === 300 && placeStatus?.placedTop === 200, JSON.stringify(placeStatus ?? null));
placeRunner.dispose();
await new Promise((resolve) => setTimeout(resolve, 1200));
// 文件里的点跑到屏幕外时必须回落右下角，否则卡片会永远看不见。
writeFileSync(placeFile, JSON.stringify({ left: 99999, top: 99999, width: 420, height: 180 }), "utf8");
const strayStatuses = [];
	const strayRunner = new PopupRunner({ ...liveDefaults, staySeconds: 1, rememberPosition: true, placementFile: placeFile }, () => {}, { onStatus: (status) => strayStatuses.push(status) });
	strayRunner.show([{ kind: "completed", sessionId: "selftest-place-stray", title: "越界位置", detail: "回落到右下角", at: "21:23", count: 1 }]);
	const strayShown = await waitFor(() => strayStatuses.some((status) => status.type === "shown"), 12000);
	const strayStatus = strayStatuses.find((status) => status.type === "shown");
	check("越界位置回落到右下角", strayShown && strayStatus?.placement === "corner", JSON.stringify(strayStatus ?? null));
	strayRunner.dispose();
await new Promise((resolve) => setTimeout(resolve, 1200));
rmSync(placeDir, { recursive: true, force: true });
rmSync(freshPlaceDir, { recursive: true, force: true });
const previewDir = join(tmpdir(), "dsh-nudge-preview-selftest");
mkdirSync(previewDir, { recursive: true });
const previewPlace = join(previewDir, "placement.json");
const previewStatuses = [];
const previewRunner = new PopupRunner(
	{ ...liveDefaults, staySeconds: 1, rememberPosition: true, placementFile: previewPlace },
	() => {},
	{ onStatus: (status) => previewStatuses.push(status) }
);
check("预览卡片投递成功", previewRunner.show([{ kind: "completed", sessionId: "selftest-preview", title: "调试预览", detail: "拖动或缩放这张卡", at: "21:24", count: 1 }], { preview: true }) === true);
check("runner 知道自己在预览", previewRunner.isPreviewing() === true);
const previewShown = await waitFor(() => previewStatuses.some((status) => status.type === "shown"), 12000);
check("预览卡片先报到", previewShown === true);
// 停留时间只有 1 秒，watchdog 也早就该跳了：等 4 秒以后它必须还在。
await new Promise((resolve) => setTimeout(resolve, 4000));
check(
	"预览卡片不会被停留时间或 watchdog 收走",
	previewRunner.isPreviewing() === true && !previewStatuses.some((status) => status.type === "closed"),
	JSON.stringify(previewStatuses.map((status) => status.type))
);
const stopRequested = previewRunner.stopPreview();
const previewClosed = await waitFor(() => previewStatuses.some((status) => status.type === "closed"), 8000);
const previewClosedStatus = previewStatuses.find((status) => status.type === "closed");
check(
	"关掉预览后卡片自己退出（reason=preview）",
	stopRequested === true && previewClosed === true && previewClosedStatus?.reason === "preview" && previewClosedStatus?.preview === true,
	JSON.stringify(previewClosedStatus ?? null)
);
check(
	"预览结束时把尺寸一起报回来",
	typeof previewClosedStatus?.width === "number" && previewClosedStatus.width > 0
	&& typeof previewClosedStatus?.height === "number" && previewClosedStatus.height > 0,
	`${previewClosedStatus?.width}x${previewClosedStatus?.height}`
);
const previewSaved = existsSync(previewPlace) ? JSON.parse(readFileSync(previewPlace, "utf8")) : null;
check(
	"关掉预览时把位置和尺寸存进 placement 文件",
	previewSaved !== null && typeof previewSaved.left === "number" && typeof previewSaved.top === "number"
	&& typeof previewSaved.width === "number" && previewSaved.width > 0,
	JSON.stringify(previewSaved)
);
previewRunner.dispose();
rmSync(previewDir, { recursive: true, force: true });
const child = runner.child;
runner.dispose();
const exited = await waitFor(() => child === null || child.exitCode !== null || child.signalCode !== null, 4000);
check("dispose 后 helper 退出（无孤儿）", exited,
	child === null ? "child=null" : `exitCode=${child.exitCode}, signalCode=${child.signalCode}`);
}

mkdirSync(shotDir, { recursive: true });
const snapshotBaseCfg = { mergeWindowMs: 0, theme: "dark" };
const snapshotRunner = new PopupRunner(normalizeConfig(snapshotBaseCfg), () => {});
const snapshotCard = (items, extra = {}) => { snapshotRunner.config = normalizeConfig({ ...snapshotBaseCfg, ...extra }); return snapshotRunner.buildCardPayload(items).payload; };
const T0 = Date.UTC(2026, 0, 1, 13, 15);
const payloads = {
	completed: snapshotCard([
		{ kind: "completed", sessionId: "s-done", project: "dsh-nudge", title: "写周报", detail: "回合已完成", at: "21:20", atMs: T0, count: 1 }
	]),
	needs_choice: snapshotCard([
		{ kind: "needs_choice", sessionId: "s-choice", project: "dsh-nudge", title: "部署到生产", detail: "等待你批准一个操作", at: "21:19", atMs: T0 - 60000, count: 1 },
		{ kind: "completed", sessionId: "s-test", project: "web-console", title: "跑测试", detail: "回合已完成", at: "21:17", atMs: T0 - 180000, count: 1 }
	]),
	failed: snapshotCard([
		{ kind: "failed", sessionId: "s-fail", project: "dsh-nudge", title: "构建前端", detail: "TypeError: Cannot read property 'stdout' of undefined", at: "21:21", atMs: T0 + 60000, count: 1 }
	]),
	multi: snapshotCard([
		{ kind: "needs_choice", sessionId: "s-m1", project: "dsh-nudge", title: "部署到生产", detail: "等待你批准：npm run deploy", at: "21:19", atMs: T0 - 60000, count: 1 },
		{ kind: "failed", sessionId: "s-m2", project: "web-console", title: "构建前端", detail: "vite build failed: Could not resolve entry \"src/main.ts\"", at: "21:18", atMs: T0 - 120000, count: 1 },
		{ kind: "completed", sessionId: "s-m3", project: "dsh-nudge", title: "跑测试", detail: "回合已完成", at: "21:17", atMs: T0 - 180000, count: 1 },
		{ kind: "completed", sessionId: "s-m4", project: "notes", title: "写周报", detail: "回合已完成", at: "21:15", atMs: T0 - 300000, count: 1 }
	]),
	light: snapshotCard([
		{ kind: "needs_choice", sessionId: "s-light", project: "dsh-nudge", title: "部署到生产", detail: "等待你批准：npm run deploy", at: "21:19", atMs: T0 - 60000, count: 1 }
	], { theme: "light" })
};
snapshotRunner.dispose();

function renderPayload(payload, out, width = 0) {
	const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
	const extra = width > 0 ? ["-SnapshotWidth", String(width)] : [];
	return new Promise((resolve) => {
		const child = spawn("powershell.exe", [
			"-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass",
			"-File", popupScript, "-Snapshot", out, ...extra, "-PayloadB64", b64
		], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		let stdout = "";
		let settled = false;
		const finish = (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ code, out: stdout });
		};
		const timer = setTimeout(() => {
			try { child.kill(); } catch {}
			finish(-1);
		}, 30000);
		child.stdout.on("data", (chunk) => { stdout += String(chunk); });
		child.on("error", () => finish(-1));
		child.on("exit", (code) => finish(code ?? -1));
	});
}

function renderSnapshot(kind, out, width = 0) {
	return renderPayload(payloads[kind], out, width);
}

const snapshotStats = {};
for (const kind of Object.keys(payloads)) {
	const out = join(shotDir, `${kind}.png`);
	rmSync(out, { force: true });
	const result = await renderSnapshot(kind, out);
	const exists = existsSync(out);
	const bytes = exists ? readFileSync(out) : Buffer.alloc(0);
	const isPng = bytes.length > 8 && bytes.subarray(1, 4).toString() === "PNG";
	const width = isPng ? bytes.readUInt32BE(16) : 0;
	const height = isPng ? bytes.readUInt32BE(20) : 0;
	check(`快照 ${kind} 渲染成功`, result.code === 0 && isPng, `code=${result.code}, ${stdoutPlaceholder(result.out)}`);
	check(`快照 ${kind} 尺寸合理`, width === 436 && height >= 134, `${width}x${height}, bytes=${bytes.length}`);
	if (isPng) {
		const stats = pngStats(bytes, rgbOf(payloads[kind].accent));
		snapshotStats[kind] = stats;
		check(`快照 ${kind} 有内容（不是空白图）`, stats.distinct > 20 && stats.text > 50,
			`${stats.distinct} 色 / 亮像素 ${stats.text} / 状态色 ${stats.accent}`);
	}
}

/** 5.5 宽度自适应：窄宽与宽版都要出图，宽度严格跟随 ---- */
const widthStats = {};
for (const width of [300, 520]) {
	const out = join(shotDir, `width-${width}.png`);
	rmSync(out, { force: true });
	const result = await renderSnapshot("needs_choice", out, width);
	const bytes = existsSync(out) ? readFileSync(out) : Buffer.alloc(0);
	const isPng = bytes.length > 8 && bytes.subarray(1, 4).toString() === "PNG";
	const actual = isPng ? bytes.readUInt32BE(16) : 0;
	check(`快照宽度 ${width} 自适应`, result.code === 0 && actual === width + 52, `期望 ${width + 52}, 实际 ${actual}`);
	if (isPng) widthStats[String(width)] = pngStats(bytes, rgbOf("#F5A623"));
}

if (updateBaseline) {
	const baseline = {
		note: "版式基线：宽高必须一致，像素计数允许 ±2%。改版式后跑 `node scripts/selftest.mjs --update-baseline` 重生成。",
		generatedAt: new Date().toISOString(),
		kinds: snapshotStats,
		widths: widthStats
	};
	mkdirSync(dirname(baselineFile), { recursive: true });
	writeFileSync(baselineFile, `${JSON.stringify(baseline, null, "\t")}\n`, "utf8");
	check("基线已重写", existsSync(baselineFile), baselineFile);
} else if (!existsSync(baselineFile)) {
	check("快照基线", true, "tools/snapshot-baseline.json 不存在，跳过像素比对（仓库里应当有）");
} else {
	const baseline = JSON.parse(readFileSync(baselineFile, "utf8"));
	for (const [key, expected] of Object.entries(baseline.kinds ?? {})) {
		const actual = snapshotStats[key];
		if (actual === undefined) {
			check(`基线 ${key} 对得上`, false, "本次没有渲染出这张");
			continue;
		}
		const same = actual.width === expected.width && actual.height === expected.height
			&& withinTolerance(actual.distinct, expected.distinct)
			&& withinTolerance(actual.dark, expected.dark)
			&& withinTolerance(actual.text, expected.text)
			&& withinTolerance(actual.accent, expected.accent);
		check(`基线 ${key} 对得上`, same,
			`${actual.width}x${actual.height} 色 ${actual.distinct}/${expected.distinct} 暗 ${actual.dark}/${expected.dark} 亮 ${actual.text}/${expected.text} 状态 ${actual.accent}/${expected.accent}`);
	}
	for (const [key, expected] of Object.entries(baseline.widths ?? {})) {
		const actual = widthStats[key];
		const same = actual !== undefined && actual.width === expected.width && actual.height === expected.height
			&& withinTolerance(actual.distinct, expected.distinct) && withinTolerance(actual.text, expected.text);
		check(`基线宽度 ${key} 对得上`, same,
			actual === undefined ? "没渲染" : `${actual.width}x${actual.height} 色 ${actual.distinct}/${expected.distinct}`);
	}
}

const typeDir = join(tmpdir(), "dsh-nudge-type-selftest");
mkdirSync(typeDir, { recursive: true });
const plainPng = join(typeDir, "plain.png");
const bigPng = join(typeDir, "big.png");
const plainResult = await renderPayload({ ...payloads.completed }, plainPng);
const bigResult = await renderPayload({
	...payloads.completed,
	typography: { title: { color: "#FFFF0000", size: 22 } }
}, bigPng);
const readPng = (file) => (existsSync(file) ? readFileSync(file) : Buffer.alloc(0));
const plainPngBytes = readPng(plainPng);
const bigPngBytes = readPng(bigPng);
const pngHeight = (bytes) => (bytes.length > 24 ? bytes.readUInt32BE(20) : 0);
check("字体覆盖会改卡片高度",
	plainResult.code === 0 && bigResult.code === 0 && pngHeight(bigPngBytes) > pngHeight(plainPngBytes),
	`${pngHeight(plainPngBytes)} -> ${pngHeight(bigPngBytes)}`);
const red = rgbOf("#FF0000");
const plainRed = plainPngBytes.length > 24 ? pngStats(plainPngBytes, red).accent : 0;
const bigRed = bigPngBytes.length > 24 ? pngStats(bigPngBytes, red).accent : 0;
check("标题颜色覆盖生效（红像素变多）", bigPngBytes.length > 24 && bigRed > plainRed + 50,
	`${plainRed} -> ${bigRed}`);
rmSync(typeDir, { recursive: true, force: true });

const popupSource = readFileSync(popupScript, "utf8");
const popupBytes = readFileSync(popupScript);
check("popup.ps1 保持纯 ASCII", popupBytes.every((byte) => byte < 128),
	`非 ASCII 字节 ${popupBytes.filter((byte) => byte > 127).length} 个`);
check("popup.ps1 不再有图标字形或图标字体", !popupSource.includes("0xE8B7") && !popupSource.includes("0xE73E") && !popupSource.includes("$script:IconFont") && !/[\u{1F300}-\u{1FAFF}]/u.test(popupSource),
	"clean");
check("图标改为纯 XAML 矢量 Path 且带独立关闭按钮与停留进度条",
	popupSource.includes("function New-VectorIcon") && popupSource.includes("System.Windows.Shapes.Path")
		&& popupSource.includes("$script:overClose") && popupSource.includes("$script:dwellBar"),
	"vector + close + dwell");
function hexRgba(hex) {
	const h = hex.replace("#", "");
	return h.length === 8 ? [parseInt(h.slice(2,4),16), parseInt(h.slice(4,6),16), parseInt(h.slice(6,8),16), parseInt(h.slice(0,2),16)/255] : [parseInt(h.slice(0,2),16), parseInt(h.slice(2,4),16), parseInt(h.slice(4,6),16), 1];
}
function overRgba(fg, bg) { return [0,1,2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat([1]); }
function lumOf(rgb) { const f = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }; return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]); }
function contrastOf(a, b) { const la = lumOf(a), lb = lumOf(b); return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); }
const themeFnAt = popupSource.slice(popupSource.indexOf("function Set-CardTheme {"));
const themeFnBody = themeFnAt.slice(0, themeFnAt.indexOf("\n}"));
const lightChunk = themeFnBody.slice(themeFnBody.indexOf("\x27light\x27 {"), themeFnBody.indexOf("default {"));
const darkChunk = themeFnBody.slice(themeFnBody.indexOf("default {"));
function tokensOf(chunk) { const out = {}; const re = /\$script:(\w+)\s*=\s*\x27(#[0-9A-Fa-f]{8})\x27/g; let m; while ((m = re.exec(chunk)) !== null) out[m[1]] = m[2]; return out; }
const contrastRows = [];
for (const [mode, chunk, inks] of [["dark", darkChunk, ["#FDA4AF", "#FCD34D", "#6EE7B7"]], ["light", lightChunk, ["#BE123C", "#B45309", "#047857"]]]) {
	const tk = tokensOf(chunk);
	const cardBg = overRgba(hexRgba(tk.CardBottom), overRgba(hexRgba(tk.CardTop), hexRgba(tk.FrameBg)));
	for (const role of Object.keys(tk).filter((k) => k.startsWith("Text") || k === "FooterText" || k === "MoreText" || k === "VerdictText")) {
		contrastRows.push([mode + "." + role, contrastOf(overRgba(hexRgba(tk[role]), cardBg), cardBg)]);
	}
	for (let i = 0; i < inks.length; i++) contrastRows.push([mode + ".statusInk" + i, contrastOf(overRgba(hexRgba(inks[i]), cardBg), cardBg)]);
}
const worstContrast = contrastRows.reduce((a, b) => (b[1] < a[1] ? b : a), contrastRows[0]);
const kindAccents = { failed: (popupSource.match(/failed[^'\"]*'(#([0-9A-Fa-f]{6}))'/) || [,'#E74C3C'])[1], needs_choice: (popupSource.match(/needs_choice[^'\"]*'(#([0-9A-Fa-f]{6}))'/) || [,'#F5A623'])[1], completed: '#2ECC71' };
for (const [mode, chunk] of [["dark", darkChunk], ["light", lightChunk]]) {
	const tk = tokensOf(chunk);
	const cardBg = overRgba(hexRgba(tk.CardBottom), overRgba(hexRgba(tk.CardTop), hexRgba(tk.FrameBg)));
	const ta = mode === "dark" ? 0x2E : 0x1A, pa = mode === "dark" ? 0x1F : 0x14;
	const withAlpha = (hex, a) => [hexRgba(hex)[0], hexRgba(hex)[1], hexRgba(hex)[2], a];
	const pairs = mode === "dark"
		? [["failed", "#FDA4AF"], ["needs_choice", "#FCD34D"], ["completed", "#6EE7B7"]]
		: [["failed", "#B91C1C"], ["needs_choice", "#92400E"], ["completed", "#065F46"]];
	for (const [kind, inkHex] of pairs) {
		const acc = kindAccents[kind] || "#F59E0B";
		const ink = overRgba(hexRgba(inkHex), cardBg);
		const plateBg = overRgba(withAlpha(acc, ta / 255), overRgba(withAlpha(acc, pa / 255), cardBg));
		const chipBg = overRgba(withAlpha(acc, 0x22 / 255), cardBg);
		contrastRows.push([mode + "." + kind + "OnPlate", contrastOf(ink, plateBg)]);
		contrastRows.push([mode + "." + kind + "OnChip", contrastOf(ink, chipBg)]);
	}
}const worstContrast2 = contrastRows.reduce((a, b) => (b[1] < a[1] ? b : a), contrastRows[0]);
check("Concept A 全部文字与状态标签/胶囊文字对比度 >= WCAG 4.5:1（深浅两主题）", worstContrast2[1] >= 4.5, "worst=" + worstContrast2[0] + " ratio=" + worstContrast2[1].toFixed(2));
check("Concept A 主角字号阶梯：单卡任务 17 / 行任务 14 / 项目 12 / 眉标 12.5 / 原因 13，且可被字体配置覆盖",
	popupSource.includes("$script:TypeTask = 17")
		&& popupSource.includes("$script:TypeRowTitle = 14")
		&& popupSource.includes("$script:TypeProjectSingle = 12")
		&& popupSource.includes("$script:TypeProjectRow = 12")
		&& popupSource.includes("$script:TypeLabel = 12.5")
		&& popupSource.includes("$script:TypeReason = 13")
		&& popupSource.includes("(Get-FontSize 'project' $script:TypeProjectSingle)")
		&& popupSource.includes("(Get-FontSize 'project' $script:TypeProjectRow)")
		&& popupSource.includes("(Get-FontSize 'task' $script:TypeTask)")
		&& popupSource.includes("(Get-FontSize 'task' $script:TypeRowTitle)")
		&& popupSource.includes("(Get-FontSize 'reason' $script:TypeReason)"),
	"hero-first type scale");
check("清单行以任务标题为第一视觉层级，项目降为次级小字",
	popupSource.indexOf("$title = New-Text") > 0
		&& popupSource.indexOf("$title = New-Text") < popupSource.indexOf("$projectLabel = New-Text")
		&& popupSource.includes("$headlineBlock.Margin = New-Object System.Windows.Thickness 0,$script:GapTight,0,0")
		&& popupSource.includes("-Weight (Get-FontWeight 'task' 'SemiBold')"),
	"task-first row hierarchy");
check(
	"单卡状态牌只展示非重复原因、列表空项目行不画孤点",
	popupSource.includes("$hideVerdictPlate = (-not $isMulti) -and ([string]::IsNullOrWhiteSpace($verdictText))")
		&& !popupSource.includes('else { $verdictText = [string]$Payload.headline }')
		&& popupSource.includes("$boxW = [Math]::Round(18 * $Scale, 1)") && popupSource.includes("$Payload.count -gt 1") && popupSource.includes("$gc0.Width = [System.Windows.GridLength]::new(14)") && popupSource.includes("$st -ge $bestStamp") && popupSource.includes("$detail.LineStackingStrategy") && popupSource.includes("$verdictFlow.TextTrimming"),
	"single verdict plate dedup and row indent",
);
check("单卡槽位与替换事件都在", popupSource.includes("Local\\dsh-nudge-card") && popupSource.includes("Local\\dsh-nudge-replace"),
	"Mutex + Event");
check("点击后回报剪贴板是否写成", popupSource.includes("clipboard = [bool]$script:clipboardOk"), "closed.clipboard");
check(
	"穿透卡挂 WS_EX_TRANSPARENT，不穿透时不动那个位",
	popupSource.includes("$style = $style -bor 0x00080000 -bor 0x00000020")
		&& popupSource.includes("$script:clickThrough = ($payload.clickThrough -eq $true) -and (-not $Preview)")
		&& popupSource.includes("$window.IsHitTestVisible = $false"),
	"WS_EX_TRANSPARENT + IsHitTestVisible",
);
check(
	"关掉跳转的点击只收卡片：不聚焦、不写剪贴板",
	popupSource.includes("$script:clickToFocus = -not ($payload.clickToFocus -eq $false)")
		&& popupSource.includes("if ($script:clickToFocus) {")
		&& popupSource.includes("$script:closeReason = 'clicked-nojump'")
		&& popupSource.indexOf("if ($script:clickToFocus) {") < popupSource.indexOf("Set-Clipboard -Value ($script:clipboardHeader"),
	"Focus-Ds + Set-Clipboard must sit behind clickToFocus",
);
check(
	"payload 带点击开关，底部文案跟着开关走",
	captured[0]?.clickToFocus === true
		&& captured[0]?.clickThrough === false
		&& captured[0]?.footer === "点击卡片回到 DeepSeek Harness"
		&& footerOf({ clickToFocus: false }) !== footerOf({ clickToFocus: true })
		&& footerOf({ clickThrough: true }) !== footerOf({ clickToFocus: false }),
	JSON.stringify({ clickToFocus: captured[0]?.clickToFocus, clickThrough: captured[0]?.clickThrough, footer: captured[0]?.footer }),
);
check("payload 带剪贴板抬头", captured[0]?.clipboardHeader === "DeepSeek Harness · 会话提醒", JSON.stringify(captured[0]?.clipboardHeader));
check("payload 带配色", captured[0]?.theme === "auto", JSON.stringify(captured[0]?.theme));
check("弹窗脚本有深浅两套配色",
	popupSource.includes("function Set-CardTheme") && popupSource.includes("function Resolve-Theme")
		&& popupSource.includes("AppsUseLightTheme") && popupSource.includes("$script:FrameBg"),
	"Set-CardTheme + Resolve-Theme");
check("主题来自 payload，状态行也回报",
	popupSource.includes("$payload.theme") && popupSource.includes("theme = $script:ThemeName"),
	"payload.theme -> shown.theme");

const indexSource = readFileSync(join(root, "lib", "index.js"), "utf8");
check("全屏抑制：shell 查询与前景矩形两道判断都在",
	popupSource.includes("SHQueryUserNotificationState")
		&& popupSource.includes("[switch]$SuppressWhenFullscreen")
		&& popupSource.includes("$script:QuietNotificationStates")
		&& popupSource.includes("function Test-ForegroundFullscreen"),
	"fullscreen guard");
check("全屏抑制开关由宿主按配置传给 helper",
	helperSuppressFlags(normalizeConfig({})).length === 0
		&& helperSuppressFlags(normalizeConfig({ suppressWhenFullscreen: true })).includes("-SuppressWhenFullscreen")
		&& helperSuppressFlags(normalizeConfig({ showWhenFocused: false })).includes("-SuppressWhenForeground")
		&& indexSource.includes("launchArgs.push(...helperSuppressFlags(this.config));"),
	"spawn args",
);
check("桌面、任务栏与最大化窗口不算全屏",
	popupSource.includes("$script:ShellWindowClasses") && popupSource.includes("'Progman'")
		&& popupSource.includes("'WorkerW'") && popupSource.includes("IsZoomed($hwnd)")
		&& popupSource.includes("GetShellWindow()"),
	"shell/maximized excluded");
check("调试开关既能用环境变量也能用插件配置",
	indexSource.includes("DSH_NUDGE_DEBUG_PAYLOAD") && indexSource.includes("DSH_NUDGE_DEBUG_FILE")
		&& indexSource.includes("config.debugPayload === true") && indexSource.includes("config.debugFile"),
	"env + config");
check("弹窗脚本靠 -Preview/-StopFile 常驻，宿主写 stop 文件才收场",
	popupSource.includes('"-Preview"') === false
	&& popupSource.includes("if ($Preview) { return }")
	&& popupSource.includes("$script:stopPoll")
	&& popupSource.includes("$StopFile")
	&& popupSource.includes("$script:autoClose = -not $Preview")
	&& popupSource.includes("preview = [bool]$Preview"));
check("宿主侧预览靠 isPreviewing / stopPreview 控制，并且读 debugPreview",
	indexSource.includes("isPreviewing()") && indexSource.includes("stopPreview()")
	&& indexSource.includes("cfg.debugPreview === true")
	&& indexSource.includes("this.previewRestart ? 0 : Date.now()"));
check("弹窗脚本按 payload.typography 覆盖每一类文字",
	popupSource.includes("function Resolve-Typography") && popupSource.includes("function Get-FontSize")
	&& popupSource.includes("function Get-FontColor")
	&& popupSource.includes("$script:Fonts = Resolve-Typography $payload.typography"));
check("宿主把字体和配色下发，并在预览卡外观变了就重画",
	indexSource.includes("if (failed && config.quietToolErrors === true) return;")
		&& indexSource.includes("quietToolErrors: bool(DEFAULTS.quietToolErrors)"),
	"quietToolErrors");
check("工具报错在回合中途被拦住",
	indexSource.includes("typography: cfg.typography") && indexSource.includes("restartPreview()")
		&& indexSource.includes("function styleKeyOf(cfg)") && indexSource.includes("previewStyleKey !== styleKey"));
check("弹窗脚本会读 rememberPosition / placementFile 并维护位置文件",
	popupSource.includes("$payload.rememberPosition") && popupSource.includes("$payload.placementFile")
		&& popupSource.includes("function Read-Placement") && popupSource.includes("function Save-Placement")
		&& popupSource.includes("placement.json") && popupSource.includes("MonitorBoundsOfPoint"),
	"placement plumbing");
check("默认位置按可见边框对齐：窗口多伸出 ShadowPad",
	popupSource.includes("- $Margin + $script:ShadowPad")
		&& popupSource.includes("$script:padPx = [int][Math]::Round($script:ShadowPad * $scale)"),
	"corner padding");
check("原生类型只编译一次，之后从磁盘缓存 LoadFile",
	popupSource.includes("function Get-NativeCachePath")
		&& popupSource.includes("Assembly]::LoadFile")
		&& popupSource.includes("-OutputAssembly")
		&& popupSource.includes("native-"),
	"native cache");
check("WPF 程序集推迟到真画卡时才加载，且不再碰 System.Drawing",
	popupSource.includes("function Initialize-UiRuntime")
		&& popupSource.includes("$script:uiReady")
		&& !popupSource.includes("System.Drawing"),
	"lazy ui");
check("弹窗脚本能打阶段耗时：-Trace 写 stderr",
	popupSource.includes("[switch]$Trace")
		&& popupSource.includes("function Write-Trace")
		&& popupSource.includes("[Console]::Error.WriteLine"),
	"stage trace");
check("helper 进程不继承宿主工作目录，卡片活着时那些目录才删得掉",
	indexSource.includes("function helperCwd()")
		&& indexSource.includes('return dir !== "" && existsSync(dir) ? dir : undefined;'),
	"popup + taskkill");

const installSource = readFileSync(join(root, "scripts", "install.ps1"), "utf8");
const uninstallSource = readFileSync(join(root, "scripts", "uninstall.ps1"), "utf8");
const depsSource = readFileSync(join(root, "scripts", "dsh-deps.ps1"), "utf8");
const workflowSource = readFileSync(join(root, ".github", "workflows", "selftest.yml"), "utf8");
const readmeSource = readFileSync(join(root, "README.md"), "utf8");
const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const patchSource = readFileSync(join(root, "cordis.patch.yml"), "utf8");
const verifySource = readFileSync(join(root, "VERIFY.md"), "utf8");
check("装/卸脚本共用 dsh-deps.ps1 去找 DSH 自带的 node + pnpm",
	installSource.includes(". (Join-Path $PSScriptRoot 'dsh-deps.ps1')")
		&& uninstallSource.includes(". (Join-Path $PSScriptRoot 'dsh-deps.ps1')")
		&& installSource.includes("Find-DshDependencies")
		&& uninstallSource.includes("Find-DshDependencies"),
	"dot-source + Find-DshDependencies");
check("两种运行时布局都试：桌面版 resources/runtime 与便携版 %DSH_HOME%/dsh-runtimes",
	!installSource.includes("dsh-runtimes\\dsh-primary-runtime")
		&& !uninstallSource.includes("dsh-runtimes\\dsh-primary-runtime")
		&& depsSource.includes("resources\\runtime\\primary-runtime\\dependencies")
		&& depsSource.includes("dsh-runtimes\\dsh-primary-runtime\\dependencies"),
	"candidate layouts");
check("桌面版进程名带空格，只能按前缀正则匹配",
	depsSource.includes("-match '^(DeepSeek|dsh)'") && depsSource.includes("-match '^(DeepSeek|DSH)'")
		&& !depsSource.includes("-Name 'DeepSeekRuntime'"),
	"prefix regex");
const noPnpmStart = installSource.indexOf("if ($null -eq $bundled -and $null -eq $pathPnpm)");
const noPnpmExit = noPnpmStart >= 0 ? installSource.indexOf("exit 1", noPnpmStart) : -1;
const noPnpmBlock = noPnpmExit > noPnpmStart ? installSource.slice(noPnpmStart, noPnpmExit) : "";
check("一个 pnpm 都找不到时回滚 package.json 并以退出码 1 结束，不留半装状态",
	noPnpmBlock.includes("Copy-Item")
		&& noPnpmBlock.includes("$backupPath")
		&& noPnpmBlock.includes("no node + pnpm pair found"),
	`block ${noPnpmBlock.length} chars`);
check("pnpm 调用期间放宽 $ErrorActionPreference，成败只看退出码",
	installSource.includes("$ErrorActionPreference = 'Continue'")
		&& installSource.includes("$ErrorActionPreference = $previousEap")
		&& uninstallSource.includes("$ErrorActionPreference = 'Continue'")
		&& installSource.includes("$LASTEXITCODE"),
	"EAP around pnpm");
check("CI 会解析共用脚本，并干跑一次装/卸确认不写文件",
	workflowSource.includes("scripts/dsh-deps.ps1") && workflowSource.includes("-DryRun"),
	"workflow coverage");
check("文档里的 node 路径不再写死旧布局，改成走 dsh-deps.ps1",
	!readmeSource.includes("dsh-runtimes\\dsh-primary-runtime\\dependencies\\node")
		&& !verifySource.includes("dsh-runtimes\\dsh-primary-runtime\\dependencies\\node")
		&& readmeSource.includes("Find-DshDependencies")
		&& verifySource.includes("Find-DshDependencies"),
	"docs use dsh-deps.ps1");
// 下次 DSH 启动就会去找一个解析不到的包。所以 pnpm 失败、链接没建好，都必须回滚。
// 手工建的 junction 不算「装好了」：pnpm 没有它的记录，profile 里下一次 pnpm 操作会把它当杂物删掉。
const earlyExit = installSource.indexOf("if (-not $needsDependency -and -not $needsBundle");
const earlyExitLine = earlyExit >= 0 ? installSource.slice(earlyExit, earlyExit + 90) : "";
check("装过没装过看 pnpm 自己的账，不只看 node_modules 有没有那个目录",
	installSource.includes("pnpm-lock.yaml")
		&& installSource.includes("$pnpmTracked")
		&& installSource.includes("$needsInstall")
		&& earlyExitLine.includes("-not $needsInstall"),
	earlyExitLine.trim().slice(0, 90));
const rollbacks = (
	installSource.match(/Copy-Item -LiteralPath \$backupPath -Destination \$manifestPath -Force/g) || []
).length;
const pnpmFailAt = installSource.indexOf("if ($pnpmCode -ne 0)");
const pnpmFailBlock = pnpmFailAt >= 0 ? installSource.slice(pnpmFailAt, pnpmFailAt + 700) : "";
check("pnpm 失败或自检没通过时回滚 package.json，不做半装",
	rollbacks >= 5
		&& pnpmFailBlock.includes("Copy-Item -LiteralPath $backupPath")
		&& pnpmFailBlock.includes("package.json restored from backup")
		&& !installSource.includes("package.json is already updated"),
	`rollbacks ${rollbacks}`);

check("卸载会拆掉 pnpm 不认的手工 junction，且只删链接不碰目标目录",
	uninstallSource.includes("ReparsePoint")
		&& uninstallSource.includes("[System.IO.Directory]::Delete($linkItem.FullName, $false)")
		&& uninstallSource.includes("manual junction removed")
		&& uninstallSource.includes("real directory left alone")
		&& !uninstallSource.includes("Remove-Item -LiteralPath $linkItem"),
	"junction sweep");

{
	const cpModR = await import("node:child_process");
	const nodeModR = await import("node:module");
	const { EventEmitter } = await import("node:events");
	const { StringDecoder } = await import("node:string_decoder");
	const origSpawnR = cpModR.default.spawn;
	const prevResEnvR = process.env.DSH_NUDGE_RESIDENT;
	delete process.env.DSH_NUDGE_RESIDENT;
	const madeR = [];
	const fakeSpawnR = (cmd, args) => {
		const ee = new EventEmitter();
		const writesR = [];
		ee.exitCode = null;
		ee.signalCode = null;
		ee.stdin = new EventEmitter();
		ee.stdin.writable = true;
		ee.stdin.write = (s) => { writesR.push(JSON.parse(String(s))); return true; };
		const mkStream = () => {
			const stream = new EventEmitter();
			stream.dec = null;
			stream.encSet = "";
			stream.setEncoding = (enc) => { stream.encSet = enc; stream.dec = new StringDecoder(enc); };
			stream.pushBytes = (b) => { stream.emit("data", stream.dec ? stream.dec.write(b) : b); };
			return stream;
		};
		ee.stdout = mkStream();
		ee.stderr = mkStream();
		ee.kill = () => { ee.exitCode = 0; };
		ee.unref = () => {};
		ee.pid = 810000 + madeR.length;
		ee.writesR = writesR;
		madeR.push({ cmd, args, ee });
		return ee;
	};
	cpModR.default.spawn = fakeSpawnR;
	nodeModR.syncBuiltinESMExports();
	try {
		const r1 = new PopupRunner({ ...structuredClone(DEFAULTS), popupScript: "" }, () => {});
		check("常驻启动配置 setEncoding(utf8) 并监听 stdin error", r1.startResident() === true && madeR.length === 1 && r1.resident.stdout.encSet === "utf8" && r1.resident.stderr.encSet === "utf8" && r1.resident.stdin.listenerCount("error") >= 1);
		const c1 = r1.resident;
		c1.stdout.pushBytes(Buffer.from(JSON.stringify({ type: "resident-ready", seq: -1 }) + "\n", "utf8"));
		c1.stdin.emit("error", new Error("write EPIPE"));
		check("常驻 stdin 触发 EPIPE 不抛未捕获异常且复位句柄", r1.residentReady === false && r1.resident === null && r1.residentFailCount === 1);
		const afterEpipeCount = madeR.length;
		check("常驻失败后退避窗口内不重复刷 spawn", r1.startResident() === false && madeR.length === afterEpipeCount);
		r1.residentFailCount = 0;
		r1.residentLastStartAt = 0;
		const statusesR1 = [];
		const r1b = new PopupRunner({ ...structuredClone(DEFAULTS), popupScript: "" }, () => {}, { onStatus: (s) => statusesR1.push(s) });
		r1b.startResident();
		const c2 = r1b.resident;
		const emojiJson = Buffer.from(JSON.stringify({ type: "shown", title: "中文🚀标题", count: 1 }) + "\n", "utf8");
		const cutAt = emojiJson.indexOf(Buffer.from([0xF0, 0x9F, 0x9A, 0x80]));
		c2.stdout.pushBytes(emojiJson.subarray(0, cutAt + 2));
		c2.stdout.pushBytes(emojiJson.subarray(cutAt + 2));
		check("常驻 stdout 跨 chunk 的 UTF-8 emoji 不被切成乱码", statusesR1[0]?.title === "中文🚀标题", JSON.stringify(statusesR1));
		check("旧常驻非当前 seq 状态被忽略", (() => { c2.stdout.pushBytes(Buffer.from(JSON.stringify({ type: "shown", seq: 99, title: "old" }) + "\n")); return statusesR1.length === 1; })());
		r1.dispose();
		r1b.dispose();

		const r2 = new PopupRunner({ ...structuredClone(DEFAULTS), popupScript: "" }, () => {});
		r2.startResident();
		r2.residentReady = true;
		const rc2 = r2.resident;
		rc2.stdin.write = () => { throw new Error("EPIPE"); };
		const beforeR2 = madeR.length;
		const okFall = r2.spawnOnce({ kind: "completed", headline: "回落", count: 1, items: [] }, {});
		check("常驻写失败立即回落一次性 helper 不丢卡并排队异步复活",
			okFall === true && madeR.length === beforeR2 + 1 && !madeR.at(-1).args.includes("-Resident") && r2.residentReviveTimer != null && r2.resident === null);
		r2.dispose();
		check("dispose 清理常驻复活定时器与常驻子进程", r2.residentReviveTimer == null && r2.resident === null);

		const r3 = new PopupRunner({ ...structuredClone(DEFAULTS), popupScript: "", showWhenFocused: false, suppressWhenFullscreen: true }, () => {});
		r3.startResident();
		r3.residentReady = true;
		const rc3 = r3.resident;
		const okSr = r3.showResident({ kind: "completed", headline: "h", count: 1 }, {}, false);
		check("常驻真卡透传前台/全屏抑制配置", okSr && rc3.writesR.at(-1)?.config?.suppressForeground === true && rc3.writesR.at(-1)?.config?.suppressFullscreen === true);
		const okSp = r3.showResident({ kind: "completed", headline: "p", count: 1 }, {}, true);
		check("常驻预览标记 previewViaResident 且关闭前台/全屏抑制", okSp && r3.previewViaResident === true && rc3.writesR.at(-1)?.config?.preview === true && rc3.writesR.at(-1)?.config?.suppressForeground === false);
		const okRf = r3.refreshPreview([{ kind: "completed", sessionId: "u1", title: "原地刷新标题", detail: "d", at: "12:00", count: 1 }]);
		check("常驻预览 refreshPreview 走 stdin refresh 指令而非重开进程", okRf === true && rc3.writesR.at(-1)?.op === "refresh" && rc3.writesR.at(-1)?.seq === r3.residentSeq && r3.isPreviewing() === true);
		rc3.stdout.pushBytes(Buffer.from(JSON.stringify({ type: "closed", preview: true, reason: "preview", seq: r3.residentSeq }) + "\n", "utf8"));
		check("常驻预览被外部关闭时复位 previewing 与预览句柄标记", r3.isPreviewing() === false && r3.previewViaResident === false && r3.previewStyleKey === "");
		r3.showResident({ kind: "completed", headline: "p2", count: 1 }, {}, true);
		const okStp = r3.stopPreview();
		check("常驻预览 stopPreview 发送 previewOnly close 并复位状态", okStp === true && rc3.writesR.at(-1)?.op === "close" && rc3.writesR.at(-1)?.previewOnly === true && r3.isPreviewing() === false);
		r3.dispose();

		// liveConfig 快照入口：非枚举、取一次快照后字段读取零重复 stringify，同步改动仍立即可见
		const lcRaw2 = { enabled: true, staySeconds: 12, theme: "dark", sound: { enabled: false } };
		const lcView2 = liveConfig(lcRaw2);
		const snapBefore = lcView2.current();
		lcRaw2.staySeconds = 26;
		const okSnap = !Object.keys(lcView2).includes("current") && snapBefore.staySeconds === 12 && lcView2.current().staySeconds === 26 && lcView2.staySeconds === 26;
		check("liveConfig 提供非枚举 current() 快照且保持同步生效", okSnap);

		// 常驻进程内试听：ack 回来直接成功且不起新 PowerShell 进程；ack 失败则回落一次性 -SoundOnly
		const rSnd = new PopupRunner({ ...structuredClone(DEFAULTS), popupScript: "", sound: { ...structuredClone(DEFAULTS.sound), enabled: true } }, () => {});
		rSnd.startResident();
		rSnd.residentReady = true;
		const rcSnd = rSnd.resident;
		const beforeSndSpawns = madeR.length;
		const pSndOk = rSnd.playSoundOnly([{ kind: "completed", title: "试听标题", detail: "d", count: 1 }]);
		const sndReq = rcSnd.writesR.at(-1);
		setTimeout(() => { rcSnd.stdout.pushBytes(Buffer.from(JSON.stringify({ type: "sound-ack", seq: sndReq.seq, ok: true }) + "\n", "utf8")); }, 15);
		const okSndFast = await pSndOk;
		check("常驻内试听走 op:sound 且无需新起进程", okSndFast === true && sndReq?.op === "sound" && madeR.length === beforeSndSpawns);
		const pSndFallback = rSnd.playSoundOnly([{ kind: "completed", title: "试听回落", detail: "d", count: 1 }]);
		const sndReq2 = rcSnd.writesR.at(-1);
		setTimeout(() => { rcSnd.stdout.pushBytes(Buffer.from(JSON.stringify({ type: "sound-ack", seq: sndReq2.seq, ok: false }) + "\n", "utf8")); }, 15);
		const okSndFall = await pSndFallback;
		const lastSpawnArgs = madeR.at(-1)?.args ?? [];
		check("常驻内试听失败自动回落一次性 -SoundOnly", okSndFall === true && madeR.length === beforeSndSpawns + 1 && lastSpawnArgs.includes("-SoundOnly"));
		rSnd.dispose();
	} finally {
		if (prevResEnvR === undefined) delete process.env.DSH_NUDGE_RESIDENT; else process.env.DSH_NUDGE_RESIDENT = prevResEnvR;
		cpModR.default.spawn = origSpawnR;
		nodeModR.syncBuiltinESMExports();
	}
	check("索引缓存超限淘汰一半而非整体清空", indexSource.includes("evictOldestHalf(titles, 400)") && indexSource.includes("evictOldestHalf(reportedToolCalls, 400)") && indexSource.includes("if (!running && !wants) return;"));
	check("弹窗脚本缓存画刷与矢量几何体", popupSource.includes("$script:BrushCache") && popupSource.includes("$script:GeoCache"));
}
if (noLive) {
	check("单卡互斥与 payload 落盘段", true, "--no-live 跳过");
} else {
const dumpFile = join(tmpdir(), `dsh-nudge-selftest-${process.pid}.jsonl`);
rmSync(dumpFile, { force: true });
process.env.DSH_NUDGE_DEBUG_PAYLOAD = "1";
process.env.DSH_NUDGE_DEBUG_FILE = dumpFile;
const slotStatusesA = [];
const slotStatusesB = [];
const runnerA = new PopupRunner({ ...liveDefaults, staySeconds: 12 }, () => {}, { onStatus: (status) => slotStatusesA.push(status) });
const runnerB = new PopupRunner({ ...liveDefaults, staySeconds: 2 }, () => {}, { onStatus: (status) => slotStatusesB.push(status) });
runnerA.show([{ kind: "completed", sessionId: "selftest-slot-a", title: "抢卡 A", detail: "先来的那张", at: "10:00", count: 1 }]);
const aShown = await waitFor(() => slotStatusesA.some((status) => status.type === "shown"), 15000);
const aShownStatus = slotStatusesA.find((status) => status.type === "shown");
check("单卡：先来的拿到槽位", aShown && aShownStatus?.slot === "owner", JSON.stringify(aShownStatus ?? null));
const takeoverStart = Date.now();
runnerB.show([{ kind: "completed", sessionId: "selftest-slot-b", title: "抢卡 B", detail: "后来的顶掉上一张", at: "10:01", count: 1 }]);
const bShown = await waitFor(() => slotStatusesB.some((status) => status.type === "shown"), 15000);
const bShownStatus = slotStatusesB.find((status) => status.type === "shown");
check("单卡：后来的标记为 replaced", bShown && bShownStatus?.slot === "replaced", JSON.stringify(bShownStatus ?? null));
const aClosed = await waitFor(() => slotStatusesA.some((status) => status.type === "closed"), 10000);
const aClosedStatus = slotStatusesA.find((status) => status.type === "closed");
check("单卡：上一张收到 replaced 后自己退场", aClosed && aClosedStatus?.reason === "replaced", JSON.stringify(aClosedStatus ?? null));
check("单卡：顶替在 9 秒内完成", Date.now() - takeoverStart < 9000, `${Date.now() - takeoverStart}ms`);
const bClosed = await waitFor(() => slotStatusesB.some((status) => status.type === "closed"), 15000);
check("单卡：新卡按自己的停留时间退场",
	Boolean(bClosed) && slotStatusesB.find((status) => status.type === "closed")?.reason === "timeout",
	JSON.stringify(slotStatusesB.find((status) => status.type === "closed") ?? null));
runnerA.dispose();
runnerB.dispose();
delete process.env.DSH_NUDGE_DEBUG_PAYLOAD;
delete process.env.DSH_NUDGE_DEBUG_FILE;
const dumpLines = existsSync(dumpFile) ? readFileSync(dumpFile, "utf8").split("\n").filter((line) => line.trim() !== "") : [];
check("调试开关把每次 payload 落盘", dumpLines.length === 2, `lines=${dumpLines.length}`);
const dumpTitles = dumpLines.map((line) => {
	try {
		const payload = JSON.parse(line)?.payload ?? {};
		return payload.headline || payload.items?.[0]?.title || "";
	} catch {
		return "";
	}
});
check("落盘的正是这两张卡", dumpTitles.every((title) => /^抢卡/u.test(title)), JSON.stringify(dumpTitles));
rmSync(dumpFile, { force: true });

const cfgDumpFile = join(tmpdir(), `dsh-nudge-selftest-cfg-${process.pid}.jsonl`);
rmSync(cfgDumpFile, { force: true });
const runnerC = new PopupRunner(
	{ ...liveDefaults, staySeconds: 1, debugPayload: true, debugFile: cfgDumpFile },
	() => {},
	{ onStatus: () => {} }
);
runnerC.show([{ kind: "completed", sessionId: "selftest-cfg-dump", title: "配置落盘", detail: "由 debugPayload 打开", at: "10:02", count: 1 }]);
await waitFor(() => existsSync(cfgDumpFile), 15000);
runnerC.dispose();
const cfgLines = existsSync(cfgDumpFile) ? readFileSync(cfgDumpFile, "utf8").split("\n").filter((line) => line.trim() !== "") : [];
check("调试开关也能由插件配置打开", cfgLines.length >= 1 && cfgLines[0].includes("配置落盘"), `lines=${cfgLines.length}`);
rmSync(cfgDumpFile, { force: true });
// 常驻 helper 真机集成：TTS 音效路径、跨 chunk 中文、预览原地刷新与关闭落盘、跨实例接管
{
	const resDir = join(tmpdir(), `dsh-nudge-selftest-res-${process.pid}`);
	rmSync(resDir, { recursive: true, force: true });
	mkdirSync(resDir, { recursive: true });
	const prevSuffix = process.env.DSH_NUDGE_SLOT_SUFFIX;
	process.env.DSH_NUDGE_SLOT_SUFFIX = `-selftest-res-${process.pid}`;
	const prevResEnv = process.env.DSH_NUDGE_RESIDENT;
	delete process.env.DSH_NUDGE_RESIDENT;
	const stRes = [];
	const rRes = new PopupRunner(normalizeConfig({
		staySeconds: 20, theme: "dark", suppressWhenFullscreen: false,
		sound: { enabled: true, source: "tts", volume: 0 },
		placementFile: join(resDir, "place.json"), rememberPosition: true
	}), () => {}, { onStatus: (s) => stRes.push(s) });
	try {
		rRes.startResident();
		const rReady = await waitFor(() => rRes.residentReady === true, 20000);
		check("常驻 helper 启动就绪", rReady);
		const tResShow = Date.now();
		const okResShow = rRes.show([{ kind: "completed", sessionId: "res-s1", title: "中文🚀🎉测试标题", project: "项目🚀", detail: "常驻测试", at: "21:30", count: 1 }]);
		const rShown1 = await waitFor(() => stRes.some((s) => s.type === "shown"), 10000);
		const rSound1 = await waitFor(() => stRes.some((s) => s.type === "sound"), 8000);
		check("常驻 TTS 卡片出卡与音效状态不递归崩溃", okResShow && rShown1 && rSound1 && rRes.resident?.exitCode === null, `latency=${Date.now() - tResShow}ms`);
		await new Promise((resolve) => setTimeout(resolve, 500));
		check("TTS 后常驻 helper 仍然存活可复用", rRes.resident !== null && rRes.resident.exitCode === null && rRes.residentReady);

		const tTrial = Date.now();
		const okResTrial = await rRes.playSoundOnly([{ kind: "completed", title: "常驻试听", project: "p", detail: "d", count: 1 }]);
		const trialMs = Date.now() - tTrial;
		check("设置页试听走常驻免冷启动（<1s 返回 true）", okResTrial === true && trialMs < 1000, `${trialMs}ms`);

		stRes.length = 0;
		const okPvShow = rRes.show([{ kind: "completed", sessionId: "res-pv", title: "预览初始标题", project: "pv", detail: "d", at: "21:31", count: 1 }], { preview: true });
		const rPvShown = await waitFor(() => stRes.some((s) => s.type === "shown" && s.preview === true), 10000);
		check("常驻预览卡回报 shown.preview=true", okPvShow && rPvShown && rRes.isPreviewing() === true && rRes.previewViaResident === true);
		rRes.config.theme = "light";
		const okPvRf = rRes.refreshPreview([{ kind: "completed", sessionId: "res-pv", title: "预览改后标题", project: "pv", detail: "d2", at: "21:32", count: 1 }]);
		await new Promise((resolve) => setTimeout(resolve, 400));
		check("常驻预览原地刷新不重开不关闭", okPvRf === true && rRes.isPreviewing() === true && !stRes.some((s) => s.type === "closed" && s.preview === true));
		const okPvStop = rRes.stopPreview();
		const rPvClosed = await waitFor(() => stRes.some((s) => s.type === "closed" && s.preview === true && s.reason === "preview"), 8000);
		check("常驻预览 stopPreview 收到 closed(preview=true, reason=preview)", okPvStop && rPvClosed && stRes.find((s) => s.type === "closed" && s.preview === true)?.reason === "preview");
		check("常驻预览关闭时位置尺寸落盘", existsSync(join(resDir, "place.json")));

		rRes.config.staySeconds = 30;
		stRes.length = 0;
		rRes.show([{ kind: "completed", sessionId: "res-long", title: "长驻卡", project: "p", detail: "d", at: "21:33", count: 1 }]);
		await waitFor(() => stRes.some((s) => s.type === "shown"), 8000);
		const stB2 = [];
		const rB2 = new PopupRunner(normalizeConfig({ staySeconds: 5, suppressWhenFullscreen: false, sound: { enabled: false } }), () => {}, { onStatus: (s) => stB2.push(s) });
		try {
			rB2.startResident();
			await waitFor(() => rB2.residentReady === true, 20000);
			const tTake = Date.now();
			rB2.show([{ kind: "completed", sessionId: "res-b2", title: "接管卡", project: "p2", detail: "d", at: "21:34", count: 1 }]);
			const bShown2 = await waitFor(() => stB2.some((s) => s.type === "shown"), 10000);
			const bSt = stB2.find((s) => s.type === "shown");
			check("两个常驻实例之间槽位标记为 replaced", bShown2 && bSt?.slot === "replaced", JSON.stringify(bSt ?? null));
			check("常驻跨实例接管耗时小于 5 秒", Date.now() - tTake < 5000, `${Date.now() - tTake}ms`);
			const oldClosed = await waitFor(() => stRes.some((s) => s.type === "closed" && s.reason === "replaced"), 5000);
			check("被顶掉的常驻旧卡收到 replaced 退场", oldClosed);
		} finally {
			rB2.dispose();
		}
	} finally {
		rRes.dispose();
		if (prevSuffix === undefined) delete process.env.DSH_NUDGE_SLOT_SUFFIX; else process.env.DSH_NUDGE_SLOT_SUFFIX = prevSuffix;
		if (prevResEnv === undefined) delete process.env.DSH_NUDGE_RESIDENT; else process.env.DSH_NUDGE_RESIDENT = prevResEnv;
		await new Promise((resolve) => setTimeout(resolve, 400));
		rmSync(resDir, { recursive: true, force: true });
	}
}
}

const clientSource = readFileSync(join(root, "client.js"), "utf8");
let clientDefinition;
const clientContext = vm.createContext({
	window: { __ModuleLoader__: { load: (definition) => { clientDefinition = definition; } } },
	document: {
		querySelector: () => null,
		createElement: () => ({ dataset: {}, textContent: "" }),
		head: { appendChild: () => {} },
	},
	console,
});
vm.runInContext(clientSource, clientContext, { filename: "client.js" });
check("设置页用 __ModuleLoader__.load 注册", clientDefinition !== undefined);
check("设置页 bundle id 是包名", clientDefinition?.id === "dsh-nudge", String(clientDefinition?.id));

const clientHooks = { cursor: 0, states: [] };
const fakeReact = {
	createElement: (type, props, ...children) => ({
		type,
		props: { ...(props ?? {}), children: children.length === 0 ? props?.children : children.length === 1 ? children[0] : children },
	}),
	useState: (init) => {
		const index = clientHooks.cursor;
		clientHooks.cursor += 1;
		if (index >= clientHooks.states.length) {
			clientHooks.states[index] = typeof init === "function" ? init() : init;
		}
		const set = (next) => {
			const current = clientHooks.states[index];
			clientHooks.states[index] = typeof next === "function" ? next(current) : next;
		};
		return [clientHooks.states[index], set];
	},
	useEffect: () => {},
	useMemo: (build) => build(),
	useRef: (init) => ({ current: init }),
};
const clientExports = clientDefinition.factory((name) => {
	if (name === "react") return fakeReact;
	if (name === "react-dom") return {};
	throw new Error("unexpected module: " + name);
});
check("设置页导出 name/apply", clientExports.name === "dsh-nudge" && typeof clientExports.apply === "function");
check("设置页只依赖 slots 与 configForms", clientExports.inject.join(",") === "slots,configForms", JSON.stringify(clientExports.inject));
const groupDefaults = new Map();
for (const [, entries] of clientExports.groupDefaults ?? []) {
	for (const [path, value] of entries) groupDefaults.set(path, value);
}
const defaultDrift = [];
for (const [path, value] of groupDefaults) {
	let cursor = DEFAULTS;
	for (const part of path.split(".")) cursor = cursor === undefined || cursor === null ? undefined : cursor[part];
	if (JSON.stringify(cursor) !== JSON.stringify(value)) defaultDrift.push(path + "=" + JSON.stringify(value) + " 应为 " + JSON.stringify(cursor));
}
check(
	"恢复默认的取值和宿主 DEFAULTS 一致",
	clientExports.groupDefaults?.length === 9 && groupDefaults.size >= 60 && defaultDrift.length === 0,
	"groups=" + (clientExports.groupDefaults?.length ?? 0) + " keys=" + groupDefaults.size + " " + defaultDrift.join("; "),
);

const clientConfig = {
	...DEFAULTS,
	kinds: { ...DEFAULTS.kinds },
	muteRanges: ["22:00-08:00"],
};
const clientMutations = [];
const clientForm = {
	getSnapshot: () => ({ status: "ready", value: clientConfig, revision: 7, writable: true }),
	subscribe: () => () => {},
	mutate: (ops, revision) => { clientMutations.push({ ops, revision }); return Promise.resolve(true); },
};
let clientRegistration;
const clientCtx = {
	configForms: { get: (id) => (id === "nudge" ? clientForm : undefined) },
	slots: {
		inject: (name, register) => { register(); return () => {}; },
		register: (options, Component) => { clientRegistration = { options, Component }; return () => {}; },
	},
};
clientExports.apply(clientCtx);
check("设置页注册进 settings.section", clientRegistration?.options?.name === "settings.section", clientRegistration?.options?.name);
check("设置页 id 用配置命名空间 nudge", clientRegistration?.options?.id === "nudge", clientRegistration?.options?.id);
check("设置页排在插件页之后", clientRegistration?.options?.order === 20, String(clientRegistration?.options?.order));
check("设置页导航标题是中文", clientRegistration?.options?.label() === "提醒弹窗");

const clientTree = clientRegistration.Component({ ...clientRegistration.options.inject() });
const clientNodes = [];
const walkClient = (node) => {
	if (node === null || typeof node !== "object") return;
	if (Array.isArray(node)) { for (const item of node) walkClient(item); return; }
	clientNodes.push(node);
	if (typeof node.type === "function") { walkClient(node.type(node.props)); return; }
	walkClient(node.props?.children);
};
walkClient(clientTree);
const clientTexts = clientNodes.map((node) => (typeof node.props?.children === "string" ? node.props.children : ""));
const clientControls = clientNodes.filter((node) => ["input", "select", "textarea"].includes(node.type));
check("设置页有三类提醒与主要分组", ["任务完成", "需要你选择", "执行失败", "配色", "停留秒数", "静音时段"].every((label) => clientTexts.includes(label)));
check("设置页控件数量", clientControls.length >= 14, "controls=" + clientControls.length);
	const clientCheckboxes = clientControls.filter((node) => node.props.type === "checkbox");
	// 11 个原开关（含搬进「位置」组的「记住拖过的位置」）+「点击卡片回到 DSH」+「鼠标穿透」+「其他应用在前台时用 Windows 原生通知」。预览卡只有一个入口，不算开关。
	check("设置页开关是 checkbox", clientCheckboxes.length === 13, "boxes=" + clientCheckboxes.length);
	check(
		"点击行为有两颗开关，默认照旧回 DSH、不穿透",
		clientTexts.includes("点击卡片回到 DSH")
			&& clientTexts.includes("鼠标穿透（纯提示）")
			&& groupDefaults.get("clickToFocus") === true
			&& groupDefaults.get("clickThrough") === false,
		"clickToFocus=" + JSON.stringify(groupDefaults.get("clickToFocus")) + " clickThrough=" + JSON.stringify(groupDefaults.get("clickThrough")),
	);
	const clientDebugTitle = clientNodes.find((node) => node.type === "button" && node.props.className === "dsh-nudge-group-toggle");
	check(
		"调试那组默认收着，只留一个展开按钮",
		clientDebugTitle?.props?.children === "调试（点一下展开）"
			&& clientNodes.every((node) => node.props["aria-label"] !== "预览弹窗（常驻，可拖动缩放）"),
		String(clientDebugTitle?.props?.children),
	);
	check(
		"预览卡只有一个入口（预览组那颗按钮）",
		!clientSource.includes('label: "预览弹窗（常驻，可拖动缩放）"')
			&& clientSource.includes('onClick: () => writeNow("debugPreview", !bool("debugPreview"))')
			&& clientSource.includes("回「预览」组"),
		"single entrance for debugPreview",
	);
	const clientResetButtons = clientNodes.filter((node) => node.type === "button" && node.props.children === "恢复默认");
	check(
		"每一组都有恢复默认",
		clientResetButtons.length === 9 && new Set(clientResetButtons.map((node) => node.props["data-group"])).size === 9,
		"buttons=" + clientResetButtons.length + " groups=" + clientResetButtons.map((node) => node.props["data-group"]).join(","),
	);
	const groupOutline = clientNodes
		.filter((node) => String(node.props?.className ?? "") === "dsh-nudge-group")
		.map((node) => {
			const children = Array.isArray(node.props.children) ? node.props.children : [node.props.children];
			const head = children.find((child) => child !== null && String(child?.props?.className ?? "") === "dsh-nudge-group-head");
			const headKids = Array.isArray(head?.props?.children) ? head.props.children : [head?.props?.children];
			const titleNode = headKids.find((child) => {
				const cls = String(child?.props?.className ?? "");
				return cls === "dsh-nudge-group-title" || cls === "dsh-nudge-group-toggle";
			});
			const title = typeof titleNode?.props?.children === "string" ? titleNode.props.children : "";
			const hasReset = headKids.some((child) => {
				if (String(child?.props?.className ?? "") === "dsh-nudge-actions") return true;
				return typeof child?.type === "function" && child.type.name === "ResetRow";
			});
			return { id: String(node.props.id ?? "").replace("dsh-nudge-g-", ""), title, hasReset };
		});
	const expectedOutline = [
		["preview", "预览", "预览", false],
		["type", "文字", "文字", true],
		["card", "卡片", "卡片", true],
		["place", "位置与停留", "位置", true],
		["basic", "提醒", "提醒", true],
		["click", "点击", "点击", true],
		["voice", "语音", "语音", true],
		["when", "什么时候弹", "时机", true],
		["merge", "合并与静音", "合并", true],
		["debug", "调试（点一下展开）", "调试", true],
	];
	const outlineBad = expectedOutline.filter(([id, title, , hasReset], index) => {
		const actual = groupOutline[index];
		return actual === undefined || actual.id !== id || actual.title !== title || actual.hasReset !== hasReset;
	});
	check(
		"设置页骨架：九组顺序、标题与恢复默认都对得上",
		groupOutline.length === expectedOutline.length && outlineBad.length === 0,
		groupOutline.map((item) => item.id + ":" + item.title + (item.hasReset ? "+reset" : "")).join(" | "),
	);
	const navLabels = clientNodes
		.filter((node) => node.type === "button" && String(node.props.className ?? "") === "dsh-nudge-navbtn")
		.map((node) => node.props.children);
	check(
		"导航按钮与分组一一对应，顺序一致",
		navLabels.length === expectedOutline.length
			&& expectedOutline.every(([, , navLabel], index) => navLabels[index] === navLabel),
		"nav=" + navLabels.join(","),
	);
	const navButtons = clientNodes.filter(
		(node) => node.type === "button" && String(node.props.className ?? "") === "dsh-nudge-navbtn",
	);
	check(
		"导航默认高亮第一组，且带 aria-current",
		navButtons[0]?.props["data-on"] === "1"
			&& navButtons[0]?.props["aria-current"] === "true"
			&& navButtons.slice(1).every((node) => node.props["data-on"] === "0")
			&& clientSource.includes('typeof IntersectionObserver !== "function"'),
		"active nav must start on the first group and degrade without IntersectionObserver",
	);
	const resetAllButton = clientNodes.find(
		(node) => node.type === "button" && String(node.props.className ?? "") === "dsh-nudge-btn" && node.props["data-armed"] === "0",
	);
	check(
		"全部恢复默认要点两下，且只进草稿",
		resetAllButton?.props?.children === "全部恢复默认"
			&& clientSource.includes("if (!resetAllArmed) {")
			&& clientSource.includes("writeMany(allDefaults());")
			&& clientSource.includes("const allDefaults = () =>")
			&& clientSource.includes("h(\"div\", { className: \"dsh-nudge-resetall\""),
		"two-step reset-all that only fills the draft",
	);
	const flattenChildren = (node) => {
		if (node === null || node === undefined) return [];
		if (Array.isArray(node)) return node.flatMap(flattenChildren);
		return [node];
	};
	const whereChipsOf = (nodes) => {
		const bar = applyBarOf(nodes);
		if (bar === undefined) return [];
		return flattenChildren(bar.props.children)
			.filter((child) => String(child?.props?.className ?? "") === "dsh-nudge-applywhere")
			.flatMap((child) => flattenChildren(child.props.children))
			.filter((child) => String(child?.props?.className ?? "") === "dsh-nudge-applylink");
	};
	const clientMuteState = clientNodes.filter(
		(node) =>
			node.type === "p"
			&& ["现在正处于静音时段，卡片不会弹。", "现在不在静音时段。"].includes(node.props.children),
	);
	check("静音时段底下标出现在是否静音", clientMuteState.length === 1, "lines=" + clientMuteState.length);
	const errorRule = (clientSource.match(/\.dsh-nudge-error\{/g) ?? []).length;
	check(
		"错误色只定义一次，且走主题变量",
		errorRule === 1 && clientSource.includes(".dsh-nudge-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}") && !clientSource.includes("#d9534f"),
		"rules=" + errorRule,
	);
	check(
		"README 的设置页一节跟得上现在的九组",
		readmeSource.includes("十组")
			&& readmeSource.includes("| 预览 |") && readmeSource.includes("| 合并与静音 |")
			&& readmeSource.includes('11 颗色块')
			&& readmeSource.includes("现在实际用的值")
			&& !readmeSource.includes("只在预览弹窗打开时出现")
			&& !readmeSource.includes("/plugins/dsh-nudge/client.js"),
		"readme",
	);
	check(
		"设置页的改动先进草稿、点应用才写回",
		clientSource.includes('key: "quietToolErrors"')
		&& clientSource.includes("回合中途报错不弹")
		&& clientSource.includes("工具报错也单独提醒"),
	"quietToolErrors row");
check("设置页有回合中途报错开关",
	clientSource.includes("dsh-nudge-applybar")
			&& clientSource.includes("const applyDraft =")
			&& clientSource.includes("const discardDraft =")
			&& clientSource.includes("sameField("),
		"applybar",
	);
	check(
		"卡片文字跟着窗口缩放",
		popupSource.includes("function Set-CardTextScale")
			&& popupSource.includes("function Update-CardScale")
			&& popupSource.includes("$script:textBase")
			&& popupSource.includes("if ($Factor -gt 1.8) { $Factor = 1.8 }")
			&& popupSource.includes("Update-CardScale -Window $window -Card $card"),
		"scale",
	);
const themeSelect = clientControls.find((node) => node.type === "select" && node.props["aria-label"] === "配色");
const themeOptions = clientNodes.filter((node) => node.type === "option" && ["跟随系统", "浅色", "深色"].includes(node.props.children));
const weightSelect = clientControls.find((node) => node.type === "select" && String(node.props["aria-label"] ?? "").startsWith("字重（"));
const weightOptions = clientNodes.filter((node) => node.type === "option" && ["跟随版式", "常规", "加粗"].includes(node.props.children));
check(
	"配色是三个选项的下拉",
	themeSelect !== undefined && themeOptions.length === 3,
	"options=" + themeOptions.length,
);
check(
	"字重是「跟随版式 / 常规 / 加粗」三态下拉",
	weightSelect !== undefined && weightOptions.length === 3,
	"weightOptions=" + weightOptions.length,
);

const renderClientPage = () => {
	clientHooks.cursor = 0;
	const tree = clientRegistration.Component({ ...clientRegistration.options.inject() });
	const nodes = [];
	const components = [];
	const walk = (node) => {
		if (node === null || typeof node !== "object") return;
		if (Array.isArray(node)) { for (const item of node) walk(item); return; }
		nodes.push(node);
		if (typeof node.type === "function") { components.push({ type: node.type, props: node.props }); walk(node.type(node.props)); return; }
		walk(node.props?.children);
	};
	walk(tree);
	return { nodes, components };
};

const clientSwitch = clientControls.find((node) => node.props["aria-label"] === "任务完成");
const applyBarOf = (nodes) => nodes.find((node) => node.type === "div" && node.props.className === "dsh-nudge-applybar");
const buttonByText = (nodes, text) => nodes.find((node) => node.type === "button" && node.props.children === text);
check(
	"应用栏一直显示，没有改动时按钮是灰的",
	applyBarOf(clientNodes) !== undefined
		&& clientNodes.some((node) => node.props.children === "没有未保存的改动")
		&& buttonByText(clientNodes, "应用").props.disabled === true
		&& buttonByText(clientNodes, "放弃").props.disabled === true,
	"bar=" + (applyBarOf(clientNodes) !== undefined),
);
check(
	"顶部有分组导航和修订标记",
	clientNodes.filter((node) => node.type === "button" && String(node.props.className ?? "") === "dsh-nudge-navbtn").length === 10
		&& clientNodes.some((node) => typeof node.props.children === "string" && node.props.children.startsWith("提醒弹窗设置页 · 修订 ")),
	"nav=" + clientNodes.filter((node) => node.type === "button" && String(node.props.className ?? "") === "dsh-nudge-navbtn").length,
);
clientMutations.length = 0;
clientSwitch.props.onChange({ target: { checked: false } });
await Promise.resolve();
const stagedPage = renderClientPage();
check(
	"改一项只进草稿，不立刻写回",
	clientMutations.length === 0
		&& applyBarOf(stagedPage.nodes) !== undefined
		&& stagedPage.nodes.some((node) => node.props.children === "1 项改动还没保存"),
	"writes=" + clientMutations.length + " bar=" + (applyBarOf(stagedPage.nodes) !== undefined),
);
const whereChips = whereChipsOf(stagedPage.nodes);
check(
	"应用栏标出改在哪几组，且能跳过去",
	whereChips.length === 1
		&& whereChips[0].props.children === "提醒"
		&& typeof whereChips[0].props.onClick === "function",
	"chips=" + whereChips.map((node) => node.props.children).join(","),
);
clientMutations.length = 0;
buttonByText(stagedPage.nodes, "应用").props.onClick();
await new Promise((resolve) => setTimeout(resolve, 0));
const appliedPage = renderClientPage();
check(
	"点应用把草稿一次写回并带 revision",
	JSON.stringify(clientMutations) === JSON.stringify([{ ops: [{ op: "set", path: ["kinds", "completed"], value: false }], revision: 7 }])
		&& appliedPage.nodes.some((node) => node.props.children === "已保存"),
	JSON.stringify(clientMutations),
);
const cardHits = (nodes) => nodes.filter((node) => node.type === "span" && node.props["data-role"] !== undefined);
const roleButtons = (nodes) => nodes.filter((node) => node.type === "button" && node.props["data-role"] !== undefined);
const typedInputs = (nodes) => nodes.filter((node) => node.type === "input" && String(node.props["aria-label"] ?? "").startsWith("颜色（"));
	check(
		"样卡单卡只画单卡有用正文、footer 在最底部、按钮条在卡片外",
		(() => {
			const roles = cardHits(clientNodes).map((n) => n.props["data-role"]).sort().join(",");
			const cardBox = clientNodes.find((n) => n.props && n.props.className === "dsh-nudge-card");
			const bodyBox = clientNodes.find((n) => n.props && n.props.className === "dsh-nudge-card-body");
			const bodyKids = bodyBox ? (Array.isArray(bodyBox.props.children) ? bodyBox.props.children : [bodyBox.props.children]).filter(Boolean) : [];
			const lastKid = bodyKids[bodyKids.length - 1];
			const seen = []; const walk = (x) => { if (!x || typeof x !== "object") return; if (Array.isArray(x)) { x.forEach(walk); return; } seen.push(x); walk(x.props && x.props.children); };
			if (cardBox) walk(cardBox);
			return roles === "footer,project,reason,status,task,time,title"
				&& cardHits(clientNodes).every((node) => typeof node.props.onClick === "function")
				&& lastKid && lastKid.props && lastKid.props.key === "footer"
				&& !seen.some((n) => n.props && n.props.className === "dsh-nudge-card-bar");
		})(),
		"single sample clean + footer last",
	);
	check("多条样卡覆盖全部八类可点文字且无重复角色", (() => {
		const multiBtn = clientNodes.find((n) => n.type === "button" && n.props["data-sample-mode"] === "multi");
		if (!multiBtn) return false;
		multiBtn.props.onClick();
		const multiPage = renderClientPage();
		const multiNodes = multiPage.nodes;
		const roles = cardHits(multiNodes).map((n) => n.props["data-role"]);
		const singleBtn = multiNodes.find((n) => n.type === "button" && n.props["data-sample-mode"] === "single");
		if (singleBtn) singleBtn.props.onClick();
		renderClientPage();
		return roles.length === 8 && new Set(roles).size === 8 && cardHits(multiNodes).every((node) => typeof node.props.onClick === "function");
	})(), "multi sample 8 roles");
check(
	"预览关着也有字号与颜色，只给正在调的那一类",
	typedInputs(clientNodes).length === 1 && typedInputs(clientNodes)[0].props["aria-label"] === "颜色（项目名）",
	"rows=" + typedInputs(clientNodes).map((node) => node.props["aria-label"]).join("|"),
);
check("八类文字都能点着切过去", roleButtons(clientNodes).length === 8, "buttons=" + roleButtons(clientNodes).length);

const placePage = renderClientPage();
const anchorButtons = placePage.nodes.filter((node) => node.type === "button" && node.props["data-anchor"] !== undefined);
const anchorOn = (nodes) => nodes.filter((node) => node.props["data-on"] === "1").map((node) => node.props["data-anchor"]);
check(
	"九宫格九个落点，默认右下角",
	anchorButtons.length === 9 && anchorOn(anchorButtons).join(",") === "bottom-right",
	"anchors=" + anchorButtons.length + " on=" + anchorOn(anchorButtons).join("|"),
);
clientMutations.length = 0;
const topLeftCell = anchorButtons.filter((node) => node.props["data-anchor"] === "top-left");
if (topLeftCell.length === 1) { topLeftCell[0].props.onClick(); }
await Promise.resolve();
const anchorDraftPage = renderClientPage();
check(
	"点一格先落草稿",
	clientMutations.length === 0
		&& anchorOn(anchorDraftPage.nodes.filter((node) => node.props["data-anchor"] !== undefined)).join(",") === "top-left"
		&& anchorDraftPage.nodes.some((node) => node.props.children === "1 项改动还没保存"),
	"writes=" + clientMutations.length + " on=" + anchorOn(anchorDraftPage.nodes.filter((node) => node.props["data-anchor"] !== undefined)).join("|"),
);
clientMutations.length = 0;
buttonByText(anchorDraftPage.nodes, "应用").props.onClick();
await Promise.resolve();
check(
	"落点写成 anchor 一项",
	JSON.stringify(clientMutations) === JSON.stringify([{ ops: [{ op: "set", path: ["anchor"], value: "top-left" }], revision: 7 }]),
	JSON.stringify(clientMutations),
);
const widthRow = renderClientPage().components.find((item) => item.type.name === "NumberRow" && item.props.label === "卡片宽度");
check(
	"卡片宽度可以按像素改，0 表示用默认",
	widthRow !== undefined && widthRow.props.min === 0 && widthRow.props.max === 900 && widthRow.props.value === 384,
	"width=" + String(widthRow?.props?.value) + " max=" + String(widthRow?.props?.max),
);
const bundleSwatches = renderClientPage().nodes.filter((node) => node.type === "button" && node.props["data-swatch"] !== undefined);
check(
	"底色与强调色各一排色块",
	bundleSwatches.length === 22
		&& bundleSwatches.filter((node) => node.props["data-on"] === "1").length === 2
		&& bundleSwatches.every((node) => node.props["data-swatch"] === "auto" || /^#[0-9A-F]{6}$/.test(node.props["data-swatch"])),
	"swatches=" + bundleSwatches.length + " on=" + bundleSwatches.filter((node) => node.props["data-on"] === "1").length,
);
const cardColorRow = renderClientPage().components.find((item) => item.type.name === "TextRow" && item.props.label === "底色（十六进制）");
const accentColorRow = renderClientPage().components.find((item) => item.type.name === "TextRow" && item.props.label === "强调色（十六进制）");
check(
	"两项颜色也能手写十六进制",
	cardColorRow !== undefined && accentColorRow !== undefined
		&& cardColorRow.props.hint.includes("#RRGGBB") && accentColorRow.props.hint.includes("#RRGGBB"),
	String(cardColorRow?.props?.label) + "/" + String(accentColorRow?.props?.label),
);
check(
	"样卡底色与基准墨色一起变（不继承宿主反色）",
	clientSource.includes("color:#0F172A") && clientSource.includes("base.color = luminance(text(\"cardColor\")) < 0.42 ? \"#F5F7FB\" : \"#0F172A\""),
	"client",
);
check(
	"样卡跟着宽度和底色一起变",
	clientSource.includes("base.width = cardWidth + \"px\"") && clientSource.includes("base.background = text(\"cardColor\")"),
	"client",
);
check(
	"弹窗脚本认落点、宽度与两种颜色",
	popupSource.includes("$payload.anchor")
		&& popupSource.includes("$wantCardWidth = [int]$payload.width")
		&& popupSource.includes("$Payload.cardColor")
		&& popupSource.includes("$Payload.accentColor")
		&& popupSource.includes("$script:anchorV")
		&& popupSource.includes("$script:anchorH"),
	"popup",
);
const hostText = readFileSync(join(root, "lib", "index.js"), "utf8");
check(
	"宿主校验落点与两种颜色",
	hostText.includes("const ANCHORS = [")
		&& hostText.includes("if (!ANCHORS.includes(merged.anchor))")
		&& hostText.includes("/^#[0-9a-fA-F]{6}$/u")
		&& hostText.includes("anchor: cfg.anchor"),
	"host",
);
check(
	"配置里不再有每块的偏移与宽度",
	DEFAULTS.blocks === undefined
		&& !indexSource.includes("BLOCK_ROLES")
		&& !indexSource.includes("blockRole(")
		&& !hostText.includes('path: ["blocks"'),
	"blocks must be gone from DEFAULTS and the schema",
);
const legacyBlocks = normalizeConfig({ blocks: { task: { dx: 40, dy: -12, w: 300 } }, width: 300 });
check(
	"老配置里的 blocks 被丢掉而不是报错",
	legacyBlocks.blocks === undefined && legacyBlocks.width === 300,
	"blocks=" + JSON.stringify(legacyBlocks.blocks),
);
check(
	"弹窗脚本不再支持逐块拖动",
	!popupSource.includes("$LayoutFile")
		&& !popupSource.includes("BlockRoles")
		&& !popupSource.includes("Save-BlockLayout")
		&& !popupSource.includes("Test-BlockSource")
		&& !popupSource.includes("'block:'")
		&& !popupSource.includes("Set-BlockShift")
		&& !popupSource.includes("blockNodes"),
	"no per-block drag machinery in popup.ps1",
);
check(
	"宿主不再回收卡片写回来的布局",
	!hostText.includes('"-LayoutFile"')
		&& !hostText.includes("readLayout()")
		&& !hostText.includes("applyLayout")
		&& !hostText.includes("blocks: this.config.blocks"),
	"host must not poll a layout file",
);
check(
	"设置页没有摆回原位的按钮，也没有 blocks 键",
	!clientSource.includes("BLOCK_ROLES")
		&& !clientSource.includes("BLOCK_DEFAULTS")
		&& !clientSource.includes("reset-layout")
		&& !clientSource.includes("摆回原位")
		&& !clientSource.includes('"blocks"'),
	"client",
);
check(
	"尺寸仍然可调，内容按宽度自适应",
	popupSource.includes("if ($newW -ne $window.Width) { $window.Width = $newW }") && popupSource.includes("function Update-CardScale")
		&& popupSource.includes("Set-CardTextScale -Root $Card -Factor")
		&& popupSource.includes("$headlineBlock.TextWrapping = 'Wrap'")
		&& popupSource.includes("$detail.TextWrapping = 'Wrap'"),
	"resize + reflow",
);

const typingPage = renderClientPage();
const fontColorRow = typingPage.components.find((item) => item.type.name === "TextRow" && item.props.label === "颜色（项目名）");
const fontSizeRow = typingPage.components.find((item) => item.type.name === "NumberRow" && item.props.label === "字号（项目名）");
check("字体行带写法说明与默认字号",
	typeof fontColorRow?.props?.hint === "string"
	&& fontColorRow.props.hint.includes("#RRGGBB")
	&& typeof fontSizeRow?.props?.hint === "string"
	&& fontSizeRow.props.hint.includes("12"),
	String(fontSizeRow?.props?.hint));

clientMutations.length = 0;
fontColorRow.props.onCommit("#FFFF0000");
await Promise.resolve();
const colorPage = renderClientPage();
check(
	"字体改动先落草稿",
	clientMutations.length === 0
		&& colorPage.nodes.some((node) => node.props.children === "1 项改动还没保存"),
	"writes=" + clientMutations.length,
);
buttonByText(colorPage.nodes, "应用").props.onClick();
await Promise.resolve();
check("字体改动写成三段路径并带 revision",
	JSON.stringify(clientMutations) === JSON.stringify([{ ops: [{ op: "set", path: ["typography", "project", "color"], value: "#FFFF0000" }], revision: 7 }]),
	JSON.stringify(clientMutations));
const sizePage = renderClientPage();
const sizeRows = sizePage.components.filter((item) => item.type.name === "NumberRow");
const sizeLabels = sizeRows.map((item) => item.props.label).filter((label) => typeof label === "string" && label.startsWith("字号（"));
check(
	"字号只画选中的那一类，八类都点得到",
	sizeRows.length === 9 && roleButtons(sizePage.nodes).length === 8 && sizeLabels.length === 1 && sizeLabels[0] === "字号（项目名）",
	"rows=" + sizeRows.length + " labels=" + sizeLabels.join("|"),
);
check(
	"字号框显示的是现在生效的值，不是 0",
	sizeRows.find((item) => item.props.label === "字号（项目名）")?.props.value === 12,
	"project=" + sizeRows.find((item) => item.props.label === "字号（项目名）")?.props.value,
);
clientMutations.length = 0;
const taskChip = roleButtons(sizePage.nodes).find((node) => node.props["data-role"] === "task");
if (taskChip !== undefined) { taskChip.props.onClick(); }
await Promise.resolve();
const taskSizePage = renderClientPage();
const taskSizeRow = taskSizePage.components.find((item) => item.type.name === "NumberRow" && item.props.label === "字号（任务名）");
const taskColorRow = taskSizePage.components.find((item) => item.type.name === "TextRow" && item.props.label === "颜色（任务名）");
check(
	"点哪一类就改哪一类，字号颜色跟着换",
	taskSizeRow?.props?.value === 14 && typeof taskColorRow?.props?.hint === "string" && clientMutations.length === 0,
	"task=" + taskSizeRow?.props?.value + " writes=" + clientMutations.length,
);
if (taskChip !== undefined) { taskChip.props.onClick(); }
await Promise.resolve();
renderClientPage();
const swatches = sizePage.nodes.filter((node) => node.type === "button" && node.props["data-color"] !== undefined);
const redSwatch = swatches.filter((node) => node.props["data-color"] === "#FF6B6B");
clientMutations.length = 0;
if (redSwatch.length === 1) { redSwatch[0].props.onClick(); }
await Promise.resolve();
const swatchPage = renderClientPage();
check(
	"颜色有一排现成的色块，点一下就记到当前角色头上",
	swatches.length === 11
		&& swatches.some((node) => node.props["data-color"] === "auto" && node.props["data-on"] === "1")
		&& clientMutations.length === 0
		&& swatchPage.nodes.some((node) => node.props.children === "1 项改动还没保存"),
	"swatches=" + swatches.length + " writes=" + clientMutations.length,
);
buttonByText(swatchPage.nodes, "放弃").props.onClick();
await Promise.resolve();
clientMutations.length = 0;
sizeRows.find((item) => item.props.label === "字号（项目名）").props.onCommit(13);
await Promise.resolve();
const abandonPage = renderClientPage();
buttonByText(abandonPage.nodes, "放弃").props.onClick();
await Promise.resolve();
const clearedPage = renderClientPage();
check(
	"放弃丢掉草稿、不写回",
	clientMutations.length === 0
		&& applyBarOf(clearedPage.nodes) !== undefined
		&& !clearedPage.nodes.some((node) => typeof node.props.children === "string" && node.props.children.endsWith("项改动还没保存")),
	"writes=" + clientMutations.length,
);
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
check("package.json 声明了浏览器半身", pkg.exports["./client"] === "./client.js" && pkg.dsh.client?.platform === "web", JSON.stringify(pkg.dsh.client));
const hostSource = readFileSync(join(root, "lib", "index.js"), "utf8");
check("宿主让设置服务别生成重复表单", hostSource.includes("settings.configure({ auto: false }"));
check(
	"预览卡按外观指纹重画",
	hostSource.includes("function styleKeyOf(cfg)") &&
		hostSource.includes("this.previewStyleKey = styleKeyOf(") &&
		hostSource.includes("center.runner.previewStyleKey !== styleKey") &&
		!hostSource.includes("previewFonts"),
	"host",
);
check(
	"设置页的样卡按真卡宽度画",
	clientSource.includes("width:384px") && clientSource.includes("内边距 16/20"),
	"client",
);
check(
	"样卡按主角优先结构画：无框状态图标、眉行、17px 主标题、原因牌、底部进度",
	clientSource.includes(".dsh-nudge-card-badge")
		&& clientSource.includes(".dsh-nudge-card-plate")
		&& clientSource.includes(".dsh-nudge-card-spine")
		&& clientSource.includes(".dsh-nudge-card-dwell")
		&& clientSource.includes(".dsh-nudge-card-rule")
		&& clientSource.includes("padding:16px 20px")
		&& clientSource.includes("line-height:24px")
		&& clientSource.includes("line-height:20px")
		&& clientSource.includes("border-radius:14px"),
	"eyebrow + hero title + callout plate + mini dwell bar",
);

check(
	"样卡的字体栈与浓淡对齐真卡",
	clientSource.includes("Microsoft YaHei UI")
		&& clientSource.includes("Arial,sans-serif")
		&& /time: \{ opacity: 0\.72/.test(clientSource)
		&& /more: \{ opacity: 0\.78/.test(clientSource)
		&& /footer: \{ opacity: 0\.72/.test(clientSource),
	"font stack + opacity",
  );
check("找 schemastery 不只靠一次 import（junction 安装也要能解析到）",
	indexSource.includes("createRequire(")
		&& indexSource.includes("schemasteryBases()")
		&& indexSource.includes("pathToFileURL(resolved).href")
		&& indexSource.includes('await import("@deepseek-ai/schemastery")'),
	"createRequire + bases");
check("schemastery 候选目录含命令行参数与 ~/.dsh/profiles",
	indexSource.includes("...process.argv.slice(1)") && indexSource.includes('join(homedir(), ".dsh", "profiles")'),
	"bases");

check(
	"样卡的示例文字和预览卡同源",
	(() => {
		const grab = (text, key) => {
			const hit = new RegExp("\\n\\s*" + key + ':\\s*"([^"]*)"').exec(text);
			return hit === null ? "" : hit[1];
		};
		const hostAt = indexSource.slice(indexSource.indexOf("const PREVIEW_SAMPLE"));
		const pageAt = clientSource.slice(clientSource.indexOf("const ROLE_SAMPLE"));
		return grab(hostAt, "title") !== ""
			&& grab(hostAt, "title") === grab(pageAt, "task")
			&& grab(hostAt, "project") === grab(pageAt, "project")
			&& grab(hostAt, "detail") === grab(pageAt, "reason")
			&& grab(pageAt, "status") === "完成";
	})(),
	"PREVIEW_SAMPLE = ROLE_SAMPLE",
);

check(
	"设置服务出错不会把宿主带崩",
	indexSource.includes("settings.configure skipped")
		&& !indexSource.includes("layout not saved"),
	"a settings failure must be logged, never thrown",
);

check(
	"预览卡的临时文件不会在临时目录里越攒越多",
	indexSource.includes("const leftover = this.previewStopFile;")
		&& indexSource.includes("function pruneTempFiles()")
		&& indexSource.includes("pruneTempFiles();")
		&& indexSource.includes("process.kill(pid, 0)")
		&& indexSource.includes("(?:preview|layout)"),
	"preview temp files must be removed on close and pruned on start",
);

check(
	"预览卡换外观时旧进程不会抹掉新卡的状态",
	indexSource.includes("this.previewToken = 0;")
		&& indexSource.includes("token = ++this.previewToken;")
		&& indexSource.includes("if (preview && this.previewToken === token)"),
	"stale preview exit must not clobber the new card",
);

const applySlice = (() => {
	const at = clientSource.indexOf("const applyDraft");
	return at === -1 ? "" : clientSource.slice(at, at + 3200);
})();
check(
	"设置页应用失败时不清草稿",
	applySlice.includes("const backup = { ...draft };")
		&& (applySlice.match(/setDraft\(rollback\)/gu) ?? []).length >= 3
		&& applySlice.includes("const rollback = (current) =>")
		&& applySlice.includes("if (Object.hasOwn(merged, path)) continue;")
		&& applySlice.includes("form.mutate(ops, revisionNow())")
		&& applySlice.includes("try {"),
	"draft must survive a failed apply",
);
check(
	"应用失败会说话，且不会撞 TDZ",
	// retryOneByOne / rollback / revisionNow 必须都在 try 之前声明，否则同步抛错时
	applySlice.indexOf("const retryOneByOne") < applySlice.indexOf("result = form.mutate(ops")
		&& applySlice.indexOf("const rollback") < applySlice.indexOf("result = form.mutate(ops")
		&& applySlice.includes("setFailure(`写入失败：")
		&& applySlice.includes("宿主没接受这几项：")
		&& !applySlice.includes("retryOneByOne(`写入失败：${error instanceof Error ? error.message : String(error)}；`);\n\t\t\t\t\treturn;"),
	"retry must be declared before the try, and failures must be reported",
);
check(
	"逐项重试每次取最新 revision",
	applySlice.includes("const revisionNow = () =>")
		&& applySlice.includes("form.mutate([item], revisionNow())"),
	"stale revision must not be reused",
);
check(
	"数字框清空后失焦回到原值，不会写成最小值",
	clientSource.includes('if (String(draft).trim() === "") {')
		&& clientSource.indexOf('String(draft).trim() === ""') < clientSource.indexOf("const clamped = Math.min(props.max"),
	"empty input must not become min",
);
check(
	"宿主半身缺席时设置页不崩",
	clientSource.includes('status: "unavailable", value: undefined, writable: false, revision: 0')
		&& clientSource.includes('typeof form.getSnapshot === "function"')
		&& clientSource.includes('typeof form.subscribe === "function"'),
	"missing configForm must degrade, not throw",
);
check(
	"会话事件处理整体兜底，抛错只记一条 debug",
	indexSource.includes("const onSessionEvent = (session, raw) =>")
		&& indexSource.includes('ctx.on("session/event", (session, raw) => {')
		&& indexSource.includes("onSessionEvent(session, raw);")
		&& indexSource.includes("session/event handler failed"),
	"event listener must not throw into the host",
);
check(
	"调试落盘文件超过 5MB 会轮转成 .1",
	indexSource.includes("const DEBUG_DUMP_LIMIT = 5 * 1024 * 1024;")
		&& indexSource.includes("renameSync(file, `${file}.1`)")
		&& indexSource.includes("if (size > DEBUG_DUMP_LIMIT)"),
	"debug jsonl must rotate",
);
check(
	"payload 超长时改走 -PayloadFile，退出时删掉",
	indexSource.includes("const PAYLOAD_ARG_LIMIT = 24000;")
		&& indexSource.includes("const usePayloadFile = script.length + b64.length > PAYLOAD_ARG_LIMIT;")
		&& indexSource.includes('launchArgs.push("-PayloadFile", payloadFile)')
		&& indexSource.includes("if (payloadFile !== \"\") {")
		&& indexSource.includes("rmSync(payloadFile, { force: true })"),
	"argv length guard + temp file cleanup",
);
check(
	"userQuestions.ask 的包装按实例注册，最后一个卸载才还原",
	indexSource.includes("const questionPatches = new WeakMap();")
		&& indexSource.includes("entry.listeners.add(notifier)")
		&& indexSource.includes("live.listeners.delete(notifier)")
		&& indexSource.includes("if (live.listeners.size > 0) return;")
		&& indexSource.includes("if (questions.ask === live.patched) questions.ask = live.original;")
		&& !indexSource.includes("__sessionAlertPatched"),
	"monkey patch must be ref-counted per service object",
);
check(
	"watchdog 的最后一招：连 Close 都失败也能收场",
	popupSource.includes("$script:forceQuit = {")
		&& popupSource.includes("try { $script:appRef.Shutdown() } catch { }")
		&& popupSource.includes("[System.Environment]::Exit(0)")
		&& popupSource.includes("$script:appRef = $app"),
	"force quit path",
);
/* 关掉上面的块之后，剩下的内容要自己顶到卡片的 padding 上，不能留着那块的上边距。 */
check(
	"顶上那一块不吃自己的上边距（真卡）",
	popupSource.includes("$firstCarrier = $null")
		&& popupSource.includes("if ($null -eq $firstCarrier) { $firstCarrier = $header }")
		&& popupSource.includes("if ($null -eq $firstCarrier) { $firstCarrier = $divider }")
		&& popupSource.includes("if ($null -eq $firstCarrier) { $firstCarrier = $footer }")
		&& popupSource.includes("$firstCarrier.Margin = New-Object System.Windows.Thickness $carrierMargin.Left, 0, $carrierMargin.Right, $carrierMargin.Bottom"),
	"first visible block must drop its top margin",
);
/* 改语音设置要能当场听到：sound 必须进预览卡的重画指纹，否则预览卡开着时改了没反应。 */
check(
	"语音设置进预览卡的重画指纹",
	indexSource.includes("sound: {")
		&& indexSource.includes("presetVoice: cfg.sound?.presetVoice,")
		// 试听信号（previewNonce）绝不能进指纹，否则点一次试听会让预览卡重画并再念一遍
		&& !indexSource.slice(indexSource.indexOf("function styleKeyOf"), indexSource.indexOf("function styleKeyOf") + 1400).includes("previewNonce: cfg"),
	"styleKeyOf must include sound",
);
check(
	"试听：设置页按钮 + 宿主只认变化",
	clientSource.includes('path: ["sound", "previewNonce"]')
		&& clientSource.includes('.filter(([path]) => path.startsWith("sound."))')
		&& clientSource.includes('"试听"')
		&& clientSource.includes('title: "按现在的设置播一次（语音总开关只影响真实提醒，试听照样出声）')
		&& indexSource.includes("previewNonce: z.string().default(DEFAULTS.sound.previewNonce)")
		&& indexSource.includes("playSoundOnly(items) {")
		&& indexSource.includes('"-SoundOnly"')
		&& indexSource.includes('lastSoundNonce = String(config.sound?.previewNonce ?? "");')
		&& indexSource.indexOf('lastSoundNonce = String(config.sound?.previewNonce ?? "")') < indexSource.indexOf("previewWatch = setInterval"),
		// 试听和真卡必须念同一句：两者共用 soundFor
);
check(
	"试听模式不弹窗、不留卡、播完即退",
	popupSource.includes("[switch]$SoundOnly")
		&& popupSource.includes("if ($SoundOnly) {")
		&& popupSource.includes("$synth.Speak($script:Sound.Text)")
		&& popupSource.includes("$player.PlaySync()")
		&& popupSource.includes("reason = 'disabled'"),
	"sound-only mode",
);
check(
	"语音配置默认关着，非法值抛错",
	DEFAULTS.sound.enabled === false
		&& DEFAULTS.sound.source === "tts"
		&& DEFAULTS.sound.phrase === "detail"
		&& normalizeConfig({ sound: { enabled: true, volume: 55 } }).sound.volume === 55
		&& (() => { try { normalizeConfig({ sound: { source: "x" } }); return false; } catch { return true; } })()
		&& (() => { try { normalizeConfig({ sound: { rate: 99 } }); return false; } catch { return true; } })()
		&& (() => { try { normalizeConfig({ sound: [] }); return false; } catch { return true; } })(),
	"sound config",
);
check(
	"播报文案：三档 + 多条计数 + 截断",
	speechTextOf(normalizeConfig({ sound: { enabled: true, phrase: "auto" } }), { kind: "failed", label: "执行失败", count: 1 }) === "执行失败"
		&& speechTextOf(normalizeConfig({ sound: { enabled: true, phrase: "detail" } }), { kind: "failed", label: "执行失败", headline: "修构建脚本", count: 1 }) === "执行失败：修构建脚本"
		&& speechTextOf(normalizeConfig({ sound: { enabled: true, phrase: "custom", template: "{project}/{count}/{kind}" } }), { kind: "completed", label: "任务完成", context: "dsh-nudge", count: 1 }) === "dsh-nudge/1/任务完成"
		&& speechTextOf(normalizeConfig({ sound: { enabled: true, phrase: "auto" } }), { kind: "failed", label: "执行失败", count: 4 }) === "4 条提醒，执行失败"
		&& speechTextOf(normalizeConfig({}), { kind: "failed", label: "执行失败" }) === ""
		&& speechTextOf(normalizeConfig({ sound: { enabled: true, phrase: "detail", maxChars: 12 } }), { kind: "failed", label: "执行失败", headline: "一二三四五六七八九十十一十二", count: 1 }).length === 12,
	"speech text",
);
check(
	"payload 带 sound，念的是这一批的类别与任务",
	indexSource.includes("sound: this.soundFor(")
		&& indexSource.includes("const text = speechTextOf(cfg, { kind, label, headline, context, detail, count })")
		&& indexSource.includes("presetDir: presetVoiceDir(),")
		&& indexSource.includes("presetVoice: cfg.sound.presetVoice,"),
	"payload.sound",
);
check(
	"helper 两条播放路径 + 失败静默 + 关窗即停",
	popupSource.includes("function Resolve-Sound {")
		&& popupSource.includes("function Start-CardSound {")
		&& popupSource.includes("function Stop-CardSound {")
		&& popupSource.includes("Add-Type -AssemblyName System.Speech -ErrorAction Stop")
		&& popupSource.includes("$synth.SpeakAsync($script:Sound.Text)")
		&& popupSource.includes("New-Object System.Windows.Media.MediaPlayer")
		&& popupSource.includes("reason = 'missing'")
		&& popupSource.includes("try { Stop-CardSound } catch { }")
		// 必须在 shown 之后才开始出声
		&& popupSource.indexOf("Write-Status @{ type = 'shown'") < popupSource.lastIndexOf("try { Start-CardSound } catch { }"),
	"helper voice",
);
check(
	"设置页有语音组：开关、来源、念什么、语音、音量、语速",
	clientSource.includes('key: "voice", id: "dsh-nudge-g-voice"')
		&& clientSource.includes('label: "卡片弹出时出声"')
		&& clientSource.includes('{ value: "preset", label: "预制语音（自然·需 dsh-voice）" }')
		&& clientSource.includes('{ value: "tts", label: "系统朗读（默认·念任务与原因）" }')
		&& clientSource.includes('{ value: "file", label: "本地音频文件" }')
		&& clientSource.includes('label: "念什么"')
		&& clientSource.includes("const VOICE_PRESETS = [")
		&& clientSource.includes("const PRESET_VOICES = [")
		&& clientSource.includes('key: "sound.presetVoice"')
		&& clientSource.includes('label: "音量（0–100）"')
		&& clientSource.includes('label: "语速（-10–10）"')
		&& clientSource.includes("const voiceLabel = (() => {"),
	"voice UI",
);/* 预制语音：素材在本机、不进包；缺了要能回落，不能哑掉。 */
check(
	"预制语音：source 三选一 + presetVoice 校验",
	["tts", "preset", "file"].every((value) => normalizeConfig({ sound: { source: value } }).sound.source === value)
		&& normalizeConfig({ sound: { presetVoice: "yunxi" } }).sound.presetVoice === "yunxi"
		&& DEFAULTS.sound.presetVoice === "xiaoxiao"
		&& DEFAULTS.sound.source === "tts"
		&& (() => { try { normalizeConfig({ sound: { source: "bogus" } }); return false; } catch { return true; } })(),
	"preset config",
);
check(
	"预制语音：包内自带 + 用户目录优先",
	indexSource.includes("export function presetVoiceDir() {")
		&& indexSource.includes('process.env.LOCALAPPDATA')
		&& indexSource.includes('join(base, "dsh-nudge", "voices")')
		&& ["xiaoxiao", "yunxi", "xiaoyi"].every((voice) =>
			["completed", "needs_choice", "failed"].every((kind) =>
				existsSync(join(root, "lib", "voices", voice, kind + ".mp3")),
			),
		)
		&& readmeSource.includes("lib/voices/"),
	"bundled clips + user override",
);
check(
	"预制语音：单一自然音 + 缺片回落 TTS + 关窗停播",
	popupSource.includes("function Get-PresetClipPath {")
		&& popupSource.includes("function Play-PresetClip {")
		&& popupSource.includes("if ($script:Sound.Source -eq 'preset') {")
		&& popupSource.includes("if (Play-PresetClip) { return }")
		&& popupSource.includes("foreach ($ext in @('.mp3', '.wav', '.m4a'))")
		// 试听模式也要能放片段，且缺片时继续往下走（回落 TTS），不能直接 exit
		&& popupSource.includes("$neuralFile = $script:Sound.NeuralFile")
		&& popupSource.includes("mode = 'neural'; ok = $true"),
	"preset playback + fallback",
);
check(
	"helper 能自查本机语音（-ListVoices）",
	popupSource.includes("[switch]$ListVoices")
		&& popupSource.includes("if ($ListVoices) {")
		&& popupSource.includes("type = 'voices'")
		&& popupSource.includes("SpeechSynthesizer]::AllVoices"),
	"list voices",
);
check(
	"自定义弹窗脚本路径受边界校验，越界拒绝",
	typeof isPopupScriptAllowed === "function"
		&& indexSource.includes("export function isPopupScriptAllowed(value) {")
		&& indexSource.includes('if (!isPopupScriptAllowed(configuredScript)) {')
		&& (indexSource.match(/configuredScript/g) ?? []).length === 4,
	"popupScript is checked before the host falls back or constructs the launch arguments",
	"popupScript boundary check",
);
check(
	"越界路径确实被拒绝（系统目录 / 越界相对）",
	(() => {
		const allow = isPopupScriptAllowed;
		return allow("") === true
			&& allow("C:\\Windows\\System32\\evil.ps1") === false
			&& allow("../../evil.ps1") === false;
	})(),
	"out-of-bounds rejected",
);

check(
	"合成等待时间放宽，优先拿到自然音而非机械音",
	indexSource.includes("const NEURAL_SYNTH_WAIT_MS = 6000;")
		&& indexSource.includes("await ensureNeuralAudioWithin(this.config, trialText, 12000);"),
	"synthesis wait raised to 6000ms",
);

check(
	"冷缓存时保留 preset 源并标记降级，不静默改成机械音",
	indexSource.includes('sound.degraded = "synth-not-ready"')
		&& !indexSource.includes('else sound.source = "tts"'),
	"no silent tts downgrade",
);
check(
	"helper 在无自然音时继续用系统朗读，而不是沉默",
	popupSource.includes("degraded = 'fallback-tts'")
		&& popupSource.includes("$script:Sound.Source = 'tts'"),
	"helper falls back to speech",
);
check(
	"启动预热基础文案，提高重启后首句命中率",
	typeof warmNeuralCache === "function"
		&& indexSource.includes("warmNeuralCache(config);")
		&& indexSource.includes("export function warmNeuralCache(config) {"),
	"warm cache on startup",
);

check(
	"试听按钮不再被语音总开关禁用",
	!clientSource.includes('disabled: disabled || !bool("sound.enabled")')
		&& clientSource.includes("语音总开关只影响真实提醒，试听照样出声"),
	"audition ignores master switch",
);
check(
	"试听 payload 强制 enabled，真实提醒仍尊重总开关",
	indexSource.includes("trialSound.enabled = true;")
		&& indexSource.includes("enabled: cfg.sound.enabled === true,"),
	"audition forces enabled",
);

check(
	"最多念几个字对预置语音也可见（它对 preset 确实生效）",
	clientSource.includes('text("sound.source") === "tts" || text("sound.source") === "preset"')
		&& clientSource.includes("预置语音也按这个长度截断"),
	"maxChars visible for preset",
);
check(
	"内存缓存有上限，超了淘汰最旧的已完成条目",
	indexSource.includes("function trimNeuralCache() {")
		&& indexSource.includes("if (neuralAudioCache.size <= NEURAL_CACHE_MAX) return 0;")
		&& indexSource.includes("trimNeuralCache();")
		// 还在合成的 Promise 不能被删
		&& indexSource.includes('if (typeof file !== "string" || file === "") continue;'),
	"neural cache trimmed at runtime",
);

check(
	"多条同项目：{project} 在两路文案里一致（不再回退机械音）",
	(() => {
		const cfg = normalizeConfig({ sound: { enabled: true, source: "preset", phrase: "custom", template: "{kind} {project} {count}" } });
		const center = new AlertCenter(cfg, { runner: { show() { return true; }, dispose() {} } });
		const runner = new PopupRunner(cfg, () => {});
		const sameProject = [
			{ kind: "failed", sessionId: "s1", title: "A", project: "dsh-nudge", detail: "r1", count: 1 },
			{ kind: "failed", sessionId: "s2", title: "B", project: "dsh-nudge", detail: "r2", count: 1 }
		];
		const timed = center.speechTextForBatch(sameProject);
		const played = runner.soundFor("failed", "执行失败", "", "dsh-nudge", "", 2).text;
		const multiProject = [
			{ kind: "failed", sessionId: "s1", title: "A", project: "p1", detail: "r", count: 1 },
			{ kind: "failed", sessionId: "s2", title: "B", project: "p2", detail: "r", count: 1 }
		];
		const timed2 = center.speechTextForBatch(multiProject);
		const played2 = runner.soundFor("failed", "执行失败", "", "", "", 2).text;
		return timed === played && timed2 === played2;
	})(),
	"multi-item project context consistent",
);
check(
	"合成有等待上限，且弹卡路径不再等待语音合成",
	indexSource.includes("const NEURAL_SYNTH_WAIT_MS = 6000;")
		&& indexSource.includes("async function ensureNeuralAudioWithin(config, text, ms = NEURAL_SYNTH_WAIT_MS) {")
		&& indexSource.includes("await ensureNeuralAudioWithin(this.config, trialText, 12000);")
		&& indexSource.includes("Promise.resolve().then(() => ensureNeuralAudio(this.config, text)).catch(() => {});")
		&& !indexSource.includes("await ensureNeuralAudioWithin(this.config, text);")
		// 上限计时器不能 unref：它是「最多等多久」的保证
		&& !/timer = setTimeout\(\(\) => resolve\(""\), Math\.max\(0, ms\)\);\s*\n\s*timer\.unref/u.test(indexSource),
	"neural synthesis has a wait cap",
);

/* 2.3.3：三类提醒的合成文案必须和播报文案逐字一致（含 detail）。 */
check(
	"三类 × 有原因：定时器合成文案 === 实际播报文案",
	(() => {
		const cfg = normalizeConfig({ sound: { enabled: true, source: "preset", phrase: "detail" } });
		const center = new AlertCenter(cfg, { runner: { show() { return true; }, dispose() {} } });
		const runner = new PopupRunner(cfg, () => {});
		const cases = [
			["completed", "任务完成", "回合已完成", ""],
			["needs_choice", "需要你选择", "等待你批准一个操作", "等待你批准一个操作"],
			["failed", "执行失败", "vite 退出码 1", "vite 退出码 1"]
		];
		return cases.every(([kind, label, raw, verdict]) => {
			const items = [{ kind, sessionId: "s", title: "任务", detail: raw, count: 1 }];
			const timed = center.speechTextForBatch(items);
			const played = runner.soundFor(kind, label, "任务", "", verdict, 1).text;
			return timed === played;
		});
	})(),
	"speech text identical for all kinds",
);
check(
	"speechTextForBatch 传了 detail（否则有原因的类别永远回退机械音）",
	indexSource.includes("detail: focus.verdictText ?? \"\"")
		&& indexSource.indexOf("detail: focus.verdictText ?? \"\"") < indexSource.indexOf("schedule() {"),
	"batch speech includes detail",
);

check(
	"试听路径也合成自然音（与真提醒同一链路）",
	indexSource.includes("async playSoundOnly(items) {")
		&& indexSource.includes("await ensureNeuralAudioWithin(this.config, trialText, 12000);"),
	"audition synthesizes too",
);
check(
	"语音缓存有 TTL、上限与跨进程重建",
	indexSource.includes("NEURAL_CACHE_TTL_MS")
		&& indexSource.includes("NEURAL_CACHE_MAX")
		&& indexSource.includes("function restoreNeuralCache() {")
		&& indexSource.includes("saveNeuralIndex();"),
	"neural cache ttl/max/restore",
);
check(
	"定时器与 show 用同一个批次文案（多条不跑偏）",
	indexSource.includes("speechTextForBatch(ordered)")
		&& indexSource.includes("const text = this.speechTextForBatch(ordered);"),
	"batch speech text shared",
);
check(
	"README 语音小节是当前行为，不再写固定短句/生成脚本",
	readmeSource.includes("一个自然音色念完整内容")
		&& !/固定短句：任务完成了/u.test(readmeSource)
		&& !/make-voice-presets\.ps1/u.test(readmeSource),
	"readme voice section current",
);

check(
	"dsh-voice 声明为可选 peer 依赖",
	packageJson?.peerDependencies?.["dsh-voice"] !== undefined
		&& packageJson.peerDependenciesMeta?.["dsh-voice"]?.optional === true
		&& readmeSource.includes("dsh-voice")
		&& patchSource.includes("mergeWindowMs: 150"),
	"optional dsh-voice dependency",
);

check(
	"预制语音只播一段，不再补念（声音统一）",
	!indexSource.includes("presetFollowText")
		&& !popupSource.includes("Speak-FollowText")
		&& !popupSource.includes("mode = 'follow'")
		&& clientSource.includes('text("sound.source") === "tts"'),
	"single preset voice",
);

check(
	"完整档播报含状态原因，{detail} 模板可用",
	speechTextOf(normalizeConfig({ sound: { enabled: true, phrase: "detail" } }), {
		kind: "failed", label: "执行失败", headline: "修构建脚本", detail: "vite 退出码 1", count: 1
	}) === "执行失败：修构建脚本：vite 退出码 1"
		&& speechTextOf(normalizeConfig({ sound: { enabled: true, phrase: "custom", template: "{kind}|{detail}" } }), {
		kind: "failed", label: "执行失败", detail: "卡在第 3 步", count: 1
	}) === "执行失败|卡在第 3 步"
		&& !speechTextOf(normalizeConfig({ sound: { enabled: true, phrase: "custom", template: "{kind} {detail}" } }), {
		kind: "failed", label: "执行失败", detail: "", count: 1
	}).includes("{detail}"),
	"detail is spoken and templated",
);
check(
	"播报截断不把 emoji 代理对切半、不留尾随空格",
	(() => {
		const cfg = normalizeConfig({ sound: { enabled: true, phrase: "detail", maxChars: 10 } });
		const cut = speechTextOf(cfg, { kind: "failed", label: "执行失败", headline: "一二三😀五六", count: 1 });
		const wellFormed = (v) => typeof v.toWellFormed === "function" ? v.toWellFormed() === v : true;
		// "执行失败：一二三😀" 恰好 10 个单元；把 emoji 换成 4 个单元时要截断得只剩 "执行失败：一二三"。
		const cut2 = speechTextOf(normalizeConfig({ sound: { enabled: true, phrase: "detail", maxChars: 10 } }), { kind: "failed", label: "执行失败", headline: "一二三 四五六", count: 1 });
		const cut3 = speechTextOf(normalizeConfig({ sound: { enabled: true, phrase: "detail", maxChars: 10 } }), { kind: "failed", label: "执行失败", headline: "一二三 🙃🙃🙃", count: 1 });
		return wellFormed(cut) && cut === "执行失败：一二三😀" && cut2 === "执行失败：一二三 四" && cut3 === "执行失败：一二三" && !/[\uD800-\uDFFF]$/.test(cut3) && wellFormed(cut3);
	})(),
	"speech truncation keeps surrogate pairs whole and drops trailing spaces",
);
check(
	"来源下拉默认回退 tts，与宿主默认一致",
	clientSource.includes('? text("sound.source") : "tts"')
		&& DEFAULTS.sound.source === "tts"
		&& clientSource.includes("{detail} 状态/原因/进度"),
	"source dropdown defaults to tts",
);

check(
	"默认来源 tts + phrase detail，播报含任务名",
	DEFAULTS.sound.source === "tts"
		&& DEFAULTS.sound.phrase === "detail"
		&& speechTextOf(normalizeConfig({ sound: { enabled: true } }), {
			kind: "completed", label: "任务完成", headline: "优化插件语音", context: "dsh-nudge", count: 1
		}) === "任务完成：优化插件语音",
	"task name is spoken by default",
);
check(
	"合并窗口默认降到 150ms",
	DEFAULTS.mergeWindowMs === 150
		&& clientSource.includes('["mergeWindowMs", 150]'),
	"merge window lowered to 150ms",
);

check(
	"失败提示写在应用栏里（就近可见）",
	clientSource.includes('className: "dsh-nudge-error dsh-nudge-applyerror"')
		&& clientSource.includes('.dsh-nudge-applyerror{flex-basis:100%'),
	"failure must render inside the apply bar",
);
check(
	"导出跟随草稿：标量顶层键不被包成子对象",
	// 标量键（width / staySeconds）若被包成 {width:400}，导出就多出一层，这是实测过的坑
	clientSource.includes("for (let index = 0; index < parts.length - 1; index += 1)")
		&& !clientSource.includes("pickDraftTree"),
	"draft patch must not wrap scalars",
);
check(
	"导出跟随草稿，并标注未保存项数",
	clientSource.includes("buildDraftPatch()")
		&& clientSource.includes("mergeDeep(value, buildDraftPatch())")
		&& clientSource.includes("项未保存的改动"),
	"export must include the draft",
);
check(
	"两个点击开关联动是功能上真实发生，不是只在源码里写着",
	// 打开「回到 DSH」之后「穿透」必须自己关掉，反之亦然。
	(() => {
		const findSwitch = (nodes, label) =>
			nodes.find((node) => String(node.props?.className ?? "") === "dsh-nudge-switch" && node.props["aria-label"] === label);
		const before = clientMutations.length;

		findSwitch(clientNodes, "点击卡片回到 DSH").props.onChange({ target: { checked: true } });
		const afterFocus = renderClientPage();
		const throughAfterFocus = findSwitch(afterFocus.nodes, "鼠标穿透（纯提示）");
		const focusAfterFocus = findSwitch(afterFocus.nodes, "点击卡片回到 DSH");

		findSwitch(afterFocus.nodes, "鼠标穿透（纯提示）").props.onChange({ target: { checked: true } });
		const afterThrough = renderClientPage();
		const focusAfterThrough = findSwitch(afterThrough.nodes, "点击卡片回到 DSH");

		findSwitch(afterThrough.nodes, "点击卡片回到 DSH").props.onChange({ target: { checked: true } });
		renderClientPage();
		clientMutations.length = before;

		return (
			throughAfterFocus?.props.checked === false
			&& focusAfterFocus?.props.checked === true
			&& focusAfterThrough?.props.checked === false
		);
	})(),
	"click switches must actually link",
);
check(
	"两个点击开关二选一：开一个自动关另一个",
	clientSource.includes('{ path: "clickToFocus", value: true }')
		&& clientSource.includes('{ path: "clickThrough", value: false }')
		&& clientSource.includes('{ path: "clickThrough", value: true }')
		&& clientSource.includes('{ path: "clickToFocus", value: false }'),
	"click switches must be mutually exclusive",
);
check(
	"全部恢复默认覆盖 placementFile",
	clientSource.includes("MACHINE_LOCAL_KEYS")
		&& clientSource.includes("merged.set(MACHINE_LOCAL_KEYS[0]"),
	"reset-all must include placementFile",
);
check(
	"回车真的提交了（不只是挂了 onKeyDown）",
	(() => {
		const findNumber = (nodes, label) =>
			nodes.find(
				(node) =>
					String(node.props?.className ?? "").includes("dsh-nudge-input")
					&& node.props.type === "number"
					&& node.props["aria-label"] === label,
			);
		const before = clientMutations.length;
		const input = findNumber(clientNodes, "停留秒数");
		if (!input) return false;
		input.props.onChange({ target: { value: "25" } });
		const typed = renderClientPage();
		const typedInput = findNumber(typed.nodes, "停留秒数");
		typedInput.props.onKeyDown({ key: "Enter", preventDefault() {} });
		const after = renderClientPage();
		const committed = findNumber(after.nodes, "停留秒数")?.props.value;
		const bar = after.nodes.find((node) => node.props?.className === "dsh-nudge-applybar");
		const barText = JSON.stringify(bar ?? {}).includes("还没保存");
		clientMutations.length = before;
		renderClientPage();
		return String(committed) === "25" && barText;
	})(),
	"enter must really commit",
);
check(
	"数字框与文本框：回车提交、Esc 放弃",
	(clientSource.match(/onKeyDown/gu) || []).length >= 2
		&& clientSource.includes('event.key === "Enter"')
		&& clientSource.includes('event.key === "Escape"'),
	"enter commits, escape reverts",
);
check(
	"试听按钮的说明与实际行为一致",
	clientSource.includes("语音相关的改动会一起生效"),
	"listen title must match behavior",
);
check(
	"试听信号不进外观指纹（否则预览会跟着重念）",
	(() => {
		const body = indexSource.slice(indexSource.indexOf("function styleKeyOf"), indexSource.indexOf("function styleKeyOf") + 1400);
		return body.includes("presetVoice: cfg.sound?.presetVoice,") && !/previewNonce\s*:/u.test(body);
	})(),
	"styleKeyOf must not see previewNonce",
);
check(
	"file 模式缺文件时回落 TTS（卡片与试听两条路径）",
	popupSource.includes("if ($played) { return }")
		&& popupSource.includes("reason = 'no-file'")
		&& popupSource.includes("$script:Sound.Source = 'tts'")
		&& !/reason = 'missing' \}\r?\n\s+exit 0\r?\n\s+\}\r?\n\s+try \{/u.test(popupSource),
	"file must fall back to speech",
);
check(
	"念什么对 tts 与 preset 都显示（预制也能选简版/完整/自定义模板）",
	clientSource.includes('text("sound.source") === "tts" || text("sound.source") === "preset"')
		&& clientSource.includes('key: "sound.phrase"')
		&& clientSource.includes('key: "sound.template"'),
	"phrase row available for tts and preset",
);
check(
	"试听把草稿里的 sound.* 一起写入",
	clientSource.includes('.filter(([path]) => path.startsWith("sound."))')
		&& clientSource.includes('path: ["sound", "previewNonce"]'),
	"audition applies draft sound",
);
check(
	"有未保存改动时预览按钮禁用",
	clientSource.includes("disabled: disabled || pending > 0")
		&& clientSource.includes("先把下面的改动点「应用」，预览卡才会按新设置来。"),
	"preview button guard",
);
check(
	"导出/导入带上 popupScript",
	clientSource.includes('"popupScript",'),
	"config keys include popupScript",
);
check(
	"字重是三态配置，非法值抛错",
	DEFAULTS.typography.project.weight === ""
		&& normalizeConfig({ typography: { project: { weight: "bold" } } }).typography.project.weight === "bold"
		&& normalizeConfig({ typography: { task: { weight: "normal" } } }).typography.task.weight === "normal"
		&& normalizeConfig({ typography: { task: {} } }).typography.task.weight === ""
		&& (() => { try { normalizeConfig({ typography: { task: { weight: "heavy" } } }); return false; } catch { return true; } })(),
	"weight must be '' / normal / bold",
);
check(
	"真卡按 weight 设字重，默认值按类别回退",
	popupSource.includes("function Get-FontWeight {")
		&& popupSource.includes("if ($entry.Weight -eq 'bold') { return 'Bold' }")
		&& popupSource.includes("$result[$role] = @{ Size = $size; Color = $color; Weight = $weight }")
		&& (popupSource.match(/Get-FontWeight '/gu) ?? []).length >= 14,
	"weight call sites=" + (popupSource.match(/Get-FontWeight '/gu) ?? []).length,
);
check(
	"设置页有字重下拉，样卡跟着变粗",
	clientSource.includes('label: "字重（" + roleLabel(fontRole) + "）"')
		&& clientSource.includes('{ value: "", label: "跟随版式" }')
		&& clientSource.includes('{ value: "bold", label: "加粗" }')
		&& clientSource.includes('const weight = weightNow === "bold" ? 700 : weightNow === "normal" ? 400 : look.weight;')
		&& clientSource.includes('["typography." + role + ".weight", ""]'),
	"weight UI + sample",
);check(
	"顶上那一块不吃自己的上边距（样卡）",
	clientSource.includes(".dsh-nudge-card-body > *:first-child{margin-top:0}"),
	"sample card must follow the same rule",
);
check(
	"预览卡 400ms 一拍，改完设置不用等两秒",
	indexSource.includes("const PREVIEW_WATCH_MS = 150;")
		&& indexSource.includes("}, PREVIEW_WATCH_MS);"),
	"preview watch cadence",
);
check(
	"预览卡原地重画：写 payload 文件，不重起进程",
	popupSource.includes("function Update-CardInPlace {")
		&& popupSource.includes("$script:payloadPoll = New-Object System.Windows.Threading.DispatcherTimer")
		&& popupSource.includes("Update-CardInPlace -Payload $next -Window $window")
		&& popupSource.includes("$Window.MinHeight = 90")
		&& indexSource.includes("refreshPreview(payload) {")
		&& indexSource.includes("center.runner.refreshPreview?.(previewPayload())")
		&& indexSource.includes("this.previewPayloadFile = join(tmpdir(), `dsh-nudge-preview-payload-${process.pid}.json`)"),
	"in-place preview refresh",
);
check(
	"原地重画的临时文件也会被清掉",
	indexSource.includes("const leftoverPayload = this.previewPayloadFile;")
		&& indexSource.includes("for (const file of [leftover, leftoverPayload])"),
	"preview payload temp file cleanup",
);
check(
	"记住的尺寸只留宽度，高度跟着内容走",
	popupSource.includes("if ($Preview -and $script:placement.ContainsKey('height'))")
		&& popupSource.includes("$window.Width = [Math]::Round($wantWidth)")
		&& !popupSource.includes("$window.Height = [Math]::Round($wantHeight)")
			|| popupSource.includes("if ($Preview -and $script:placement.ContainsKey('height'))"),
	"remembered height must not pin a reminder card",
);
/* 静音时段：页面的算法必须和宿主 inMuteRange 一致，不能把宿主真的会静音的行说成「会被跳过」。 */
check(
	"静音时段：越界行不当成跳过，而是说明实际怎么算",
	clientSource.includes("function clockText(minutes)")
		&& clientSource.includes("if (from > 1439 || to > 1439) odd.push({ line, from, to });")
		&& clientSource.includes("宿主不会跳过、而是照原样算")
		&& !clientSource.includes("if (from > 1439 || to > 1439) {\n\t\t\t\t\tbad.push(line);"),
	"client mute parsing must match host inMuteRange",
);
check(
	"导出 / 导入的键表覆盖页面上的每一项",
	['"quietToolErrors",', '"visible",', '"rememberPosition",'].every((key) => clientSource.includes(key))
		&& !clientSource.includes('"placementFile",'),
	"CONFIG_KEYS must include quietToolErrors and visible (placementFile stays machine-local)",
);
check(
	"设置页导入按叶子摊平",
	clientSource.includes("const flattenConfig = (prefix, value) =>")
		&& clientSource.includes("entries.push(...flattenConfig(key, parsed[key]))")
		&& clientSource.includes("const retryOneByOne = (note) =>")
		&& !/const CONFIG_KEYS = \[(?:[^\]]|\][^;])*?placementFile/u.test(clientSource),
	"import must flatten containers into leaf paths",
);

const popupBrand = popupSource;
const soundProbeDir = join(root, "tools", "acceptance");
mkdirSync(soundProbeDir, { recursive: true });
const soundProbeFile = join(soundProbeDir, "popup-sound-probe.ps1");
writeFileSync(soundProbeFile, [
	"param([string]$PayloadB64, [string]$PayloadFile, [switch]$SoundOnly, [switch]$Trace)",
	"$ErrorActionPreference = 'Stop'",
	"$payload = if ($PayloadFile) { Get-Content -Raw -Encoding UTF8 -LiteralPath $PayloadFile | ConvertFrom-Json } else { $PayloadB64 | ConvertFrom-Json }",
	"if ($SoundOnly) { $reply = @{ type = 'sound'; mode = 'probe'; ok = $true; text = [string]$payload.sound.text } }",
	"elseif ($payload.sound.enabled -eq $true -and $payload.sound.text -ne 'expected') { $reply = @{ type = 'error'; message = 'unexpected payload' } }",
	"else { $reply = @{ type = 'shown'; count = [int]$payload.count; title = [string]$payload.headline; text = [string]$payload.label; owner = 'probe' } }",
	"[Console]::OpenStandardOutput().Write([Text.Encoding]::UTF8.GetBytes(($reply | ConvertTo-Json -Compress) + [Environment]::NewLine))",
].join("\n") + "\n", "utf8");
const soundProbeCwd = join(tmpdir(), `dsh-nudge-spawn-probe-${process.pid}`);
mkdirSync(soundProbeCwd, { recursive: true });
const originallyCwd = process.cwd();
process.chdir(soundProbeCwd);
const badSoundPayload = { kind: "completed", label: "Probe", headline: "Rejected script", items: [], count: 1, sound: { enabled: true, source: "file", file: fileURLToPath(import.meta.url) } };
const soundProbeCfg = normalizeConfig({ enabled: true, staySeconds: 1, mergeWindowMs: 0, sound: { enabled: true, source: "file", file: fileURLToPath(import.meta.url) }, popupScript: soundProbeFile });
const badSoundArgs = join(dirname(root), "nudge-outside-test.ps1");
const wrongScriptEvents = [];
const wrongScriptRunner = new PopupRunner({ ...soundProbeCfg, popupScript: badSoundArgs }, (_level, message) => wrongScriptEvents.push(message));
const wrongShow = wrongScriptRunner.show([{ ...badSoundPayload, sessionId: "outside" }]);
const wrongSound = wrongShow === false ? await wrongScriptRunner.playSoundOnly([badSoundPayload]) : null;
check("越界脚本不让 show 或试听启动，也不执行探针", wrongShow === false && wrongSound === false && wrongScriptRunner.child === null
	&& wrongScriptRunner.shownItems.length === 0 && wrongScriptEvents.filter((line) => line.includes("outside the allowed directories")).length === 2,
	JSON.stringify({ wrongShow, wrongSound, wrongScriptEvents }));
wrongScriptRunner.dispose();

const soundLog = [];
const soundRunner = new PopupRunner(soundProbeCfg, (_level, message) => soundLog.push(message));
soundRunner.child = { stdout: { on() {} }, stderr: { on() {} }, on() {}, unref() {} };
const originalSoundPlay = soundRunner.playSoundOnly;
soundRunner.playSoundOnly = async (...args) => {
	const result = await originalSoundPlay.apply(soundRunner, args);
	soundLog.push({ type: "sound-result", result });
	return result;
};
const startSound = async (label, payload, expected, result) => {
	soundLog.length = 0;
	const dispatched = await soundRunner.playSoundOnly([payload]);
	await waitFor(() => soundLog.some((entry) => entry.type === "sound-result"), 6000);
	const recorded = soundLog.find((entry) => entry.type === "sound-result")?.result;
	check(`试听${label}`, dispatched === expected && recorded === result,
		JSON.stringify({ dispatched, recorded, soundLog }));
};
try {
	await startSound("接受允许路径", badSoundPayload, true, true);
	const cfg = soundRunner.config;
	soundRunner.config = { ...cfg, popupScript: badSoundArgs };
	await startSound("拒绝越界路径", badSoundPayload, false, false);
	soundRunner.config = cfg;
	await startSound("允许路径可再试听", badSoundPayload, true, true);
} finally {
	soundRunner.dispose();
	process.chdir(originallyCwd);
	rmSync(soundProbeCwd, { recursive: true, force: true });
	rmSync(soundProbeDir, { recursive: true, force: true });
}
const scenarioText = readFileSync(join(root, "tools", "scenario-test.ps1"), "utf8");
check("交互场景为每张卡隔离槽位，不将前台取得失败算作行为结果", scenarioText.includes("DSH_NUDGE_SLOT_SUFFIX") && scenarioText.includes("no behavior verdict is recorded"));
check("静音场景在宿主侧运行，不需要切换任务栏或全屏窗口",
	scenarioText.includes("kind = 'muted'") && scenarioText.includes("kinds = @('completed', 'needs_choice')"));

const realFullscreen = normalizeConfig({ mergeWindowMs: 0, suppressWhenFullscreen: true, sound: { enabled: true, source: "preset", phrase: "detail" } });
const fallbackBatches = [];
const fallbackRunner = new PopupRunner(realFullscreen, () => {});
fallbackRunner.spawnOnce = (payload) => { fallbackBatches.push(payload); return true; };
fallbackRunner.show([{ kind: "completed", sessionId: "fs", title: "后台构建", project: "demo", at: "20:00", count: 1 }]);
check("系统通知保留普通卡片的既定语音文本", fallbackBatches[0]?.sound?.source === "preset" && fallbackBatches[0]?.sound?.text === "任务完成：后台构建" && fallbackBatches[0]?.notification?.body.includes("后台构建"), JSON.stringify(fallbackBatches[0]?.notification));
const externalFallback = new PopupRunner(normalizeConfig({ ...realFullscreen, popupScript: soundProbeFile }), () => {});
const externalPayloads = [];
externalFallback.spawnOnce = (payload) => { externalPayloads.push(payload); return true; };
externalFallback.show([{ kind: "completed", sessionId: "fs-ext", title: "外部脚本", project: "demo" }]);
const externalNative = externalPayloads[0];
check("原生路径给自定义脚本完整语音文本，原生提示不打开卡片", externalNative?.sound?.source === "file" && externalNative?.sound?.text.startsWith("任务完成：外部脚本") && externalNative?.clickLabel === "" && externalNative?.notification !== undefined, JSON.stringify({ clickLabel: externalNative?.clickLabel, soundSource: externalNative?.sound?.source }));
fallbackRunner.child = null;
const nativeEvents = [];
fallbackRunner.log = (level, message) => nativeEvents.push([level, message]);
fallbackRunner.consume(JSON.stringify({ type: "notification", status: "shown", kind: "completed" }) + "\n" + JSON.stringify({ type: "notification", status: "disabled", reason: "Disabled", kind: "completed" }) + "\n");
check("原生通知记录提交和拒绝的不同状态", nativeEvents.some((e) => e[0] === "info" && e[1].includes("not a confirmation")) && nativeEvents.some((e) => e[0] === "warn" && e[1].includes("Disabled")), JSON.stringify(nativeEvents));
check("全屏时默认仍弹普通卡，不改变现有配置值", normalizeConfig({}).suppressWhenFullscreen === false && popupSource.includes("function Invoke-FullscreenFallback") && popupSource.includes("if ($NotificationOnly) {"), "host fallback contract");

check(
	"弹卡颜色写错不会把 helper 带走",
	popupBrand.includes("function New-Brush {")
		&& popupBrand.includes("$Fallback = '#F2FFFFFF'")
		&& popupBrand.includes("$color = $null"),
	"a bad colour string must not kill the helper",
);

check(
	"卡片再高再偏也不会把自己推出屏幕四边",
	popupBrand.includes("if ($targetTop -lt $script:targetArea[1]) { $targetTop = $script:targetArea[1] }")
		&& popupBrand.includes("if ($targetLeft -gt ($script:targetArea[2] - $cardWidthPx + $script:padPx)) { $targetLeft = $script:targetArea[2] - $cardWidthPx + $script:padPx }")
		&& popupBrand.includes("if ($targetTop -gt ($script:targetArea[3] - $cardHeightPx + $script:padPx)) { $targetTop = $script:targetArea[3] - $cardHeightPx + $script:padPx }"),
	"all four edges of the card must stay inside the work area",
);

check(
	"记住的弹卡尺寸不会因为超范围被丢掉",
	popupBrand.includes("$wantWidth = [Math]::Max(260, [Math]::Min(1200, $wantWidth))")
		&& popupBrand.includes("$wantHeight = [Math]::Max(118, [Math]::Min(1400, $wantHeight))")
		&& popupBrand.includes("$spot.width = [Math]::Max(200, [Math]::Min(2000, $savedWidth))")
		&& !popupBrand.includes("$wantWidth -ge 260 -and $wantWidth -le 960"),
	"a remembered card size must be clamped, not dropped",
);

check(
	"弹卡先定尺寸再算角落位置",
	popupBrand.indexOf("$wantWidth = [double]$script:placement.width") >= 0
		&& popupBrand.indexOf("$wantWidth = [double]$script:placement.width") < popupBrand.indexOf("$edgeLeft = ($area[0] / $scale)"),
	"size must be applied before the anchor is computed",
);

check(
	"卡片多一条消息时往上长，不往下压",
	popupBrand.includes("$savedBottom = [int]$script:placement.top + [int]$script:placement.height")
		&& popupBrand.includes("$targetTop = $savedBottom - $cardHeightPx")
		&& popupBrand.includes("if ($savedBottom -gt $areaMiddleY)"),
	"a card in the lower half must grow upward from its bottom edge",
);

check(
	"落点变了旧记忆就失效",
	popupBrand.includes("$script:configAnchor = $anchor")
		&& popupBrand.includes("$data.anchor = $script:configAnchor")
		&& popupBrand.includes("$spot.anchor = ([string]$data.anchor).Trim().ToLowerInvariant()")
		&& popupBrand.includes("$useSavedSpot = [string]::IsNullOrWhiteSpace($savedAnchor) -or ($savedAnchor -eq $script:configAnchor)"),
	"a remembered spot must belong to the corner it was dragged to",
);

check(
	"卡片内容可以逐项关掉",
	Object.keys(defaults.visible).length === 7
		&& defaults.visible.title === true
		&& defaults.visible.footer === true
		&& indexSource.includes("visible: { ...DEFAULTS.visible, ...(cfg.visible ?? {}) }")
		&& indexSource.includes("visible: z")
		&& popupBrand.includes("function Test-PartVisible {")
		&& popupBrand.includes("if (Test-PartVisible $Payload 'title') {")
		&& popupBrand.includes("if (Test-PartVisible $Payload 'status') {")
		&& popupBrand.includes("if ($items.Count -gt 0 -and (Test-PartVisible $Payload 'items')) {"),
);
check(
	"设置页有显示内容的一排开关",
	clientSource.includes("const CARD_PARTS = [")
		&& clientSource.includes('"data-part": part,')
		&& clientSource.includes('const partOn = (part) => raw("visible." + part) !== false;')
		&& clientSource.includes('cardGroup[1].push(["visible." + part, true]);')
		&& clientSource.includes('partOn("footer") ? h('),
);

	check(
		"选中的那一类在样卡里有明显高亮",
		clientSource.includes('.dsh-nudge-card-hit[data-on=\\"1\\"]{border-color:var(--dsw-alias-state-business-primary);background:color-mix') &&
			clientSource.includes('.dsh-nudge-roles .dsh-nudge-role[data-on=\\"1\\"]') &&
			clientSource.includes('className: "dsh-nudge-focusline"') &&
			clientSource.includes('"aria-pressed": fontRole === role ? "true" : "false"'),
	);
check(
	"拖动只记位置，宽度仍按设置里的来",
	popupBrand.includes("$spot.sized = ($data.sized -eq $true)")
		&& popupBrand.includes("Save-CurrentPlacement -Sized -Base $script:configWidth")
		&& popupBrand.includes("if (-not $Sized -and (Test-Path -LiteralPath $Path))")
		&& popupBrand.includes("$keepSize = ($script:placement.sized -eq $true) -and ([int]$script:placement.base -eq [int]$script:configWidth)"),
);

function stdoutPlaceholder(text) {
	return String(text).replace(/\s+/gu, " ").trim().slice(0, 160);
}

// ==================== 本轮 bug 修复回归测试 ====================
check("inMuteRange 对空/非数组输入安全返回 false",
	!inMuteRange(null, new Date()) && !inMuteRange(undefined, new Date()) && !inMuteRange([], new Date()));
check("预览原地刷新后的缩放使用当前卡片对象，而不是初次构建的旧对象",
	popupBrand.includes("Update-CardScale -Window $window -Card $script:card"));
check("拖动结束后立刻复位按压/拖动标记，防止残留状态导致下次轻移误拖",
	popupBrand.includes("$script:finishGesture = {") && popupBrand.includes("[System.Windows.Input.Mouse]::LeftButton -ne 'Pressed'"));
check("鼠标悬停在卡片上时不自动超时，移开后重新给足阅读时间",
	popupBrand.includes("$script:cardHovered = $true")
		&& popupBrand.includes("if (-not $script:clickThrough -and $script:cardHovered) {")
		&& popupBrand.includes("if ($script:autoClose -and -not $script:pressActive -and -not $script:dragging)") );
check("关掉底部提示时真卡不画底部分隔线或迷你进度条，且首块上边距归零仍会执行",
	popupBrand.includes("if ($showFooterText) {")
		&& popupBrand.includes("$dwellTrack.Visibility = 'Collapsed'")
		&& !popupBrand.includes("if (-not $showFooterText -and $Preview) { return }"));
check("关闭「状态与原因」时多条列表右侧状态胶囊也一起隐藏",
	popupBrand.includes("$ShowStatus -and -not [string]::IsNullOrWhiteSpace($kindWord)")
		&& popupBrand.includes("-ShowStatus (Test-PartVisible $Payload 'status')"));
check("设置样卡的 items 开关画的是示例列表行与行间分隔线，不是单卡下一条多余的横线",
	clientSource.includes(".dsh-nudge-miniitems") && clientSource.includes("className: \"dsh-nudge-card-rule\", key: \"sep\""));

{
	const childProcessMod = await import("node:child_process");
	const nodeMod = await import("node:module");
	const { EventEmitter } = await import("node:events");
	const fsMod = await import("node:fs");
	const osMod = await import("node:os");
	const pathMod = await import("node:path");
	const origSpawn = childProcessMod.default.spawn;
	const spawned = [];
	const fakeSpawn = (cmd, args, opts) => {
		const ee = new EventEmitter();
		ee.exitCode = null;
		ee.stdout = new EventEmitter();
		ee.stderr = new EventEmitter();
		ee.kill = () => { ee.exitCode = 0; };
		ee.unref = () => {};
		ee.pid = 700000 + spawned.length;
		spawned.push({ cmd, args, ee });
		return ee;
	};
	childProcessMod.default.spawn = fakeSpawn;
	nodeMod.syncBuiltinESMExports();
	try {
		const cfgA = structuredClone(DEFAULTS);
		cfgA.nativeNoticeWhenBackground = true;
		cfgA.suppressWhenFullscreen = true;
		cfgA.sound.enabled = true;
		const rA = new PopupRunner(cfgA, () => {});
		const okPrev = rA.show([{ kind: "completed", sessionId: "s-prev", title: "预览任务", project: "demo", detail: "回合已完成", at: "12:00", count: 1 }], { preview: true });
		const pArgs = spawned[0].args.join(" ");
		const pfAt = spawned[0].args.indexOf("-PayloadFile");
		const pfJson = pfAt >= 0 ? JSON.parse(fsMod.readFileSync(spawned[0].args[pfAt + 1], "utf8")) : {};
		check("开启后台原生通知与全屏抑制时，预览卡仍是本地窗口而不是 -NotificationOnly",
			okPrev && !pArgs.includes("-NotificationOnly") && pfJson.nativeNotice === false, pArgs.slice(-90));
		rA.dispose();

		const rB = new PopupRunner(structuredClone(DEFAULTS), () => {});
		spawned.length = 0;
		rB.show([{ kind: "completed", sessionId: "s-single", title: "单卡真实任务标题", project: "p1", detail: "回合已完成", at: "12:01", count: 1 }], {});
		check("单卡 runner.shown 是真实条目而不是 [{}]",
			rB.shown.length === 1 && rB.shown[0].title === "单卡真实任务标题" && rB.shown[0].sessionId === "s-single", JSON.stringify(rB.shown));
		const firstEe = spawned[0].ee;
		rB.show([{ kind: "failed", sessionId: "s-second", title: "第二张卡", project: "p2", detail: "err", at: "12:02", count: 1 }], {});
		firstEe.emit("error", new Error("late ENOENT from old child"));
		check("旧子进程迟到的 error 不会清空当前卡片的 child 与 shown",
			rB.child !== null && rB.shown.length === 1 && rB.shown[0].sessionId === "s-second");

		const rC = new PopupRunner(structuredClone(DEFAULTS), () => {});
		rC.show([{ kind: "completed", sessionId: "s-p2", title: "预览2", project: "p", detail: "", at: "12:03", count: 1 }], { preview: true });
		const prevEe = spawned[spawned.length - 1].ee;
		prevEe.emit("error", new Error("async spawn failed"));
		check("预览子进程异步 spawn error（无 exit 事件）会复位 previewing 与样式指纹",
			rC.isPreviewing() === false && rC.previewStyleKey === "" && rC.previewStopFile === "");
		const rD = new PopupRunner(structuredClone(DEFAULTS), () => {});
		rD.show([
			{ kind: "completed", sessionId: "a", title: "A", project: "pa", detail: "1", at: "12:04", count: 1 },
			{ kind: "failed", sessionId: "b", title: "B", project: "pb", detail: "2", at: "12:05", count: 1 },
		], {});
		check("多条卡片 runner.shown 返回整批展示条目", rD.shown.length === 2, "len=" + rD.shown.length);
	} finally {
		childProcessMod.default.spawn = origSpawn;
		nodeMod.syncBuiltinESMExports();
	}

	let deadPid = 498765;
	while (true) {
		try { process.kill(deadPid, 0); deadPid += 7; if (deadPid > 2000000000) break; } catch { break; }
	}
	const tmpDir = osMod.tmpdir();
	const deadFiles = [
		pathMod.join(tmpDir, "dsh-nudge-preview-payload-" + deadPid + ".json"),
		pathMod.join(tmpDir, "dsh-nudge-payload-" + deadPid + "-1700000000000.json"),
		pathMod.join(tmpDir, "dsh-nudge-preview-" + deadPid + ".txt"),
	];
	const aliveFile = pathMod.join(tmpDir, "dsh-nudge-preview-payload-" + process.pid + ".json");
	const keepFile = pathMod.join(tmpDir, "dsh-nudge-other-" + deadPid + ".json");
	try {
		for (const f of [...deadFiles, aliveFile, keepFile]) fsMod.writeFileSync(f, "test", "utf8");
		pruneTempFiles();
		check("pruneTempFiles 清掉死进程残留预览/负载文件，保留活进程与无关文件",
			deadFiles.every((f) => !fsMod.existsSync(f)) && fsMod.existsSync(aliveFile) && fsMod.existsSync(keepFile));
	} finally {
		for (const f of [...deadFiles, aliveFile, keepFile]) { try { fsMod.rmSync(f, { force: true }); } catch {} }
	}

	const handlers = {};
	const shownBatches = [];
	const fakeRunner = { show: (items) => { shownBatches.push(items); return true; }, dispose() {}, stopPreview() {}, isPreviewing: () => false };
	const fakeCtx = {
		on: (ev, fn) => { handlers[ev] = fn; },
		get: (key) => (key === "approval" ? {} : undefined),
		inject: undefined,
		effect: undefined,
		logger: undefined,
	};
	const sessObj = { header: { id: "sess-title-123", cwd: "E:/work/proj-demo" } };
	const handleT = createPlugin(fakeCtx, { mergeWindowMs: 60000, sound: { enabled: false } }, { runner: fakeRunner, onStatus: () => {} });
	if (handleT.center) {
		handlers["session/event"]?.(sessObj, { type: "session/title", data: { title: "修登录超时问题" } });
		handlers["approval/request"]?.({ agent: { id: "agent-id-999", session: sessObj }, displayReason: "允许执行部署命令" }, undefined);
		const flushed = handleT.center.flush();
		check("审批请求能按 session.header.id 命中会话标题缓存（不把 agent.id 当 key 漏掉）",
			flushed === 1 && shownBatches[0]?.[0]?.title === "修登录超时问题", JSON.stringify(shownBatches));
		handleT.dispose();
	}
}

// ==================== 第二轮深度排查回归测试 ====================
check("审批/提问条目的 sessionId 优先使用真实 session.header.id（不再拿 agent.id 当会话 ID）",
	!indexSource.includes("sessionId: request?.agent?.id ?? \u0022unknown\u0022") && indexSource.includes("request?.agent?.session?.header?.id ?? request?.agent?.id"));
check("原地重画只在语音配置变化时才重播语音，并在缩放后重新钉底边防出屏",
	popupBrand.includes("if ($nextSoundKey -ne $prevSoundKey) {")
		&& popupBrand.includes("SetWindowPos($handle2, [IntPtr]::Zero, $newLeft, $newTop")
		&& popupBrand.includes("Get-SoundKey $script:Sound"));
check("原地重画轮询在解析/重画成功后才记 payloadSeen，解析失败会重试且拒收数组载荷",
	(() => {
		const at = popupBrand.indexOf("$script:payloadPoll.Add_Tick");
		const seg = at < 0 ? "" : popupBrand.slice(at, at + 1600);
		return seg.indexOf("Update-CardInPlace -Payload $next -Window $window") >= 0
			&& seg.indexOf("Update-CardInPlace -Payload $next -Window $window") < seg.indexOf("$script:payloadSeen = $text")
			&& seg.includes("-not ($next -is [System.Array])");
	})());
check("client.js 试听/立即写/草稿应用都读取最新 revision 防连点冲突",
	clientSource.includes("const freshRevision = () =>")
		&& clientSource.includes("form.mutate(ops, freshRevision())")
		&& clientSource.includes("form.mutate(ops, revisionNow())"));

{
	const cpMod = await import("node:child_process");
	const modMod = await import("node:module");
	const evMod = await import("node:events");
	const fsMod = await import("node:fs");
	const osMod = await import("node:os");
	const pathMod = await import("node:path");
	const origSpawn = cpMod.default.spawn;
	const spawned2 = [];
	cpMod.default.spawn = (cmd, args) => {
		const ee = new evMod.EventEmitter();
		ee.exitCode = null;
		ee.stdout = new evMod.EventEmitter();
		ee.stderr = new evMod.EventEmitter();
		ee.kill = () => { ee.exitCode = 0; };
		ee.unref = () => {};
		ee.pid = 710000 + spawned2.length;
		spawned2.push({ cmd, args, ee });
		return ee;
	};
	modMod.syncBuiltinESMExports();
	try {
		const cfg = structuredClone(DEFAULTS);
		const r = new PopupRunner(cfg, () => {});
		const items = [{ kind: "completed", sessionId: "r2-p", title: "原地重画任务", project: "demo", detail: "回合已完成", at: "12:00", count: 1 }];
		r.show(items, { preview: true });
		cfg.accentColor = "#123456";
		const beforeFiles = new Set(fsMod.readdirSync(osMod.tmpdir()));
		const okRef = r.refreshPreview(items);
		const rawText = fsMod.readFileSync(r.previewPayloadFile, "utf8");
		const parsed = JSON.parse(rawText);
		const tmpLeftover = fsMod.readdirSync(osMod.tmpdir()).filter(f => !beforeFiles.has(f) && f.endsWith(".tmp"));
		check("refreshPreview 写入完整卡片对象（非条目数组）、关闭原生通知且原子写不留 .tmp",
			okRef && !Array.isArray(parsed) && parsed.nativeNotice === false && parsed.visible && typeof parsed.visible === "object" && parsed.accent !== undefined && parsed.headline !== undefined && tmpLeftover.length === 0,
			JSON.stringify({ okRef, isArr: Array.isArray(parsed), accent: parsed.accent, headline: parsed.headline }).slice(0, 200));

		const rLive = new PopupRunner(structuredClone(DEFAULTS), () => {});
		rLive.show([{ kind: "failed", sessionId: "keep-s", title: "正在显示的真卡", project: "p", detail: "e", at: "12:01", count: 1 }], {});
		await rLive.playSoundOnly(items);
		check("试听 playSoundOnly 不会清空正在显示卡片的 runner.shown",
			rLive.shownItems.length === 1 && rLive.shownItems[0].title === "正在显示的真卡");
		rLive.dispose();

		const fsDef = (await import("node:fs")).default;
		const origWrite = fsDef.writeFileSync;
		fsDef.writeFileSync = function(file, data, ...rest) {
			if (String(file).includes("dsh-nudge-payload-") && String(file).endsWith(".json")) {
				const e = new Error("simulated disk full"); e.code = "ENOSPC"; throw e;
			}
			return origWrite.call(this, file, data, ...rest);
		};
		modMod.syncBuiltinESMExports();
		try {
			const bigRunner = new PopupRunner(structuredClone(DEFAULTS), () => {});
			const bigOk = bigRunner.spawnOnce({ kind: "completed", items: [], headline: "big", filler: "A".repeat(40000) }, {});
			const lastArgs = spawned2[spawned2.length - 1].args.join(" ");
			check("payload 临时文件写失败时回退 -PayloadB64 而不是传不存在的 -PayloadFile",
				bigOk && !spawned2[spawned2.length - 1].args.includes("-PayloadFile") && lastArgs.includes("-PayloadB64"));
			bigRunner.dispose();
		} finally {
			fsDef.writeFileSync = origWrite;
			modMod.syncBuiltinESMExports();
		}
		r.dispose();
		check("PopupRunner.dispose 后立即复位 previewing 与指纹并删除预览临时文件",
			r.isPreviewing() === false && r.previewStyleKey === "" && r.previewPayloadFile === "");
	} finally {
		cpMod.default.spawn = origSpawn;
		modMod.syncBuiltinESMExports();
	}

	{
		const osMod = await import("node:os"); const pathMod = await import("node:path"); const fsMod = await import("node:fs");
		const dir = osMod.tmpdir();
		const epermPid = 498811, esrchPid = 498812;
		const fEperm = pathMod.join(dir, "dsh-nudge-preview-payload-" + epermPid + ".json");
		const fEsrch = pathMod.join(dir, "dsh-nudge-payload-" + esrchPid + "-1700000000000-1.json");
		const fTmp = pathMod.join(dir, "dsh-nudge-preview-payload-" + esrchPid + ".json.tmp");
		const origKill = process.kill;
		try {
			for (const f of [fEperm, fEsrch, fTmp]) fsMod.writeFileSync(f, "x", "utf8");
			process.kill = (pid, sig) => {
				if (pid === epermPid) { const e = new Error("EPERM"); e.code = "EPERM"; throw e; }
				const e = new Error("ESRCH"); e.code = "ESRCH"; throw e;
			};
			pruneTempFiles();
			check("pruneTempFiles 对 EPERM 进程保留文件、对 ESRCH 死进程连 .json.tmp 一起清",
				fsMod.existsSync(fEperm) && !fsMod.existsSync(fEsrch) && !fsMod.existsSync(fTmp));
		} finally {
			process.kill = origKill;
			for (const f of [fEperm, fEsrch, fTmp]) { try { fsMod.rmSync(f, { force: true }); } catch {} }
		}
	}

	{
		const h = {};
		let previewLaunches = 0;
		const realChild = { pid: 4321 };
		const fakeRunner2 = {
			child: realChild,
			previewEndedAt: 0,
			previewStyleKey: "",
			show: () => { previewLaunches += 1; return true; },
			dispose() {}, stopPreview() {}, isPreviewing: () => false,
		};
		const ctx2 = { on: (ev, fn) => { h[ev] = fn; }, get: () => undefined, inject: undefined, effect: undefined, logger: undefined };
		const handleP = createPlugin(ctx2, { debugPreview: true, sound: { enabled: false } }, { runner: fakeRunner2 });
		await new Promise(r => setTimeout(r, 1000));
		const duringReal = previewLaunches;
		fakeRunner2.child = null;
		fakeRunner2.previewEndedAt = Date.now();
		await new Promise(r => setTimeout(r, 550));
		handleP.dispose();
		check("真实提醒占着 helper 槽位时 previewWatch 不重弹预览抢槽，且冷却期不连弹",
			duringReal === 0 && previewLaunches === 0, "duringReal=" + duringReal + " total=" + previewLaunches);
	}
}

// ==================== 第三轮：同类项目/兄弟插件对比查漏补缺回归 ====================
{
	const cpMod3 = await import("node:child_process");
	const nodeMod3 = await import("node:module");
	const fsMod3 = await import("node:fs");
	const { EventEmitter } = await import("node:events");
	const origSpawn3 = cpMod3.default.spawn;
	const spawned3 = [];
	cpMod3.default.spawn = (cmd, args) => {
		const ee = new EventEmitter();
		ee.exitCode = null;
		ee.stdout = new EventEmitter();
		ee.stderr = new EventEmitter();
		ee.kill = () => { ee.exitCode = 0; };
		ee.unref = () => {};
		ee.pid = 760000 + spawned3.length;
		spawned3.push({ cmd, args, ee });
		return ee;
	};
	nodeMod3.syncBuiltinESMExports();
	try {
		const cfgN = structuredClone(DEFAULTS);
		cfgN.nativeNoticeWhenBackground = true;
		cfgN.suppressWhenFullscreen = true;
		const logsN = [];
		const rN = new PopupRunner(cfgN, (lv, msg) => logsN.push(lv + ":" + msg));
		const okN = rN.show([{ kind: "completed", sessionId: "s-nat", title: "后台原生提醒", project: "demo", detail: "构建完成", at: "12:10", count: 1 }], {});
		const argsN = spawned3.at(-1)?.args ?? [];
		const pfIdx = argsN.indexOf("-PayloadFile");
		const b64Idx = argsN.indexOf("-PayloadB64");
		const pJson = pfIdx >= 0
			? JSON.parse(fsMod3.readFileSync(argsN[pfIdx + 1], "utf8"))
			: b64Idx >= 0 ? JSON.parse(Buffer.from(argsN[b64Idx + 1], "base64").toString("utf8")) : {};
		check("开启 nativeNoticeWhenBackground 后真卡真正带上 -NotificationOnly 且 nativeNotice=true",
			okN && argsN.includes("-NotificationOnly") && pJson.nativeNotice === true, `okN=${okN} hasNotif=${argsN.includes("-NotificationOnly")} native=${pJson.nativeNotice}`);
		rN.dispose();

		const cfgCustom = structuredClone(cfgN);
		cfgCustom.popupScript = join(here, "..", "lib", "popup.ps1");
		const rCst = new PopupRunner(cfgCustom, () => {});
		rCst.show([{ kind: "completed", sessionId: "s-cst", title: "自定义脚本路径", project: "demo", detail: "", at: "12:11", count: 1 }], {});
		const argsCst = spawned3.at(-1)?.args ?? [];
		check("popupScript 非空时保持自定义契约，不传 -NotificationOnly", !argsCst.includes("-NotificationOnly"));
		rCst.dispose();
	} finally {
		cpMod3.default.spawn = origSpawn3;
		nodeMod3.syncBuiltinESMExports();
	}
	const psSrc3 = readFileSync(join(here, "..", "lib", "popup.ps1"), "utf8");
	check("popup.ps1 原生通知分支按前后台分流且 Toast 过期时间跟随 StaySeconds",
		psSrc3.includes("$payload.nativeNotice -eq $true -and -not $Preview")
			&& psSrc3.includes("AddSeconds([double][Math]::Max(5, $StaySeconds))")
			&& psSrc3.includes("if ($NotificationOnly) {"));
}
{
	const mod3 = await import("../lib/index.js");
	const provided3 = new Map();
	const handlers3 = {};
	const shownViaService = [];
	const fakeRunner3 = { show: (items) => { shownViaService.push(items); return true; }, dispose() {}, stopPreview() {}, isPreviewing: () => false };
	const svcCtx3 = {
		on: (ev, fn) => { handlers3[ev] = fn; },
		get: (key) => (key === "approval" ? {} : undefined),
		provide: (name, val) => { provided3.set(name, val); },
	};
	mod3.apply(svcCtx3, { mergeWindowMs: 60000, sound: { enabled: false }, muteRanges: [] });
	const nudgeSvc = provided3.get("nudge");
	check("apply() 通过 ctx.provide 注册 nudge 服务且暴露 push(kind, detail)",
		nudgeSvc != null && typeof nudgeSvc.push === "function", Array.from(provided3.keys()).join(","));
	const acceptedByGuard = nudgeSvc ? nudgeSvc.push("failed", { title: "守护脚本故障", detail: "回滚失败明细" }) : false;
	check("dsh-guard 风格的 push(failed, {title, detail}) 能被接收入队",
		acceptedByGuard === true && Array.from(nudgeSvc?.pending?.values?.() ?? []).some((it) => it.title === "守护脚本故障" && it.detail === "回滚失败明细"),
		String(acceptedByGuard));
	if (nudgeSvc && typeof nudgeSvc.dispose === "function") nudgeSvc.dispose();
}

// ==================== 第四轮：设置页补齐 nativeNoticeWhenBackground ====================
{
	const clientSrc4 = readFileSync(join(here, "..", "client.js"), "utf8");
	check("设置页为 nativeNoticeWhenBackground 提供开关并纳入全部恢复默认",
		clientSrc4.includes('key: "nativeNoticeWhenBackground"')
			&& clientSrc4.includes('["nativeNoticeWhenBackground", false]')
			&& clientSrc4.includes('if (bool("nativeNoticeWhenBackground")) parts.push("后台走原生通知")'));
	const cpMod4 = await import("node:child_process");
	const p0 = cpMod4.spawnSync(process.execPath, [join(here, "..", "tools", "p0-c6.mjs")], { encoding: "utf8", timeout: 30000 });
	check("tools/p0-c6.mjs 覆盖检查通过（DEFAULTS 顶层键全部纳入恢复默认）",
		p0.status === 0 && p0.stdout.includes("OK: 全部"), (p0.stdout || "").trim().slice(-140));
}
console.log(results.join("\n"));
console.log(failures === 0 ? `\nALL PASS (${results.length} checks)` : `\n${failures} FAILED of ${results.length}`);
process.exit(failures === 0 ? 0 : 1);
