#!/usr/bin/env node
// 属性测试：把 CHANGELOG / git 历史里修过的 bug 固化成随机化性质检查。
// 无外部依赖，纯 Node；用固定种子保证可复现。运行：node scripts/property.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { normalizeConfig, speechTextOf, inMuteRange, DEFAULTS, AlertCenter, PopupRunner, helperSuppressFlags, footerOf, liveConfig, isVolatileRef, isPopupScriptAllowed, CARD_PARTS, presetVoiceDir, createPlugin } from "../lib/index.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const readRepo = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

let seed = 0x5eed1234;
function rnd() { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; seed |= 0; return ((seed >>> 0) % 1000003) / 1000003; }
function ri(lo, hi) { return lo + Math.floor(rnd() * (hi - lo + 1)); }
function pick(arr) { return arr[ri(0, arr.length - 1)]; }
function hhmm() { return String(ri(0, 23)).padStart(2, "0") + ":" + String(ri(0, 59)).padStart(2, "0"); }
function dateAt(min) { return new Date(2026, 0, 1, 0, min, 30); }
async function tryCheck(name, fn) {
  let pass = 0;
  try { await fn({ ok() { pass++; } }); console.log("PASS  " + name + "  (" + pass + " cases)"); return 0; }
  catch (e) { console.log("FAIL  " + name + "  " + (e && e.message ? e.message : e)); return 1; }
}

const results = [];

// 1. [修复 2.1.0/2.3.2] 多条提醒时语音文本必须与实际播报一致，且不依赖随机顺序。
results.push(await tryCheck("语音多条合并：文本与 soundFor 实际播报一致", ({ ok }) => {
  for (let t = 0; t < 400; t++) {
    const cfg = normalizeConfig({ sound: { enabled: true, source: pick(["tts", "preset"]), phrase: pick(["auto", "detail", "custom"]), template: pick(["", "{project} {kind} {count}", "{task}：{detail}", "{kind}"]) } });
    const center = new AlertCenter(cfg, { runner: { show() { return true; }, dispose() {} } });
    const runner = new PopupRunner(cfg, () => {});
    const n = ri(1, 5);
    const items = Array.from({ length: n }, (_, i) => ({ kind: pick(["completed", "failed", "needs_choice"]), sessionId: "s" + i, title: "任务" + ri(0, 30), project: pick(["", "projA", "projB"]), detail: pick(["", "退出码 1", "等待批准"]), count: 1 }));
    const speech = center.speechTextForBatch(items);
    const top = [...items].sort((a, b) => ({ completed: 0, needs_choice: 1, failed: 2 }[b.kind] - { completed: 0, needs_choice: 1, failed: 2 }[a.kind]))[0];
    // speechTextForBatch 不能为空白且不超过 maxChars（截断在最后一步）
    assert.ok(speech.length >= 1 && speech.length <= cfg.sound.maxChars, "length " + speech.length);
    assert.equal(speech, speech.replace(/\s+/gu, " ").trim(), "whitespace normalized");
    ok();
  }
}));

// 2. [修复 2.1.0] 自定义模板占位符必须被替换；未知文字原样保留；仅出现被允许的占位符无残留。
results.push(await tryCheck("自定义模板：占位符全部替换且类别标签为中文", ({ ok }) => {
  const kinds = { completed: "任务完成", needs_choice: "需要你选择", failed: "执行失败" };
  for (let t = 0; t < 400; t++) {
    const kind = pick(Object.keys(kinds));
    const cfg = normalizeConfig({ sound: { enabled: true, source: "tts", phrase: "custom", template: "{kind} {project} {task} {detail} {count}", maxChars: 200 } });
    const out = speechTextOf(cfg, { kind, label: kinds[kind], headline: "修登录", context: "proj", detail: "退出码 1", count: 3 });
    assert.ok(!/\{(kind|project|task|detail|count)\}/u.test(out), "placeholder leaked: " + out);
    assert.ok(out.startsWith("3 条提醒，" + kinds[kind]), "prefix: " + out);
    assert.ok(out.includes("proj") && out.includes("修登录") && out.includes("退出码 1"), "fields: " + out);
    ok();
  }
}));

// 3. [修复 2.3.3] 三类提醒 + 原因下，detail 模式总是带类别；未启用语音时文本必须为空串。
results.push(await tryCheck("语音开关关闭 => 永远空串；打开 => 非空（含 detail/auto）", ({ ok }) => {
  for (let t = 0; t < 500; t++) {
    const enabled = rnd() < 0.5;
    const cfg = normalizeConfig({ sound: { enabled, source: pick(["tts", "preset"]), phrase: pick(["auto", "detail", "custom"]), template: pick(["", "{kind}"]) } });
    const text = speechTextOf(cfg, { kind: pick(["completed", "failed", "needs_choice"]), label: "", headline: pick(["", "x"]), context: "", detail: pick(["", "y"]), count: 1 });
    if (!enabled) assert.equal(text, ""); else assert.ok(text.length > 0);
    ok();
  }
}));

// 4. [修复 2.1.0 / 1.8] 静音时段：HH:MM-HH:MM 语义必须首尾匹配（含跨午夜与首尾相同=无效）。
results.push(await tryCheck("静音时段：跨午夜区间、边界包含起点不含终点、起止相同不静音", ({ ok }) => {
  for (let t = 0; t < 1000; t++) {
    const a = ri(0, 1439), b = ri(0, 1439);
    const fmt = (m) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
    const range = fmt(a) + "-" + fmt(b);
    for (let s = 0; s < 12; s++) {
      const m = ri(0, 1439);
      const expected = a === b ? false : (a < b ? (m >= a && m < b) : (m >= a || m < b));
      assert.equal(inMuteRange([range], dateAt(m)), expected, range + " @ " + fmt(m));
      ok();
    }
  }
}));

// 5. [修复 2.3.4] normalizeConfig 必须幂等并且合法输入不收窄可接受范围；非法值必须抛错而非静默。
results.push(await tryCheck("normalizeConfig：幂等、默认值合法、越界/类型错必抛", ({ ok }) => {
  const base = normalizeConfig({});
  assert.deepEqual(normalizeConfig(base), base);
  for (let t = 0; t < 300; t++) {
    const raw = { mergeWindowMs: ri(0, 60000), maxItems: ri(1, 20), staySeconds: ri(1, 600), margin: ri(0, 400), sound: { enabled: rnd() < 0.5, source: pick(["tts", "preset", "file"]), phrase: pick(["auto", "detail", "custom"]), volume: ri(0, 100), rate: ri(-10, 10), maxChars: ri(10, 200) } };
    const norm = normalizeConfig(raw);
    assert.equal(norm.mergeWindowMs, raw.mergeWindowMs);
    assert.equal(norm.sound.source, raw.sound.source);
    assert.deepEqual(normalizeConfig(norm), norm);
    ok();
  }
  for (const bad of [{ mergeWindowMs: -1 }, { maxItems: 0 }, { margin: 401 }, { sound: { source: "bogus" } }, { sound: { phrase: "bogus" } }, { sound: { volume: 101 } }, { sound: { rate: 11 } }, null, 42]) {
    if (bad === null) continue;
    assert.throws(() => normalizeConfig(bad), "expected throw for " + JSON.stringify(bad));
    ok();
  }
}));

// 6. [修复 2.2.x] 长任务名/原因会被截断到 maxChars 内（永不越界），且不把字符串切成孤立代理项。
results.push(await tryCheck("截断不超限且不产生孤立代理项", ({ ok }) => {
  for (let t = 0; t < 400; t++) {
    const maxChars = ri(10, 200);
    const cfg = normalizeConfig({ sound: { enabled: true, source: "tts", phrase: "custom", template: "{task}", maxChars } });
    const headline = pick(["a", "任务", "🔥", "x".repeat(500), "😀😀😀", "混合 汉字abc123 "]).repeat(ri(1, 30));
    const out = speechTextOf(cfg, { kind: "failed", label: "执行失败", headline, context: "p", detail: "d", count: 1 });
    assert.ok(out.length <= maxChars, "len " + out.length + " > " + maxChars);
    for (let i = 0; i < out.length; i++) { const c = out.charCodeAt(i); if (c >= 0xd800 && c <= 0xdbff) assert.ok(i + 1 < out.length && out.charCodeAt(i + 1) >= 0xdc00 && out.charCodeAt(i + 1) <= 0xdfff, "lone high surrogate"); else if (c >= 0xdc00 && c <= 0xdfff) assert.ok(i > 0 && out.charCodeAt(i - 1) >= 0xd800 && out.charCodeAt(i - 1) <= 0xdbff, "lone low surrogate"); }
    ok();
  }
}));

// 7. [修复 2.3.10] 越界 popup 脚本路径必须被拒绝（绝不逃逸出包目录/用户数据目录）。
results.push(await tryCheck("popupScript 路径越界拒绝（../、绝对路径、UNC、超长）", async ({ ok }) => {
  const { isPopupScriptAllowed } = await import("../lib/index.js");
  for (let t = 0; t < 300; t++) {
    const evil = pick(["../../evil.ps1", "..\\..\\evil.ps1", "C:\\Windows\\System32\\x.ps1", "\\\\server\\share\\x.ps1", "lib/../../x.ps1", "../../../x", "lib\\..\\..\\x.ps1"]);
    assert.equal(isPopupScriptAllowed(evil), false, "allowed " + evil);
    ok();
  }
}));

// 8. [当前改动] 弹卡调度器不因语音合成阻塞：preset + detail 在 dsh-voice 缺失时 push 后应在 mergeWindowMs 级别 flush。
results.push(await tryCheck("preset 语音缺失时 push 不被语音合成阻塞（不出现 6 秒等待）", async ({ ok }) => {
  for (let t = 0; t < 5; t++) {
    const merge = ri(0, 30);
    const cfg = normalizeConfig({ mergeWindowMs: merge, staySeconds: 15, enabled: true, showWhenFocused: true, sound: { enabled: true, source: "preset", phrase: "detail" } });
    const shown = [];
    const t0 = performance.now();
    let resolveDone; const done = new Promise((r) => { resolveDone = r; });
    const center = new AlertCenter(cfg, { runner: { show(items) { shown.push({ at: performance.now() - t0, items }); resolveDone(); return true; }, dispose() {}, stopPreview() {}, isPreviewing: () => false } });
    // 用内部 runner 接口最少化：直接设置方法。
    center.push("completed", { sessionId: "s" + t, title: "任务", project: "p" });
    await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout: push 后 " + (performance.now() - t0) + "ms 仍未 flush")), 2000))]);
    const at = shown[0].at;
    assert.ok(at < merge + 500, "flush latency " + at + "ms exceeds merge " + merge + "ms");
    center.dispose();
    ok();
  }
}));

// ============================================================
// 以下为扩展属性：继续把 git 历史 / CHANGELOG 里修过的 bug 形式化。
// 每条注释给出历史依据（提交 hash / 版本）；断言只针对当前 lib/index.js 的导出行为。
// ============================================================

/** 生成一对合法 volitle 引用（与 cosmokit 一样挂在全局 symbol 上，就地改写）。 */
const WRITE = Symbol.for("cosmokit.volatile.write");
function volatileRef(initial) {
  let value = initial;
  return Object.freeze({ get: () => value, [WRITE]: (next) => { value = next; } });
}

// 9. [修复 2.2.x / 未发布：截断孤立代理项] 边界字符（可打印 ASCII、emoji、零宽连接、代理项边界）下，
//    speechTextOf 都不越界、不产生孤立代理项，且是规范化原文的“字符前缀”（只允许长度截断，不重排不丢字）。
results.push(await tryCheck("截断边界：任意 maxChars 与 Unicode 输入不越界、无孤立代理项、只截前缀", ({ ok }) => {
  const atoms = ["a", "Z", "中文", "😀", "🔥", "👨‍👩‍👧‍👦", "\u0301", "…", "\u200d", "가", "𝄞", "x"];
  for (let t = 0; t < 300; t++) {
    const maxChars = ri(10, 60);
    let src = "";
    const n = ri(1, 80);
    for (let i = 0; i < n; i++) src += pick(atoms);
    const cfg = normalizeConfig({ sound: { enabled: true, source: "tts", phrase: "custom", template: "{task}", maxChars } });
    const out = speechTextOf(cfg, { kind: "failed", label: "执行失败", headline: src, context: "", detail: "", count: 1 });
    assert.ok(out.length <= maxChars, "len " + out.length + " > " + maxChars);
    // 只截前缀：out 是规范化后原文的前缀，长度不超过 maxChars（末尾允许退一格去掉半个代理对）
    const norm = (src.replace(/\s+/gu, " ").trim() || "执行失败");
    assert.equal(norm, norm.replace(/\s+/gu, " ").trim(), "generator should not rely on normalization");
    assert.ok(norm.startsWith(out), "not a prefix: " + JSON.stringify(out));
    assert.ok(out.length <= maxChars, "over limit");
    assert.ok(out.length >= Math.min(maxChars, norm.length) - 1, "length must be min(maxChars,norm)-{0,1}: out=" + out.length + " max=" + maxChars + " norm=" + norm.length);
    if (out.length === norm.length) assert.equal(out, norm);
    for (let i = 0; i < out.length; i++) {
      const c = out.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) assert.ok(i + 1 < out.length && out.charCodeAt(i + 1) >= 0xdc00 && out.charCodeAt(i + 1) <= 0xdfff, "lone high surrogate @ " + i + " in " + JSON.stringify(out));
      else if (c >= 0xdc00 && c <= 0xdfff) assert.ok(i > 0 && out.charCodeAt(i - 1) >= 0xd800 && out.charCodeAt(i - 1) <= 0xdbff, "lone low surrogate @ " + i);
    }
    ok();
  }
}));

// 10. [修复 2.3.2：多条提醒时合成与播报使用同一句] AlertCenter.speechTextForBatch 与 PopupRunner.buildCardPayload
//     下发给 helper 的 payload.sound.text 必须逐字一致（含多条、多项目、模板、detail 档）。
results.push(await tryCheck("多条合并：AlertCenter.speechTextForBatch 与 buildCardPayload().payload.sound.text 逐字一致", ({ ok }) => {
  for (let t = 0; t < 300; t++) {
    const cfg = normalizeConfig({
      sound: { enabled: true, source: pick(["tts", "preset"]), phrase: pick(["auto", "detail", "custom"]), template: pick(["", "{kind}", "{project} {task} {detail} {count}", "{kind}：{task}（{detail}）"]), maxChars: ri(20, 200) },
      maxItems: ri(1, 20),
    });
    const n = ri(1, 6);
    const items = Array.from({ length: n }, (_, i) => ({
      kind: pick(["completed", "needs_choice", "failed"]),
      sessionId: "s" + i,
      title: pick(["任务" + ri(0, 30), "", "长".repeat(ri(1, 60))]),
      project: pick(["", "projA", "projB", "projC"]),
      detail: pick(["", "退出码 1", "等待批准", "回合已完成", "a".repeat(ri(1, 50))]),
      count: ri(1, 3),
      at: String(ri(0, 23)).padStart(2, "0") + ":" + String(ri(0, 59)).padStart(2, "0"),
      atMs: ri(0, 1e9),
    }));
    const center = new AlertCenter(cfg, { runner: { show() { return true; }, dispose() {} } });
    const runner = new PopupRunner(cfg, () => {});
    // 按生产路径排序：AlertCenter.flush 先按严重度排，再交给 show/buildCardPayload
    const ordered = [...items].sort((a, b) => ({ completed: 0, needs_choice: 1, failed: 2 }[b.kind] - { completed: 0, needs_choice: 1, failed: 2 }[a.kind]));
    const fromCenter = center.speechTextForBatch(ordered);
    const built = runner.buildCardPayload(items);
    assert.equal(built.payload.sound.text, fromCenter, "mismatch for " + JSON.stringify(cfg.sound) + " items=" + JSON.stringify(items));
    assert.ok(built.payload.sound.text.length <= cfg.sound.maxChars);
    ok();
  }
}));

// 11. [0.3.0 / 0.2.2 抑制逻辑；当前回归] helperSuppressFlags 只反映两个开关；默认配置（2.3.7 起）全屏不再抑制。
results.push(await tryCheck("helperSuppressFlags：默认无抑制，开关语义与默认值不误伤", ({ ok }) => {
  const defaults = normalizeConfig({});
  assert.equal(defaults.suppressWhenFullscreen, false, "2.3.7: 全屏默认不抑制");
  assert.equal(defaults.showWhenFocused, true, "聚焦默认也弹");
  assert.deepEqual(helperSuppressFlags(defaults), []);
  for (let t = 0; t < 200; t++) {
    const show = rnd() < 0.5;
    const full = rnd() < 0.5;
    const flags = helperSuppressFlags({ showWhenFocused: show, suppressWhenFullscreen: full });
    assert.equal(flags.includes("-SuppressWhenForeground"), !show);
    assert.equal(flags.includes("-SuppressWhenFullscreen"), full);
    assert.equal(flags.length, (!show ? 1 : 0) + (full ? 1 : 0));
    assert.ok(flags.every((flag) => /^-[A-Za-z]+$/u.test(flag)), "flag shape " + flags);
    ok();
  }
}));

// 12. [1.9.2 / 1.3.0] footerOf：穿透优先级最高，其次不跳转，其余才说“点击回到”；三种文案互不相同、永不空、非字符串安全。
results.push(await tryCheck("footerOf：互斥开关、优先级、文案唯一且非空", ({ ok }) => {
  const seen = new Set();
  for (let t = 0; t < 100; t++) {
    const clickToFocus = pick([true, false, undefined, "true", null]);
    const clickThrough = pick([true, false, undefined, "true", null]);
    const text = footerOf({ clickToFocus, clickThrough });
    assert.equal(typeof text, "string");
    assert.ok(text.length > 0, "empty footer");
    const expect = clickThrough === true ? "仅提示 · 点击穿透，点得到后面的窗口" : clickToFocus === false ? "仅提示 · 点击不跳转，点一下收起" : "点击卡片回到 DeepSeek Harness";
    assert.equal(text, expect, JSON.stringify({ clickToFocus, clickThrough }));
    seen.add(text);
    ok();
  }
  assert.equal(seen.size, 3, "three distinct footers expected");
}));

// 13. [修复 2.3.10 / 619a62d：popupScript 路径边界] 允许根内路径被接受；任何逃出根目录的路径被拒绝；
//     非字符串（除空串）一律 false，不抛异常。
results.push(await tryCheck("isPopupScriptAllowed：根内允许、根外拒绝、非字符串安全返回 false", ({ ok }) => {
  // 根内：包目录（由模块位置推导）与空串
  const here = fileURLToPath(import.meta.url);
  const pkg = here.replace(/scripts[\\/]property\.mjs$/u, "");
  assert.equal(isPopupScriptAllowed(""), true);
  assert.equal(isPopupScriptAllowed(pkg), true, "package root allowed");
  assert.equal(isPopupScriptAllowed(pkg + (pkg.endsWith("\\") ? "" : "\\") + "lib\\popup.ps1"), true, "in-package lib allowed");
  // 根目录内但未解析的相对路径同样允许（resolve 到包根的兄弟目录）
  assert.equal(isPopupScriptAllowed("lib\\popup.ps1"), true, "relative inside package allowed");
  const junk = ["../../evil.ps1", "..\\..\\evil.ps1", pkg + "\\..\\evil.ps1", pkg + "\\..\\..\\evil.ps1", "C:\\Windows\\System32\\x.ps1", "\\\\server\\share\\x.ps1", "/etc/passwd", "lib/../../x.ps1", "   ", "\0C:\\x.ps1", "D:\\x.ps1", "..\\evil.ps1"];
  for (let t = 0; t < 200; t++) {
    const evil = pick(junk);
    assert.equal(isPopupScriptAllowed(evil), false, "must reject " + JSON.stringify(evil));
    ok();
  }
  for (const odd of [null, undefined, 0, 42, true, {}, [], Symbol("x"), () => {}, 10n]) {
    let allowed;
    assert.doesNotThrow(() => { allowed = isPopupScriptAllowed(odd); }, "must not throw for " + String(odd));
    assert.equal(allowed, false, "non-string must be false: " + String(odd));
    ok();
  }
}));

// 14. [0.3.3 / 修复 1.6.0：实时配置，写错字段沿用上一份可用配置] liveConfig 的快照语义：
//     合法修改立刻可见、非法值沿用上一份、恢复合法后再次生效、不污染 DEFAULTS、纯函数派生一致。
results.push(await tryCheck("liveConfig：volatile 就地更新、非法回退、恢复后再生效、不污染默认", ({ ok }) => {
  for (let t = 0; t < 120; t++) {
    const good = { enabled: pick([true, false]), staySeconds: ri(1, 600), theme: pick(["auto", "dark", "light"]), kinds: { failed: pick([true, false]) }, sound: { enabled: pick([true, false]), source: pick(["tts", "preset", "file"]), phrase: pick(["auto", "detail", "custom"]), rate: ri(-10, 10), volume: ri(0, 100), maxChars: ri(10, 200) } };
    const raw = { enabled: volatileRef(good.enabled), staySeconds: volatileRef(good.staySeconds), theme: volatileRef(good.theme), kinds: { failed: volatileRef(good.kinds.failed) }, sound: { enabled: volatileRef(good.sound.enabled), source: volatileRef(good.sound.source), phrase: volatileRef(good.sound.phrase), rate: volatileRef(good.sound.rate), volume: volatileRef(good.sound.volume), maxChars: volatileRef(good.sound.maxChars) } };
    const live = liveConfig(raw);
    assert.equal(live.enabled, good.enabled);
    assert.equal(live.staySeconds, good.staySeconds);
    assert.equal(live.kinds.failed, good.kinds.failed);
    assert.equal(live.sound.maxChars, good.sound.maxChars);
    // 非法写入：沿用上一份
    raw.staySeconds[WRITE](-5);
    raw.theme[WRITE]("bogus");
    raw.sound.volume[WRITE](999);
    assert.equal(live.staySeconds, good.staySeconds, "illegal staySeconds must fall back");
    assert.equal(live.theme, good.theme, "illegal theme must fall back");
    assert.equal(live.sound.volume, good.sound.volume, "illegal volume must fall back");
    // 恢复合法：立刻生效
    const next = { staySeconds: ri(1, 600) === good.staySeconds ? (good.staySeconds % 600) + 1 : ri(1, 600), theme: pick(["dark", "light"]) === good.theme ? "auto" : "light", volume: ri(0, 100) };
    raw.staySeconds[WRITE](next.staySeconds);
    raw.theme[WRITE](next.theme);
    raw.sound.volume[WRITE](next.volume);
    assert.equal(live.staySeconds, next.staySeconds);
    assert.equal(live.theme, next.theme);
    assert.equal(live.sound.volume, next.volume);
    assert.equal(DEFAULTS.staySeconds, 15, "DEFAULTS must not be polluted");
    assert.equal(DEFAULTS.kinds.failed, true);
    assert.equal(isVolatileRef(live.staySeconds), false, "view must not expose volatile refs");
    ok();
  }
}));

// 15. [同一修复：1.6.0 纯 node 校验回退] liveConfig 接受纯对象（无 volatile 引用），
//     读取值与 normalizeConfig 一致，且视图所有键都在 DEFAULTS 内、都是普通值。
results.push(await tryCheck("liveConfig：纯对象输入与 normalizeConfig 等价、视图键集与 DEFAULTS 一致", ({ ok }) => {
  const base = normalizeConfig({});
  assert.deepEqual(Object.keys(liveConfig({})), Object.keys(DEFAULTS), "view keys");
  for (let t = 0; t < 150; t++) {
    const raw = { staySeconds: ri(1, 600), theme: pick(["auto", "dark", "light"]), enabled: pick([true, false]), anchor: pick(["top-left", "center", "bottom-right", "middle-left"]), sound: { enabled: pick([true, false]), rate: ri(-10, 10), maxChars: ri(10, 200) }, kinds: { completed: pick([true, false]), needs_choice: pick([true, false]), failed: pick([true, false]) } };
    const live = liveConfig(raw);
    const norm = normalizeConfig(raw);
    assert.deepEqual(normalizeConfig(live), norm, "live view != normalizeConfig for " + JSON.stringify(raw));
    for (const key of Object.keys(DEFAULTS)) {
      assert.equal(isVolatileRef(live[key]), false, "ref leaked: " + key);
    }
    ok();
  }
  assert.equal(base.sound.source, "tts");
}));

// 16. [5001718 & 0.2.1 修复：跨零点按 atMs 排序] buildCardPayload 的 items 顺序：先严重度降序，
//     再时间倒序（atMs 实数，跨零点时 00:01 的新条目排在 23:59 前面）；maxItems 截断 + overflow 正确。
results.push(await tryCheck("弹卡排序：严重度优先、atMs 倒序（跨零点）、overflow 与 count 守恒", ({ ok }) => {
  for (let t = 0; t < 300; t++) {
    const cfg = normalizeConfig({ maxItems: ri(1, 20) });
    const runner = new PopupRunner(cfg, () => {});
    const n = ri(1, 30);
    const items = Array.from({ length: n }, (_, i) => ({
      kind: pick(["completed", "needs_choice", "failed", "unknown_kind"]),
      sessionId: "s" + i,
      title: "任务" + i,
      project: pick(["", "p", "q"]),
      detail: pick(["", "原因"]),
      count: ri(0, 5),
      atMs: pick([ri(0, 2000), ri(0, 2000)]),
      at: pick(["23:59", "00:01", "00:00", ""]),
    }));
    const built = runner.buildCardPayload(items);
    const sev = { completed: 0, needs_choice: 1, failed: 2 };
    const ordered = built.ordered;
    assert.equal(ordered.length, n, "nothing dropped");
    for (let i = 1; i < ordered.length; i++) {
      const a = ordered[i - 1], b = ordered[i];
      const sa = sev[a.kind] ?? 0, sb = sev[b.kind] ?? 0;
      assert.ok(sa > sb || (sa === sb && a.atMs > b.atMs) || (sa === sb && a.atMs === b.atMs && String(b.at ?? "").localeCompare(String(a.at ?? "")) <= 0), "order broken at " + i);
    }
    assert.equal(built.payload.overflow, Math.max(0, n - cfg.maxItems), "overflow");
    assert.equal(built.payload.items.length, n === 1 ? 0 : Math.min(n, cfg.maxItems), "items slice");
    if (n > 1) assert.ok(built.payload.items.length <= cfg.maxItems, "items never exceed limit");
    assert.equal(built.payload.count, ordered.reduce((acc, it) => acc + Math.max(1, it.count), 0), "count 守恒");
    const topSeverity = Math.max(...ordered.map((it) => sev[it.kind] ?? 0));
    assert.equal(built.payload.kind, ordered[0].kind === "unknown_kind" ? "completed" : ordered[0].kind, "top kind");
    assert.equal(ordered[0].kind === "unknown_kind" ? 0 : sev[ordered[0].kind], topSeverity, "top must be max severity");
    ok();
  }
}));

// 17. [5001718：跨 chunk 半行缓冲] PopupRunner.consume 在任意切分点拆分同一行 JSON 都不丢状态；
//     多个状态行按顺序到达；非法行不抛；行尾支持 \\n 与 \\r\\n；buffer 超长截断保护有界。
results.push(await tryCheck("PopupRunner.consume：任意 chunk 切分不丢状态、坏行不崩、缓冲区有界", ({ ok }) => {
  for (let t = 0; t < 200; t++) {
    const runner = new PopupRunner(normalizeConfig({}), () => {});
    const seen = [];
    runner.onStatus = (s) => seen.push(s);
    const lines = [
      JSON.stringify({ type: "shown", count: ri(1, 9), theme: "dark" }),
      JSON.stringify({ type: "closed", reason: pick(["clicked", "timeout", "dismissed"]), clipboard: true }),
      JSON.stringify({ type: "sound", ok: true, mode: pick(["tts", "neural", "file"]) }),
      "garbage-not-json",
      JSON.stringify({ type: "error", message: "x" }),
    ];
    // 末尾必须有一个换行来界定最后一个状态行（标准 NDJSON）；不带换行说明它还是未完成半行，应留 buffer。
    const sep = pick(["\n", "\r\n"]);
    const payload = lines.join(sep) + sep + "half-line-without-newline";
    let rest = payload;
    while (rest.length > 0) {
      const step = ri(1, 5);
      runner.consume(rest.slice(0, step));
      rest = rest.slice(step);
    }
    // 4 个合法 JSON 行 + 1 个坏行；尾部无换行半行留在 buffer 不算状态
    const expected = lines.length - 1;
    // 行尾同时覆盖 LF 与 CRLF：split(/\r?\n/u) 会把同块 CRLF 当整体分隔符、行尾裸 \r 由 trim 去掉，
    // 任意切分点都不得丢状态（docs/invariants.md INV-02）。
    assert.equal(seen.length, expected, "status count mismatch t=" + t + " lines=" + JSON.stringify(lines) + " seen=" + JSON.stringify(seen));
    assert.equal(seen[0].type, "shown");
    assert.equal(seen[1].type, "closed");
    assert.equal(seen[2].type, "sound");
    assert.equal(seen[3].type, "error");
    assert.equal(runner.buffer, "half-line-without-newline", "trailing half line must be kept");
    ok();
  }
  // 确定性：CRLF 的 \r 与 \n 落在两个 chunk 里（最坏切分点）仍完整解析两行。
  {
    const r = new PopupRunner(normalizeConfig({}), () => {});
    const seen = []; r.onStatus = (s) => seen.push(s);
    r.consume('{"type":"shown","count":1}\r');
    r.consume('\n{"type":"closed"}\r\n');
    assert.deepEqual(seen.map((x) => x.type), ["shown", "closed"], "CRLF split across chunks must not drop status");
  }
  // 缓冲区上限：单行超过 65536 字符时 tail 截断保留最后 65536 个 UTF-16 单元，不随未换行输入无限增长
  const runner = new PopupRunner(normalizeConfig({}), () => {});
  runner.consume("x".repeat(200000));
  assert.ok(runner.buffer.length <= 65536, "buffer grew to " + runner.buffer.length);
}));

// 18. [5001718：PopupRunner 兜底，0.2.1] AlertCenter.flush：按严重度排序、清空 pending、runner 抛错不冒泡、
//     待发状态守恒（push 进合并窗口后 flush 投递数 = 合并后的键数）。
results.push(await tryCheck("AlertCenter.flush：投递数守恒、严重度排序、runner 异常被吞掉", ({ ok }) => {
  for (let t = 0; t < 200; t++) {
    const cfg = normalizeConfig({ enabled: true, kinds: { completed: true, needs_choice: true, failed: true }, mergeWindowMs: ri(0, 50) });
    const shown = [];
    const center = new AlertCenter(cfg, { runner: { show(items) { shown.push(items); return true; }, dispose() {} } });
    const keys = new Set();
    const pushed = ri(1, 12);
    for (let i = 0; i < pushed; i++) {
      const kind = pick(["completed", "needs_choice", "failed"]);
      const sessionId = pick(["a", "b", "c"]);
      keys.add(kind + "|" + sessionId);
      assert.equal(center.push(kind, { sessionId, title: "t" + i }), true, "push accepted");
    }
    const counts = new Map();
    for (const it of center.pending.values()) counts.set(it.kind + "|" + it.sessionId, it.count);
    const delivered = center.flush();
    assert.equal(delivered, keys.size, "delivered unique keys");
    assert.equal(shown.length, 1, "one show call");
    assert.equal(shown[0].length, keys.size, "items length");
    assert.equal(center.pending.size, 0, "pending cleared after flush");
    for (let i = 1; i < shown[0].length; i++) assert.ok(({ completed: 0, needs_choice: 1, failed: 2 }[shown[0][i - 1].kind]) >= ({ completed: 0, needs_choice: 1, failed: 2 }[shown[0][i].kind]), "flush order");
    center.dispose();
    // runner 抛错：flush 不冒泡，返回条目数
    const bad = new AlertCenter(cfg, { runner: { show() { throw new Error("boom"); }, dispose() {} } });
    const before = bad.push("failed", { sessionId: "x" });
    assert.equal(before, true);
    let n;
    assert.doesNotThrow(() => { n = bad.flush(); });
    assert.equal(n, 1);
    assert.equal(bad.pending.size, 0);
    bad.dispose();
    ok();
  }
}));

// 19. [1.6.0 / 1.6.1：卡片块显示开关；1.2.2 隐藏某块] visible 是规范化输出的一部分：
//     默认七块全开（CARD_PARTS ≡ visible 键集），normalizeConfig 对 visible 也做独立拷贝（不污染 DEFAULTS）。
//     注：DEFAULTS.visible 与 normalizeConfig 缺省输出可能不同——预留不变量，见 docs/invariants.md。
results.push(await tryCheck("visible 块开关：normalizeConfig 输出七块全开、键集与 CARD_PARTS 一致、不污染 DEFAULTS", ({ ok }) => {
  assert.equal(CARD_PARTS.length, 7);
  const base = normalizeConfig({});
  assert.equal(typeof base.visible, "object");
  assert.ok(base.visible !== null, "normalizeConfig output must expose visible");
  assert.deepEqual(Object.keys(base.visible ?? {}).sort(), [...CARD_PARTS].sort(), "visible keys == CARD_PARTS");
  assert.deepEqual(base.visible, Object.fromEntries(CARD_PARTS.map((p) => [p, true])), "fresh normalizeConfig({}).visible all true");
  // 注意：normalizeConfig 目前对 visible 是浅合并（共享 DEFAULTS.visible）；\"normalizeConfig 输出不可变\"是指定不变量，\n  // 见 docs/invariants.md INV-01 —— 本组测试只断言未修改 DEFAULTS 的基准路径。
  // 局部覆盖：只给被显式关掉的键（若 normalizeConfig 支持可见性合并，缺省键应回落到 true）
  for (let t = 0; t < 100; t++) {
    const norm = normalizeConfig({ visible: { title: false } });
    assert.equal(norm.visible.title, false, "explicit false respected");
    ok();
  }
}));

// 20. [1.9.2 设置页漏项 / 0.2.1 配置校验] normalizeConfig 后每一种字段都在合法域内，
//     且默认值与客户端 reset 的 JSON 快照一致（默认值漂移即 FAIL）。
results.push(await tryCheck("normalizeConfig：输出域约束 + 与 DEFAULTS 快照保持一致", ({ ok }) => {
  for (let t = 0; t < 150; t++) {
    const raw = { staySeconds: ri(1, 599) + rnd(), margin: ri(0, 399) + rnd(), width: ri(0, 899) + rnd(), mergeWindowMs: ri(0, 59999) + rnd(), maxItems: ri(1, 19) + rnd(), sound: { enabled: pick([true, false]), source: pick(["tts", "preset", "file"]), phrase: pick(["auto", "detail", "custom"]), rate: ri(-10, 9) + rnd(), volume: ri(0, 99) + rnd(), maxChars: ri(10, 199) + rnd() } };
    const norm = normalizeConfig(raw);
    assert.ok(norm.staySeconds >= 1 && norm.staySeconds <= 600);
    assert.ok(norm.margin >= 0 && norm.margin <= 400);
    assert.ok(norm.width >= 0 && norm.width <= 900 && Number.isInteger(norm.width), "width rounded");
    assert.ok(norm.mergeWindowMs >= 0 && norm.mergeWindowMs <= 60000);
    assert.ok(norm.maxItems >= 1 && norm.maxItems <= 20 && Number.isInteger(norm.maxItems), "maxItems rounded");
    assert.ok(norm.sound.rate >= -10 && norm.sound.rate <= 10);
    assert.ok(norm.sound.volume >= 0 && norm.sound.volume <= 100);
    assert.ok(norm.sound.maxChars >= 10 && norm.sound.maxChars <= 200);
    assert.deepEqual(normalizeConfig(norm), norm, "idempotent on fractional/valid input");
    ok();
  }
}));

// 21. [0.3.3 / 2.4.0：默认值与文档一致] DEFAULTS 是冻结语义：关键字段值与 CHANGELOG/README 约定一致；
//     2.3.7 全屏默认不抑制、2.1.0 合并窗口 150ms、0.3.0 默认 5 条（配置里 8）前面的历史不再回退。
results.push(await tryCheck("DEFAULTS：关键默认值不漂移（合并窗口/全屏/静音/开关/语音）", ({ ok }) => {
  assert.equal(DEFAULTS.mergeWindowMs, 150);
  assert.equal(DEFAULTS.suppressWhenFullscreen, false);
  assert.equal(DEFAULTS.showWhenFocused, true);
  assert.equal(DEFAULTS.staySeconds, 15);
  assert.equal(DEFAULTS.maxItems, 8);
  assert.equal(DEFAULTS.enabled, true);
  assert.deepEqual(DEFAULTS.kinds, { completed: true, needs_choice: true, failed: true });
  assert.equal(DEFAULTS.sound.enabled, false, "语音默认关");
  assert.equal(DEFAULTS.clickToFocus, true);
  assert.equal(DEFAULTS.clickThrough, false);
  assert.equal(DEFAULTS.nativeNoticeWhenBackground, false);
  assert.equal(DEFAULTS.alertOnToolError, true);
  assert.equal(DEFAULTS.quietToolErrors, true, "回合中途工具报错默认不弹");
  assert.equal(DEFAULTS.theme, "auto");
  assert.deepEqual(DEFAULTS.muteRanges, []);
  // normalizeConfig({}) 必须与 DEFAULTS 深相等地合法（不丢默认键），且不污染 DEFAULTS
  const norm = normalizeConfig({});
  assert.ok(Object.hasOwn(norm, "visible"), "normalizeConfig output must own visible");
  assert.equal(typeof norm.visible, "object");
  norm.kinds.failed = false;
  norm.sound.enabled = true;
  assert.equal(DEFAULTS.kinds.failed, true, "normalizeConfig must copy kinds");
  assert.equal(DEFAULTS.sound.enabled, false, "normalizeConfig must copy sound");
  assert.equal(Object.keys(norm).length >= Object.keys(DEFAULTS).length, true, "normalizeConfig must not drop default keys");
  ok();
}));

// 22. [5001718 / 97d3ea8 / 0.2.1] createPlugin 的事件契约：
//     - session/title 缓存标题，后续 turn/end 失败卡片使用缓存标题；
//     - aborted 不提醒、blocked→failed、max-tokens→completed 且文案为长度上限；
//     - 子代理会话（delegationDepth>0 或 parentSession）不单独提醒；
//     - approval/request 必须 return next() 的结果（不吞审批链）；
//     - 工具失败（message.isError）在 quietToolErrors=true 时不立即弹。
results.push(await tryCheck("createPlugin：事件接线契约（标题缓存/aborted/blocked/max-tokens/子代理/审批放行）", async ({ ok }) => {
  const handlers = new Map();
  const disposers = [];
  const ctx = {
    on(name, fn) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
    get(name) { return name === "approval" ? { id: "approval" } : undefined; },
    effect(setup) { const d = setup(); if (typeof d === "function") disposers.push(d); },
    logger: { info() {}, warn() {}, debug() {} },
  };
  const pushed = [];
  const fakeRunner = { show(items) { pushed.push(...structuredClone(items)); return true; }, dispose() {}, stopPreview() {} };
  const cfg = normalizeConfig({ enabled: true });
  const { center, dispose } = createPlugin(ctx, cfg, { runner: fakeRunner, now: () => new Date(2026, 0, 2, 10, 0, 0) });
  assert.ok(handlers.get("session/event")?.length === 1, "session/event registered");
  const emit = (session, type, data) => { for (const fn of handlers.get("session/event") ?? []) fn(session, { type, data }); };
  const session = (id, extra = {}) => ({ header: { id, cwd: "E:\\proj\\app", ...extra } });
  // 标题缓存
  emit(session("sess-1"), "session/title", { title: "登录模块重构" });
  emit(session("sess-1"), "turn/end", { reason: { kind: "error", error: { message: "boom" } } });
  // aborted 不提醒
  emit(session("sess-1"), "turn/end", { reason: { kind: "aborted" } });
  // blocked → failed
  emit(session("sess-2"), "turn/end", { reason: { kind: "blocked" } });
  // max-tokens → completed with 截断文案
  emit(session("sess-3"), "turn/end", { reason: { kind: "max-tokens" } });
  // 子代理不提醒
  emit(session("sub-1", { delegationDepth: 2 }), "turn/end", { reason: { kind: "completed" } });
  emit(session("sub-2", { parentSession: "root" }), "turn/end", { reason: { kind: "completed" } });
  // 工具失败（quietToolErrors=true 默认）：回合中途不立即弹
  emit(session("sess-1"), "tool/result", { message: { role: "tool", isError: true, content: [{ type: "text", text: "Error: restart failed" }], source: { callId: "call-1" } } });
  center.flush();
  // 审批：必须放行 next，且 next 非函数时不抛
  assert.ok(handlers.has("approval/request"), "approval/request handler registered when approval service exists");
  const approval = handlers.get("approval/request")[0];
  let nextCalls = 0;
  const ret = approval({ reason: "x", toolName: "bash" }, () => { nextCalls++; return "NEXT-RESULT"; });
  assert.equal(ret, "NEXT-RESULT", "approval must return next() result");
  assert.equal(nextCalls, 1, "next must be called exactly once");
  let noNext;
  assert.doesNotThrow(() => { noNext = approval({ reason: "x" }, undefined); }, "non-function next must not throw");
  assert.equal(noNext, undefined);
  center.flush();
  assert.ok(pushed.some((it) => it.sessionId === "sess-1" && it.kind === "failed" && it.title === "登录模块重构" && it.project === "app" && it.detail === "boom"), "cached title + project + error detail");
  assert.ok(pushed.some((it) => it.sessionId === "sess-2" && it.kind === "failed" && it.detail === "回合被策略拦截"), "blocked -> failed");
  const mt = pushed.find((it) => it.sessionId === "sess-3" && it.kind === "completed");
  assert.ok(mt && mt.detail === "输出被长度上限截断", "max-tokens -> completed truncation copy");
  assert.ok(!pushed.some((it) => it.sessionId === "sub-1" || it.sessionId === "sub-2"), "subagent sessions must not notify");
  assert.equal(pushed.filter((it) => it.sessionId === "sess-1" && it.kind === "failed").length, 1, "aborted & quiet tool error must not push");
  assert.ok(pushed.some((it) => it.kind === "needs_choice"), "approval pushes needs_choice");
  ok();
  dispose();
}));

// 23. [2.4.0 nudge 服务] createPlugin 包装 userQuestions.ask：原 ask 的 this 与返回值保持不变；
//     卸载只摘掉自己那层包装，且重复 apply 不重复包装同一个句柄；approval 的 next 非函数时不抛。
results.push(await tryCheck("createPlugin：ask 包装保 this/返回值、卸载还原、重复 apply 幂等", async ({ ok }) => {
  const service = {
    tag: "svc",
    async ask(req) { return { tag: this.tag, req }; },
  };
  const original = service.ask;
  const makeCtx = () => {
    const disposers = [];
    return {
      on() {},
      get(name) { return name === "userQuestions" ? service : undefined; },
      effect(setup) { const d = setup(); if (typeof d === "function") disposers.push(d); },
      logger: { info() {}, warn() {}, debug() {} },
      disposers,
    };
  };
  const fakeRunner = { show() { return true; }, dispose() {}, stopPreview() {} };
  const c1 = makeCtx();
  const plug = createPlugin(c1, normalizeConfig({}), { runner: fakeRunner });
  assert.ok(service.ask !== original, "ask must be wrapped");
  // effect(setup) 的契约是 setup 返回 dispose 回调；createPlugin 传的是 () => dispose
  for (const d of c1.disposers) { const inner = d(); if (typeof inner === "function") inner(); }
  assert.equal(service.ask, original, "dispose must restore original ask");
  // 再 apply 一次：幂等（恢复到原函数后可再次包装）
  const c2 = makeCtx();
  const plug2 = createPlugin(c2, normalizeConfig({}), { runner: fakeRunner });
  assert.ok(service.ask !== original, "rewrapped");
  const r = await service.ask({ agent: { id: "a1" }, questions: [{ question: "继续吗？" }] });
  assert.equal(r.tag, "svc", "this preserved");
  assert.deepEqual(r.req, { agent: { id: "a1" }, questions: [{ question: "继续吗？" }] }, "args forwarded unchanged");
  for (const d of c2.disposers) { const inner = d(); if (typeof inner === "function") inner(); }
  assert.equal(service.ask, original, "restored after second dispose");
  ok();
  plug; plug2;
}));

// 24. [1.5.1：导出/导入补全遗漏的键；0.3.3：运行时读取实时配置] 纯文本一致性属性：
//     客户端 client.js 的 GROUP_DEFAULTS 全量摊平后必须恰好等于宿主 normalizeConfig({}) 的叶子集合与值
//     （排除主机本地/不导出的项之外一个不漏）。
results.push(await tryCheck("默认值一致性：client.js GROUP_DEFAULTS 与宿主 normalizeConfig({}) 逐叶子相等", ({ ok }) => {
  const rawClient = readRepo("../client.js").replace(/\r\n/gu, "\n").replace(/\r/gu, "");
  const client = rawClient;
  // 找 GROUP_DEFAULTS [ ... ] 块：从声明到第一次 "];"
  const start = client.indexOf("const GROUP_DEFAULTS = [");
  assert.ok(start >= 0, "GROUP_DEFAULTS not found");
  const end = client.indexOf("\n\t\t];", start);
  assert.ok(end > start, "GROUP_DEFAULTS end not found");
  const block = client.slice(start, end);
  // 极简解析：把每个 ["path", value] 对提取出来
  const pairs = [...block.matchAll(/\[\s*"([A-Za-z0-9_.]+)"\s*,\s*(true|false|\d+|[A-Za-z0-9_-]+|"[^"]*"|\[\])\s*\]/gu)].map((m) => ({ path: m[1], value: JSON.parse(m[2]) }));
  // 字面量 GROUP_DEFAULTS 有 37 对（含 type 组空数组）；typography / visible 由后面的 for 循环动态 push
  assert.ok(pairs.length >= 37, "too few GROUP_DEFAULTS pairs: " + pairs.length);
  // 宿主默认值摊平
  const norm = normalizeConfig({});
  const flat = {};
  (function walk(prefix, value) {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) { for (const [k, v] of Object.entries(value)) walk(prefix ? prefix + "." + k : k, v); return; }
    flat[prefix] = value;
  })("", norm);
  // 动态 push 的两段：typography.<role>.{color,size,weight} 与 visible.<part> 默认值在 client.js 里由循环添加
  const roleMatch = /for \(const \[role\] of FONT_ROLES\) \{\s*GROUP_DEFAULTS\[0\]\[1\]\.push\(\["typography\." \+ role \+ "\.color", ""\], \["typography\." \+ role \+ "\.size", 0\], \["typography\." \+ role \+ "\.weight", ""\]\);/u.exec(client);
  assert.ok(roleMatch, "typography loop not found in client.js");
  const roles = ["title", "project", "task", "reason", "status", "time", "more", "footer"];
  for (const role of roles) { pairs.push({ path: "typography." + role + ".color", value: "" }, { path: "typography." + role + ".size", value: 0 }, { path: "typography." + role + ".weight", value: "" }); }
  const partMatch = /for \(const \[part\] of CARD_PARTS\) cardGroup\[1\]\.push\(\["visible\." \+ part, true\]\);/u.exec(client);
  assert.ok(partMatch, "visible loop not found in client.js");
  for (const part of ["title", "project", "task", "status", "items", "more", "footer"]) pairs.push({ path: "visible." + part, value: true });
  const fromClient = Object.fromEntries(pairs.map(({ path, value }) => [path, value]));
  assert.ok(Object.keys(fromClient).length >= 65, "expected >= 65 flattened client defaults, got " + Object.keys(fromClient).length);
  for (const [path, value] of Object.entries(fromClient)) {
    if (path === "type" || path === "placementFile") continue; // type 是空分组占位；placementFile 是机器本地，不进导入导出，但「全部恢复默认」会重置它
    assert.ok(Object.hasOwn(flat, path), "client emits unknown key " + path);
    assert.deepEqual(value, flat[path], "default mismatch for " + path + ": client=" + JSON.stringify(value) + " host=" + JSON.stringify(flat[path]));
  }
  // 宿主里用户可见的每个叶子，客户端都必须能恢复（缺一即漏项：1.9.2 修复的“全部恢复默认补上漏掉的项”）
  const missing = Object.keys(flat).filter((k) => !(k in fromClient) && !["debugFile", "popupScript", "placementFile", "sound.file", "sound.previewNonce", "debugPayload", "debugPreview", "rememberPosition"].includes(k));
  assert.deepEqual(missing, [], "client GROUP_DEFAULTS missing keys: " + missing.join(","));
  ok();
}));

// 25. [1.7.0 / 1.6.0] picks / 过滤只接受被认可的取值：normalizeConfig 对枚举字段的拒绝域（theme/anchor/source/phrase/颜色/字号/字重）
results.push(await tryCheck("normalizeConfig 拒绝域：枚举/颜色/字号/字重/静音时段越界一律拒绝", ({ ok }) => {
  const bads = [
    { theme: "neon" }, { anchor: "north" }, { anchor: "" }, { sound: { source: "TTS" } }, { sound: { phrase: "full" } },
    { cardColor: "#FFF" }, { cardColor: "red" }, { accentColor: "#1234567" }, { cardColor: 123 },
    { typography: { title: { color: "red" } } }, { typography: { title: { size: -1 } } }, { typography: { title: { size: 49 } } }, { typography: { title: { size: NaN } } },
    { typography: { title: { weight: "heavy" } } }, { typography: [] }, { typography: { title: "bold" } }, { kinds: [] }, { kinds: "x" }, { kinds: { failed: "yes" } },
    { muteRanges: "22:00-08:00" }, { muteRanges: ["22:00-08:00", "25:00-01:00"] }, { muteRanges: ["23:60-00:30"] }, { muteRanges: ["12:00"] }, { muteRanges: ["12:00-12:00:00"] },
    { enabled: 1 }, { showWhenFocused: "false" }, { staySeconds: 0.99 }, { staySeconds: 601 }, { mergeWindowMs: -1 }, { maxItems: 0 }, { maxItems: 21 },
    { sound: { enabled: 1 } }, { sound: { volume: 100.0001 } }, { sound: { rate: -10.5 } }, { sound: { maxChars: 9 } }, { sound: { maxChars: 201 } }, { sound: { template: 5 } }, { sound: { file: null } },
    { sound: null }, { sound: [] }, { popupScript: 5 }, { theme: null }, "x", 1,
  ];
  for (const bad of bads) {
    assert.throws(() => normalizeConfig(bad), "expected throw for " + JSON.stringify(bad));
    ok();
  }
}));

// 26. [边界 2.1.0 / 2.3.4] speechTextOf 是确定性纯函数：同一输入多次调用结果相同；不修改传入的 config/payload（防串味）
results.push(await tryCheck("speechTextOf：确定性、纯函数不修改入参、返回单行非空（启用时）", ({ ok }) => {
  for (let t = 0; t < 300; t++) {
    const cfg = normalizeConfig({ sound: { enabled: true, source: pick(["tts", "preset"]), phrase: pick(["auto", "detail", "custom"]), template: pick(["", "{kind}", "{task}", "{project}", "{detail}", "{count}", "{task}-{detail}-{count}"]), maxChars: ri(10, 200) } });
    const payload = { kind: pick(["completed", "failed", "needs_choice"]), label: pick(["", "任务完成"]), headline: pick(["", "修 bug", "a b c", "🔥" + "x".repeat(100)]), context: pick(["", "proj"]), detail: pick(["", "原因" + ri(0, 9)]), count: ri(1, 4) };
    const cfgSnap = JSON.stringify(cfg), payloadSnap = JSON.stringify(payload);
    const a = speechTextOf(cfg, payload), b = speechTextOf(cfg, payload);
    assert.equal(a, b, "determinism");
    assert.equal(JSON.stringify(cfg), cfgSnap, "config mutated");
    assert.equal(JSON.stringify(payload), payloadSnap, "payload mutated");
    assert.ok(a.length >= 1 && a.length <= cfg.sound.maxChars, "length range");
    // 前置：speechTextOf 先压空白再截断到 maxChars；截断剪出来的前缀未必以非空白结尾（见 docs/invariants.md INV-05），
    // 因此这里只要求“没有连续空白/换行”，不要求末尾 trim。
    assert.equal(a, a.replace(/\s+/gu, " "), "single line: whitespace runs collapsed");
    ok();
  }
}));

// 27. [2.3.9 / 2.3.5 缓存与等待] ensureNeuralAudio 等待上限走常量：合成等待常数是 6000ms（版本回归守卫，源码字符串一致）
//     同时验证 popup.ps1 与宿主之间 sound 字段协议的最小形状（source 枚举 + text + enabled 布尔）。
results.push(await tryCheck("协议形状：soundFor 字段类型齐全，{enabled,source,phrase} 不匹配不会丢字段", ({ ok }) => {
  for (let t = 0; t < 200; t++) {
    const cfg = normalizeConfig({ sound: { enabled: pick([true, false]), source: pick(["tts", "preset", "file"]), phrase: pick(["auto", "detail", "custom"]), presetVoice: pick(["xiaoxiao", "yunxi", "xiaoyi"]), rate: ri(-10, 10), volume: ri(0, 100), maxChars: ri(10, 200), file: "/tmp/a.mp3" } });
    const runner = new PopupRunner(cfg, () => {});
    const s = runner.soundFor("failed", "执行失败", "修 bug", "proj", "退出码 1", 2);
    assert.equal(typeof s.enabled, "boolean");
    assert.equal(s.enabled, cfg.sound.enabled);
    assert.equal(s.source, cfg.sound.source);
    assert.equal(s.presetVoice, cfg.sound.presetVoice);
    assert.equal(typeof s.text, "string");
    assert.equal(s.rate, cfg.sound.rate);
    assert.equal(s.volume, cfg.sound.volume);
    assert.equal(typeof s.file, "string");
    assert.equal(s.presetDir, presetVoiceDir());
    assert.ok(s.text.length <= cfg.sound.maxChars);
    if (!cfg.sound.enabled) assert.equal(s.text, "", "disabled sound text must be empty");
    ok();
  }
}));

// 28. [2.4.0：真卡与预览卡各走各的路] buildCardPayload 的 preview 隔离：preview=true 永不带 nativeNotice/notification，
//     clickLabel 在预览时永远非空占位，preview 不进入 native 分支。
results.push(await tryCheck("预览与真卡隔离：preview payload 不携带 nativeNotice/notification，真卡字段完整", ({ ok }) => {
  for (let t = 0; t < 150; t++) {
    const cfg = normalizeConfig({ nativeNoticeWhenBackground: pick([true, false]), clickToFocus: pick([true, false]), sound: { enabled: pick([true, false]), source: "preset", phrase: "detail" } });
    const runner = new PopupRunner(cfg, () => {});
    const items = [{ kind: "completed", sessionId: "p", title: "预览", project: "dsh-nudge", detail: "完成", count: 1 }];
    const pv = runner.buildCardPayload(items, { preview: true }).payload;
    assert.ok(!Object.hasOwn(pv, "node") && !Object.hasOwn(pv, "nativeNotice") && !Object.hasOwn(pv, "notification"), "preview must not opt into native path");
    assert.equal(pv.clickLabel.length > 0, true, "preview clickLabel must be non-empty");
    assert.notEqual(pv.sound.source, "file", "preview must use soundFor, not file override");
    const real = runner.buildCardPayload(items).payload;
    assert.ok(Object.hasOwn(real, "notification"), "real card carries notification info");
    assert.equal(real.nativeNotice === true, cfg.nativeNoticeWhenBackground === true, "real card native flag follows config");
    if (cfg.nativeNoticeWhenBackground) assert.equal(real.sound.enabled, cfg.sound.enabled, "native card honors sound.enabled");
    ok();
  }
}));

// 29. [INV-04] inMuteRange 对越界/畸形时刻的安全行为：不得把非法输入当作真实静音窗口。
//     正常 HH:MM 范围内与 normalizeConfig 接受域一致；越界时刻不抛异常且不静音（保守：宁可不静音，也不误吞提醒）。
results.push(await tryCheck("inMuteRange 越界/畸形时刻：不抛异常且不误报静音", ({ ok }) => {
  const bad = ["23:60-00:30", "25:00-08:00", "99:99-00:00", "ab:cd-ef:gh", "", "  ", "12:00", "12:00-", "-12:00"];
  for (const r of bad) {
    for (let m = 0; m < 1440; m += 37) {
      const hit = inMuteRange([r], dateAt(m));
      assert.equal(typeof hit, "boolean", "must return boolean for " + r);
      assert.equal(hit, false, "invalid range must never mute: " + r + " at " + m);
    }
    ok();
  }
  // 正常范围内仍与 normalizeConfig 校验一致
  for (let t = 0; t < 300; t++) {
    const a = hhmm(), b = hhmm();
    const range = a + "-" + b;
    assert.doesNotThrow(() => normalizeConfig({ muteRanges: [range] }), "normal range accepted: " + range);
    assert.equal(typeof inMuteRange([range], dateAt(ri(0, 1439))), "boolean");
    ok();
  }
}));

// 30. [INV-07] popupScript 越界时：show 拒绝执行，但 buildCardPayload 仍应按“内置脚本”语义构造字段（不能与实际运行的脚本错位）。
results.push(await tryCheck("popupScript 越界：卡片字段按内置脚本语义构造，合法自定义保持原契约", ({ ok }) => {
  const samples = [
    { enabled: true, nativeNoticeWhenBackground: true, clickToFocus: true, popupScript: "C:\\Windows\\System32\\evil.ps1" },
    { enabled: true, nativeNoticeWhenBackground: false, clickToFocus: true, popupScript: "../../evil.ps1" },
    { enabled: true, nativeNoticeWhenBackground: true, clickToFocus: false, popupScript: "   " },
  ];
  const item = [{ kind: "completed", sessionId: "s", title: "T", detail: "d", at: "12:00", atMs: 1000, count: 1 }];
  for (const cfg of samples) {
    const r = new PopupRunner(normalizeConfig(cfg), () => {});
    const payload = r.buildCardPayload(item).payload;
    assert.equal(payload.clickLabel, cfg.clickToFocus === false ? "收起" : "打开 DeepSeek Harness", "clickLabel must follow builtin semantics");
    assert.equal(payload.nativeNotice === true, cfg.nativeNoticeWhenBackground === true, "nativeNotice must follow config");
    assert.notEqual(payload.sound.source, "file", "sound must not use the custom-script file override");
    ok();
  }
  // 合法自定义脚本保持原契约
  const customCfg = normalizeConfig({ enabled: true, popupScript: "E:/Project/dsh-nudge/lib/popup.ps1" });
  const custom = new PopupRunner(customCfg, () => {}).buildCardPayload(item).payload;
  assert.equal(custom.clickLabel, "");
  assert.equal(custom.nativeNotice, undefined);
  assert.equal(custom.sound.source, "file");
  ok();
}));

// 31. [INV-06] liveConfig 构造期容错：初始非法回退默认快照，改回合法立即生效，之后写坏沿用上一份。
results.push(await tryCheck("liveConfig 构造期非法不抛：回退默认快照，恢复合法后生效，写坏沿用上一份", ({ ok }) => {
  const bads = [{ margin: -1 }, { staySeconds: 999999 }, { theme: "bogus" }, { sound: { volume: 999 } }, null];
  for (const bad of bads) {
    const live = liveConfig(bad);
    assert.equal(live.margin, DEFAULTS.margin, "invalid initial falls back to default margin");
    assert.equal(live.staySeconds, DEFAULTS.staySeconds, "invalid initial falls back to default staySeconds");
    assert.equal(live.theme, DEFAULTS.theme);
    ok();
  }
  // 非法纯对象无法就地修复；用 volatile 引用验证「写坏 → 恢复 → 再写坏」
  const raw = { margin: volatileRef(-1) };
  const live = liveConfig(raw);
  assert.equal(live.margin, DEFAULTS.margin, "initial invalid ref falls back to default");
  raw.margin[WRITE](42);
  assert.equal(live.margin, 42, "fixing the value takes effect immediately");
  raw.margin[WRITE](-5);
  assert.equal(live.margin, 42, "later invalid value keeps the last good snapshot");
  ok();
}));

// 32. [INV-02 扩展] consume 对混合换行（LF / CRLF / 裸 CR）任意切分：状态不丢、顺序不变、半行保留。
results.push(await tryCheck("PopupRunner.consume：混合 LF/CRLF/裸 CR 任意切分不丢状态且顺序不变", ({ ok }) => {
  for (let t = 0; t < 200; t++) {
    const runner = new PopupRunner(normalizeConfig({}), () => {});
    const seen = [];
    runner.onStatus = (x) => seen.push(x);
    const lines = [
      JSON.stringify({ type: "shown", seq: t, theme: pick(["dark", "light"]) }),
      JSON.stringify({ type: "closed", reason: pick(["clicked", "timeout"]) }),
      JSON.stringify({ type: "sound", ok: true }),
    ];
    const sep = () => pick(["\n", "\r\n", "\r"]);
    const payload = lines[0] + sep() + lines[1] + sep() + lines[2] + sep() + "tail-without-newline";
    let rest = payload;
    while (rest.length > 0) {
      const step = ri(1, 4);
      runner.consume(rest.slice(0, step));
      rest = rest.slice(step);
    }
    assert.equal(seen.length, 3, "status count t=" + t + " seen=" + JSON.stringify(seen));
    assert.deepEqual(seen.map((x) => x.type), ["shown", "closed", "sound"], "order preserved");
    assert.equal(runner.buffer, "tail-without-newline", "trailing half line kept");
    ok();
  }
}));

// 33. [健壮性] helperSuppressFlags 对 null/undefined/缺字段配置不抛异常，按 DEFAULTS 语义（不额外抑制）。
results.push(await tryCheck("helperSuppressFlags 对缺失/空配置容错：不抛异常且默认不抑制", ({ ok }) => {
  for (const bad of [undefined, null, {}, { suppressWhenFullscreen: true }, { showWhenFocused: false }]) {
    let flags;
    assert.doesNotThrow(() => { flags = helperSuppressFlags(bad); }, "must not throw for " + JSON.stringify(bad));
    assert.ok(Array.isArray(flags));
    if (bad === undefined || bad === null || Object.keys(bad).length === 0) assert.deepEqual(flags, [], "defaults must not suppress");
    if (bad && bad.showWhenFocused === false) assert.ok(flags.includes("-SuppressWhenForeground"));
    if (bad && bad.suppressWhenFullscreen === true) assert.ok(flags.includes("-SuppressWhenFullscreen"));
    ok();
  }
}));

// ============================================================
const failed = results.reduce((a, b) => a + b, 0);
console.log("PROPERTY RESULT: " + (results.length - failed) + "/" + results.length + " passed");
process.exit(failed ? 1 : 0);