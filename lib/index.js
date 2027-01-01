/**
 * dsh-nudge — 会话状态提醒插件（Host 侧）。
 *
 * 会话里「任务完成 / 需要你选择 / 执行失败」时，在桌面右下角弹一张置顶、
 * 不抢焦点的小卡片，点一下回到 DeepSeek Harness。
 *
 * 事件来源（取证见 docs/api-notes.md）：
 *  - ctx.on('session/event')       turn/end（reason.kind: completed|blocked|max-tokens|error|aborted）
 *                                  session/title（会话标题）、tool/result（工具失败）
 *  - ctx.on('approval/request')    等待用户批准（waterfall，必须 return next() 放行）
 *  - ctx.get('userQuestions').ask  ask_user_question 挂起（包装原方法，原样转发）
 *
 * 只依赖 node: 内置模块，不硬性依赖任何 @deepseek-ai/* 包：
 * 既能被 DSH 以 ESM 源码装载，也能在纯 node 下被 scripts/selftest.mjs 驱动。
 * 唯一的例外是 `@deepseek-ai/schemastery`：设置界面只给「带 volatile 字段的
 * schemastery schema」生成表单，所以宿主里能 import 到它就用它生成 Config，
 * 纯 node 下 import 失败则退回手写的 StandardSchema（校验行为一样，只是设置里看不见）。
 *
 * @module dsh-nudge
 */

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** 插件名（cordis 实例标识）。 */
export const name = "nudge";

/**
 * 把一段错误压成一行：去掉换行、堆栈尾巴和多余空白，超长截断。
 * 卡片上只放得下一行重点，原始堆栈留在会话里查。
 * @param {unknown} value 原始文本
 * @param {number} [limit] 最多保留的字符数
 * @returns {string} 压缩后的一行
 */
/** 标题行的上限：260 宽（窗口最小宽度）下三行装得下 42 个字，再长就带省略号截断。 */
const TITLE_LIMIT = 42;

function clipTitle(value) {
	const text = condenseText(value, TITLE_LIMIT);
	return text;
}

function condenseText(value, limit = 140) {
	const text = String(value ?? "").replace(/\s+/gu, " ").trim();
	if (text === "") return "";
	// Cut a real stack frame ("at fn (file:12:3)"); prose containing " at " stays.
	const frame = text.search(/\s+at\s+(?:async\s+)?[^\s(]*\s*\(?[^)]*:\d+:\d+/u);
	const head = (frame > 0 ? text.slice(0, frame) : text).trim();
	if (head === "") return "";
	return head.length > limit ? `${head.slice(0, limit - 1)}…` : head;
}

/**
 * 工具失败的一句话明细。
 *
 * `tool/result` 只有 HarnessError 才会把 `error.info` 放进 `data.error`；
 * 普通 Error 的 message 只存在于工具结果消息正文里，因此正文优先，
 * 结构化错误只作兜底。正文通常带 "Error: " 前缀，展示时去掉。
 * @param {any} data `tool/result` 事件体
 * @returns {string} 可直接上卡的明细
 */
function toolFailureDetail(data) {
	const blocks = Array.isArray(data?.message?.content) ? data.message.content : [];
	const text = blocks
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join(" ")
		.replace(/^\s*error:\s*/iu, "")
		.trim();
	if (text !== "") return `工具调用失败：${text}`;
	const error = data?.error ?? {};
	const fallback = error.message ?? error.code ?? error.name ?? data?.name ?? "unknown";
	return `工具调用失败：${String(fallback)}`;
}

/**
 * 失败和待选择各给一层很淡的同色底，让"这条要处理"自己跳出来；完成不加。
 * @param {string} kind 类型
 * @returns {string} 颜色，空串表示不加底
 */
function tintOf(kind) {
	if (kind === "failed") return "#24E74C3C";
	if (kind === "needs_choice") return "#24F5A623";
	return "";
}

/**
 * 只剩一条提醒时，卡片只有一行主角：
 * 失败给错误摘要，待选择给要做的事，完成给任务名（有异常细节时优先给细节）。
 * @param {object} item 提醒条目
 * @returns {{headline: string, tint: string, context: string}} 主角行、底色、说明行
 */
const VERDICT_LABEL = { failed: "失败", needs_choice: "待你选择", completed: "完成" };

/** 这类明细没有信息量（成功本来就等于回合结束），别再占一行。 */
function isRedundantDetail(detail) {
	const text = String(detail ?? "").replace(/\s+/gu, " ").trim();
	return text === "" || text === "回合已完成" || text === "已完成" || text === "任务已完成" || text === "任务完成" || text === "执行完成" || text === "完成";
}

/**
 * 卡片最下面那行小字：说的是「点一下会发生什么」，所以必须跟着开关走。
 * 文案放在这里而不是 popup.ps1 里，是因为脚本要保持纯 ASCII。
 * @param {{clickToFocus?: boolean, clickThrough?: boolean}} config 插件配置
 * @returns {string} 底部提示
 */
/**
 * 这张卡该念什么。语音开关关着就返回空串（helper 见到空串什么都不做）。
 *
 * 文案在宿主拼好再下发，理由和卡片上的中文一样：`popup.ps1` 必须保持纯 ASCII，
 * 中文只能走 payload。三种档位：`auto` 只报类别、`detail` 连任务名一起、
 * `custom` 用用户的模板（支持 `{kind} {project} {task} {count}`）。
 * @param {object} config 插件配置
 * @param {object} payload 卡片数据
 * @returns {string} 要念的文字，空串表示不念
 */
export function speechTextOf(config, payload) {
	const sound = config?.sound ?? {};
	if (sound.enabled !== true) return "";
	const limit = Math.round(Number(sound.maxChars) || 60);
	const kind = payload?.kind ?? "completed";
	const label = typeof payload?.label === "string" && payload.label !== "" ? payload.label : KIND_META[kind]?.label ?? "提醒";
	const count = Number(payload?.count) || 1;
	const project = typeof payload?.context === "string" ? payload.context : "";
	const task = typeof payload?.headline === "string" ? payload.headline : "";
	// 卡片上那行「状态 / 原因 / 进度」也交给语音：这是使用者最想听到的「具体哪里」。
	const detail = typeof payload?.detail === "string" ? payload.detail.replace(/\s+/gu, " ").trim() : "";
	let text = "";
	if (sound.phrase === "detail") {
		// 完整档：类别 + 任务名 + 状态原因。原因放最后，长了一样能听清是哪类、哪个任务。
		const parts = [label];
		if (task !== "" && task !== label) parts.push(task);
		if (detail !== "" && detail !== task) parts.push(detail);
		text = parts.join("：");
	} else if (sound.phrase === "custom") {
		text = String(sound.template ?? "")
			.split("{kind}").join(label)
			.split("{project}").join(project)
			.split("{task}").join(task)
			.split("{detail}").join(detail)
			.split("{count}").join(String(count));
	} else {
		text = label;
	}
	if (count > 1) text = `${count} 条提醒，${text}`;
	// 空白压成一个空格：念出来和看起来都干净，也避免 SAPI 在换行处停顿半秒。
	text = text.replace(/\s+/gu, " ").trim();
	if (text === "") text = label;
	if (text.length <= limit) return text;
	let cut = text.slice(0, limit);
	// 不把 emoji 等代理对从中间截开：切点前若是高位代理项就退一格。
	if (/[\uD800-\uDBFF]$/u.test(cut)) cut = cut.slice(0, -1);
	// 截断点正好落在空格上时，尾部空格念出来没意义，顺手去掉（不影响长度上限）。
	cut = cut.replace(/\s+$/u, "");
	return cut;
}

/**
	 * 给 helper 传的抑制开关。抽成纯函数：既能让 spawnOnce 少写一行分支，
	 * 也能直接在自检里断言「默认配置不传全屏抑制、打开才传」。
	 * @param {object} config 插件配置
	 * @returns {string[]} 需要追加到 helper 命令行的开关
	 */
export function helperSuppressFlags(config) {
	const flags = [];
	// 缺失配置按 DEFAULTS 语义处理：不额外抑制（showWhenFocused 默认 true、suppressWhenFullscreen 默认 false）。
	const showWhenFocused = config?.showWhenFocused ?? true;
	const suppressWhenFullscreen = config?.suppressWhenFullscreen ?? false;
	if (!showWhenFocused) flags.push("-SuppressWhenForeground");
	if (suppressWhenFullscreen) flags.push("-SuppressWhenFullscreen");
	return flags;
}

export function footerOf(config) {
	if (config?.clickThrough === true) return "仅提示 · 点击穿透，点得到后面的窗口";
	if (config?.clickToFocus === false) return "仅提示 · 点击不跳转，点一下收起";
	return "点击卡片回到 DeepSeek Harness";
}

/**
 * 一屏之内先回答"哪个项目"，再回答"哪个任务"，最后才是"成没成、为什么"。
 * 所以 headline 永远是任务名（缺失才退到错误摘要），项目走最上面一行，
 * 成败与原因走最后一行。
 */
function focusOf(item) {
	const kind = item.kind;
	const detail = condenseText(item.detail);
	const title = clipTitle(item.title);
	const project = condenseText(item.project);
	let headline = title;
	if (headline === "") headline = detail === "" ? (project === "" ? "未命名会话" : project) : detail;
	const redundant = isRedundantDetail(detail) || (detail !== "" && detail === title);
	const verdictText = redundant ? "" : detail;
	return {
		headline,
		tint: tintOf(kind),
		verdictKind: VERDICT_LABEL[kind] ?? "",
		verdictText,
		context: project
	};
}

/** 默认配置；实际配置来自 cordis.patch.yml，缺失字段落回这里。 */
export const DEFAULTS = {
	/** 总开关 */
	enabled: true,
	/** 卡片停留秒数（到点自动消失） */
	staySeconds: 15,
	/** DSH 在前台时是否也弹 */
	showWhenFocused: true,
	/**
	 * 点击卡片是否回到 DSH（并把这批提醒复制到剪贴板）。
	 * 关掉之后卡片只是一条提示：点一下就把卡片收起来，不跳转、也不动剪贴板。
	 */
	clickToFocus: true,
	/**
	 * 鼠标穿透：整张卡不接收任何鼠标事件，点击直接落到卡片后面的窗口上。
	 * 开着时卡片是纯提示——不能点、不能拖、不能右键关掉，只等停留时间到点自己消失。
	 * 预览卡（`debugPreview`）例外：它存在的意义就是被拖动摆位，所以照旧接收鼠标。
	 */
	clickThrough: false,
	/** 前台是全屏应用（游戏 / 放映 / 演示）时不弹：遮罩会打断独占全屏，还会挡住画面 */
	suppressWhenFullscreen: false,
	/** 其他应用在前台时用 Windows 原生通知和独立后台播报；默认只走普通卡片 */
	nativeNoticeWhenBackground: false,
	/** 卡片与屏幕工作区右下角的边距（设备无关单位） */
	margin: 16,
	/** 事件合并窗口（毫秒）：窗口内的多条事件合并成一张卡片并累计计数 */
	mergeWindowMs: 150,
	/** 一张卡片最多列出的条目数，超出显示 "+N more" */
	maxItems: 8,
	/** 关键工具调用失败是否也算「失败」提醒 */
	alertOnToolError: true,
	/** 回合还没跑完时，工具报错先攒着，等这一回合真的出错结束再提醒 */
	quietToolErrors: true,
	/** 静音时间段，`HH:MM-HH:MM`，支持跨零点 */
	muteRanges: [],
	/** 三类提醒各自开关 */
	kinds: { completed: true, needs_choice: true, failed: true },
	/** 卡片配色：`auto` 跟随 Windows 的应用深浅色，也可以固定 `dark` / `light` */
	theme: "auto",
	/** 调试开关：把每次弹出的 payload 追加落盘，便于回放「刚才弹的到底是什么」 */
	debugPayload: false,
	/** 调试落盘文件；留空用 %TEMP% 下的 dsh-nudge-payloads.jsonl */
	debugFile: "",
	/** 预览：卡片常驻不消失，可以拖动、缩放，关掉时把位置和大小记下来 */
	debugPreview: false,
	/** 记住用户拖过/缩过的位置：下次卡片回到那个位置，而不是回右下角 */
	rememberPosition: true,
	/** 位置记忆文件；留空用 %LOCALAPPDATA%\dsh-nudge\placement.json */
	placementFile: "",
	/** 卡片锚点：九宫格里挑一个（上下中 × 左中右），没记住位置时落在这里 */
	anchor: "bottom-right",
	/** 卡片宽度（设备无关单位）；0 表示用脚本里的默认 384 */
	width: 384,
	/** 卡片底色；留空跟随主题 */
	cardColor: "",
	/** 强调色（原因细竖线/状态点/进度条）的颜色；留空跟随提醒类别 */
	accentColor: "",
	/**
	 * 每一项的字号、颜色与字重。空串 / 0 表示用默认。
	 * `weight` 是三态："" 跟随版式（项目名这类本来就是半粗）、"normal" 常规、"bold" 加粗。
	 */
	typography: {
		title: { color: "", size: 0, weight: "" },
		project: { color: "", size: 0, weight: "" },
		task: { color: "", size: 0, weight: "" },
		reason: { color: "", size: 0, weight: "" },
		status: { color: "", size: 0, weight: "" },
		time: { color: "", size: 0, weight: "" },
		more: { color: "", size: 0, weight: "" },
		footer: { color: "", size: 0, weight: "" }
	},
	/**
	 * 卡片上哪几块要显示。默认全开，关掉哪块下次弹卡就不画那一块。
	 * 每块的位置和宽度不开放调整：卡片只有一种排布（自上而下），内容按卡片宽度
	 * 自己折行、自己缩放，用户能动的只有整张卡的尺寸和落点。
	 */
	visible: {
		title: true,
		project: true,
		task: true,
		status: true,
		items: true,
		more: true,
		footer: true
	},
	/**
	 * 语音提示。默认关着：装个插件就出声是打扰，得自己去设置里打开。
	 *
	 * 两条路：`tts` 用 Windows 自带的 SAPI 朗读（不打包任何音频，中文要系统里装了中文语音），
	 * `file` 播用户自己指定的本地音频（wav / mp3 / m4a，走 WPF 的 MediaPlayer）。
	 * 播什么由 `phrase` 决定：`auto` 只报类别、`detail` 连任务名一起、`custom` 用 `template`。
	 */
	sound: {
		enabled: false,
		/**
		 * tts = 系统朗读（默认，能念出**具体任务名**）；preset = 预制短句（声音自然但只能念固定文案）；
		 * file = 用户自己的音频文件。
		 */
		source: "tts",
		/**
		 * preset 模式下用哪一套预制语音：xiaoxiao / yunxi / xiaoyi。
		 * 素材在包内 lib/voices/，用户目录 %LOCALAPPDATA%\dsh-nudge\voices 优先。
		 */
		presetVoice: "xiaoxiao",
		/** detail = 连任务名一起念（默认，提醒才有用）；auto = 只报类别；custom = 用模板 */
		phrase: "detail",
		/** custom 模式的模板，支持 {kind} {project} {task} {count} 占位符 */
		template: "",
		/** source=file 时的音频路径 */
		file: "",
		/** 朗读用的语音名（子串匹配，留空用系统默认） */
		voice: "",
		/** 语速 -10..10，0 是正常 */
		rate: 0,
		/** 音量 0..100 */
		volume: 80,
		/** 一次最多念几个字，太长的报错不该念半分钟 */
		maxChars: 60,
		/**
		 * 试听请求：设置页每次点「试听」写一个新时间戳，宿主看到它变了就播一次。
		 * 它不是一个「设置」，只是借配置通道给宿主发个信号，所以不导出、不显示。
		 */
		previewNonce: ""
	},
	/** 自定义弹窗脚本路径；留空表示用包内 lib/popup.ps1 */
	popupScript: ""
};

/** 三类事件的外观与文案。 */
const KIND_META = {
	completed: { label: "任务完成", accent: "#2ECC71", glyph: "\u2714" },
	needs_choice: { label: "需要你选择", accent: "#F5A623", glyph: "?" },
	failed: { label: "执行失败", accent: "#E74C3C", glyph: "\u2716" }
};

/** 严重度：一张卡片里冲突时，标题取最高的一个。 */
const SEVERITY = { completed: 0, needs_choice: 1, failed: 2 };

/** 允许的配色取值：auto 跟随系统，dark / light 固定。 */
const THEMES = ["auto", "dark", "light"];

/** 卡片可以落在九宫格的哪一格。 */
const ANCHORS = [
	"top-left",
	"top-center",
	"top-right",
	"middle-left",
	"center",
	"middle-right",
	"bottom-left",
	"bottom-center",
	"bottom-right"
];
/** 卡片上每一类文字的标识：设置页按这个顺序排控件，popup.ps1 也按这个名字取覆盖值。 */
const FONT_ROLES = ["title", "project", "task", "reason", "status", "time", "more", "footer"];

/**
 * 卡片上有哪几块内容可以单独关掉。跟 FONT_ROLES 不是一回事：时间跟标题挤在同一行、
 * 原因跟状态挤在同一块，所以一块可能盖住好几个文字角色。
 * 这里只决定「画不画」，不决定「画在哪」——位置永远是自上而下的自动排布。
 * 导出只是给自测比对：设置页 `client.js` 的 CARD_PARTS 必须和它一致。
 */
export const CARD_PARTS = ["title", "project", "task", "status", "items", "more", "footer"];
/** 颜色只接受 #RRGGBB / #AARRGGBB；空串表示「跟随主题」。 */
const FONT_COLOR = /^#(?:[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/u;
const ROW_KIND_LABEL = { completed: "完成", needs_choice: "待你选择", failed: "失败" };

/**
 * cosmokit 的 volatile 引用把自己挂在全局 symbol 上，靠它识别「引用」而不是普通对象。
 * 用 `Symbol.for` 取同一个 key，就不用为了一个判断去依赖 cosmokit。
 */
const VOLATILE_WRITE = Symbol.for("cosmokit.volatile.write");

/**
 * 一个配置值是不是 cordis 的 volatile 引用。
 * @param {unknown} value 配置值
 * @returns {boolean} 是否引用
 */
export function isVolatileRef(value) {
	return typeof value === "object" && value !== null && VOLATILE_WRITE in value;
}

/**
 * 把可能带 volatile 引用的配置展开成普通数据。
 *
 * cordis 把标了 `.volatile()` 的字段解析成引用（`{ get() }`，见 cosmokit），
 * 插件拿到的配置里这些字段就不是值而是引用；不展开的话 `Number(ref)` 全是 NaN。
 * @param {unknown} value 配置值
 * @returns {unknown} 展开后的普通数据
 */
function plainValue(value) {
	let current = value;
	// 引用里套引用理论上不存在，加个上限只是不想在异常输入上转圈。
	let guard = 0;
	while (isVolatileRef(current) && guard < 8) {
		current = current.get();
		guard += 1;
	}
	if (Array.isArray(current)) return current.map((item) => plainValue(item));
	if (current !== null && typeof current === "object") {
		return Object.fromEntries(Object.entries(current).map(([key, child]) => [key, plainValue(child)]));
	}
	return current;
}

/**
 * 实时配置视图。
 *
 * cordis 对 `.volatile()` 字段是**就地更新引用**：设置界面存一次，loader 只把值写进
 * 引用里，插件不会被重新 apply。所以不能在 apply 时拍一张快照（以前那样），
 * 否则设置改了要到下次重启才生效。这里返回一个只在读属性时才取值的视图：
 * 每次读都从原始配置（可能已变）重新展开 + 校验，值没变就复用上一次结果。
 *
 * 「值没变」只能靠内容指纹比：`plainValue()` 每次都会新建一个普通对象（哪怕内容一样），
 * 所以引用身份判断不出「没变」。代价是每次读属性都要 `JSON.stringify` 一遍配置——
 * 实测一份 ~1.5KB 的配置约 20µs，一张卡读 20 来个字段也就 0.4ms，预览轮询每秒十来次，
 * 不值得为此加一层「按 tick 缓存」的复杂度（那种缓存一旦漏了失效，就是设置改了不生效）。
 * @param {unknown} raw cordis 传进来的（可能已解析成引用的）配置
 * @returns {typeof DEFAULTS} 可当普通配置用的视图
 */
export function liveConfig(raw) {
	// 构造期也要容错：配置被手改成非法值时回退到默认配置，而不是让插件在加载阶段直接抛死。
	// 之后 raw 被改回合法（或就地改成新合法值）时，current() 的缓存键变化会重新 normalize 并生效。
	let cacheKey = "";
	let snapshot;
	try {
		cacheKey = JSON.stringify(plainValue(raw));
		snapshot = normalizeConfig(plainValue(raw));
	} catch {
		snapshot = normalizeConfig({});
		cacheKey = "";
	}
	/**
	 * 当前这一拍该用哪份配置。
	 * @returns {typeof DEFAULTS} 配置
	 */
	const current = () => {
		let next;
		try {
			next = plainValue(raw);
		} catch {
			return snapshot;
		}
		const nextKey = JSON.stringify(next);
		if (nextKey === cacheKey) return snapshot;
		cacheKey = nextKey;
		try {
			snapshot = normalizeConfig(next);
		} catch {
			// 设置界面写进一个还没通过校验的值（比如手改文件）：继续用上一次能用的配置，
			// 下次读取再试。一次坏输入不该让整个插件在下次弹卡时抛异常。
		}
		return snapshot;
	};
	const view = {};
	for (const field of Object.keys(DEFAULTS)) {
		Object.defineProperty(view, field, {
			enumerable: true,
			get: () => current()[field]
		});
	}
	// 非枚举快照入口：批量读字段（buildCardPayload / styleKeyOf / previewWatch）时一次取快照，
	// 避免每个属性 getter 都做一次全量 plainValue + JSON.stringify。
	Object.defineProperty(view, "current", { value: current, enumerable: false });
	return view;
}

/** 取配置普通对象快照；对非 liveConfig 的普通对象原样返回。 */
function configSnapshot(config) {
	return (config !== null && typeof config === "object" && typeof config.current === "function") ? config.current() : config;
}

/**
 * 用 schemastery 生成 `Config`。
 *
 * dsh-settings 的 `describe()` 只收「`Config` 是 schemastery schema、且至少一个字段带
 * `.volatile()`」的插件条目（命名空间就是 entry 的 id，也就是 `nudge`），表单会出现在
 * 「设置 → 插件」。字段默认值一律取自 `DEFAULTS`，避免两处数字各写一份。
 * `popupScript` 故意不标 volatile：它决定跑哪个脚本，属于要重启才敢换的项。
 * @param {any} z schemastery 入口
 * @returns {any} Config schema
 */
export function buildConfigSchema(z) {
	/**
	 * @param {boolean} fallback 默认值
	 * @returns {any} 布尔 schema
	 */
	const bool = (fallback) => z.boolean().default(fallback);
	/**
	 * @param {number} fallback 默认值
	 * @param {number} min 下限
	 * @param {number} max 上限
	 * @returns {any} 数字 schema
	 */
	const num = (fallback, min, max) => z.number().default(fallback).min(min).max(max);
	/**
	 * 一类文字的字号 + 颜色。两个字段都标 volatile：设置页里改一格就得立刻生效。
	 * @param {string} label 给设置界面看的名字
	 * @returns {any} 对象 schema
	 */
	const fontRole = (label) =>
		z
			.object({
				color: z
					.string()
					.default("")
					.pattern(/^$|^#(?:[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/u)
					.volatile()
					.description(`${label}的颜色，写 #RRGGBB 或 #AARRGGBB；留空跟随主题`),
				size: z
					.number()
					.default(0)
					.min(0)
					.max(48)
					.volatile()
					.description(`${label}的字号；0 表示用默认`),
				weight: z
					.string()
					.default("")
					.pattern(/^$|^normal$|^bold$/u)
					.volatile()
					.description(`${label}的字重：留空跟随版式，normal 常规，bold 加粗`),
			})
			.description(label);

	return z.object({
		enabled: bool(DEFAULTS.enabled).volatile().description("总开关：关掉后一张卡片都不弹"),
		staySeconds: num(DEFAULTS.staySeconds, 1, 600).volatile().description("卡片停留秒数，到点自动消失"),
		showWhenFocused: bool(DEFAULTS.showWhenFocused).volatile().description("DSH 在前台时也弹"),
		clickToFocus: bool(DEFAULTS.clickToFocus).volatile().description("点击卡片回到 DSH：关掉后点一下只收起卡片，不跳转也不复制"),
		clickThrough: bool(DEFAULTS.clickThrough).volatile().description("鼠标穿透：卡片不接收点击，点下去落到后面的窗口（纯提示）"),
		suppressWhenFullscreen: bool(DEFAULTS.suppressWhenFullscreen).volatile().description("前台是全屏应用（游戏 / 放映）时不弹；默认关，全屏时也提醒，想避免打断游戏再开"),
		nativeNoticeWhenBackground: bool(DEFAULTS.nativeNoticeWhenBackground).volatile().description("其他应用在前台时改用 Windows 原生通知并后台播报；默认关。关闭 Windows 通知时不会显示自定义卡片"),
		margin: num(DEFAULTS.margin, 0, 400).volatile().description("卡片与工作区右下角的边距"),
		anchor: z.string().default(DEFAULTS.anchor).pattern(/^(center|(top|middle|bottom)-(left|center|right))$/u).volatile().description("卡片落在屏幕的哪个角或哪条边"),
		width: num(DEFAULTS.width, 0, 900).volatile().description("卡片宽度（设备无关单位），0 用默认 384"),
		cardColor: z.string().default(DEFAULTS.cardColor).volatile().description("卡片底色 #RRGGBB，留空跟随主题"),
		accentColor: z.string().default(DEFAULTS.accentColor).volatile().description("左侧竖条颜色 #RRGGBB，留空跟随提醒类别"),
		mergeWindowMs: num(DEFAULTS.mergeWindowMs, 0, 60000).volatile().description("事件合并窗口（毫秒）：窗口内的多条合并成一张卡"),
		maxItems: num(DEFAULTS.maxItems, 1, 20).volatile().description("一张卡片最多列几条，超出显示 +N more"),
		alertOnToolError: bool(DEFAULTS.alertOnToolError).volatile().description("工具调用失败也算「执行失败」提醒"),
		quietToolErrors: bool(DEFAULTS.quietToolErrors).volatile().description("回合还没跑完时，工具报错先不弹；等这一回合真的出错结束再提醒"),
		muteRanges: z.array(z.string()).default([]).volatile().description("静音时间段，写 HH:MM-HH:MM，可多条，支持跨零点"),
		kinds: z.object({
			completed: bool(DEFAULTS.kinds.completed).volatile().description("任务完成"),
			needs_choice: bool(DEFAULTS.kinds.needs_choice).volatile().description("需要你选择"),
			failed: bool(DEFAULTS.kinds.failed).volatile().description("执行失败")
		}).description("三类提醒各自的开关"),
		typography: z
			.object({
				title: fontRole("标题"),
				project: fontRole("项目名"),
				task: fontRole("任务名"),
				reason: fontRole("原因"),
				status: fontRole("状态词"),
				time: fontRole("时间"),
				more: fontRole("展开提示"),
				footer: fontRole("底部提示")
			})
			.description("每一项的字号与颜色：留空 / 0 用默认，开着预览弹窗时改最直观"),
		visible: z
			.object({
				title: bool(DEFAULTS.visible.title).volatile().description("标题行"),
				project: bool(DEFAULTS.visible.project).volatile().description("项目名"),
				task: bool(DEFAULTS.visible.task).volatile().description("任务名"),
				status: bool(DEFAULTS.visible.status).volatile().description("状态与原因"),
				items: bool(DEFAULTS.visible.items).volatile().description("提醒列表"),
				more: bool(DEFAULTS.visible.more).volatile().description("展开提示"),
				footer: bool(DEFAULTS.visible.footer).volatile().description("底部提示")
			})
			.description("卡片上要显示哪几块：关掉的就不画，卡片会相应变矮"),
		theme: z.string().default(DEFAULTS.theme).pattern(/^(auto|dark|light)$/u).volatile().description("auto 跟随系统深浅色，也可以固定 dark / light"),
		debugPayload: bool(DEFAULTS.debugPayload).volatile().description("调试：把每次弹出的 payload 追加落盘"),
		debugFile: z.string().default(DEFAULTS.debugFile).volatile().description("调试落盘路径，留空用 %TEMP%\\dsh-nudge-payloads.jsonl"),
		debugPreview: bool(DEFAULTS.debugPreview).volatile().description("调试：打开后卡片常驻，可以拖动缩放，关掉时记住位置与大小"),
		rememberPosition: bool(DEFAULTS.rememberPosition).volatile().description("记住你拖过或缩过的位置，下次卡片回到那里"),
	placementFile: z.string().default(DEFAULTS.placementFile).volatile().description("位置记忆文件，留空用 %LOCALAPPDATA%\\dsh-nudge\\placement.json"),
	sound: z
		.object({
			enabled: bool(DEFAULTS.sound.enabled).volatile().description("语音提示：卡片弹出时念一句或播一段音频"),
			source: z.string().default(DEFAULTS.sound.source).pattern(/^(tts|preset|file)$/u).volatile().description("tts 系统朗读 / preset 预制语音 / file 本地音频"),
			presetVoice: z.string().default(DEFAULTS.sound.presetVoice).volatile().description("预制语音用哪一套：xiaoxiao / yunxi / xiaoyi"),
			phrase: z.string().default(DEFAULTS.sound.phrase).pattern(/^(auto|detail|custom)$/u).volatile().description("播什么：auto 只报类别，detail 连任务名，custom 用模板"),
			template: z.string().default(DEFAULTS.sound.template).volatile().description("自定义模板，支持 {kind} {project} {task} {count}"),
			file: z.string().default(DEFAULTS.sound.file).volatile().description("本地音频路径（wav / mp3 / m4a），source=file 时用"),
			voice: z.string().default(DEFAULTS.sound.voice).volatile().description("朗读语音名（子串匹配），留空用系统默认"),
			rate: num(DEFAULTS.sound.rate, -10, 10).volatile().description("语速 -10..10，0 是正常"),
			volume: num(DEFAULTS.sound.volume, 0, 100).volatile().description("音量 0..100"),
			maxChars: num(DEFAULTS.sound.maxChars, 10, 200).volatile().description("一次最多念几个字"),
			previewNonce: z.string().default(DEFAULTS.sound.previewNonce).volatile().description("试听请求：写一个新值就让宿主播一次")
		})
		.description("语音提示：TTS 朗读或播放本地音频"),	popupScript: z.string().default(DEFAULTS.popupScript).description("自定义弹窗脚本路径，留空用包内 lib/popup.ps1")
	});
}

/**
 * 几个可能装得到 schemastery 的目录：宿主 cwd、命令行里出现的目录（宿主会把 profile 目录
 * 当参数传进来）、node 自己所在的目录、~/.dsh/profiles 下每个 profile。
 * @returns {string[]} 存在的目录
 */
function schemasteryBases() {
	const bases = [];
	for (const dir of [process.cwd(), ...process.argv.slice(1), dirname(process.execPath)]) {
		if (typeof dir !== "string" || dir === "") continue;
		try {
			if (!statSync(dir).isDirectory()) continue;
		} catch {
			continue;
		}
		if (!bases.includes(dir)) bases.push(dir);
	}
	try {
		const root = join(homedir(), ".dsh", "profiles");
		for (const name of readdirSync(root)) {
			const dir = join(root, name);
			if (!bases.includes(dir)) bases.push(dir);
		}
	} catch {
		// 没有 profiles 目录就算了，下面还有别的候选
	}
	return bases;
}

/**
 * 试着 import 宿主的 schemastery；纯 node 下没有这个包，返回 null 走手写 Config。
 *
 * 不能只写一行 \`import("@deepseek-ai/schemastery")\`：插件是从 profile 的
 * \`node_modules/dsh-nudge\` 装进来的，那里可能是 junction / 符号链接，ESM 会先把它解析成
 * 真实路径（比如 \`E:\\Project\\dsh-nudge\`），再顺着真实路径往上找 node_modules。真实路径旁边
 * 没有这个包，于是永远走手写 Config —— 而 dsh-settings 只给「有 toJSON 的 schemastery
 * schema 且带 volatile 字段」的插件出表单，手写 Config 会被直接跳过，设置页整页点不动。
 * 所以 import 失败时再按 CJS 规则从候选目录解析一遍：CJS 不做这层真实路径解析，能穿过链接。
 * @returns {Promise<any>} schemastery 入口或 null
 */
async function loadSchemastery() {
	const pick = (mod) => {
		const api = mod?.default ?? mod;
		return typeof api?.object === "function" ? api : null;
	};
	try {
		const direct = pick(await import("@deepseek-ai/schemastery"));
		if (direct !== null) return direct;
	} catch {
		// 落到下面按目录找
	}
	for (const base of schemasteryBases()) {
		try {
			const resolved = createRequire(join(base, "noop.js")).resolve("@deepseek-ai/schemastery");
			const found = pick(await import(pathToFileURL(resolved).href));
			if (found !== null) return found;
		} catch {
			// 这个目录没有就换下一个
		}
	}
	return null;
}

/**
 * 合并并校验配置；非法值抛错（cordis 会把它变成启动期 ValidationError）。
 * @param {unknown} raw 部署配置
 * @returns {typeof DEFAULTS} 完整配置
 */
export function normalizeConfig(raw) {
	if (raw !== undefined && raw !== null && typeof raw !== "object") {
		throw new TypeError("nudge: config must be an object");
	}
	const input = raw ?? {};
	if (input.kinds !== undefined && (input.kinds === null || typeof input.kinds !== "object" || Array.isArray(input.kinds))) {
		throw new TypeError("nudge: kinds must be an object");
	}
	const merged = { ...DEFAULTS, ...input };
	merged.kinds = { ...DEFAULTS.kinds, ...(input.kinds ?? {}) };
	// visible 也必须重建：否则 normalizeConfig({}) 直接共享 DEFAULTS.visible，调用方改一个字段就会永久污染默认值。
	if (input.visible !== undefined && (input.visible === null || typeof input.visible !== "object" || Array.isArray(input.visible))) {
		throw new TypeError("nudge: visible must be an object");
	}
	merged.visible = { ...DEFAULTS.visible, ...(input.visible ?? {}) };
	for (const key of Object.keys(DEFAULTS.visible)) {
		if (typeof merged.visible[key] !== "boolean") throw new TypeError(`nudge: visible.${key} must be a boolean`);
	}
	if (input.typography !== undefined && (input.typography === null || typeof input.typography !== "object" || Array.isArray(input.typography))) {
		throw new TypeError("nudge: typography must be an object");
	}
	/** 每一项的字号与颜色都单独校验：一个字段写错不该让整张卡变样，直接报错更清楚。 */
	const typography = {};
	for (const role of FONT_ROLES) {
		const given = input.typography?.[role] ?? {};
		if (given === null || typeof given !== "object" || Array.isArray(given)) {
			throw new TypeError(`nudge: typography.${role} must be an object`);
		}
		const size = Number(given.size ?? 0);
		if (!Number.isFinite(size) || size < 0 || size > 48) {
			throw new RangeError(`nudge: typography.${role}.size must be a number in [0, 48], got ${String(given.size)}`);
		}
		const color = String(given.color ?? "");
		if (color !== "" && !FONT_COLOR.test(color)) {
			throw new TypeError(`nudge: typography.${role}.color must be "" or #RRGGBB / #AARRGGBB, got ${JSON.stringify(color)}`);
		}
		const weight = String(given.weight ?? "");
		if (weight !== "" && weight !== "normal" && weight !== "bold") {
			throw new TypeError(`nudge: typography.${role}.weight must be "" / "normal" / "bold", got ${JSON.stringify(weight)}`);
		}
		typography[role] = { color, size, weight };
	}
	merged.typography = typography;

	/**
	 * 取一个数字字段并校验区间。
	 * @param {string} key 字段名
	 * @param {number} min 下限
	 * @param {number} max 上限
	 * @returns {number} 合法值
	 */
	const number = (key, min, max) => {
		const value = Number(merged[key]);
		if (!Number.isFinite(value) || value < min || value > max) {
			throw new RangeError(`nudge: ${key} must be a number in [${min}, ${max}], got ${String(merged[key])}`);
		}
		return value;
	};
	merged.staySeconds = number("staySeconds", 1, 600);
	merged.margin = number("margin", 0, 400);
	merged.width = Math.round(number("width", 0, 900));
	merged.mergeWindowMs = number("mergeWindowMs", 0, 60000);
	merged.maxItems = Math.round(number("maxItems", 1, 20));

	for (const key of ["enabled", "showWhenFocused", "suppressWhenFullscreen", "nativeNoticeWhenBackground", "alertOnToolError", "quietToolErrors", "clickToFocus", "clickThrough"]) {
		if (typeof merged[key] !== "boolean") throw new TypeError(`nudge: ${key} must be a boolean`);
	}
	for (const key of Object.keys(DEFAULTS.kinds)) {
		if (typeof merged.kinds[key] !== "boolean") throw new TypeError(`nudge: kinds.${key} must be a boolean`);
	}
	if (!Array.isArray(merged.muteRanges)) {
		throw new TypeError('nudge: muteRanges must be an array of "HH:MM-HH:MM" strings');
	}
	for (const range of merged.muteRanges) {
		const match = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/u.exec(String(range).trim());
		if (match === null) {
			throw new TypeError(`nudge: muteRanges entry ${JSON.stringify(range)} is not "HH:MM-HH:MM"`);
		}
		const [fromHour, fromMinute, toHour, toMinute] = match.slice(1).map(Number);
		if (fromHour > 23 || fromMinute > 59 || toHour > 23 || toMinute > 59) {
			throw new TypeError(`nudge: muteRanges entry ${JSON.stringify(range)} has an out-of-range hour/minute`);
		}
	}
	if (!ANCHORS.includes(merged.anchor)) {
		throw new TypeError(`nudge: anchor must be one of ${ANCHORS.join(", ")}, got ${JSON.stringify(merged.anchor)}`);
	}
	for (const key of ["cardColor", "accentColor"]) {
		if (typeof merged[key] !== "string") throw new TypeError(`nudge: ${key} must be a string`);
		if (merged[key] !== "" && !/^#[0-9a-fA-F]{6}$/u.test(merged[key])) {
			throw new TypeError(`nudge: ${key} must be "" or #RRGGBB, got ${JSON.stringify(merged[key])}`);
		}
	}
	if (typeof merged.rememberPosition !== "boolean") throw new TypeError("nudge: rememberPosition must be a boolean");
	if (typeof merged.placementFile !== "string") throw new TypeError("nudge: placementFile must be a string");
	if (typeof merged.popupScript !== "string") throw new TypeError("nudge: popupScript must be a string");
	if (!THEMES.includes(merged.theme)) {
		throw new TypeError(`nudge: theme must be one of ${THEMES.join(", ")}, got ${JSON.stringify(merged.theme)}`);
	}
	if (typeof merged.debugPayload !== "boolean") throw new TypeError("nudge: debugPayload must be a boolean");
	if (typeof merged.debugFile !== "string") throw new TypeError("nudge: debugFile must be a string");
	if (typeof merged.debugPreview !== "boolean") throw new TypeError("nudge: debugPreview must be a boolean");
	// 语音：开关与取值都校验，写坏了宁可报错，也别在半夜突然开始朗读。
	if (input.sound !== undefined && (input.sound === null || typeof input.sound !== "object" || Array.isArray(input.sound))) {
		throw new TypeError("nudge: sound must be an object");
	}
	merged.sound = { ...DEFAULTS.sound, ...(input.sound ?? {}) };
	for (const key of ["enabled"]) {
		if (typeof merged.sound[key] !== "boolean") throw new TypeError(`nudge: sound.${key} must be a boolean`);
	}
	if (!["tts", "preset", "file"].includes(merged.sound.source)) {
		throw new TypeError(`nudge: sound.source must be "tts" / "preset" / "file", got ${JSON.stringify(merged.sound.source)}`);
	}
	if (!["auto", "detail", "custom"].includes(merged.sound.phrase)) {
		throw new TypeError(`nudge: sound.phrase must be auto / detail / custom, got ${JSON.stringify(merged.sound.phrase)}`);
	}
	for (const key of ["template", "file", "voice", "previewNonce", "presetVoice"]) {
		if (typeof merged.sound[key] !== "string") throw new TypeError(`nudge: sound.${key} must be a string`);
	}
	/** sound 里那几个数字自己校验：number() 读的是顶层字段。 */
	const soundNumber = (key, min, max) => {
		const value = Number(merged.sound[key]);
		if (!Number.isFinite(value) || value < min || value > max) {
			throw new RangeError(`nudge: sound.${key} must be a number in [${min}, ${max}], got ${String(merged.sound[key])}`);
		}
		return Math.round(value);
	};
	merged.sound.rate = soundNumber("rate", -10, 10);
	merged.sound.volume = soundNumber("volume", 0, 100);
	merged.sound.maxChars = soundNumber("maxChars", 10, 200);
	// 老配置里可能还留着 `blocks`（每块的偏移与宽度，1.4.0 起不再支持）：
	// 直接丢掉，不报错——手改过旧文件的人不该因为一个废弃字段整张卡弹不出来。
	delete merged.blocks;

	return merged;
}

/**
 * 纯 node 下用的 Config：cordis 只要求 Standard Schema
 * （`runtime.Config["~standard"].validate`），这里手写一个同步校验器。
 * 它没有 `toJSON` / volatile 字段，所以设置界面不会给它生成表单。
 */
const STANDARD_CONFIG = {
	"~standard": {
		version: 1,
		vendor: "dsh-nudge",
		/**
		 * @param {unknown} value 原始配置
		 * @returns {{value: typeof DEFAULTS} | {issues: {message: string, path: string[]}[]}} 结果
		 */
		validate(value) {
			try {
				return { value: normalizeConfig(plainValue(value)) };
			} catch (error) {
				return { issues: [{ message: messageOf(error), path: [] }] };
			}
		}
	}
};

/**
 * 宿主里拿得到 schemastery 就用 schemastery schema（设置界面靠它出表单），
 * 否则退回 `STANDARD_CONFIG`。用顶层 await 是为了拿到同一套解析规则——
 * 静态 import 在纯 node 下会直接让模块求值失败，连自测都跑不起来。
 */
const schemastery = await loadSchemastery();

/**
 * 插件配置 schema。cordis 在 apply 前用它解析并校验配置；
 * 顶层的 volatile/默认值定义见 `buildConfigSchema`。
 */
export const Config = schemastery === null ? STANDARD_CONFIG : buildConfigSchema(schemastery);

/**
 * 判断当前时刻是否落在静音时间段内。
 * @param {string[]} ranges `HH:MM-HH:MM` 列表，支持跨零点
 * @param {Date} [now] 当前时间
 * @returns {boolean} 是否静音
 */
export function inMuteRange(ranges, now = new Date()) {
	if (!Array.isArray(ranges)) return false;
	const minutes = now.getHours() * 60 + now.getMinutes();
	for (const range of ranges) {
		const match = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/u.exec(String(range).trim());
		if (match === null) continue;
		const fromHour = Number(match[1]), fromMinute = Number(match[2]);
		const toHour = Number(match[3]), toMinute = Number(match[4]);
		// 与 normalizeConfig 的拒绝域保持一致：越界时刻不是合法静音窗口，宁可忽略也不能误静音。
		if (fromHour > 23 || fromMinute > 59 || toHour > 23 || toMinute > 59) continue;
		const from = fromHour * 60 + fromMinute;
		const to = toHour * 60 + toMinute;
		if (from === to) continue;
		if (from < to ? minutes >= from && minutes < to : minutes >= from || minutes < to) return true;
	}
	return false;
}

/**
 * 管理弹窗 helper 进程（`powershell.exe -STA -File popup.ps1`）。
 *
 * 每条提醒起一个一次性的 helper：payload 走命令行（base64），窗口到点或点击后
 * 自行退出。刻意不用「常驻进程 + stdin 管道」——实测 Windows PowerShell 5.1
 * 的 [Console]::In 在重定向管道下会把命令压到下一次写入才交付（延迟数秒乃至挂死）。
 */
let payloadTempSeq = 0;
/** 原子写文件：先写目标旁 .tmp 再改名，轮询进程永远不会读到半截 JSON。 */
function writeJsonAtomic(target, text) {
	const tmp = target + ".tmp";
	try {
		writeFileSync(tmp, text, "utf8");
		renameSync(tmp, target);
	} catch (error) {
		try { rmSync(tmp, { force: true }); } catch {}
		throw error;
	}
}

/**
 * 常驻 helper 是否可用：默认在 Windows 上自动启用，设置 DSH_NUDGE_RESIDENT=0 可关闭。
 * 常驻进程只服务默认内置脚本（自定义 popupScript 仍走一次性脚本，保持原有契约）。
 * @param {object} config 插件配置
 * @returns {boolean} 是否启用常驻
 */
/** 子进程存活判断：被信号/TerminateProcess 结束时 exitCode 可能仍为 null，signalCode 非空（mock 里常为 undefined，故用 == null）。 */
function childAlive(child) {
	return child !== null && child !== undefined && child.exitCode == null && child.signalCode == null;
}
/** Map/Set 超上限时只淘汰最早的一半条目，保留近期缓存/去重记忆，避免整体 clear 引发回查尖峰或重复误报。 */
function evictOldestHalf(collection, cap) {
	if (collection.size <= cap) return;
	let toDrop = Math.floor(cap / 2);
	for (const key of collection.keys()) {
		if (toDrop-- <= 0) break;
		collection.delete(key);
	}
}

function residentEnabled(config) {
	if (process.platform !== "win32") return false;
	if (process.env.DSH_NUDGE_RESIDENT === "0") return false;
	return config?.popupScript === "";
}

export class PopupRunner {
	/**
	 * @param {typeof DEFAULTS} config 插件配置
	 * @param {(level: string, message: string) => void} log 日志
	 * @param {{onStatus?: (status: object) => void}} [deps] 测试/诊断注入点
	 */
	constructor(config, log, deps = {}) {
		this.config = config;
		this.log = log;
		this.onStatus = deps.onStatus ?? (() => {});
		/** 常驻 helper 进程（隐藏的 WPF Application），跨卡片复用；未启用/未就绪时为 null。 */
		this.resident = null;
		/** 常驻 helper 的请求序号：每次 show 自增，用来把迟到的旧状态行丢掉。 */
		this.residentSeq = 0;
		/** 常驻 helper 是否已经就绪（收到 resident-ready）。 */
		this.residentReady = false;
		/** 常驻 helper 启动时是否已经失败过（避免每次 show 都重新冷启动）。 */
		this.residentFailed = false;
		/** 连续启动/运行失败次数（ready 后清零），用于退避重试而非一次失败永久禁用。 */
		this.residentFailCount = 0;
		/** 上次发起常驻 spawn 的时间戳，避免高频重试刷进程。 */
		this.residentLastStartAt = 0;
		/** 常驻 helper 就绪后的最近一次 show 发起时间，用于延迟诊断。 */
		this.residentShownAt = 0;
		/** @type {import('node:child_process').ChildProcess | null} */
		this.child = null;
		/** 最近一批已交给 helper 的条目；启动失败时为空。 */
		this.shownItems = [];
		this.closed = false;
		this.warned = false;
		/** stdout 可能把一行 JSON 拆成多个 chunk，未收完的半行留在这里。 */
		this.buffer = "";
		/** 当前是不是预览卡（常驻、可以拖动缩放） */
		this.previewing = false;
		/** 预览卡的停止标记文件；非预览时为空串 */
		this.previewStopFile = "";
		/**
		 * 预览卡的 payload 文件：卡片自己轮询它，内容变了就原地重画。
		 * 空串表示这次预览没法原地刷新（写文件失败），改设置只能重启卡片。
		 */
		this.previewPayloadFile = "";
		/** 这张预览卡生成时用的外观指纹；空串表示没有预览卡 */
		this.previewStyleKey = "";
		/** 上一张预览卡结束的时间，用来给「开关开着但卡片刚被拖掉」留个冷却 */
		this.previewEndedAt = 0;
		this.previewRestart = false;
		/** 预览卡的代号：每弹一张加一，用来认出晚到的 exit 属于哪一代。 */
		this.previewToken = 0;
		/** 当前预览卡是否托管在常驻 helper 中（走 stdin close/refresh 指令而非 stop/payload 文件）。 */
		this.previewViaResident = false;
		/** 常驻进程内试听（op: sound）的等待器：seq -> { resolve, timer }。 */
		this.residentSoundWaiters = new Map();
		this.residentSoundSeq = 0;
		this.onProcessExit = () => {
			const live = this.child;
			if (live !== null && live.exitCode === null) { try { live.kill(); } catch {} }
			const res = this.resident;
			if (res !== null && res.exitCode === null) { try { res.kill(); } catch {} }
		};
		// DSH 被强杀时的兜底：宿主退出即杀掉 helper，不留孤儿窗口。
		process.once("exit", this.onProcessExit);
	}

	/**
	 * 启动常驻 helper（隐藏 WPF Application，只服务默认内置脚本）。
	 * 只启动一次；启动后由 stdout 的 resident-ready 确认就绪，之后 show 走 stdin 立即出卡。
	 * @returns {boolean} 是否已发起/已有常驻进程
	 */
	startResident() {
		if (this.closed || !residentEnabled(this.config)) return false;
		if (childAlive(this.resident)) return true;
		if (this.resident !== null) { try { this.resident.kill(); } catch {} this.resident = null; }
		// 失败后指数退避重试（3s 起步，封顶 60s），不再因一次失败永久退回慢速冷启动；正常状态 1s 内也不连刷。
		const cooldown = this.residentFailCount <= 0 ? 1000 : Math.min(60000, 3000 * (2 ** Math.min(this.residentFailCount - 1, 4)));
		if (this.residentLastStartAt > 0 && Date.now() - this.residentLastStartAt < cooldown) return false;
		const script = join(dirname(fileURLToPath(import.meta.url)), "popup-resident.ps1");
		if (!existsSync(script)) return false;
		this.residentLastStartAt = Date.now();
		try {
			const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", script, "-Resident"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, cwd: helperCwd() });
			this.resident = child;
			this.residentReady = false;
			this.residentBuffer = "";
			let countedFailure = false;
			const markFailed = () => {
				if (countedFailure) return;
				countedFailure = true;
				this.failResidentSoundWaiters();
				this.residentFailed = true;
				this.residentFailCount += 1;
				if (this.resident === child) { this.resident = null; this.residentReady = false; this.residentBuffer = ""; }
				if (this.previewViaResident) { this.previewing = false; this.previewViaResident = false; this.previewStyleKey = ""; }
			};
			// setEncoding 由 Node StringDecoder 处理跨 chunk 的 UTF-8 多字节边界，避免中文/emoji 被切成 U+FFFD。
			child.stdout?.setEncoding?.("utf8");
			child.stderr?.setEncoding?.("utf8");
			// stdin 必须挂 error 监听：子进程刚死时 write 会异步发 EPIPE，未监听的 error 会直接崩掉 DSH 主进程。
			child.stdin?.on?.("error", () => { markFailed(); });
			child.stdout?.on("data", (chunk) => {
				if (this.resident !== child) return;
				this.residentBuffer += String(chunk);
				const lines = this.residentBuffer.split(/\r?\n/u);
				this.residentBuffer = lines.pop() ?? "";
				for (const raw of lines) {
					const line = raw.trim();
					if (line === "") continue;
					let status;
					try { status = JSON.parse(line); } catch { continue; }
					if (status?.type === "resident-ready") { this.residentReady = true; this.residentFailed = false; this.residentFailCount = 0; continue; }
					if (status?.type === "dbg-tick" || status?.type === "dbg-loop-started") continue;
					if (status?.type === "resident-error") { this.warnOnce(`popup resident: ${String(status.message)}`); continue; }
					if (status?.type === "resident-bye") continue;
					if (status?.type === "sound-ack") {
						const key = Number(status.seq);
						const waiter = this.residentSoundWaiters.get(key);
						if (waiter !== undefined) { clearTimeout(waiter.timer); this.residentSoundWaiters.delete(key); waiter.resolve(status.ok !== false); }
						continue;
					}
					if (status?.seq !== undefined && status.seq !== this.residentSeq) continue;
					if (status?.type === "closed" && status?.preview === true && this.previewViaResident) {
						this.previewing = false;
						this.previewViaResident = false;
						this.previewStyleKey = "";
						this.previewEndedAt = Date.now();
					}
					this.onStatus(status);
				}
			});
			child.stderr?.on("data", (chunk) => {
				const text = String(chunk).trim();
				if (text !== "") this.log("debug", `popup resident stderr: ${text}`);
			});
			child.on("error", () => { markFailed(); });
			child.on("exit", () => {
				const wasCurrent = this.resident === child;
				if (wasCurrent) {
					this.resident = null;
					this.residentReady = false;
					this.residentBuffer = "";
					this.residentFailed = true;
					if (!countedFailure) { countedFailure = true; this.residentFailCount += 1; }
					this.failResidentSoundWaiters();
					if (this.previewViaResident) { this.previewing = false; this.previewViaResident = false; this.previewStyleKey = ""; }
				}
			});
			return true;
		} catch (error) {
			this.log("debug", `nudge: resident spawn failed: ${messageOf(error)}`);
			this.resident = null;
			this.residentReady = false;
			this.residentFailed = true;
			this.residentFailCount += 1;
			return false;
		}
	}

	/** 关闭常驻 helper（插件卸载/宿主退出时调用，不留隐藏进程）。 */
	/** 常驻退出或不可用时让所有等待中的试听立刻失败并回落一次性 helper。 */
	failResidentSoundWaiters() {
		if (!this.residentSoundWaiters || this.residentSoundWaiters.size === 0) return;
		const pending = [...this.residentSoundWaiters.values()];
		this.residentSoundWaiters.clear();
		for (const item of pending) { clearTimeout(item.timer); item.resolve(false); }
	}

	/** 常驻进程内试听：免起 PowerShell 冷启动进程，正常毫秒级返回 true；超时/失败返回 false。 */
	playSoundViaResident(soundObj) {
		const child = this.resident;
		if (this.closed || this.residentSoundWaiters === undefined || !childAlive(child) || !this.residentReady || child.stdin?.writable === false) return Promise.resolve(false);
		const seq = -10000 - (++this.residentSoundSeq);
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				if (this.residentSoundWaiters.delete(seq)) resolve(false);
			}, 1500);
			this.residentSoundWaiters.set(seq, { resolve, timer });
			const finishWriteErr = (err) => {
				if (!err) return;
				const waiter = this.residentSoundWaiters.get(seq);
				if (waiter !== undefined) { clearTimeout(waiter.timer); this.residentSoundWaiters.delete(seq); waiter.resolve(false); }
			};
			try { child.stdin.write(JSON.stringify({ op: "sound", seq, payload: { kind: soundObj.kind ?? "completed", sound: soundObj } }) + "\n", finishWriteErr); }
			catch { finishWriteErr(new Error("write failed")); }
		});
	}

	stopResident() {
		this.failResidentSoundWaiters();
		if (this.residentReviveTimer != null) { clearTimeout(this.residentReviveTimer); this.residentReviveTimer = null; }
		const child = this.resident;
		this.resident = null;
		this.residentReady = false;
		this.residentBuffer = "";
		if (this.previewViaResident) { this.previewing = false; this.previewViaResident = false; this.previewStyleKey = ""; }
		if (child === null || child === undefined) return;
		try { if (child.stdin?.writable !== false) child.stdin?.write(JSON.stringify({ op: "shutdown", seq: -2 }) + "\n"); } catch {}
		try { child.kill(); } catch {}
	}


	/**
	 * 弹窗脚本的绝对路径（默认取包内 lib/popup.ps1）。
	 * @returns {string} 路径
	 */
	scriptPath() {
		if (this.config.popupScript !== "" && isPopupScriptAllowed(this.config.popupScript)) {
			return this.config.popupScript;
		}
		return join(dirname(fileURLToPath(import.meta.url)), "popup.ps1");
	}

	/**
	 * 解析 helper 的 stdout 状态行。
	 * @param {string} text 原始输出
	 */
	consume(text) {
		// chunk 边界和换行没有关系：helper 的一行状态可能被拆到两次 data 事件里。
		// 丢掉半行会让坐标/计数静默丢失，所以必须保留尾部再拼下一次。
		this.buffer += String(text);
		const lines = this.buffer.split(/\r\n|\n|\r/u);
		this.buffer = lines.pop() ?? "";
		if (this.buffer.length > 65536) this.buffer = this.buffer.slice(-65536);
		for (const raw of lines) {
			const line = raw.trim();
			if (line === "") continue;
			let status;
			try {
				status = JSON.parse(line);
			} catch {
				this.log("debug", `popup: ${line}`);
				continue;
			}
			if (status?.type === "dbg-tick" || status?.type === "dbg-loop-started") continue;
			if (status?.type === "error") this.warnOnce(`popup: ${String(status.message)}`);
			if (status?.type === "notification") {
				if (status.status === "shown") this.log("info", `Windows notification submitted (${String(status.kind)}): not a confirmation of visual delivery`);
				else this.warnOnce(`Windows notification ${String(status.status)}: ${String(status.reason ?? "unknown")}`);
			}
			this.onStatus(status);
		}
	}

	/**
	 * 只告警一次，避免刷日志。
	 * @param {string} message 文案
	 */
	warnOnce(message) {
		if (this.warned) return;
		this.warned = true;
		this.log("warn", message);
	}

	/**
	 * 展示一批提醒；同一时间只保留一个弹窗（新的一批顶掉旧的）。
	 * @param {{kind: string, sessionId: string, title: string, detail: string, at: string, count: number}[]} items 待展示条目
	 * @returns {boolean} 是否成功投递
	 */
	show(items, options = {}) {
		const built = this.buildCardPayload(items, options);
		if (built === null) return false;
		return this.spawnOnce(built.payload, { ...options, shownItems: built.ordered.slice(0, built.limit).map((item) => ({ ...item })) });
	}

	/**
	 * 把一批提醒条目构造成交给 helper 的完整卡片 payload（show 与预览原地刷新共用，版式/开关/配色完全一致）。
	 */
	buildCardPayload(items, options = {}) {
		const cfg = configSnapshot(this.config);
		if (items.length === 0) return null;
		// 卡片内的顺序：先按严重度，再按时间倒序（最新的在最上面）。
		// `atMs` 是 push 时留下的完整时间戳；跨零点时 "00:01" 不能靠字符串排在 "23:59" 后面。
		const severity = (item) => SEVERITY[item.kind] ?? 0;
		const stamp = (item) => (Number.isFinite(item.atMs) ? item.atMs : 0);
		const ordered = [...items].sort(
			(a, b) =>
				severity(b) - severity(a) ||
				stamp(b) - stamp(a) ||
				String(b.at ?? "").localeCompare(String(a.at ?? ""))
		);
		const top = KIND_META[ordered[0].kind] !== undefined ? ordered[0].kind : "completed";
		const meta = KIND_META[top];
		const limit = Math.max(1, Math.round(cfg.maxItems));
		const overflow = Math.max(0, ordered.length - limit);
		// 卡片要能直接看出是哪个项目/哪次会话：只有一个项目时放在抬头下面一行，
		// 出现多个项目时逐条挂在各自标题前面。
		const projects = [
			...new Set(ordered.map((item) => item.project).filter((value) => typeof value === 'string' && value !== ''))
		];
		// 单条：只留一行主角 + 一行项目说明；多条：抬头 + 清单。
		const single = ordered.length === 1 ? ordered[0] : null;
		const focus = single === null
			? { headline: "", tint: "", context: projects.length === 1 ? projects[0] : "" }
			: focusOf(single);
		const payloadTitle = `${meta.label}${ordered.length > 1 ? ` · ${ordered.reduce((n, item) => n + Math.max(1, item.count), 0)} 条提醒` : ""}`;
		const payloadBody = [projects.length <= 1 ? focus.context : "", focus.headline, focus.verdictText].filter((part, idx, parts) => part && parts.indexOf(part) === idx).join(" · ").slice(0, 360);
		const customScript = cfg.popupScript !== "" && isPopupScriptAllowed(cfg.popupScript);
		const payload = {
			kind: top,
			label: meta.label,
			title: payloadTitle,
			body: payloadBody,

			accent: meta.accent,
			glyph: meta.glyph,
			count: ordered.reduce((acc, item) => acc + Math.max(1, item.count), 0),
			items: single === null
				? ordered.slice(0, limit).map((item) => ({
						...item,
						title: clipTitle(item.title),
						// "回合已完成" 这种话在行里是废字：右侧已经写了「完成」。
						detail: isRedundantDetail(item.detail) ? "" : condenseText(item.detail),
						rowProject: (typeof item.project === "string" && item.project !== "" ? item.project : (projects.length === 1 ? projects[0] : "")),
						rowKind: ROW_KIND_LABEL[item.kind] ?? ""
					}))
				: [],
			headline: focus.headline,
			headlineTint: focus.tint,
			verdictKind: focus.verdictKind,
			verdictText: focus.verdictText,
			context: focus.context,
			// 单条卡片不再列清单，点击时复制这段扁平摘要。只取前 20 条：
			// 摘要要随命令行参数一起传给 helper，不能无上限增长。
			summary: ordered
				.slice(0, 20)
				.map((item) => {
					const name = condenseText(item.title);
					const detail = condenseText(item.detail);
					const prefix = typeof item.project === 'string' && item.project !== '' ? `[${item.project}] ` : "";
					return detail === "" || detail === name ? `${prefix}${name}` : `${prefix}${name}：${detail}`;
				})
				.join(" | ") + (ordered.length > 20 ? ` | 还有 ${ordered.length - 20} 条` : ""),
			overflow,
			// 卡片上的说明文字由这里给出：popup.ps1 保持纯 ASCII 脚本。
			more: overflow > 0 ? `还有 ${overflow} 条未展开` : "",
			footer: footerOf(cfg),
			clickLabel: cfg.clickToFocus === false ? "收起" : (options.preview === true || !customScript) ? "打开 DeepSeek Harness" : "",
			sound: this.soundFor(
				top,
				meta.label,
				focus.headline,
				focus.context,
				focus.verdictText,
				ordered.reduce((acc, item) => acc + Math.max(1, item.count), 0)
			),
			...(options.preview !== true && customScript ? { sound: { source: "file", enabled: cfg.sound?.enabled === true, file: "", text: `${meta.label}：${focus.headline}${focus.verdictText ? "，原因：" + focus.verdictText : ""}` } } : {}),
			// 点击行为：两个开关各管一件事，popup.ps1 只按这两个布尔值办事。
			clickToFocus: cfg.clickToFocus !== false,
			clickThrough: cfg.clickThrough === true,
			// 点击卡片时写进剪贴板的第一行。popup.ps1 保持纯 ASCII，中文只能从 payload 下发。
			clipboardHeader: "DeepSeek Harness · 会话提醒",
			// 配色：auto 由 popup.ps1 去读 Windows 的应用深浅色设置，dark/light 直接定死。
			theme: cfg.theme,
			typography: cfg.typography,
			visible: { ...DEFAULTS.visible, ...(cfg.visible ?? {}) },
			anchor: cfg.anchor,
			width: cfg.width,
			cardColor: cfg.cardColor,
			accentColor: cfg.accentColor,
		rememberPosition: cfg.rememberPosition,
		placementFile: cfg.placementFile,
			at: ordered[0].at ?? ""
		};
		const implicitNative = options.preview !== true && cfg.nativeNoticeWhenBackground === true && !customScript;
		if (options.preview !== true) {
			if (implicitNative) {
				// Native background audio uses the existing file and speech helpers.
				payload.sound.enabled = cfg.sound?.enabled === true;
				payload.sound.file = cfg.sound?.source === "file" ? cfg.sound.file : "";
			}
			payload.notification = { title: payloadTitle, body: payloadBody, sound: cfg.sound?.enabled === true ? "alarm" : "silent" };
		}
		if (implicitNative) payload.nativeNotice = true;
		return { payload, ordered, limit };
	}

	/**
	 * 为一批提醒起一个一次性 helper 进程。
	 * @param {object} payload 卡片数据
	 * @returns {boolean} 是否成功投递
	 */
	/**
	 * 一批提醒该停留多久：条目越多越久；「需要你选择」是要你动手的，给三倍且不少于 30 秒。
	 * @param {object} payload 卡片数据
	 * @returns {number} 秒
	 */
	stayFor(payload, cfg = configSnapshot(this.config)) {
		const rows = Array.isArray(payload?.items) ? payload.items.length : 0;
		const base = cfg.staySeconds + 2 * Math.max(0, rows - 1);
		return Math.round(payload?.kind === "needs_choice" ? Math.max(30, base * 3) : base);
	}

	/**
	 * 只播一声、不弹卡：设置页「试听」用它。
	 *
	 * 起一个 `-SoundOnly` 的一次性 helper，它播完就退出，不占单卡槽位、不碰窗口，
	 * 所以点几次试听都不会把用户正在看的卡片顶掉。
	 * @param {object} payload 卡片数据（只有 sound 有用）
	 * @returns {boolean} 是否成功投递
	 */
	/**
	 * 语音配置打包成 payload 里的 `sound` 字段。`show` 与试听共用这一份，
	 * 免得「卡片念的」和「试听念的」慢慢跑偏。
	 * @param {string} kind 类别
	 * @param {string} label 类别名
	 * @param {string} headline 任务名
	 * @param {string} context 项目名
	 * @param {string} detail 状态/原因/进度（念「具体哪里」）
	 * @param {number} count 条数
	 * @returns {object} sound 字段
	 */
	soundFor(kind, label, headline, context, detail, count, cfg = configSnapshot(this.config)) {
		const text = speechTextOf(cfg, { kind, label, headline, context, detail, count });
		const source = cfg.sound.source;
		const sound = {
			enabled: cfg.sound.enabled === true,
			source,
			presetDir: presetVoiceDir(),
			presetVoice: cfg.sound.presetVoice,
			kind,
			file: cfg.sound.file,
			voice: cfg.sound.voice,
			rate: cfg.sound.rate,
			volume: cfg.sound.volume,
			text
		};
		if (source === "preset" && cfg.sound.phrase !== "auto") {
			// 一个自然音色念完整句子（缓存命中就用它）。
			// 没合成好时**不再静默改成机械音**：保留 preset 源，交给 helper 依次尝试
			// 「自然音 → 内置短句 → 系统朗读」，至少保证有声，并把原因写进状态行。
			const cached = neuralCachedPath(cfg, text);
			if (cached !== "") {
				sound.neuralFile = cached;
			} else {
				sound.pendingSynth = true;
				sound.degraded = "synth-not-ready";
			}
		}
		return sound;
	}

	/** 只播一声、不弹卡：设置页「试听」用它。 @param {object[]} items @returns {boolean} */
	async playSoundOnly(items) {
		if (this.closed) return false;
		const list = Array.isArray(items) ? items.filter((item) => item !== null && item !== undefined) : [];
		if (list.length === 0) return false;
		const severity = (item) => SEVERITY[item.kind] ?? 0;
		const ordered = [...list].sort((a, b) => severity(b) - severity(a));
		const top = KIND_META[ordered[0].kind] !== undefined ? ordered[0].kind : "completed";
		const meta = KIND_META[top];
		const single = ordered.length === 1 ? ordered[0] : null;
		const focus = single === null ? { headline: "", context: "" } : focusOf(single);
		const count = ordered.reduce((acc, item) => acc + Math.max(1, item.count ?? 1), 0);
		// 试听也要走真提醒同一条自然音链路：先合成，再交给 helper 播那一个文件。
		if (this.config.sound?.enabled === true && this.config.sound.source === "preset" && this.config.sound.phrase !== "auto") {
			try {
				const trialText = speechTextOf(this.config, {
					kind: top, label: meta.label, headline: focus.headline,
					context: focus.context, detail: focus.verdictText ?? "", count
				});
				await ensureNeuralAudioWithin(this.config, trialText, 12000);
			} catch { }
		}
		const trialSound = this.soundFor(top, meta.label, focus.headline, focus.context, focus.verdictText ?? "", count);
		const configuredScript = this.config.popupScript;
		if (!isPopupScriptAllowed(configuredScript)) {
			this.log("warn", "nudge: popup sound skipped: popupScript is outside the allowed directories");
			return false;
		}
		const script = this.scriptPath();
		// 试听是「按现在的设置播一次」，不该被总开关挡住：总开关只决定真实提醒响不响。
		trialSound.enabled = true;
		// 常驻 helper 就绪且使用内置脚本时，直接在常驻进程里播试听，省去每次 PowerShell 冷启动；
		// 常驻未就绪或播放失败再回落一次性 -SoundOnly helper（试听同样不顶掉正在显示的卡）。
		if (residentEnabled(this.config) && this.residentReady) {
			try { if (await this.playSoundViaResident(trialSound) === true) return true; } catch {}
		}
		const payload = { kind: top, label: meta.label, sound: trialSound };
		const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
		const soundArgs = ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass",
			"-File", script, "-PayloadB64", b64, "-SoundOnly"];
		try {
			const child = spawn("powershell.exe", soundArgs, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, cwd: helperCwd() });
			child.stdout?.on("data", (chunk) => { const text = String(chunk).trim(); if (text !== "") this.log("debug", `nudge: listen ${text}`); });
			child.stderr?.on("data", (chunk) => { const text = String(chunk).trim(); if (text !== "") this.log("debug", `nudge: listen stderr ${text}`); });
			child.on("error", (error) => this.log("debug", `nudge: listen failed: ${messageOf(error)}`));
			child.unref?.();
			return true;
		} catch (error) {
			this.log("debug", `nudge: listen spawn failed: ${messageOf(error)}`);
			return false;
		}
	}

	/**
	 * 通过常驻 helper 显示卡片：把 payload 写成一行 JSON 交给它的 stdin，不新起进程。
	 * @param {object} payload 卡片数据
	 * @param {object} options 与 spawnOnce 相同
	 * @param {boolean} preview 是否预览卡
	 * @returns {boolean} 是否成功投递
	 */
	showResident(payload, options = {}, preview = false) {
		const cfg = configSnapshot(this.config);
		const child = this.resident;
		if (this.closed || !childAlive(child) || child.stdin?.writable === false) return false;
		const previous = this.child;
		if (preview) {
			this.previewToken = (this.previewToken ?? 0) + 1;
			this.previewing = true;
			this.previewViaResident = true;
			this.previewStyleKey = styleKeyOf(cfg);
		} else if (this.previewing) {
			this.previewing = false;
			this.previewViaResident = false;
		}
		this.child = null;
		this.buffer = "";
		this.terminate(previous, 0);
		if (preview) payload = { ...payload, nativeNotice: false };
		const seq = ++this.residentSeq;
		this.residentShownAt = Date.now();
		debugPayload(payload, this.log, this.config);
		this.shownItems = Array.isArray(options.shownItems)
			? options.shownItems.map((item) => ({ ...item }))
			: (Array.isArray(payload.items) && payload.items.length > 0
				? payload.items.map((item) => ({ ...item }))
				: [{ kind: payload.kind, title: payload.headline || payload.title || "", detail: payload.verdictText || "", project: payload.context || "", at: payload.at || "", count: payload.count ?? 1 }]);
		// 预览卡始终保证可见（用户在设置页盯着看），不受前台/全屏抑制影响；真卡按实时配置下发抑制开关。
		const config = {
			staySeconds: this.stayFor(payload, cfg), margin: Math.round(cfg.margin), dsProcess: dsProcessName(),
			preview, trace: false, soundInProcess: true,
			suppressForeground: preview ? false : cfg.showWhenFocused === false,
			suppressFullscreen: preview ? false : cfg.suppressWhenFullscreen === true
		};
		try {
			if (child.stdin.writable === false) throw new Error("resident stdin closed");
			child.stdin.write(JSON.stringify({ op: "show", seq, payload, config }) + "\n");
			if (preview) this.previewRestart = false;
			return true;
		} catch (error) {
			this.warnOnce(`popup resident write failed: ${messageOf(error)}`);
			if (this.resident === child) { try { child.kill(); } catch {} this.resident = null; this.residentReady = false; this.residentFailed = true; }
			if (preview) { this.previewing = false; this.previewViaResident = false; this.previewStyleKey = ""; }
			return false;
		}
	}

	spawnOnce(payload, options = {}) {
		if (this.closed) return false;
		const preview = options.preview === true;
		// 常驻 helper：预览与真卡都走同一条 stdin 通道，同一 STA 线程复用 Application，秒出卡。
		if (residentEnabled(this.config)) {
			if (childAlive(this.resident) && this.residentReady && this.showResident(payload, options, preview)) {
				return true;
			}
			// 常驻未就绪/已崩溃/写入失败：后台按退避自动复活常驻，当前这张立即走一次性 helper，绝不丢卡也不干等。
			if (this.residentReviveTimer == null) {
				this.residentReviveTimer = setTimeout(() => {
					this.residentReviveTimer = null;
					try { this.startResident(); } catch {}
				}, 0);
				this.residentReviveTimer.unref?.();
			}
		}
		const previous = this.child;
		const replacingPreview = !preview && this.previewing === true && previous !== null && previous.exitCode === null;
		this.child = null;
		this.buffer = "";
		this.shownItems = [];
		if (replacingPreview) { try { this.stopPreview(); } catch {} }
		this.terminate(previous, replacingPreview ? 700 : 0);
		const configuredScript = this.config.popupScript;
		if (!isPopupScriptAllowed(configuredScript)) {
			this.warnOnce("popup script rejected: popupScript is outside the allowed directories");
			return false;
		}
		const script = this.scriptPath();
		if (preview) payload = { ...payload, nativeNotice: false };
		const json = JSON.stringify(payload);
		const b64 = Buffer.from(json, "utf8").toString("base64");
		const staySeconds = this.stayFor(payload);
		/**
		 * Windows 的整条命令行上限是 32767 个字符，base64 会把 payload 撑大三分之一。
		 * 正常 payload 只有几 KB，但「一个超长的错误摘要」这类边界值一旦越线，spawn 直接
		 * 失败、卡片一张都不弹，而且只在那种时刻才复现——所以越过阈值就落到临时文件，
		 * popup.ps1 的 `-PayloadFile` 本来就读 UTF-8 JSON。
		 */
		const usePayloadFile = script.length + b64.length > PAYLOAD_ARG_LIMIT;
		/** 这次投递用的 payload 临时文件（没有就是空串），退出时删。 */
		let payloadFile = usePayloadFile ? join(tmpdir(), "dsh-nudge-payload-" + process.pid + "-" + Date.now() + "-" + (++payloadTempSeq) + ".json") : "";
		if (payloadFile !== "") {
			try {
				writeFileSync(payloadFile, json, "utf8");
				} catch (error) {
				// 写不出来必须真正退回命令行（原来 payloadFile 仍非空，还是传了 -PayloadFile 导致卡片读不到文件）。
				this.log("debug", `nudge: payload file failed, falling back to argv: ${messageOf(error)}`);
				try { rmSync(payloadFile, { force: true }); } catch {}
				payloadFile = "";
				}
		}
		const launchArgs = [
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-STA",
			"-ExecutionPolicy",
			"Bypass",
			"-File",
			script
		];
		launchArgs.push(...helperSuppressFlags(this.config));
		// 后台原生通知（nativeNoticeWhenBackground）只在真卡且用内置脚本时走 -NotificationOnly；
		// 之前只挂在错误的 preview 分支里，真卡一直没传这个开关，导致功能名存实亡。
		if (!preview && payload.nativeNotice === true && this.config.popupScript === "") launchArgs.push("-NotificationOnly");
		if (payloadFile === "") {
			launchArgs.push("-PayloadB64", b64);
		} else {
			launchArgs.push("-PayloadFile", payloadFile);
		}
		launchArgs.push(
			"-StaySeconds",
			String(staySeconds),
			"-Margin",
			String(Math.round(this.config.margin)),
			"-DsProcess",
			dsProcessName()
		);
		let token = 0;
		if (preview) {
			token = ++this.previewToken;
			// 预览卡不自己收场：宿主写一个 stop 文件，卡片看到就关窗并把位置尺寸落盘。
			this.previewStopFile = join(tmpdir(), `dsh-nudge-preview-${process.pid}.txt`);
			try {
				rmSync(this.previewStopFile, { force: true });
			} catch {}
			// 预览卡的 payload 走一个固定文件：卡片每 250ms 看一眼，变了就原地重画。
			// 这样「改一格设置」不用重起进程（省掉 ~900ms 的 PowerShell + WPF 冷启动）。
			this.previewPayloadFile = join(tmpdir(), `dsh-nudge-preview-payload-${process.pid}.json`);
			try {
				writeFileSync(this.previewPayloadFile, json, "utf8");
			} catch (error) {
				// 写不出来就退回命令行传 payload：预览还能弹，只是改设置得靠重启卡片。
				this.log("debug", `nudge: preview payload file failed: ${messageOf(error)}`);
				this.previewPayloadFile = "";
			}
			launchArgs.push("-Preview", "-StopFile", this.previewStopFile);
			if (this.previewPayloadFile !== "") {
				// 文件已经在命令行里了，去掉重复的 -PayloadB64 / -PayloadFile。
				const at = launchArgs.indexOf("-PayloadB64");
				if (at >= 0) launchArgs.splice(at, 2);
				const atFile = launchArgs.indexOf("-PayloadFile");
				if (atFile >= 0) launchArgs.splice(atFile, 2);
				launchArgs.push("-PayloadFile", this.previewPayloadFile);
			}
			this.previewing = true;
			// 记下这张卡用的是哪套外观，后面按它判断要不要重画。
			this.previewStyleKey = styleKeyOf(configSnapshot(this.config));
		}
		debugPayload(payload, this.log, this.config);
		let child;
		try {
			child = spawn("powershell.exe", launchArgs, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, cwd: helperCwd() });
		} catch (error) {
			this.warnOnce(`popup spawn failed: ${messageOf(error)}`);
			if (payloadFile !== "") { try { rmSync(payloadFile, { force: true }); } catch {} }
			// 起不来就把预览状态收回并清掉临时文件，同时记冷却时间，避免轮询每 400ms 疯狂重试。
			if (preview) {
			const leftoverStop = this.previewStopFile;
			const leftoverPayload = this.previewPayloadFile;
			this.previewing = false;
			this.previewEndedAt = Date.now();
			this.previewRestart = false;
			this.previewStopFile = "";
			this.previewPayloadFile = "";
			this.previewStyleKey = "";
			for (const file of [leftoverStop, leftoverPayload]) {
			if (file === "") continue;
			try { rmSync(file, { force: true }); } catch {}
			}
			}
			return false;
		}
		child.on("error", (error) => {
			this.warnOnce(`popup unavailable: ${messageOf(error)}`);
			if (payloadFile !== "") { try { rmSync(payloadFile, { force: true }); } catch {} }
			// A late error from an already replaced child must never touch the live child state.
			if (this.child !== child) return;
			this.child = null;
			this.shownItems = [];
			if (preview && this.previewToken === token) {
				// Async spawn failure (ENOENT) emits error without exit: reset preview flags or preview stays stuck.
				this.previewing = false;
				this.previewEndedAt = this.previewRestart ? 0 : Date.now();
				this.previewRestart = false;
				const leftoverStop = this.previewStopFile;
				const leftoverPayload = this.previewPayloadFile;
				this.previewStopFile = "";
				this.previewPayloadFile = "";
				this.previewStyleKey = "";
				for (const file of [leftoverStop, leftoverPayload]) {
					if (file === "") continue;
					try { rmSync(file, { force: true }); } catch {}
				}
			}
		});
		child.on("exit", () => {
			if (this.child === child) this.child = null;
			// payload 临时文件只服务这一张卡：无论怎么退场都删掉，别在临时目录里攒。
			if (payloadFile !== "") {
				try {
					rmSync(payloadFile, { force: true });
				} catch {}
			}
			// 只认自己那一代：重画预览卡时旧进程的 exit 会晚到几百毫秒，它若照样清掉
			// previewStopFile，新卡就再也关不掉。
			if (preview && this.previewToken === token) {
				// 卡片已经关掉：清掉标记，并记下时间，避免开关还开着时立刻又弹一张。
				const leftover = this.previewStopFile;
				const leftoverPayload = this.previewPayloadFile;
				this.previewing = false;
				// 若这次是「改完字体主动重画」，就别设冷却，让下一跳立刻重开。
				this.previewEndedAt = this.previewRestart ? 0 : Date.now();
				this.previewRestart = false;
				this.previewStopFile = "";
				this.previewPayloadFile = "";
				this.previewStyleKey = "";
				// 停止标记与 payload 文件只服务这一张卡：删掉，别在临时目录里越攒越多。
				for (const file of [leftover, leftoverPayload]) {
					if (file === "") continue;
					try {
						rmSync(file, { force: true });
					} catch {}
				}
			}
		});
		child.stdout?.setEncoding?.("utf8");
		child.stderr?.setEncoding?.("utf8");
		child.stdout?.on("data", (chunk) => {
			if (this.child === child) this.consume(String(chunk));
		});
		child.stderr?.on("data", (chunk) => {
			const text = String(chunk).trim();
			if (text !== "") this.log("debug", `popup stderr: ${text}`);
		});
		this.child = child;
		this.shownItems = Array.isArray(options.shownItems)
			? options.shownItems.map((item) => ({ ...item }))
			: (Array.isArray(payload.items) && payload.items.length > 0
				? payload.items.map((item) => ({ ...item }))
				: [{ kind: payload.kind, title: payload.headline || payload.title || "", detail: payload.verdictText || "", project: payload.context || "", at: payload.at || "", count: payload.count ?? 1 }]);
		return true;
	}

	/** 最近一次已成功交给 helper 的条目。
	 * @returns {object[]} 条目，启动失败或尚未启动时为空
	 */
	get shown() {
		return this.shownItems;
	}

	/**
	 * 这个 runner 现在显示的是不是预览卡。
	 * @returns {boolean} true 表示卡片常驻中
	 */
	isPreviewing() {
		return this.previewing;
	}

	/**
	 * 让正在显示的预览卡**原地重画**：把新 payload 写进它轮询的那个文件。
	 *
	 * 这是「改设置到看见效果」最便宜的一条路——卡片自己 250ms 看一次文件，
	 * 变了就重建内容，进程、窗口、位置、尺寸全都不用动。走 stop + 重起的话，
	 * 光 PowerShell + WPF 冷启动就要 ~900ms，用户会觉得设置页「不跟手」。
	 * @param {object} payload 新的卡片数据
	 * @returns {boolean} 是否成功交给卡片
	 */
	refreshPreview(payload) {
	const cfg = configSnapshot(this.config);
	if (!this.previewing) return false;
	if (!isPopupScriptAllowed(this.config.popupScript)) return false;
	// 调用方传的是条目数组：必须走与 show() 完全相同的 buildCardPayload 构造卡片载荷。
	let cardPayload = payload;
	if (Array.isArray(payload)) {
	const built = this.buildCardPayload(payload, { preview: true });
	cardPayload = built === null ? null : { ...built.payload, nativeNotice: false };
	}
	if (cardPayload === null || typeof cardPayload !== "object") return false;
	if (this.previewViaResident) {
		const child = this.resident;
		if (!childAlive(child) || !this.residentReady || child.stdin?.writable === false) return false;
		const config = {
			staySeconds: this.stayFor(cardPayload, cfg), margin: Math.round(cfg.margin), dsProcess: dsProcessName(),
			preview: true, trace: false, soundInProcess: true, suppressForeground: false, suppressFullscreen: false
		};
		try {
			child.stdin.write(JSON.stringify({ op: "refresh", seq: this.residentSeq, payload: cardPayload, config }) + "\n");
			this.previewStyleKey = styleKeyOf(cfg);
			return true;
		} catch (error) {
			this.log("debug", `nudge: resident preview refresh failed: ${messageOf(error)}`);
			return false;
		}
	}
	const target = this.previewPayloadFile;
	if (target === "") return false;
	try {
	writeJsonAtomic(target, JSON.stringify(cardPayload));
		} catch (error) {
			this.log("debug", `nudge: preview refresh failed: ${messageOf(error)}`);
			return false;
		}
		// 卡片上的外观已经换过了：指纹跟上，免得下一拍又判成「变了」。
		this.previewStyleKey = styleKeyOf(cfg);
		return true;
	}

	/**
	 * 让正在显示的预览卡关掉，并立刻允许再弹一张（改字号时用）。
	 * 不这么做的话，关掉之后要等 3 秒冷却才会重开，看着像没反应。
	 * @returns {boolean} 是否发了关闭指令
	 */
	restartPreview() {
		if (!this.previewing) return false;
		this.previewRestart = true;
		return this.stopPreview();
	}

	/**
	 * 让预览卡自己收场：写个停止标记，卡片 250ms 内看到就关窗，关之前会把
	 * 位置和大小存进 placement 文件。返回后并不等它真的退出。
	 * @returns {boolean} 是否有卡片在收
	 */
	stopPreview() {
	if (!this.previewing) return false;
	if (this.previewViaResident) {
		this.previewing = false;
		this.previewViaResident = false;
		this.previewEndedAt = this.previewRestart ? 0 : Date.now();
		const child = this.resident;
		if (childAlive(child) && child.stdin?.writable !== false) {
			try { child.stdin.write(JSON.stringify({ op: "close", seq: this.residentSeq, previewOnly: true }) + "\n"); } catch {}
		}
		return true;
	}
	const target = this.previewStopFile;
	if (target === "") return false;
	try {
		writeFileSync(target, "stop", "utf8");
	} catch (error) {
		this.log("warn", `nudge: preview stop failed: ${messageOf(error)}`);
		return false;
	}
	this.previewing = false;
	return true;
	}


	/**
	 * 结束一个 helper 进程（含其子进程）。
	 *
	 * Windows 上 `child.kill()` 偶尔不能立刻带走进程树，因此补一刀
	 * `taskkill /T /F`；两者都失败也只吞掉错误，绝不影响宿主。
	 * @param {import("node:child_process").ChildProcess | null} child 进程句柄
	 */
	terminate(child, graceMs = 0) {
		if (!childAlive(child)) return;
		const killNow = () => {
			if (!childAlive(child)) return;
			const pid = child.pid;
			try { child.kill(); } catch {}
			if (typeof pid !== "number") return;
			const timer = setTimeout(() => {
				if (!childAlive(child)) return;
				try {
					spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, cwd: helperCwd() }).on("error", () => {});
				} catch {}
			}, 300);
			timer.unref?.();
		};
		if (graceMs > 0) {
			const graceTimer = setTimeout(killNow, graceMs);
			graceTimer.unref?.();
		} else {
			killNow();
		}
	}

	/** 关闭 helper；幂等，且保证不留孤儿进程。 */
	dispose() {
		if (this.residentReviveTimer != null) { clearTimeout(this.residentReviveTimer); this.residentReviveTimer = null; }
		this.closed = true;
	this.buffer = "";
	this.previewing = false;
	this.previewStyleKey = "";
	process.removeListener("exit", this.onProcessExit);
	const child = this.child;
	this.child = null;
	for (const file of [this.previewStopFile, this.previewPayloadFile]) {
	if (file === "") continue;
	try { rmSync(file, { force: true }); } catch {}
	}
	this.previewStopFile = "";
	this.previewPayloadFile = "";
	this.terminate(child);
	try { this.stopResident(); } catch {}
	}
}

/**
 * 提醒中心：收集事件、去重合并、按窗口批量投递。
 */
/**
 * 预览卡的正文。和设置页样卡（`client.js` 的 `ROLE_SAMPLE`）逐字一致：
 * 点「在桌面上弹一张看看」拿到的那张卡，就是设置页上画的那张。
 * 自测会两边逐字段比对，谁改了另一边没跟上就红。
 */
export const PREVIEW_SAMPLE = {
	title: "把设置页的样卡改成和真卡一样",
	project: "dsh-nudge",
	task: "把设置页的样卡改成和真卡一样",
	detail: "改完自测全过，顺手把提示文案也收了一档"
};

export class AlertCenter {
	/**
	 * @param {typeof DEFAULTS} config 插件配置
	 * @param {{log?: (level: string, message: string) => void, runner?: object, now?: () => Date}} [deps] 注入点（测试用）
	 */
	constructor(config, deps = {}) {
		this.config = config;
		this.log = deps.log ?? (() => {});
		// onStatus 必须透传给 PopupRunner，否则 createPlugin 注入的状态回调会被丢掉。
		this.runner = deps.runner ?? new PopupRunner(config, this.log, { onStatus: deps.onStatus });
		this.clock = deps.now ?? (() => new Date());
		/** @type {Map<string, object>} */
		this.pending = new Map();
		this.timer = null;
		this.flushing = false;
		this.disposed = false;
		/** 最近一次投递的条目，点击/日志可回读 */
		this.lastShown = [];
	}

	/**
	 * 记录一条提醒。
	 * @param {'completed'|'needs_choice'|'failed'} kind 类型
	 * @param {{sessionId?: string, title?: string, detail?: string, project?: string}} [detail] 内容
	 * @returns {boolean} 是否被接受
	 */
	push(kind, detail = {}) {
		if (this.disposed) return false;
		if (!this.config.enabled) return false;
		if (this.config.kinds?.[kind] !== true) return false;
		const now = this.clock();
		if (inMuteRange(this.config.muteRanges, now)) return false;
		const sessionId = detail.sessionId ?? "unknown";
		const key = `${kind}|${sessionId}`;
		const at = this.formatTime(now);
		const atMs = now.getTime();
		const existing = this.pending.get(key);
		if (existing !== undefined) {
			existing.count += 1;
			existing.at = at;
			existing.atMs = atMs;
			existing.title = detail.title ?? existing.title;
			existing.detail = detail.detail ?? existing.detail;
			existing.project = detail.project ?? existing.project;
		} else {
			this.pending.set(key, {
				kind,
				sessionId,
				title: detail.title ?? String(sessionId).slice(0, 8),
				project: detail.project ?? "",
				detail: detail.detail ?? "",
				at,
				atMs,
				count: 1
			});
		}
		this.schedule();
		return true;
	}

	/**
	 * 时间格式化成 HH:MM。
	 * @param {Date} date 时间
	 * @returns {string} 时间串
	 */
	formatTime(date) {
		return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
	}

	/**
	 * 当前时间，格式 HH:MM。
	 * @returns {string} 时间串
	 */
	time() {
		return this.formatTime(this.clock());
	}

	/** 合并窗口到期后统一投递一次。 */
	/**
	 * 这一批提醒要念的文案。定时器预合成与 show() 的 payload 必须用它算同一句，
	 * 否则「合成的那句」和「播的那句」在多条时会不一致。
	 * @param {object[]} ordered 已按严重度排序的条目
	 * @returns {string} 播报文案
	 */
	speechTextForBatch(ordered) {
		const top = ordered[0]?.kind ?? "completed";
		const label = KIND_META[top]?.label ?? "提醒";
		const single = ordered.length === 1 ? ordered[0] : null;
		// 与 show() 完全一致：多条时 show 会把「唯一项目」放进 context，这里也必须同样取，
		// 否则自定义模板里的 {project} 会拼出两句不同的文案 → 缓存不命中 → 回退机械音。
		const projects = [
			...new Set(ordered.map((item) => item.project).filter((value) => typeof value === "string" && value !== "")),
		];
		const focus =
			single === null
				? { headline: "", context: projects.length === 1 ? projects[0] : "" }
				: focusOf(single);
		const count = ordered.reduce((acc, item) => acc + Math.max(1, item.count), 0);
		return speechTextOf(this.config, {
			kind: top,
			label,
			headline: focus.headline,
			context: focus.context,
			detail: focus.verdictText ?? "",
			count,
		});
	}

	schedule() {
		if (this.timer !== null || this.flushing) return;
		this.timer = setTimeout(async () => {
			this.timer = null;
			this.flushing = true;
			try {
			// 预制语音 + 非简版：整句自然音放到后台合成（带缓存），不再阻塞弹卡。
			// 缓存命中时 soundFor 会直接带上 neuralFile；未命中时先按卡片落地、
			// 本轮走预置短音/系统朗读兜底，合成完成后写入缓存，下一句同样的提醒就能用上自然音。
			if (this.config.sound?.enabled === true && this.config.sound.source === "preset" && this.config.sound.phrase !== "auto") {
				try {
					const ordered = [...this.pending.values()].sort((a, b) => (SEVERITY[b.kind] ?? 0) - (SEVERITY[a.kind] ?? 0));
					if (ordered.length > 0) {
						const text = this.speechTextForBatch(ordered);
						// 命中缓存时不必再等；未命中则后台合成（不 await），弹卡立即继续。
						if (neuralCachedPath(this.config, text) === "") {
							Promise.resolve().then(() => ensureNeuralAudio(this.config, text)).catch(() => {});
						}
					}
				} catch { }
			}
			if (!this.disposed) this.flush();
			} finally {
				this.flushing = false;
				if (!this.disposed && this.pending.size > 0) this.schedule();
			}
		}, Math.max(0, this.config.mergeWindowMs));
		this.timer.unref?.();
	}

	/**
	 * 立即投递当前全部提醒。
	 * @returns {number} 投递条数
	 */
	flush() {
		// 手动 flush 或定时器到期都从这里走；先把挂着的定时器取消，
		// 否则紧接着 push 的新条目会被旧定时器提前投递。
		if (this.timer !== null) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (this.pending.size === 0) return 0;
		const items = [...this.pending.values()].sort((a, b) => (SEVERITY[b.kind] ?? 0) - (SEVERITY[a.kind] ?? 0));
		this.pending.clear();
		this.lastShown = items;
		// 弹窗失败不能把插件（乃至宿主的 turn）带崩；这里吞掉并记一条 warn。
		try {
			this.runner.show(items);
		} catch (error) {
			this.log("warn", `nudge: popup show failed: ${messageOf(error)}`);
		}
		return items.length;
	}

	/** 释放资源：清定时器 + 关弹窗。 */
	dispose() {
		this.disposed = true;
		if (this.timer !== null) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.pending.clear();
		this.runner.dispose();
	}
}

/**
 * 挂载插件：注册事件钩子，返回可手动释放的句柄（测试用）。
 * @param {any} ctx cordis 上下文
 * @param {object} rawConfig 部署配置
 * @param {{onStatus?: (status: object) => void, runner?: object, now?: () => Date}} [deps] 注入点
 * @returns {{center: AlertCenter, dispose: () => void}} 句柄
 */
export function createPlugin(ctx, rawConfig, deps = {}) {
	// 用实时视图而不是快照：设置界面改的 volatile 字段是就地生效的，插件不会重新 apply。
	const config = liveConfig(rawConfig);
	const log = makeLog(ctx);
	// nudge 自带设置页（浏览器半身 client.js 注册的「设置 → 提醒弹窗」），
	// 所以告诉设置服务别在「插件」页再自动生成一份重复表单。拿不到设置服务
	// （旧宿主、纯 node 自测）时静默跳过。
	let settingsApi = null;
	if (typeof ctx.inject === "function" && ctx.fiber !== undefined) {
		ctx.inject(["settings"], (child) => {
			// 记下来只为诊断（见下面 settings.configure 的注释）；卡片不再往配置里写东西。
			settingsApi = child.settings;
			child.effect(() => {
				// configure 只决定「插件」页要不要自动生成表单，失败不该影响提醒本身。
				// 它在 apply 阶段执行，抛出去会被 loader 判成 fatal load failure（2026-11-02 那次崩溃就是这一类）。
				try {
					child.settings.configure({ auto: false }, ctx.fiber);
				} catch (error) {
					log("debug", `nudge: settings.configure skipped: ${messageOf(error)}`);
				}
			});
		});
	}
	// 卡片是 powershell.exe + WPF 画的，插件只处理 Windows。package.json 的 os 字段
	// 只在安装期生效，开发态或容器里跑 selftest / 打包脚本时照样会被加载，所以这里
	// 直接不注册监听：否则每个回合都会 spawn 失败一次并刷一条 warn。
	if (process.platform !== "win32") {
		log("info", `nudge: 跳过 -- 只支持 Windows 通知（当前 ${process.platform}）`);
		return { center: null, dispose() {} };
	}
	const center = new AlertCenter(config, { log, onStatus: deps.onStatus, runner: deps.runner, now: deps.now });
	warmNeuralCache(config);
	// 预热常驻 helper：隐藏 WPF Application 启动 ~1.5s，之后每张卡直接走 stdin 复用同一 STA 线程。
	try { center.runner.startResident?.(); } catch {}
	/** 预览开关的轮询句柄；开起来之后一直跑，直到插件卸载 */
	let previewWatch = null;
	/** 上一次已经播过的试听时间戳，避免同一拍重复播。 */
	let lastSoundNonce = "";
	/**
	 * 预览卡的正文。原地重画与首次弹卡共用同一份，两边的版式才对得上。
	 * 时间取当下：真卡的右上角就是这个位置，空着会少一行导致版式对不上。
	 * @returns {object[]} 一条预览条目
	 */
	const previewPayload = () => [
		{
			kind: "completed",
			sessionId: "preview",
			title: PREVIEW_SAMPLE.title,
			project: PREVIEW_SAMPLE.project,
			detail: PREVIEW_SAMPLE.detail,
			at: center.time(),
			count: 1
		}
	];
	/**
	 * 预览卡多久看一眼配置。改一格设置到卡片重画，中间隔着「这一拍发现指纹变了 → 让旧卡收场
	 * （250ms 轮询）→ 下一拍起新卡（PowerShell 冷启动 ~560ms）」，所以一拍的长度直接叠在体感上：
	 * 1s 一拍时最坏 ~1.8s 才看到变化，看着像「不跟手」；400ms 一拍压到 ~1.2s。
	 * 代价是每秒多读两次配置（每次 ~20µs），可以忽略。
	 */
	const PREVIEW_WATCH_MS = 150;
	const startPreviewWatch = () => {
		if (previewWatch !== null) return;
		// 先把当前值当成「已经播过」：nonce 会随配置落盘，重启后如果拿它跟空串比，
		// 每次开机都会莫名其妙响一声。只有真正的变化才该出声。
		lastSoundNonce = String(config.sound?.previewNonce ?? "");
		previewWatch = setInterval(() => {
			try {
				const cfg = configSnapshot(config);
				// 试听：设置页写一个新时间戳，这里播一次。放在卡片逻辑之前，
				// 它和预览开关互不影响（试听不留卡片）。
				const nonce = String(cfg.sound?.previewNonce ?? "");
				if (nonce !== "" && nonce !== lastSoundNonce) {
					lastSoundNonce = nonce;
					void Promise.resolve(center.runner.playSoundOnly?.(previewPayload())).catch((error) => log("debug", "nudge: preview sound failed: " + messageOf(error)));
				}
				const wants = cfg.debugPreview === true;
				const running = center.runner.isPreviewing?.() === true;
				// 空闲态（预览关着且没有预览卡在跑）直接返回，不再每 400ms 做一次全配置 styleKeyOf JSON.stringify。
				if (!running && !wants) return;
				const styleKey = running ? styleKeyOf(cfg) : "";
				if (running && center.runner.previewStyleKey !== styleKey) {
					if (center.runner.refreshPreview?.(previewPayload()) !== true) center.runner.restartPreview?.();
				}
				if (wants && !running) {
				// 真实提醒占着 helper 槽位时绝不重弹预览，否则预览会在 3 秒冷却后用真卡槽位顶掉刚弹出的真提醒。
				if (center.runner.child !== null && center.runner.child !== undefined) return;
				// 刚被关掉（或者刚手动拖走）就等两秒，否则开关还开着时会连弹。
					if (Date.now() - (center.runner.previewEndedAt ?? 0) < 3000) return;
					center.runner.show(previewPayload(), { preview: true });
				} else if (!wants && running) {
					center.runner.stopPreview?.();
				}
			} catch (error) {
				log("warn", `nudge: preview watch failed: ${messageOf(error)}`);
			}
		}, PREVIEW_WATCH_MS);
		previewWatch.unref?.();
	};
	startPreviewWatch();
	/** @type {Map<string, string>} 会话标题缓存 */
	const titles = new Map();
	/** @type {Set<string>} 已上报失败的工具调用，避免重复 */
	const reportedToolCalls = new Set();

	/**
	 * 项目名：取会话工作目录的最后一段。卡片只需要一个能认出来的短名字，
	 * 不把完整路径带进弹窗。
	 * @param {any} session 会话对象
	 * @returns {string} 项目名
	 */
	const projectOf = (session) => {
		const cwd = session?.header?.cwd;
		if (typeof cwd !== 'string' || cwd === '') return '';
		const parts = cwd.split(/[\\/]+/).filter((part) => part !== '');
		return parts.length > 0 ? parts[parts.length - 1] : '';
	};

	const titleOf = (session, sessionId) => {
		const id = session?.header?.id ?? sessionId ?? session?.id ?? "unknown";
		const cached = titles.get(id);
		if (cached !== undefined && cached !== "") return cached;
		// 0.2.1 的 SessionHeader 没有 title 字段；标题由 sessionTitle 服务折叠事件得出。
		// 服务是可选依赖，且可能晚于本插件就绪，所以在需要时再取，不能 apply 时缓存 undefined。
		let live = "";
		try {
			live = ctx.get("sessionTitle")?.get?.(session)?.title ?? "";
		} catch {}
		if (typeof live === "string" && live !== "") {
			evictOldestHalf(titles, 400);
			titles.set(id, live);
			return live;
		}
		const inline = session?.header?.title;
		if (typeof inline === "string" && inline !== "") return inline;
		return String(id).slice(0, 8);
	};

	/**
	 * 一条会话事件的处理逻辑。外面那层 `ctx.on("session/event", …)` 只负责兜异常：
	 * 监听器抛错会冒到宿主的事件派发里，一个提醒插件没资格把别人的回合带崩。
	 * @param {any} session 会话
	 * @param {any} raw 事件
	 * @returns {void}
	 */
	const onSessionEvent = (session, raw) => {
		const type = raw?.type;
		const data = raw?.data ?? {};
		const header = session?.header;
		// 子代理的回合/工具错误会在父会话里汇总；单独弹一张只会制造噪音。
		if (header?.parentSession != null || Number(header?.delegationDepth) > 0) return;
		const sessionId = header?.id ?? "unknown";

		if (type === "session/title") {
			if (typeof data.title === "string" && data.title !== "") {
				// 标题缓存只用于显示，旧值没有价值：超过上限就整体丢掉，避免长期运行后无限增长。
				evictOldestHalf(titles, 400);
				titles.set(sessionId, data.title);
			}
			return;
		}

		if (type === "tool/result" && config.alertOnToolError) {
			const callId = data?.message?.source?.callId ?? data?.callId;
			// 失败标记在工具结果消息上；data.error 只在 HarnessError 时出现，
			// 不能拿它当唯一判据，否则普通工具失败会全部漏报。
			const failed = data?.message?.isError === true || data?.error !== undefined || data?.isError === true;
			// 回合还没跑完时的工具报错多半会被后面的步骤修掉：默认先攒着，只有这一回合
			// 真的以 error 结束才提醒，免得 AI 还在干活就先弹一张「执行失败」。
			if (failed && config.quietToolErrors === true) return;
			if (failed && typeof callId === "string" && !reportedToolCalls.has(callId)) {
				evictOldestHalf(reportedToolCalls, 400);
				reportedToolCalls.add(callId);
				center.push("failed", {
					sessionId,
					title: titleOf(session, sessionId),
					project: projectOf(session),
					detail: toolFailureDetail(data)
				});
			}
			return;
		}

		if (type !== "turn/end") return;
		const reason = data.reason ?? {};
		if (reason.kind === "error") {
			const error = reason.error ?? reason.failure ?? {};
			center.push("failed", {
				sessionId,
				title: titleOf(session, sessionId),
				project: projectOf(session),
				detail: String(error.message ?? error.code ?? "回合异常结束")
			});
			return;
		}
		if (reason.kind === "aborted") return;
		if (reason.kind === "blocked") {
			// blocked 是「本回合没有执行」：归档会话、过期 goal 等。它不是完成，
			// 也不一定需要用户立刻选择，用失败色比绿色完成更接近事实。
			center.push("failed", {
				sessionId,
				title: titleOf(session, sessionId),
				project: projectOf(session),
				detail: "回合被策略拦截"
			});
			return;
		}
		let detail = "回合已完成";
		if (reason.kind === "max-tokens") detail = "输出被长度上限截断";
		center.push("completed", {
			sessionId,
			title: titleOf(session, sessionId),
			project: projectOf(session),
			detail
		});
	};

	ctx.on("session/event", (session, raw) => {
		try {
			onSessionEvent(session, raw);
		} catch (error) {
			// 提醒插件出错只记一条 debug：这里抛出去会打断宿主的事件派发，
			// 而「没弹卡」远比「回合被插件带崩」可接受。
			log("debug", `nudge: session/event handler failed: ${messageOf(error)}`);
		}
	});

	if (ctx.get("approval") !== undefined) {
		ctx.on("approval/request", (request, next) => {
			try {
				center.push("needs_choice", {
					sessionId: request?.agent?.session?.header?.id ?? request?.agent?.id ?? "unknown",
					title: titleOf(request?.agent?.session, request?.agent?.id),
					project: projectOf(request?.agent?.session),
					// ApprovalRequest 的字段是 displayReason / reason / toolName，
					// 没有 command / title / description；旧字段保留给自定义渠道。
					detail: String(
						request?.displayReason ??
							request?.reason ??
							request?.title ??
							request?.command ??
							request?.description ??
							request?.toolName ??
							"等待你批准一个操作"
					)
				});
			} catch {}
			// next 不是函数时返回 undefined 也能让审批链继续走；直接 next() 会抛 TypeError，
			// 那等于把用户的审批流程砸在弹窗插件手里。
			return typeof next === "function" ? next() : undefined;
		});
	}

	const questions = ctx.get("userQuestions");
	// 包装 `ask` 只为「有人提问时弹一张卡」。这里用一个按服务对象索引的 WeakMap 做注册表，
	// 而不是在服务上打一个布尔标记：同一进程里本插件被 apply 两次（插件重载、或者包里
	// 列了两条）时，第二个实例不会再被「已包装」挡在外面什么都不弹；谁先卸载谁只摘掉
	// 自己那个通知器，最后一个走的人负责还原原函数。
	if (questions !== undefined && typeof questions.ask === "function") {
		const notifier = (request) => {
			try {
				const first = Array.isArray(request?.questions) ? request.questions[0] : request?.questions;
				center.push("needs_choice", {
					sessionId: request?.agent?.session?.header?.id ?? request?.agent?.id ?? "unknown",
					title: titleOf(request?.agent?.session, request?.agent?.id),
					project: projectOf(request?.agent?.session),
					detail: String(first?.header ?? first?.question ?? first?.title ?? "等待你回答问题")
				});
			} catch {}
		};
		/** @type {{original: Function, patched: Function, listeners: Set<Function>}} */
		let entry = questionPatches.get(questions);
		if (entry === undefined) {
			const original = questions.ask;
			const listeners = new Set();
			// 不是箭头函数：原实现可能依赖 this，转发时必须原样带过去。
			const patched = function patchedQuestionAsk(...args) {
				for (const listener of [...listeners]) {
					try {
						listener(args[0]);
					} catch {}
				}
				return original.apply(this, args);
			};
			entry = { original, patched, listeners };
			questionPatches.set(questions, entry);
			questions.ask = patched;
		}
		entry.listeners.add(notifier);
		ctx.effect?.(() => () => {
			const live = questionPatches.get(questions);
			if (live === undefined) return;
			live.listeners.delete(notifier);
			if (live.listeners.size > 0) return;
			// 只还原自己那层；被别人再包过（ask !== patched）就留着，别拆别人的。
			if (questions.ask === live.patched) questions.ask = live.original;
			questionPatches.delete(questions);
		});
	}

	const dispose = () => {
		if (previewWatch !== null) {
			clearInterval(previewWatch);
			previewWatch = null;
		}
		try {
			center.runner.stopPreview?.();
		} catch {}
		center.dispose();
	};
	ctx.effect?.(() => dispose);

	return { center, dispose };
}

/**
 * cordis 插件入口。
 * @param {any} ctx cordis 上下文
 * @param {object} rawConfig 部署配置
 */
export function apply(ctx, rawConfig) {
	// 顺手清掉上次被强杀留下的预览临时文件，别让它们在临时目录里堆成一片。
	pruneTempFiles();
	const handle = createPlugin(ctx, rawConfig);
	// 注册 cordis 服务供兄弟插件调用（dsh-guard 会探测 ctx.get("nudge")?.push(kind, detail)）。
	// cordis 的 provide 绑定当前 fiber 随卸载自动注销；没有 provide 的环境静默跳过。
	try {
		if (handle !== null && handle.center !== null) {
			if (typeof ctx.provide === "function") ctx.provide("nudge", handle.center);
			else if (typeof ctx.reflect?.provide === "function") ctx.reflect.provide("nudge", handle.center);
		}
	} catch {}
}

/**
 * 清掉上次没来得及删的预览临时文件。
 *
 * 卡片正常关掉时会连带删掉自己的停止标记（见 show 的 exit 回调），但宿主被强杀时
 * 那段代码来不及跑，临时目录里就会攒下一堆 dsh-nudge-preview-<pid>.txt。这里只删
 * 「对应进程已经不在了」的那些，活着的、以及自己的，一律不碰。1.4.0 之前的布局文件
 * （dsh-nudge-layout-<pid>.json）也一并收掉：那一套逐块排版已经没有了。
 * @returns {number} 删掉的文件数
 */
export function pruneTempFiles() {
	let names;
	try {
		names = readdirSync(tmpdir());
	} catch {
		return 0;
	}
	let removed = 0;
	for (const name of names) {
		const matched = /^dsh-nudge-(?:(?:preview|layout)-(\d+)\.(?:txt|json)|preview-payload-(\d+)\.json(?:\.tmp)?|payload-(\d+)-\d+(?:-\d+)?\.json)$/u.exec(name);
		if (matched === null) continue;
		const pid = Number(matched[1] || matched[2] || matched[3]);
		if (!Number.isInteger(pid) || pid === process.pid) continue;
		try {
		process.kill(pid, 0);
		continue;
		} catch (error) {
		// EPERM 只是无权探活（进程存在但权限更高/受保护），绝不是进程已死。
		if (error !== null && typeof error === "object" && error.code === "EPERM") continue;
		// 只有 ESRCH 等才真正说明进程不在了，这个文件是死的，删。
		}
		try {
			rmSync(join(tmpdir(), name), { force: true });
			removed += 1;
		} catch {}
	}
	return removed;
}

/**
 * helper 进程的工作目录。
 *
 * 不传 cwd 时子进程继承宿主的当前目录，而 Windows 上「进程的当前目录」是这个
 * 目录的一个句柄：只要卡片还活着，那个目录就删不掉、也换不了名（实测
 * Remove-Item 报「正由另一进程使用」）。DSH 升级要替换安装目录里的文件、装/卸
 * 脚本要动 profile 里的 node_modules，只要那一刻正好有卡片在显示就会失败，
 * 表现成「偶尔」出问题。所以给 helper 一个中立目录：弹窗脚本只用绝对路径
 * （$PSScriptRoot / %LOCALAPPDATA% / 传入的 -StopFile），不依赖当前目录。
 * @returns {string | undefined} 真实存在的临时目录；取不到就返回 undefined（沿用继承）
 */
function helperCwd() {
	try {
		const dir = tmpdir();
		return dir !== "" && existsSync(dir) ? dir : undefined;
	} catch {
		return undefined;
	}
}

function dsProcessName() {
	const base = process.execPath.split(/[\\/]/u).pop() ?? "";
	const stem = base.replace(/\.exe$/iu, "");
	// DSH 的 Host 是 Electron 的子进程（ELECTRON_RUN_AS_NODE），此时按产品名找窗口。
	if (stem === "" || /^(node|electron)$/iu.test(stem)) return "DeepSeek Harness";
	return stem;
}

/**
 * 构造一个 `(level, message)` 日志函数。
 * @param {any} ctx cordis 上下文
 * @returns {(level: string, message: string) => void} 日志函数
 */
function makeLog(ctx) {
	let logger;
	try {
		const base = ctx?.logger;
		logger = typeof base === "function" ? base.call(ctx, name) : base;
	} catch {
		logger = undefined;
	}
	return (level, message) => {
		const sink = logger?.[level] ?? logger?.info;
		if (typeof sink === "function") {
			try {
				sink.call(logger, message);
				return;
			} catch {}
		}
		if (level === "warn" || level === "error") console.warn(`[${name}] ${message}`);
	};
}

/**
 * 调试落盘文件的上限与保留份数：超过 5MB 就把当前文件改名成 `.1`（旧的 `.1` 直接丢），
 * 于是最多占 10MB。调试开关默认关着，但一旦开了就忘了关，无限追加迟早把盘写满。
 */
const DEBUG_DUMP_LIMIT = 5 * 1024 * 1024;

/**
 * 每个 `userQuestions` 服务对象上，本插件那层 `ask` 包装的注册表。
 * 用 WeakMap 而不是在服务对象上加属性：服务被回收就跟着走，也不会在别人的对象上留垃圾。
 * @type {WeakMap<object, {original: Function, patched: Function, listeners: Set<Function>}>}
 */
const questionPatches = new WeakMap();

/**
 * 命令行里最多塞多少字符的 base64 payload。Windows 整条命令行的上限是 32767，
 * 留给 ps1 路径、参数名和别的开关之后，payload 本身按 24000 算就很安全了。
 */
const PAYLOAD_ARG_LIMIT = 24000;

/**
 * 调试用：把每次要弹的 payload 追加成一行 JSON，便于事后核对「卡片上到底写了什么」。
 *
 * 只有设置了环境变量 `DSH_NUDGE_DEBUG_PAYLOAD`（任意非空值）才会动磁盘，
 * 落盘路径用 `DSH_NUDGE_DEBUG_FILE` 覆盖，默认是系统临时目录下的
 * `dsh-nudge-payloads.jsonl`。任何写入失败都只留一条 debug 日志，绝不影响弹卡。
 * @param {object} payload 卡片数据
 * @param {(level: string, message: string) => void} log 日志函数
 * @param {object} [config] 插件配置
 * @returns {void}
 */
function debugPayload(payload, log, config = {}) {
	// 插件配置（debugPayload / debugFile）与环境变量都能打开；配置里写了路径就用配置的。
	const on = config.debugPayload === true || Boolean(process.env.DSH_NUDGE_DEBUG_PAYLOAD);
	if (!on) return;
	const configured = typeof config.debugFile === "string" ? config.debugFile.trim() : "";
	const file = configured !== ""
		? configured
		: process.env.DSH_NUDGE_DEBUG_FILE || join(tmpdir(), "dsh-nudge-payloads.jsonl");
	try {
		// 轮转：超过上限就把当前文件挪成 `.1`（旧的 `.1` 覆盖掉），最多留 2 × 5MB。
		// 只在真的要写的时候 stat 一次，没开调试的路径上一个系统调用都不加。
		try {
			const size = statSync(file).size;
			if (size > DEBUG_DUMP_LIMIT) renameSync(file, `${file}.1`);
		} catch {
			// 文件不存在（第一次写）或挪不动：都继续写下去，调试功能不该因为轮转失败而停。
		}
		const line = JSON.stringify({ at: new Date().toISOString(), payload });
		appendFileSync(file, `${line}\n`, "utf8");
	} catch (error) {
		log("debug", `payload dump failed: ${messageOf(error)}`);
	}
}

/**
 * @param {unknown} error 任意异常
 * @returns {string} 可读消息
 */
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 一张卡片「看起来是什么样」的指纹：只有这几项变了才值得重画。
 * 停留秒数、静音时段这些改了重画也没意义，就别来回关开窗口。
 * @param {object} cfg 插件配置
 * @returns {string} 指纹
 */
/**
 * 检查自定义弹窗脚本路径是否在允许的根目录内。
 *
 * 允许：插件包目录（lib/ 的上级）与用户数据目录（%LOCALAPPDATA%\dsh-nudge）。
 * 越界的路径会被拒绝（回退包内默认脚本），避免导入的配置把任意脚本交给
 * `powershell.exe -File` 执行。留空表示用默认脚本；空白不算未配置。
 *
 * @param {string} value 配置里的路径
 * @returns {boolean} 是否允许（空串使用包内默认脚本，也允许）
 */
export function isPopupScriptAllowed(value) {
	if (value === "") return true;
	if (typeof value !== "string") return false;
	try {
		if (value.trim() === "") return false;
		if (value.includes("\0")) return false;
		const abs = resolve(value);
		const roots = [];
		const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
		roots.push(pkgRoot);
		const localApp = process.env.LOCALAPPDATA;
		if (typeof localApp === "string" && localApp !== "") roots.push(resolve(localApp, "dsh-nudge"));
		return roots.some((root) => abs === resolve(root) || abs.startsWith(resolve(root) + sep));
	} catch {
		return false;
	}
}

/**
 * 预制语音素材放在用户的数据目录里，**不随包分发**：音频由用户机器上的
 * `scripts/make-voice-presets.ps1` 生成（微软神经语音的音频不适合再分发）。
 * @returns {string} 素材根目录；取不到用户目录时返回空串（helper 会回落 TTS）
 */
export function presetVoiceDir() {
	const base = process.env.LOCALAPPDATA;
	if (typeof base !== "string" || base === "") return "";
	return join(base, "dsh-nudge", "voices");
}
/**
 * Neural (Edge) TTS, one natural voice reading the WHOLE sentence.
 * Audio is generated on this machine via dsh-voice and cached in %TEMP% by
 * text hash. Never bundled. Cache hit is sync; miss returns null and starts
 * an async synthesis so the NEXT identical reminder is instant.
 */
const neuralAudioCache = new Map();
const NEURAL_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天
const NEURAL_CACHE_MAX = 100; // 最多 100 段，防止任务名各异时无限堆积
function neuralIndexPath() { return join(tmpdir(), "dsh-nudge-voice-index.json"); }
/**
 * 启动时重建缓存索引，并淘汰过期 / 超限的音频文件。
 * 文件名只带 hash，无法反推文本，所以把 key→file 存进一个小索引文件。
 * @returns {{ loaded: number, removed: number }}
 */
function restoreNeuralCache() {
	const result = { loaded: 0, removed: 0 };
	let index = {};
	try {
		const text = readFileSync(neuralIndexPath(), "utf8");
		const parsed = JSON.parse(text);
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) index = parsed;
	} catch { return result; }
	// 按 mtime 从新到旧排序；过期的、文件已不在的、超上限的都删。
	const entries = Object.entries(index)
		.map(([key, file]) => ({ key, file: String(file) }))
		.filter((item) => typeof item.file === "string" && item.file.startsWith(tmpdir()))
		.map((item) => {
			try { return { ...item, mtime: statSync(item.file).mtimeMs }; } catch { return { ...item, mtime: 0 }; }
		})
		.sort((a, b) => b.mtime - a.mtime);
	const now = Date.now();
	const keep = {};
	for (const item of entries) {
		const tooOld = now - item.mtime > NEURAL_CACHE_TTL_MS;
		const excess = result.loaded >= NEURAL_CACHE_MAX;
		if (item.mtime === 0 || tooOld || excess) {
			try { rmSync(item.file, { force: true }); } catch { }
			result.removed += 1;
			continue;
		}
		neuralAudioCache.set(item.key, item.file);
		keep[item.key] = item.file;
		result.loaded += 1;
	}
	try { writeFileSync(neuralIndexPath(), JSON.stringify(keep), "utf8"); } catch { }
	return result;
}
/**
	 * 启动时预热：对三类基础文案先合成一次（fire-and-forget）。
	 * 重启后内存缓存是空的，首句提醒多半冷缓存 → 机械音；预热能明显提高首句命中自然音的概率。
	 * 任何失败都静默：预热只是优化，不该影响插件启动。
	 * @param {object} config 插件配置
	 */
export function warmNeuralCache(config) {
	if (config?.sound?.enabled !== true) return;
	if (config.sound.source !== "preset") return;
	const templates = [
		{ kind: "completed", label: "任务完成", headline: "", context: "", detail: "", count: 1 },
		{ kind: "needs_choice", label: "需要你选择", headline: "", context: "", detail: "", count: 1 },
		{ kind: "failed", label: "执行失败", headline: "", context: "", detail: "", count: 1 }
	];
	for (const probe of templates) {
		const text = speechTextOf(config, probe);
		if (text === "") continue;
		// 不 await：启动路径不该被网络卡住，失败也不出声。
		Promise.resolve()
			.then(() => ensureNeuralAudio(config, text))
			.catch(() => {});
	}
}

/** Persist the current cache index to disk (best effort). */
/**
	 * 运行时把内存缓存压回上限：Map 只增不减的话，长时间高频不同文案会缓慢涨。
	 * 按插入顺序淘汰最旧的**已完成**条目（跳过还在合成的 Promise），并删掉对应文件。
	 * @returns {number} 淘汰条数
	 */
function trimNeuralCache() {
	if (neuralAudioCache.size <= NEURAL_CACHE_MAX) return 0;
	let removed = 0;
	for (const [key, file] of neuralAudioCache) {
		if (neuralAudioCache.size <= NEURAL_CACHE_MAX) break;
		// 还在合成的 Promise 不动：删了会让正在等它的调用拿到空结果。
		if (typeof file !== "string" || file === "") continue;
		neuralAudioCache.delete(key);
		try {
			rmSync(file, { force: true });
		} catch {
			// 文件可能正被播放：删不掉就留着，下次再收。
		}
		removed += 1;
	}
	if (removed > 0) saveNeuralIndex();
	return removed;
}

function saveNeuralIndex() {
	const index = {};
	for (const [key, file] of neuralAudioCache) {
		if (typeof file === "string" && file !== "") index[key] = file;
	}
	try { writeFileSync(neuralIndexPath(), JSON.stringify(index), "utf8"); } catch { }
}

restoreNeuralCache();

/**
 * @param {object} config plugin config
 * @returns {string} edge-tts voice id for the chosen preset
 */
function presetEdgeVoice(config) {
	const map = { xiaoxiao: "zh-CN-XiaoxiaoNeural", yunxi: "zh-CN-YunxiNeural", xiaoyi: "zh-CN-XiaoyiNeural" };
	return map[config?.sound?.presetVoice] ?? "zh-CN-XiaoxiaoNeural";
}
function neuralCacheKey(voice, text) { return voice + "|" + text; }
/**
 * Load dsh-voice from the profile (module name first, then known paths).
 * @returns {Promise<object>} module exposing synthesizeSpeech()
 */
function loadEdgeTts() {
	return import("dsh-voice").catch(async () => {
		const candidates = [];
		try {
			const here = fileURLToPath(import.meta.url);
			candidates.push(join(dirname(here), "..", "node_modules", "dsh-voice", "lib", "index.js"));
			candidates.push(join(dirname(here), "node_modules", "dsh-voice", "lib", "index.js"));
		} catch { }
		const home = homedir();
		candidates.push(join(home, ".dsh", "profiles", "desktop", "node_modules", "dsh-voice", "lib", "index.js"));
		if (process.env.DSH_HOME) {
			candidates.push(join(process.env.DSH_HOME, "profiles", "desktop", "node_modules", "dsh-voice", "lib", "index.js"));
		}
		for (const file of candidates) {
			try { if (existsSync(file)) return import(pathToFileURL(file).href); } catch { }
		}
		throw new Error("dsh-voice not available");
	});
}
/** Resolve a cached audio path for this exact sentence (sync, no synthesis). */
function neuralCachedPath(config, text) {
	const key = neuralCacheKey(presetEdgeVoice(config), text);
	const hit = neuralAudioCache.get(key);
	return hit && existsSync(hit) ? hit : "";
}
/**
 * Ensure audio for a sentence exists; awaits synthesis on a cache miss.
 * Best effort: on any failure returns '' and the caller falls back to system TTS.
 * @returns {Promise<string>} mp3 path, or '' if synthesis is unavailable
 */
/** 合成最多让弹卡等多久：网络慢时宁可多等，也要拿到自然音；只有极端超时才退回机械音 12 秒。 */
const NEURAL_SYNTH_WAIT_MS = 6000;
/**
 * 带等待上限的合成。超时先返回 ''（本轮用系统朗读），后台合成继续跑，
 * 同一句下次就能命中缓存——卡片永远不会为了等语音而迟到。
 * @param {object} config plugin config
 * @param {string} text sentence
 * @param {number} [ms] max wait
 * @returns {Promise<string>} mp3 path or ''
 */
async function ensureNeuralAudioWithin(config, text, ms = NEURAL_SYNTH_WAIT_MS) {
	try {
		let timer = null;
		const timeout = new Promise((resolve) => {
			// 不 unref：这个计时器就是「最多等多久」的保证，不能因为进程空闲就不触发。
			timer = setTimeout(() => resolve(""), Math.max(0, ms));
		});
		const result = await Promise.race([ensureNeuralAudio(config, text), timeout]);
		if (timer !== null) clearTimeout(timer);
		return typeof result === "string" ? result : "";
	} catch {
		return "";
	}
}

async function ensureNeuralAudio(config, text) {
	const cached = neuralCachedPath(config, text);
	if (cached !== "") return cached;
	const voice = presetEdgeVoice(config);
	const key = neuralCacheKey(voice, text);
	const pending = neuralAudioCache.get(key);
	if (pending && typeof pending.then === "function") return pending;
	const job = loadEdgeTts()
		.then((mod) => mod.synthesizeSpeech({ text, voice, rate: "+0%", pitch: "+0Hz" }, undefined, 12000))
		.then((buf) => {
			if (!buf || buf.length === 0) throw new Error("empty audio");
			let hash = 2166136261;
			for (let i = 0; i < key.length; i += 1) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619) >>> 0;
			const file = join(tmpdir(), `dsh-nudge-voice-${hash.toString(36)}.mp3`);
			writeFileSync(file, buf);
			neuralAudioCache.set(key, file);
			saveNeuralIndex();
			trimNeuralCache();
			return file;
		})
		.catch(() => { neuralAudioCache.delete(key); return ""; });
	neuralAudioCache.set(key, job);
	return job;
}

function styleKeyOf(cfg) {
	return JSON.stringify({
		theme: cfg.theme,
		typography: cfg.typography ?? {},
		visible: cfg.visible ?? {},
		anchor: cfg.anchor,
		width: cfg.width,
		cardColor: cfg.cardColor,
		accentColor: cfg.accentColor,
		// 点击行为改了，卡片上那行小字和「点下去会怎样」就变了：值得重画一张。
		clickToFocus: cfg.clickToFocus,
		clickThrough: cfg.clickThrough,
		// 语音设置也算「外观」：预览卡重画时会重新念一遍，改语音/语速/音量当场就能听到。
		// 但 previewNonce 是「试听」信号，不是外观：把它算进指纹的话，点一次试听会让
		// 预览卡跟着重画并再念一遍，两段声音互相打断。
		sound: {
			enabled: cfg.sound?.enabled,
			source: cfg.sound?.source,
			presetVoice: cfg.sound?.presetVoice,
			phrase: cfg.sound?.phrase,
			template: cfg.sound?.template,
			file: cfg.sound?.file,
			voice: cfg.sound?.voice,
			rate: cfg.sound?.rate,
			volume: cfg.sound?.volume,
			maxChars: cfg.sound?.maxChars
		}
	});
}
