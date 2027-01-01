# 隐式不变量与反例（dsh-nudge 属性测试）

> 配套测试：[`scripts/property.mjs`](../scripts/property.mjs)（`node scripts/property.mjs`，固定种子可复现，33 组）。
> 本文记录**没有写进类型/schema、却被产品逻辑依赖**的隐式不变量，以及实测中发现的缺口。每条给：主张 → 证据（代码行号）→ 反例（可复现输入/实测输出）。
> 行号以本文件落笔时的 `lib/index.js` / `client.js` 为准。

## 图例

- ✅ **成立**：属性测试已覆盖，随机样本通过。
- ⚠️ **仅部分成立 / 有边界**：正常输入下成立，越界或边角会退化。
- ❌ **已被打破**：实测发现的反例，当前代码会违反。

---

## INV-01 ✅（已修复） `normalizeConfig` 的 `visible` 曾是共享引用（会污染 `DEFAULTS`）

**期望**：`normalizeConfig(input)` 每次返回全新的、与 `DEFAULTS` 不共享可变子对象的结果，调用方修改返回值不会影响下一次解析。

**实际**（`lib/index.js:654`）：`const merged = { ...DEFAULTS, ...input };` 是浅合并；`kinds`（:655）、`typography`（:660–683）、`sound`（:741）都在之后被重新赋值为新对象，唯独 `visible` 没有被重建，直接指向 `DEFAULTS.visible`（定义在 `lib/index.js:278`）。

**反例（已实测）**：
```js
import { normalizeConfig, DEFAULTS } from "./lib/index.js";
const a = normalizeConfig({});
a.visible.title = false;
normalizeConfig({}).visible.title; // → false（应为 true）
DEFAULTS.visible.title;           // → false（默认值被永久改写）
```

**影响**：任何拿到 `normalizeConfig()` 结果的上层代码（含 `liveConfig(raw)`、`Config` 标准校验器）只要就地改 `visible.*`，就会污染进程内单例 `DEFAULTS`，并影响此后所有 `normalizeConfig` / 默认值比较。

**旁证**：属性测试第 14 组（`visible 块开关`）只能断言「在未被污染前七块全开」；测试代码已标注此条，不修改 `DEFAULTS` 的副本。

**修复（已落地）**：在 `lib/index.js` 的 `merged` 之后重建 `merged.visible = { ...DEFAULTS.visible, ...(input.visible ?? {}) }`，并对 `visible` 对象类型与七个键做布尔校验（同时覆盖 INV-03 的 `visible` 部分）。修复后 `normalizeConfig({}).visible !== DEFAULTS.visible`，就地改返回值不再污染默认值，`visible:{title:"no"}` / `visible:null` 会抛 `TypeError`。

## INV-02 ✅（已修复） `PopupRunner.consume` 的 CRLF/裸 CR 跨 chunk 边界

**期望**（代码注释 `lib/index.js:909-912` 自己写的）：chunk 边界与换行无关，半行必须保留并拼下一次，不能静默丢坐标/计数。

**实际**（`lib/index.js:913`）：`const lines = this.buffer.split(/\r?\n/u);`。`\r?\n` 只有在 `\r` 与 `\n` 落在**同一块**时才被当作一个分隔符；若上一块以 `\r` 结尾、下一块以 `\n` 开头，`split` 得到的行尾带一个裸 `\r`。随后 `JSON.parse("{...}\r")` 抛错 → 被当作坏行 `continue`（:921-927）→ **整条状态行静默丢失**，只留一条 debug 日志。

**反例（确定性，逐字符投喂即可复现）**：
```js
const r = new PopupRunner(normalizeConfig({}), () => {});
const seen = []; r.onStatus = (s) => seen.push(s);
r.consume('{"type":"shown","count":1}\r'); // 第一块
r.consume('\n{"type":"closed"}\r\n');        // 第二块：\n 开头
seen; // → 只剩 closed；shown 丢了
```
属性测试第 17 组（200 次随机 chunk 切分）在纯 `\n` 下全部通过；CRLF 路径因该缺陷改由本反例单独锁定，修复后应把测试的 `sepline` 恢复为 `pick(["\n","\r\n"])` 并去掉豁免。

**复核更正**：`split(/\r?\n/u)` 会把同块的 `\r\n` 整体当分隔符，跨块时 `raw.trim()` 也会去掉行尾裸 `\r`，且 `JSON.parse` 接受尾部 `\r`。实测正常 CRLF 跨 chunk（全部切点）与逐字符投喂均不丢行；只有“尾部裸 `\r` 后下一块不以 `\n` 开头”（如畸形 `\r\r\n`）才会丢行，属输入格式畸形边界，非当前 helper 会产生的路径。修复可选：保留未消费的 `\r` 到下一块；当前不列为必须失败断言。


**修复（已落地）**：`consume` 的行分隔改为 `/\r\n|\n|\r/u`，裸 `\r` 也作为行终止符，跨 chunk 的 CRLF（`\r` 与 `\n` 分在两个 chunk）仍完整解析；属性测试第 32 组覆盖混合换行 200 例。

## INV-03 ✅（已修复） `normalizeConfig` 曾不校验 `visible`（任何类型都放行）

`lib/index.js:703-705` 只对 8 个顶层布尔开关（`enabled`、`showWhenFocused`、`suppressWhenFullscreen`、`nativeNoticeWhenBackground`、`alertOnToolError`、`quietToolErrors`、`clickToFocus`、`clickThrough`）和 `DEFAULTS.kinds` 的各键做 `typeof === "boolean"` 校验；`DEFAULTS.visible` 的七个键**不在**任何校验列表里。

**反例（实测）**：`normalizeConfig({ visible: { title: "no" } }).visible.title === "no"`；`normalizeConfig({ visible: null }).visible === null`。两者都不抛错，但后续 `foo.visible.title` 的布尔判断/序列化会得到意外结果。

**影响**：`DEFAULTS.visible` 的默认值只在 `buildConfigSchema`（宿主表单路径，:545-553）里受 schemastery 保护；纯 Node 的 `normalizeConfig` 路径（`STANDARD_CONFIG`、自测、headless 部署）没有任何保护。


**修复（已落地）**：`normalizeConfig` 已重建 `visible` 并对对象类型与七个键做布尔校验（见 INV-01 修复）；`visible:{title:"no"}`、`visible:null` 现在抛 `TypeError`。

## INV-04 ✅（已修复） `inMuteRange` 曾对越界时刻不做校验，与 `normalizeConfig` 的拒绝域不一致

`lib/index.js:817` 的 `inMuteRange(ranges, now)` 直接解析 `HH:MM` 字符串并算分钟数，**不检查** `HH <= 23`、`MM <= 59`；`normalizeConfig` 的 `muteRanges` 校验（:716-727）却会对同样输入抛 `TypeError`。

**实测反例**：
```js
const d = (h, m) => new Date(2026, 0, 1, h, m);
inMuteRange(["23:60-00:30"], d(23, 59)); // false（真实 23:59 不在窗口内）
inMuteRange(["23:60-00:30"], d(0, 10));  // true （00:10 在「24:00 → 00:30」窗口内）
normalizeConfig({ muteRanges: ["23:60-00:30"] }); // 抛 TypeError: has an out-of-range hour/minute
inMuteRange(["25:00-08:00"], d(2, 0));   // true （被当成 25*60=1500 分钟，跨零点窗口 00:00–08:00）
```

**旁证**：`client.js` 的 `splitRanges` 注释也自认这类是 “odd”，并写明「照原样算」。即**运行时算法与配置校验器是两个不同的拒绝域**：手写脏配置进不了 `normalizeConfig`，但 `inMuteRange` 被直接调用（或 `muteRanges` 被其它路径构造）时会接受。

**另一处边界**：`from === to` 统一跳过（`lib/index.js:825`；`client.js:612` 的 `splitRanges` 同款），所以 `08:00-08:00`、`24:00-24:00` 永远 `false`，这与「起止相同的时段视为全天」的直觉相反——当前是有意的选择，但需要显式写入文档。


**修复（已落地）**：`inMuteRange` 现在对 `HH>23`/`MM>59` 的条目直接 `continue`（视为非法窗口忽略），与 `normalizeConfig` 拒绝域一致；属性测试第 32 组覆盖（越界/畸形输入不抛异常、不误静音）。

## INV-05 ✅（已修复） `speechTextOf` 截断曾按 UTF-16 单元切，可能留下尾随空格（但不是孤立代理项）

`lib/index.js:121-158`：先 `text.replace(/\s+/gu, " ").trim()`（:151），再 `text.slice(0, limit)`（:155）。截断发生在 **trim 之后**，所以当第 `limit` 个字符恰好是空格时，返回值会以空格结尾。

**实测反例**：`maxChars: 11`，模板 `"正文正文正文正文正文  尾部"` → `"正文正文正文正文正文 "`（末尾带一个空格，len=11）。

**已成立的子不变量**（比“单行非空”更精确）：
- 长度 `<= maxChars`，且 `>= 1`（空文本回落 `label`，:152）；
- 不含换行、不含连续空白（空白已压成单个空格）；
- **不产生孤立代理项**：若切点前一位是高位代理项（`[\uD800-\uDBFF]$`），退一格（:157，2.0.x 修复项）；
- 返回值恒为输入的「规范化前缀」——不存在重排或插入（除了 `count>1` 的 `${count} 条提醒，` 前缀）。

**属性测试第 26 组**据此只断言「没有连续空白」，不断言末尾无空格。


**修复（已落地）**：`speechTextOf` 截断后去掉尾随空白（`replace(/\s+$/u, "")`），不改变 `maxChars` 上限；`selftest.mjs` 新增回归断言「播报截断不把 emoji 代理对切半、不留尾随空格」。

## INV-06 ✅（已修复） `liveConfig` 构造期曾直接抛：现在初始非法回退默认快照

`lib/index.js:422` 的 `liveConfig(raw)` 在**构造那一刻**调用 `normalizeConfig(plainValue(raw))`；若初始 `raw` 本身非法（如 `{ margin: -1 }`）→ 直接抛 `RangeError`，不存在「沿用上一份可用配置」。

只有**构造成功后**再就地改 `raw.margin = -5`，getter 才回退到上一份合法快照（`lib/index.js:429-446` 的 `snapshot` 闭包：`plainValue` 抛错回退、`normalizeConfig` 抛错保留旧 `snapshot`）。**实测**：
```js
const raw = { margin: 16 }; const live = liveConfig(raw);
raw.margin = -5;  live.margin; // → 16（回退）
raw.margin = 42;  live.margin; // → 42（恢复生效）
liveConfig({ margin: -1 });    // → 抛 RangeError
```

**推论**：「写错字段仍沿用上一份可用配置」这条不变量只在**热更新**路径成立，不能假设构造期容错。


**修复（已落地）**：`liveConfig(raw)` 构造期用 `try/catch` 包住首次 `plainValue` + `normalizeConfig`：初始非法时回退 `normalizeConfig({})`（默认快照）且不缓存脏键，之后 raw 改为合法值时 getter 会重新 normalize 并生效；属性测试第 32 组覆盖（初始非法 5 例 + volatile 引用修复/再次写坏）。

## INV-07 ✅（已修复） `popupScript` 的校验面与使用面曾不一致：非法路径可存进配置，但运行时被回退到包内默认脚本

- `normalizeConfig` 只检查 `typeof popupScript === "string"`（`lib/index.js:733`），**不检查**是否在允许目录内。`normalizeConfig({ popupScript: "C:/evil.ps1" }).popupScript === "C:/evil.ps1"`。
- `PopupRunner.scriptPath()`（:899-904）在 `isPopupScriptAllowed` 拒绝时回退包内 `lib/popup.ps1`。
- `isPopupScriptAllowed`（:2199）按 `resolve(value)` 相对 **cwd** 解析后判断是否落在包根目录内：`""`、`lib/popup.ps1`、`lib/../lib/popup.ps1`、`E:/Project/dsh-nudge/lib/popup.ps1` 为 true；`..\evil.ps1`、`C:/evil.ps1`、`/evil.ps1`、`\evil.ps1`、`..`、含 NUL 均为 false；非字符串（null/undefined/0/true/{}/[]/Symbol/函数/BigInt）安全返回 false 且不抛。

**由此产生的不一致（实测）**：一个配置了非法 `popupScript` 的实例，实际执行的是**包内默认脚本**，但 `buildCardPayload` 里所有 `popupScript !== ""` 的判断（`lib/index.js:1028`、`:1037`、`:1055`）都按「自定义脚本」分支走：
```js
const r = new PopupRunner(normalizeConfig({ enabled: true, popupScript: "../../evil.ps1", sound: { enabled: true, source: "file", file: "C:/ok.wav" } }), () => {});
r.scriptPath();  // → E:\Project\dsh-nudge\lib\popup.ps1（回退了）
r.buildCardPayload([{ kind: "completed", label: "已完成", headline: "x", count: 1, atMs: 1 }], {}).payload;
// clickLabel: ""            （默认脚本本应给 "打开 DeepSeek Harness"）
// sound: { source: "file", enabled: true, file: "" }  （chrome 默认分支：清空了真实文件 "C:/ok.wav" 并伪造 source=file）
```
而 `popupScript: ""`（合法默认）时 `clickLabel` 为 `"打开 DeepSeek Harness"`、`sound.file` 为 `"C:/ok.wav"`。即：**实际跑的是默认脚本，卡片的可点提示/声音字段却按「自定义脚本」构造，两者错位**。

**风险**：非法 `popupScript` 时 `show()`/`launch()`（:1156、:1191）会提前 warn 并 return false，所以多数路径不会真弹半截卡片；但 `buildCardPayload` 是公开实例方法，任何直接调用或将来新增调用点都会拿到自相矛盾的 payload。修复建议：让 `normalizeConfig` 直接拒绝（或统一 `scriptPath` 与 payload 分支判定）。


**修复（已落地）**：`buildCardPayload` 现在用 `customScript = popupScript !== "" && isPopupScriptAllowed(popupScript)` 统一判断，越界路径的 `clickLabel`/`sound` 文件覆盖/`nativeNotice` 均按内置脚本语义构造，与 `spawnOnce`/试听一致；合法自定义脚本保持原契约。属性测试第 32 组覆盖。

## INV-08 ✅ `normalizeConfig` 的输出是「全部字段都有值」的合法域快照

- 默认值：`normalizeConfig({})` 与 `DEFAULTS` 键集一致（28 个顶层键），叶值与 `client.js` 的 `GROUP_DEFAULTS` 逐叶子相等（属性测试第 24 组：37 个静态对 + `typography` 8×3=24 + `visible` 7 = 68 对；另有 `type` 空分组占位与仅作机器本地的 `placementFile` 显式排除）。
- 越界拒绝域（属性测试第 25 组，44 例）：非法枚举/颜色/字号/字重/静音时段均抛 `TypeError`/`RangeError`；`alertOnToolError: "false"`、`clickToFocus: "true"` 等字符串布尔被拒。
- 数值区间：`staySeconds [1,600]`、`margin [0,400]`、`width [0,900]`（并 `Math.round`）、`mergeWindowMs [0,60000]`、`maxItems [1,20]`（`Math.round`）、`sound.rate [-10,10]`、`sound.volume [0,100]`、`sound.maxChars [10,200]`。

## INV-09 ✅ `liveConfig` 的只读视图契约（属性测试第 15、16 组）

- `liveConfig(raw)` 暴露 volatile ref 的实时值，但**不暴露** volatile ref 对象本身（`isVolatileRef` 不会在结果里出现）；
- 每次读取都会重新 `normalizeConfig`，对纯对象输入与直接 `normalizeConfig` 逐字段等价；
- 视图键集与 `DEFAULTS` 一致。

## INV-10 ✅ 其余已覆盖的纯函数不变量（属性测试第 1–32 组）

- **`helperSuppressFlags`**：默认 `[]`；`showWhenFocused:false` → 追加 `-SuppressWhenForeground`；`suppressWhenFullscreen:true` → 追加 `-SuppressWhenFullscreen`（默认 false，自 2.3.7 起）。
- **`footerOf`**：`clickThrough === true` 优先 → 「仅提示 · 点击穿透，点得到后面的窗口」；否则 `clickToFocus === false` → 「仅提示 · 点击不跳转，点一下收起」；否则 → 「点击卡片回到 DeepSeek Harness」。严格 `===` 判断，真值字符串按 false 处理。
- **`buildCardPayload`**：排序 `severity(b)-severity(a) || stamp(b)-stamp(a) || String(b.at).localeCompare(String(a.at))`；`limit = max(1, round(maxItems))`；`overflow = max(0, n-limit)`；`payload.count = Σ max(1, item.count)`；未知 `kind` 顶部回落 `completed`；`preview:true` 永不带 `nativeNotice`/`notification` 且 `clickLabel` 非空；真卡始终含 `notification`。
- **`AlertCenter.flush`**：投递数 = 合并窗口内去重后的键数；`runner.show` 抛异常不会冒泡；`push` 返回是否被接受（受 `enabled`/`kinds` 门控）。
- **`AlertCenter.schedule()`**：`setTimeout` 后 `this.timer.unref?.()`（`lib/index.js:1650`）——纯库测试没有其它活跃句柄时进程可能提前退出、定时器不触发；这是**宿主进程必须保持存活**的隐式前提（属性测试若用 `schedule()` 需自备 keep-alive，否则会假死）。对照：`lib/index.js:2391` 的另一处等待计时器注释明确写「不 unref」，两种做法不能混。
- **`createPlugin`**：需要 `ctx.on`/`ctx.get`（`approval`、`userQuestions`、`sessionTitle`）/`ctx.effect`/`logger`；审批 handler `return typeof next === "function" ? next() : undefined`；`needs_choice` 入队；子代理（`header.parentSession != null || Number(header.delegationDepth) > 0`）不提醒；`tool/result` 失败且 `quietToolErrors === true` 不提醒；`blocked` → failed「回合被策略拦截」；`max-tokens` → completed「输出被长度上限截断」；`aborted` 不提醒；`session/title` 缓存标题；`titleOf` 优先 `ctx.get("sessionTitle")?.get?.(session)?.title`，再 `session.header.title`，再 `String(id).slice(0,8)`；`projectOf` 取 `session.header.cwd` 最后一段。
- **`presetVoiceDir()`**：`LOCALAPPDATA` 为空字符串 → `""`；否则 `join(base, "dsh-nudge", "voices")`。
- **`PopupRunner.consume`**：缓冲超 65536 只保留尾部；`type:"notification"` 只记日志，`type:"error"` 走 `warnOnce`。
- **`PopupRunner.stayFor`**（`lib/index.js:1078-1083`）：`rows = payload.items?.length ?? 0`；`base = staySeconds + 2*max(0, rows-1)`；`needs_choice` → `Math.round(Math.max(30, base*3))`，其余 → `Math.round(base)`。
- **`speechTextOf`**：`detail` 与 `task` 相等的去重只在 `detail` 档；`count>1` 加前缀 `${count} 条提醒，`；空白最终规范化；为空回落 `label`。

---

## 对照表：哪些是「已证伪」、哪些是「仅边界」

| 编号 | 结论 | 属性测试（`scripts/property.mjs` 组号/名） |
| --- | --- | --- |
| INV-01 | ✅ 已修复：`visible` 重建为独立对象并校验布尔，修改返回值不再污染 `DEFAULTS` | 第 14 组（正常路径）+ 第 20 组（默认值不漂移）+ 第 25 组拒绝域 |
| INV-02 | ✅ 已修复：`consume` 行分隔支持 LF/CRLF/裸 CR（`/\r\n\|\n\|\r/u`），任意切分不丢状态 | 第 17 组（纯 LF 随机切分 200 例）+ 第 32 组（混合换行 200 例）+ 确定性 CRLF 跨 chunk 用例 |
| INV-03 | ✅ 已修复：`normalizeConfig` 重建并校验 `visible`（对象类型 + 七个键布尔），非法输入抛 `TypeError` | 第 14 组默认路径；第 25 组拒绝域（44 例） |
| INV-04 | ✅ 已修复：`inMuteRange` 忽略越界时刻条目，与 `normalizeConfig` 拒绝域一致 | 第 4 组合法范围 × 时刻公式；第 25 组越界拒绝；第 29 组越界/畸形不误静音（309 例） |
| INV-05 | ✅ 已修复：`speechTextOf` 截断不切孤立代理项、去掉尾随空白 | 第 3 组（300 例）：单行、非空、长度 ≤ maxChars；自测回归断言「播报截断…」 |
| INV-06 | ✅ 已修复：`liveConfig` 构造期非法不抛，回退默认快照；恢复合法立即生效，之后写坏沿用上一份 | 第 14/15 组（volatile 回退语义）+ 第 32 组（构造期非法 6 例） |
| INV-07 | ✅ 已修复：`buildCardPayload` 与运行期一致，越界 `popupScript` 按内置脚本语义构造卡片字段 | 第 30 组（越界样本 + 合法自定义保留原契约） |
| INV-08 | ✅ 输出是「全部字段都有值」的合法域快照 | 第 5 组（幂等、默认合法、越界/类型错必抛）+ 第 21 组（随机输入与 `DEFAULTS` 快照逐字段一致）+ 第 20 组（关键默认值不漂移）+ 第 24 组（client.js `GROUP_DEFAULTS` 逐叶子相等）。 |
| INV-09 | ✅ `liveConfig` 只读视图契约 | 第 16 组（等价 + 键集）+ 第 15 组（volatile 就地更新、非法回退、恢复生效、不污染默认、不暴露 volatile ref）。 |
| INV-10 | ✅ 其余纯函数不变量 | 第 1/2/3/8 组（语音/模板/阻塞语义）、第 10 组（补丁件）、第 11 组（`helperSuppressFlags`）、第 12 组（`footerOf`）、第 18 组（`AlertCenter.flush`）、第 19 组（`createPlugin` 事件接线）、第 20 组（`createPlugin` ask 包装/幂等）、第 22 组（排序/overflow/count）、第 27 组（`soundFor` 协议形状）、第 32 组（preview 与真卡隔离）；`stayFor`/`consume` 缓冲区/`speechTextOf` 去重与回落见第 17、10、1、26 组的断言（`stayFor` 由第 32 组真卡 `staySeconds` 字段间接断言，第 17 组断言 maxChars 截断与半行保留）。 |

**结论**：INV-01…INV-10 每一行都有对应的**可运行**属性组（全部 PASS）；INV-01 已修复并升级为完整断言；INV-02 的正常路径由随机属性锁定、仅畸形边界保留为说明——两者都不是产品代码的运行时断言（断言的是“正常输入下仍成立”的稳健性，而非要求缺陷必须复现）。

注：INV-01…INV-07 全部已修复并补充回归断言（属性测试 32 组）；INV-08…INV-10 为纯函数/契约覆盖。

## 其他健壮性加固（第 33 组）

`helperSuppressFlags(null/undefined/{})` 曾直接抛 `TypeError`（读 `config.showWhenFocused`）；现已改为按 `DEFAULTS` 语义处理（缺失配置不额外抑制），其余导出纯函数（`inMuteRange`/`footerOf`/`speechTextOf`/`isPopupScriptAllowed`/`liveConfig`）经探测对空输入均不抛异常。
