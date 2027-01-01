// dsh-nudge 的浏览器半身：只注册一个「设置 → 提醒弹窗」页面。
//
// 卡片本身是 Host 侧 powershell 画的，这里不碰渲染进程 UI；这个 bundle 唯一的
// 职责是给 nudge 的配置提供一个自己的设置页（不依赖「插件」页里的自动表单）。
//
// 加载协议见 @deepseek-ai/dsh-client-modules：脚本只注册 factory，模块体在被
// 物化时才跑；require 只能解析共享模块表里的包（react / react-dom 等）。
window.__ModuleLoader__.load({
	id: "dsh-nudge",
	factory: (require) => {
		const module = { exports: {} };
		const exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const React = require("react");
		const h = React.createElement;

		const ENTRY = "nudge";
		const FONT_ROLES = [
["title", "标题", "顶行左侧的状态标题（如「任务完成」）"],
["project", "项目名", "顶行跟在状态后面的项目名，或清单里任务下方的项目"],
["task", "任务名", "卡片主角：单卡的大标题任务名、清单每行第一行"],
["reason", "原因", "原因牌里跟在状态词后面的具体原因"],
["status", "状态词", "原因牌里的小胶囊 / 清单右侧的「完成 / 失败」"],
			["time", "时间", "右上角和每条右侧的时刻"],
			["more", "展开提示", "「还有 N 条未展开」"],
			["footer", "底部提示", "「点击卡片回到 DeepSeek Harness」"],
		];
		const SECTION = "settings.section";
		const ORDER = 20;
	const PANEL_REVISION = "2026-12-31.3";
	/**
	 */
	const NAV_GROUPS = [
		["preview", "预览"],
		["type", "文字"],
		["card", "卡片"],
		["place", "位置"],
		["basic", "提醒"],
		["click", "点击"],
		["voice", "语音"],
		["when", "时机"],
		["merge", "合并"],
		["debug", "调试"],
	];

		const STYLE = [
	".dsh-nudge-roles{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}",
	".dsh-nudge-role{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));background:transparent;color:inherit;font:inherit;cursor:pointer}",
	".dsh-nudge-role[data-on=\"1\"]{border-color:var(--dsw-alias-border-l1,#888);background:var(--dsw-alias-bg-l2,rgba(127,127,127,.14))}",
	".dsh-nudge-role:disabled{opacity:.5;cursor:not-allowed}",
	".dsh-nudge-rolename{font-size:12px;line-height:1.4}",
	".dsh-nudge-rolesize{font-size:11px;line-height:1.4;opacity:.65;font-variant-numeric:tabular-nums}",
	".dsh-nudge-parts{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:8px}",
	".dsh-nudge-partslabel{font-size:11px;opacity:.65;margin-right:2px}",
			".dsh-nudge-settings{max-width:820px;display:flex;flex-direction:column;gap:12px;color:var(--dsw-alias-label-primary)}",
			".dsh-nudge-settings h2{margin:0;font-size:18px;font-weight:600}",
			".dsh-nudge-intro{margin:0;font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-tertiary)}",
			".dsh-nudge-group{display:flex;flex-direction:column;gap:0;border:0.5px solid var(--dsw-alias-border-l2);border-radius:12px;padding:0 16px 4px;scroll-margin-top:52px}",
			".dsh-nudge-group-title{margin:0;flex:1;font-size:13px;font-weight:600;line-height:20px;letter-spacing:0;color:var(--dsw-alias-label-primary)}",
			".dsh-nudge-group-head{display:flex;align-items:center;gap:12px;padding:10px 0 7px;border-bottom:0.5px solid var(--dsw-alias-border-l2);position:sticky;top:38px;z-index:1;background:var(--dsw-alias-bg-l1)}",
			".dsh-nudge-group-head .dsh-nudge-actions{padding:0;margin:0}",
			".dsh-nudge-group-head .dsh-nudge-btn{font-size:12px;line-height:16px;padding:2px 9px;border-radius:6px;opacity:.8}",
			".dsh-nudge-group-head .dsh-nudge-btn:hover:not(:disabled){opacity:1}",
			".dsh-nudge-group-head .dsh-nudge-group-toggle{margin:0;flex:1}",
			".dsh-nudge-group .dsh-nudge-intro{padding:7px 0 1px}",
			".dsh-nudge-row{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:14px;padding:6px 0;border-top:0.5px solid var(--dsw-alias-border-l2)}",
			".dsh-nudge-row[data-muted=\"1\"] .dsh-nudge-label{opacity:.6}",
			".dsh-nudge-row[data-muted=\"1\"] .dsh-nudge-hint{color:var(--dsw-alias-state-business-primary);opacity:.85}",
			".dsh-nudge-group-head + .dsh-nudge-row{border-top:0}",
			".dsh-nudge-text{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}",
			".dsh-nudge-label{font-size:13px;line-height:20px}",
			".dsh-nudge-hint{font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary)}",
			".dsh-nudge-input-wide{width:260px}",
			".dsh-nudge-input{width:110px;flex:none;font:inherit;font-size:13px;padding:5px 8px;border-radius:7px;border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-l2);color:var(--dsw-alias-label-primary)}",
			".dsh-nudge-areas{width:260px;flex:none;font:inherit;font-size:13px;line-height:20px;padding:6px 8px;border-radius:7px;border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-l2);color:var(--dsw-alias-label-primary);resize:vertical;min-height:64px}",
			".dsh-nudge-switch{flex:none;width:36px;height:20px;margin:0;cursor:pointer;accent-color:var(--dsw-alias-state-business-primary)}",
			".dsh-nudge-warn{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
	".dsh-nudge-group-toggle{margin:10px 0 2px;padding:0;border:0;background:none;font:inherit;font-size:12px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-tertiary);cursor:pointer;text-align:left}",
	".dsh-nudge-group-toggle:hover{color:var(--dsw-alias-label-primary)}",
	".dsh-nudge-group-toggle[data-on=\"1\"]{color:var(--dsw-alias-label-primary)}",
			".dsh-nudge-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}",
			".dsh-nudge-card{position:relative;display:block;width:384px;max-width:100%;box-sizing:border-box;border-radius:14px;border:1px solid var(--dsw-alias-border-l2);background:linear-gradient(180deg,#FFFFFF 0%,#F4F6FA 100%);color:#0F172A;font-family:'Microsoft YaHei UI','Microsoft YaHei','Segoe UI',Arial,sans-serif;line-height:1.25;padding:0;box-shadow:0 14px 28px rgba(8,12,22,.16)}",
			".dsh-nudge-card-body{display:flex;flex-direction:column;padding:16px 20px 8px;min-width:0}",
			/* 关掉上面的块之后，顶上那块不该再带着自己的上边距（真卡里是同一个规则，见 popup.ps1 的 $firstCarrier）。 */
			".dsh-nudge-card-body > *:first-child{margin-top:0}",
			".dsh-nudge-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:0;min-height:22px}",
			".dsh-nudge-card-headleft{display:flex;align-items:center;min-width:0;flex:1}",
			".dsh-nudge-card-badge{width:18px;height:18px;flex:none;display:inline-flex;align-items:center;justify-content:center;margin-right:6px}",
			".dsh-nudge-card-count{margin-left:6px;border-radius:7px;background:rgba(128,138,156,.16);padding:0 6px;font-size:11px;font-weight:600;line-height:16px;opacity:.85}",
			".dsh-nudge-card-ctx{display:inline-flex;align-items:center;min-width:0;flex:1;margin-left:12px}",
			".dsh-nudge-card-ctxsep{width:1px;height:11px;background:rgba(148,163,184,.28);margin-right:10px;flex:none}",
			".dsh-nudge-card-task{display:flex;align-items:baseline;margin-top:8px;line-height:24px}",
			".dsh-nudge-card-plate{margin-top:12px;border-radius:8px;padding:9px 12px 9px 10px;background:rgba(16,185,129,.07);border:1px solid rgba(16,185,129,.14);display:flex;align-items:stretch;gap:10px}",
			".dsh-nudge-card-spine{width:3px;border-radius:1.5px;background:#6EE7B7;align-self:stretch;flex:none}",
			".dsh-nudge-card-tag{display:inline-flex;align-items:center;height:20px;padding:0 6px;border-radius:5px;font-weight:600;font-size:11px;line-height:15px;margin-right:9px;flex:none}",
			".dsh-nudge-card-platereason{display:block;min-width:0;flex:1;line-height:20px}",
			".dsh-nudge-card-rule{height:1px;margin:0;background:var(--dsw-alias-border-l2)}",
			".dsh-nudge-miniitems{margin-top:12px;display:flex;flex-direction:column}",
			".dsh-nudge-minirow{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}",
			".dsh-nudge-minileft{display:flex;align-items:flex-start;min-width:0;flex:1}",
			".dsh-nudge-minidot{width:6px;height:6px;border-radius:50%;flex:none;margin:8px 8px 0 0}",
			".dsh-nudge-miniproj{font-size:12px;font-weight:400;line-height:18px;margin-top:3px}",
			".dsh-nudge-minitask{font-size:14px;font-weight:600;line-height:22px}",
			".dsh-nudge-miniright{display:flex;flex-direction:column;align-items:flex-end;flex:none;gap:4px;margin-left:10px}",
			".dsh-nudge-minichip{border-radius:5px;padding:0 6px;height:20px;display:inline-flex;align-items:center;font-size:11px;font-weight:600;line-height:16px;background:rgba(245,158,11,.16);color:#92400E;border:1px solid rgba(245,158,11,.2)}",
			".dsh-nudge-card-more{display:flex;align-items:center;margin-top:8px}",
			".dsh-nudge-card-footer{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:4px;padding-top:4px;line-height:12px;border-top:1px solid var(--dsw-alias-border-l2)}",
			".dsh-nudge-card-dwell{width:24px;height:2px;flex:none;border-radius:1px;background:rgba(128,138,156,.22);overflow:hidden}",
			".dsh-nudge-card-dwellfill{height:2px;width:68%;border-radius:1px;background:#F59E0B}",
			".dsh-nudge-card-bar{display:flex;align-items:center;gap:10px;padding:0;margin-top:10px;border-top:0}",
				".dsh-nudge-card-bar-space{flex:1}",
				".dsh-nudge-card-bar .dsh-nudge-btn{font-size:10.5px;padding:3px 8px;border-radius:6px;border:0.5px solid color-mix(in srgb,currentColor 20%,transparent);background:transparent;color:inherit;cursor:pointer;white-space:nowrap}",
				".dsh-nudge-card-bar .dsh-nudge-btn:hover:not(:disabled){background:color-mix(in srgb,currentColor 8%,transparent)}",
				".dsh-nudge-card-bar .dsh-nudge-btn:disabled{opacity:.45;cursor:not-allowed}",
			".dsh-nudge-card-hit{padding:0 2px;margin:0 -2px;border-radius:4px;cursor:pointer;border:0.5px solid transparent;white-space:pre-wrap}",
			".dsh-nudge-card-hit:hover{background:var(--dsw-alias-bg-l2)}",
			".dsh-nudge-card-hit[data-on=\"1\"]{border-color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);box-shadow:0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 24%, transparent)}",
	".dsh-nudge-focusline{margin:10px 0 0;font-size:12px;line-height:1.5;opacity:.85}",
	".dsh-nudge-focusline b{font-weight:600;color:var(--dsw-alias-state-business-primary)}",
	".dsh-nudge-roles .dsh-nudge-role[data-on=\"1\"]{border-color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent);color:var(--dsw-alias-state-business-primary)}",
			".dsh-nudge-actions{display:flex;gap:8px;flex-wrap:wrap;padding:6px 0 10px}",
			".dsh-nudge-btn{font:inherit;font-size:13px;line-height:18px;padding:6px 12px;border-radius:8px;cursor:pointer;border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-l2);color:var(--dsw-alias-label-primary)}",
			".dsh-nudge-btn:hover:not(:disabled){border-color:var(--dsw-alias-state-business-primary)}",
			".dsh-nudge-btn:disabled{opacity:.5;cursor:not-allowed}",
			".dsh-nudge-btn[data-on=\"1\"]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}",
			".dsh-nudge-applybar{position:sticky;bottom:0;z-index:2;display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:10px 14px;border-radius:10px;border:0.5px solid var(--dsw-alias-state-business-primary);background:var(--dsw-alias-bg-l1);box-shadow:0 2px 12px rgba(0,0,0,.12)}",
			".dsh-nudge-applytext{flex:1;font-size:13px;line-height:20px}",
			".dsh-nudge-applyerror{flex-basis:100%;margin:0}",

			".dsh-nudge-applywhere{display:flex;align-items:center;flex-wrap:wrap;font-size:12px;line-height:18px;opacity:.75}",
			".dsh-nudge-applysep{opacity:.6}",
			".dsh-nudge-applylink{padding:0;border:0;background:none;font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-state-business-primary);cursor:pointer;text-decoration:underline;text-underline-offset:2px}",
			".dsh-nudge-applylink:hover{opacity:.8}",
			".dsh-nudge-applybar[data-dirty=\"0\"]{border-color:var(--dsw-alias-border-l2);box-shadow:none}",
			".dsh-nudge-resetall{display:flex;align-items:center;gap:10px;padding:2px 0 6px}",
			".dsh-nudge-resetall .dsh-nudge-btn[data-armed=\"1\"]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}",
			".dsh-nudge-group[data-dirty=\"1\"]{border-color:var(--dsw-alias-state-business-primary)}",
			".dsh-nudge-group[data-dirty=\"1\"] .dsh-nudge-group-title::after{content:\" ·\";color:var(--dsw-alias-state-business-primary)}",
			".dsh-nudge-nav{position:sticky;top:0;z-index:3;display:flex;flex-wrap:wrap;gap:6px;margin:0;padding:6px 0;background:var(--dsw-alias-bg-l1)}",
			".dsh-nudge-navbtn{font:inherit;font-size:12px;line-height:18px;padding:3px 10px;border-radius:999px;cursor:pointer;border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-l2);color:var(--dsw-alias-label-tertiary)}",
			".dsh-nudge-navbtn:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-state-business-primary)}",
			".dsh-nudge-navbtn[data-on=\"1\"]{color:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent)}",
			".dsh-nudge-status{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
			".dsh-nudge-stamp{margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);opacity:.75}",
			".dsh-nudge-swatches{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 0 4px}",
			".dsh-nudge-swatch{display:inline-flex;align-items:center;padding:3px 4px;border-radius:999px}",
			".dsh-nudge-swatch:hover{border-color:var(--dsw-alias-state-business-primary)}",
			".dsh-nudge-swatch[data-on=\"1\"]{border-color:var(--dsw-alias-state-business-primary);box-shadow:inset 0 0 0 1px var(--dsw-alias-state-business-primary)}",
			".dsh-nudge-swatchdot{width:10px;height:10px;border-radius:50%;border:0.5px solid var(--dsw-alias-border-l2);flex:none}",
	".dsh-nudge-block{display:flex;flex-direction:column;gap:0;padding:6px 0;border-top:0.5px solid var(--dsw-alias-border-l2)}",
	".dsh-nudge-anchors{display:grid;grid-template-columns:repeat(3,58px);gap:6px;margin-top:6px}",
	".dsh-nudge-anchor{position:relative;height:38px;padding:0;border-radius:8px;cursor:pointer;border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-l2);color:var(--dsw-alias-label-primary)}",
	".dsh-nudge-anchor:hover{border-color:var(--dsw-alias-state-business-primary)}",
	".dsh-nudge-anchor[data-on=\"1\"]{border-color:var(--dsw-alias-state-business-primary);box-shadow:inset 0 0 0 1px var(--dsw-alias-state-business-primary)}",
	".dsh-nudge-anchor:disabled{cursor:default;opacity:.6}",
	".dsh-nudge-anchorbar{position:absolute;width:18px;height:11px;border-radius:3px;background:currentColor;opacity:.5}",
	".dsh-nudge-anchor[data-on=\"1\"] .dsh-nudge-anchorbar{background:var(--dsw-alias-state-business-primary);opacity:.9}",
	".dsh-nudge-anchor[data-anchor$=\"-left\"] .dsh-nudge-anchorbar{left:5px}",
	".dsh-nudge-anchor[data-anchor$=\"-right\"] .dsh-nudge-anchorbar{right:5px}",
	".dsh-nudge-anchor[data-anchor$=\"-center\"] .dsh-nudge-anchorbar,.dsh-nudge-anchor[data-anchor=\"center\"] .dsh-nudge-anchorbar{left:50%;margin-left:-9px}",
	".dsh-nudge-anchor[data-anchor^=\"top\"] .dsh-nudge-anchorbar{top:5px}",
	".dsh-nudge-anchor[data-anchor^=\"bottom\"] .dsh-nudge-anchorbar{bottom:5px}",
	".dsh-nudge-anchor[data-anchor^=\"middle\"] .dsh-nudge-anchorbar,.dsh-nudge-anchor[data-anchor=\"center\"] .dsh-nudge-anchorbar{top:50%;margin-top:-5px}",
			"@media (max-width:680px){.dsh-nudge-row{grid-template-columns:minmax(0,1fr);row-gap:6px}.dsh-nudge-areas{width:100%}}",
		].join("");

		function ensureStyle() {
			if (typeof document === "undefined") return;
			if (document.querySelector("style[data-dsh-nudge-settings]") !== null) return;
			const tag = document.createElement("style");
			tag.dataset.dshNudgeSettings = "";
			tag.textContent = STYLE;
			document.head.appendChild(tag);
		}

		/**
		 * @param {object} value 配置对象
		 * @param {string} key 形如 `kinds.completed`
		 */
		function readField(value, key) {
			let current = value;
			for (const part of key.split(".")) {
				if (current === undefined || current === null) return undefined;
				current = current[part];
			}
			return current;
		}

		/**
		 */
		function mergeDeep(base, patch) {
			if (patch === undefined) return base;
			const isPlain = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
			if (!isPlain(base) || !isPlain(patch)) return patch;
			const merged = { ...base };
			for (const [key, next] of Object.entries(patch)) merged[key] = mergeDeep(base[key], next);
			return merged;
		}

		/**
		 * @param {object} value 配置对象
		 * @param {string} key 字段路径
		 */
		function sameField(value, key, next) {
			return JSON.stringify(readField(value, key)) === JSON.stringify(next);
		}

		/**
		 * @param {{label: string, hint?: string, checked: boolean, disabled: boolean, onChange: (next: boolean) => void}} props 行属性
		 */
		/**
 * @param {object} props 组件属性
 */
function AnchorGrid(props) {
	return h(
		"div",
		{ className: "dsh-nudge-anchors", role: "group", "aria-label": "卡片落点" },
		ANCHOR_CELLS.map((cell) =>
			h(
				"button",
				{
					key: cell.id,
					type: "button",
					className: "dsh-nudge-anchor",
					"data-anchor": cell.id,
					"data-on": props.value === cell.id ? "1" : "0",
					disabled: props.disabled,
					title: cell.hint,
					onClick: () => props.onPick(cell.id),
				},
				[h("span", { key: "bar", className: "dsh-nudge-anchorbar" })],
			),
		),
	);
}

/**
 * @param {object} props 组件属性
 */
function ColorSwatches(props) {
	return h(
		"div",
		{ className: "dsh-nudge-swatches" },
		COLOR_CHOICES.map(([value, name]) =>
			h(
				"button",
				{
					key: value === "" ? "auto" : value,
					type: "button",
					className: "dsh-nudge-swatch",
					"data-swatch": value === "" ? "auto" : value,
					"data-on": props.value === value ? "1" : "0",
					disabled: props.disabled,
					onClick: () => props.onPick(value),
					title: value === "" ? "不指定颜色，跟着主题走" : name + " " + value,
				},
				[
					h("span", { key: "dot", className: "dsh-nudge-swatchdot", style: { background: value === "" ? "transparent" : value } }),
				],
			),
		),
	);
}

function SwitchRow(props) {
			return h("div", { className: "dsh-nudge-row", "data-muted": props.muted === true ? "1" : "0" }, [
				h("div", { className: "dsh-nudge-text", key: "text" }, [
					h("span", { className: "dsh-nudge-label", key: "label" }, props.label),
					props.hint === undefined ? null : h("span", { className: "dsh-nudge-hint", key: "hint" }, props.hint),
				]),
				h("input", {
					key: "switch",
					className: "dsh-nudge-switch",
					type: "checkbox",
					checked: props.checked === true,
					disabled: props.disabled,
					"aria-label": props.label,
					onChange: (event) => props.onChange(event.target.checked === true),
				}),
			]);
		}

		/**
		 * @param {{label: string, hint?: string, value: number, min: number, max: number, step?: number, disabled: boolean, onCommit: (next: number) => void}} props 行属性
		 */
		function NumberRow(props) {
			const [draft, setDraft] = React.useState(String(props.value));
			React.useEffect(() => setDraft(String(props.value)), [props.value]);
			const commit = () => {
				if (String(draft).trim() === "") {
					setDraft(String(props.value));
					return;
				}
				const next = Number(draft);
				if (!Number.isFinite(next)) {
					setDraft(String(props.value));
					return;
				}
				const clamped = Math.min(props.max, Math.max(props.min, Math.round(next * 1000) / 1000));
				setDraft(String(clamped));
				if (clamped !== props.value) props.onCommit(clamped);
			};
			return h("div", { className: "dsh-nudge-row" }, [
				h("div", { className: "dsh-nudge-text", key: "text" }, [
					h("span", { className: "dsh-nudge-label", key: "label" }, props.label),
					props.hint === undefined ? null : h("span", { className: "dsh-nudge-hint", key: "hint" }, props.hint),
				]),
				h("input", {
					key: "input",
					className: "dsh-nudge-input",
					type: "number",
					value: draft,
					min: props.min,
					max: props.max,
					step: props.step === undefined ? 1 : props.step,
					disabled: props.disabled,
					"aria-label": props.label,
					onChange: (event) => setDraft(event.target.value),
					onBlur: commit,
					onKeyDown: (event) => {
						if (event.key === "Enter") {
							event.preventDefault();
							commit();
							return;
						}
						if (event.key === "Escape") {
							event.preventDefault();
							setDraft(String(props.value));
						}
					},
				}),
			]);
		}

		/**
		 * @param {{label: string, hint?: string, value: string, options: {value: string, label: string}[], disabled: boolean, onChange: (next: string) => void}} props 行属性
		 */
		function SelectRow(props) {
			return h("div", { className: "dsh-nudge-row" }, [
				h("div", { className: "dsh-nudge-text", key: "text" }, [
					h("span", { className: "dsh-nudge-label", key: "label" }, props.label),
					props.hint === undefined ? null : h("span", { className: "dsh-nudge-hint", key: "hint" }, props.hint),
				]),
				h(
					"select",
					{
						key: "select",
						className: props.wide === true ? "dsh-nudge-input dsh-nudge-input-wide" : "dsh-nudge-input",
						value: props.value,
						disabled: props.disabled,
						"aria-label": props.label,
						onChange: (event) => props.onChange(event.target.value),
					},
					props.options.map((option) => h("option", { key: option.value, value: option.value }, option.label)),
				),
			]);
		}

		/**
		 * @param {{label: string, hint?: string, value: string, placeholder?: string, disabled: boolean, onCommit: (next: string) => void}} props 行属性
		 */
		function TextRow(props) {
			const [draft, setDraft] = React.useState(props.value);
			React.useEffect(() => setDraft(props.value), [props.value]);
			return h("div", { className: "dsh-nudge-row" }, [
				h("div", { className: "dsh-nudge-text", key: "text" }, [
					h("span", { className: "dsh-nudge-label", key: "label" }, props.label),
					props.hint === undefined ? null : h("span", { className: "dsh-nudge-hint", key: "hint" }, props.hint),
				]),
				h("input", {
					key: "input",
					className: "dsh-nudge-input",
					type: "text",
					value: draft,
					placeholder: props.placeholder,
					disabled: props.disabled,
					"aria-label": props.label,
					onChange: (event) => setDraft(event.target.value),
					onBlur: () => {
						if (draft !== props.value) props.onCommit(draft);
					},
					onKeyDown: (event) => {
						if (event.key === "Enter") {
							event.preventDefault();
							if (draft !== props.value) props.onCommit(draft);
							return;
						}
						if (event.key === "Escape") {
							event.preventDefault();
							setDraft(props.value);
						}
					},
				}),
			]);
		}

		/**
		 * @param {{label: string, hint?: string, value: string[], placeholder?: string, disabled: boolean, onCommit: (next: string[]) => void}} props 行属性
		 */
		function LinesRow(props) {
			const joined = props.value.join("\n");
			const [draft, setDraft] = React.useState(joined);
			React.useEffect(() => setDraft(joined), [joined]);
			const commit = () => {
				const next = draft
					.split(/\r?\n/u)
					.map((line) => line.trim())
					.filter((line) => line.length > 0);
				if (next.join("\n") !== joined) props.onCommit(next);
			};
			return h("div", { className: "dsh-nudge-row" }, [
				h("div", { className: "dsh-nudge-text", key: "text" }, [
					h("span", { className: "dsh-nudge-label", key: "label" }, props.label),
					props.hint === undefined ? null : h("span", { className: "dsh-nudge-hint", key: "hint" }, props.hint),
				]),
				h("textarea", {
					key: "areas",
					className: "dsh-nudge-areas",
					value: draft,
					placeholder: props.placeholder,
					disabled: props.disabled,
					"aria-label": props.label,
					onChange: (event) => setDraft(event.target.value),
					onBlur: commit,
				}),
			]);
		}

		/**
		 * @param {{getSnapshot: () => object, subscribe: (listener: () => void) => () => void}} form 配置表单
		 * @returns {object} 表单快照
		 */
		function useConfigSnapshot(form) {
			const usable = form !== undefined && form !== null && typeof form.getSnapshot === "function";
			const [snapshot, setSnapshot] = React.useState(() =>
				usable ? form.getSnapshot() : { status: "unavailable", value: undefined, writable: false, revision: 0 },
			);
			React.useEffect(() => {
				if (!usable) return undefined;
				let alive = true;
				const sync = () => {
					if (!alive) return;
					const next = form.getSnapshot();
					setSnapshot((previous) => (previous === next ? previous : next));
				};
				const off = typeof form.subscribe === "function" ? form.subscribe(sync) : () => {};
				sync();
				return () => {
					alive = false;
					if (typeof off === "function") off();
				};
			}, [form, usable]);
			return snapshot;
		}

		/** 每一类文字的默认字号：和 lib/popup.ps1 里 New-Text 的兜底值一致，样卡才画得像真的。 */
const ROLE_SIZE = { title: 12.5, project: 12, task: 14, reason: 13, status: 11, time: 11, more: 11.5, footer: 9 };
		/**
		 */
		const VOICE_PRESETS = [
			["", "系统默认"],
			["Huihui", "Microsoft Huihui（女声·中文）"],
			["Yaoyao", "Microsoft Yaoyao（女声·中文）"],
			["Kangkang", "Microsoft Kangkang（男声·中文）"],
			["custom", "自定义（在下面写名字）"],
		];
		/**
		 * 预制语音的三套声音。素材由 scripts/make-voice-presets.ps1 在本机生成，
		 */
		const PRESET_VOICES = [
			["xiaoxiao", "晓晓（温柔女声·推荐）"],
			["yunxi", "云希（青年男声）"],
			["xiaoyi", "晓伊（活泼女声）"],
		];

const ANCHOR_CELLS = [
	{ id: "top-left", hint: "左上角" },
	{ id: "top-center", hint: "上边中间" },
	{ id: "top-right", hint: "右上角" },
	{ id: "middle-left", hint: "左边中间" },
	{ id: "center", hint: "正中" },
	{ id: "middle-right", hint: "右边中间" },
	{ id: "bottom-left", hint: "左下角" },
	{ id: "bottom-center", hint: "下边中间" },
	{ id: "bottom-right", hint: "右下角（默认）" },
];

const COLOR_CHOICES = [["", "跟随主题"], ["#FFFFFF", "白"], ["#E6E6E6", "浅灰"], ["#9AA0A6", "灰"], ["#111111", "黑"], ["#FF6B6B", "红"], ["#FFA84D", "橙"], ["#FFD43B", "黄"], ["#51CF66", "绿"], ["#4DABF7", "蓝"], ["#B197FC", "紫"]];
		/**
		 * 样卡里每一行的示例文字：和宿主 `lib/index.js` 的 `PREVIEW_SAMPLE` 逐字一致。
		 */
		const ROLE_SAMPLE = {
			title: "任务完成",
			time: "12:04",
			project: "dsh-nudge",
			task: "把设置页的样卡改成和真卡一样",
			status: "完成",
			reason: "改完自测全过，顺手把提示文案也收了一档",
			more: "还有 2 条未展开",
			footer: "点击卡片回到 DeepSeek Harness",
		};
		/** 每一类文字在真卡里的浓淡：颜色留空时按这个透明度走（对齐 popup.ps1 的 TextPrimary / TextBody / TextMuted 等）。 */
const ROLE_LOOK = {
	title: { opacity: 1, weight: 600 },
project: { opacity: 0.66, weight: 400 },
task: { opacity: 1, weight: 600 },
	reason: { opacity: 0.95, weight: 400 },
	status: { opacity: 1, weight: 600 },
	time: { opacity: 0.72, weight: 400 },
	more: { opacity: 0.78, weight: 400 },
	footer: { opacity: 0.72, weight: 400 },
};
		const THEME_SKIN = {
			auto: null,
			light: { background: "linear-gradient(180deg,#FFFFFF 0%,#F3F5F9 100%)", color: "#0F172A", borderColor: "rgba(15,23,42,.16)" },
dark: { background: "linear-gradient(180deg,#1E2431 0%,#151923 100%)", color: "#F5F7FB", borderColor: "rgba(255,255,255,.18)" },
		};
		/**
		 * 每一组「恢复默认」写回去的值。必须和 `lib/index.js` 的 `DEFAULTS` 一致，
		 */
		const GROUP_DEFAULTS = [
			["type", []],
			["card", [
				["width", 384],
				["cardColor", ""],
				["accentColor", ""],
				["theme", "auto"],
			]],
			["place", [
				["anchor", "bottom-right"],
				["staySeconds", 15],
				["margin", 16],
				["rememberPosition", true],
			]],
			["basic", [
				["enabled", true],
				["kinds.completed", true],
				["kinds.needs_choice", true],
				["kinds.failed", true],
			]],
			["click", [
				["clickToFocus", true],
				["clickThrough", false],
			]],
			["voice", [
				["sound.enabled", false],
				["sound.source", "tts"],
				["sound.presetVoice", "xiaoxiao"],
				["sound.phrase", "detail"],
				["sound.template", ""],
				["sound.file", ""],
				["sound.voice", ""],
				["sound.rate", 0],
				["sound.volume", 80],
				["sound.maxChars", 60],
			]],
			["when", [
				["showWhenFocused", true],
				["suppressWhenFullscreen", false],
				["nativeNoticeWhenBackground", false],
				["alertOnToolError", true],
				["quietToolErrors", true],
			]],
			["merge", [
				["mergeWindowMs", 150],
				["maxItems", 8],
				["muteRanges", []],
			]],
			["debug", [
				["debugPreview", false],
				["debugPayload", false],
				["debugFile", ""],
				["popupScript", ""],
			]],
		];
		for (const [role] of FONT_ROLES) {
			GROUP_DEFAULTS[0][1].push(["typography." + role + ".color", ""], ["typography." + role + ".size", 0], ["typography." + role + ".weight", ""]);
		}
		const CARD_PARTS = [
			["title", "标题行"],
			["project", "项目名"],
			["task", "任务名"],
			["status", "状态与原因"],
			["items", "提醒列表"],
			["more", "展开提示"],
			["footer", "底部提示"],
		];
		const cardGroup = GROUP_DEFAULTS.find((item) => item[0] === "card");
		for (const [part] of CARD_PARTS) cardGroup[1].push(["visible." + part, true]);

		const RANGE_PATTERN = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/u;

		/**
		 *
		 * 所以 `25:00-08:00` 在宿主那边是**真的会静音**（按 from > to 走跨零点分支，
		 * @param {string[]} ranges 原始行
		 * @returns {{bad: string[], odd: {line: string, from: number, to: number}[], slots: {from: number, to: number}[]}} 结果
		 */
		function splitRanges(ranges) {
			const bad = [];
			const odd = [];
			const slots = [];
			for (const raw of ranges) {
				const line = String(raw).trim();
				if (line === "") continue;
				const match = RANGE_PATTERN.exec(line);
				if (match === null) {
					bad.push(line);
					continue;
				}
				const from = Number(match[1]) * 60 + Number(match[2]);
				const to = Number(match[3]) * 60 + Number(match[4]);
				if (from === to) continue;
				slots.push({ from, to });
				if (from > 1439 || to > 1439) odd.push({ line, from, to });
			}
			return { bad, odd, slots };
		}

		/**
		 * @param {number} minutes 分钟数
		 * @returns {string} HH:MM
		 */
		function clockText(minutes) {
			const wrapped = ((minutes % 1440) + 1440) % 1440;
			return String(Math.floor(wrapped / 60)).padStart(2, "0") + ":" + String(wrapped % 60).padStart(2, "0");
		}

		/**
		 * 某一刻在不在静音里；规则和 `lib/index.js` 的 `inMuteRange` 一样（跨零点也算）。
		 * @param {{from: number, to: number}[]} slots 时间段
		 * @param {number} minutes 当天第几分钟
		 */
		function insideSlots(slots, minutes) {
			for (const slot of slots) {
				const hit = slot.from < slot.to ? minutes >= slot.from && minutes < slot.to : minutes >= slot.from || minutes < slot.to;
				if (hit) return true;
			}
			return false;
		}

		/**
		 * @param {{group: string, disabled: boolean, onReset: (entries: [string, unknown][]) => void}} props 行属性
		 */
		function ResetRow(props) {
			return h("div", { className: "dsh-nudge-actions" }, [
				h(
					"button",
					{
						key: "reset",
						type: "button",
						className: "dsh-nudge-btn",
						"data-group": props.group,
						disabled: props.disabled,
						onClick: () => {
							const found = GROUP_DEFAULTS.find((item) => item[0] === props.group);
							if (found !== undefined) props.onReset(found[1]);
						},
					},
					"恢复默认",
				),
			]);
		}

		/**
		 * @param {{configForm: object}} props slot 注入的属性
		 */
		function NudgeSettingsSection(props) {
			const form = props.configForm;
			const snapshot = useConfigSnapshot(form);
			const [failure, setFailure] = React.useState("");
			const [fontRole, setFontRole] = React.useState("project");
			const [debugOpen, setDebugOpen] = React.useState(false);
			const [dump, setDump] = React.useState("");
			const [dumpNote, setDumpNote] = React.useState("");
			const [clock, setClock] = React.useState(0);
			const [draft, setDraft] = React.useState({});
			const [activeGroup, setActiveGroup] = React.useState("preview");
			const [sampleMode, setSampleMode] = React.useState("single");
			const [resetAllArmed, setResetAllArmed] = React.useState(false);
			const [saved, setSaved] = React.useState(false);
			React.useEffect(() => {
				const timer = setInterval(() => setClock((count) => count + 1), 60000);
				if (typeof timer.unref === "function") timer.unref();
				return () => clearInterval(timer);
			}, []);
			const value = snapshot.value === undefined ? {} : snapshot.value;
			const ready = snapshot.status === "ready";
			const disabled = !ready || snapshot.writable !== true;

			React.useEffect(() => {
				ensureStyle();
			}, []);

			/**
			 * @param {string} key 字段路径
			 */
			const write = (key, next) => {
				setFailure("");
				setDraft((current) => {
					const merged = { ...current };
					merged[key] = next;
					return merged;
				});
			};

			const freshRevision = () => {
				try {
					const fresh = form.getSnapshot?.();
					if (fresh !== undefined && Number.isFinite(fresh.revision)) return fresh.revision;
				} catch {}
				return snapshot.revision;
			};

			/**
			 * @param {string} key 字段路径
			 */
			const writeNow = (key, next) => {
				setFailure("");
				Promise.resolve(form.mutate([{ op: "set", path: key.split("."), value: next }], freshRevision()))
					.then((ok) => {
						if (ok === false) setFailure("宿主没接受这次修改，已刷新成当前值。");
					})
					.catch((error) => {
						setFailure(`写入失败：${error instanceof Error ? error.message : String(error)}`);
					});
			};

			const draftPaths = Object.keys(draft);

			const dirty = (key) => Object.hasOwn(draft, key) && !sameField(value, key, draft[key]);
			const pending = draftPaths.filter((path) => dirty(path)).length;
			const groupDirty = (id) => {
				const found = GROUP_DEFAULTS.find((item) => item[0] === id);
				if (found === undefined) return 0;
				return found[1].filter((entry) => dirty(entry[0])).length;
			};
			/**
			 */
			const dirtyGroupNames = GROUP_DEFAULTS.filter(([id]) => groupDirty(id) > 0).map(
				([id]) => (NAV_GROUPS.find(([navId]) => navId === id) ?? [id, id])[1],
			);
			const jumpTo = (id) => {
				if (typeof document === "undefined" || typeof document.getElementById !== "function") return;
				const target = document.getElementById("dsh-nudge-g-" + id);
				if (target !== null && typeof target.scrollIntoView === "function")
					target.scrollIntoView({ block: "start", behavior: "smooth" });
				setActiveGroup(id);
			};
			/**
			 *
			 */
			React.useEffect(() => {
				if (typeof document === "undefined" || typeof IntersectionObserver !== "function") return undefined;
				const nodes = NAV_GROUPS.map(([id]) => document.getElementById("dsh-nudge-g-" + id)).filter(
					(node) => node !== null && node !== undefined,
				);
				if (nodes.length === 0) return undefined;
				const visible = new Map();
				const observer = new IntersectionObserver(
					(entries) => {
						for (const entry of entries) {
							const id = String(entry.target.id ?? "").replace("dsh-nudge-g-", "");
							if (entry.isIntersecting) visible.set(id, entry.boundingClientRect.top);
							else visible.delete(id);
						}
						if (visible.size === 0) return;
						let best = "";
						let bestTop = Number.POSITIVE_INFINITY;
						for (const [id, top] of visible) {
							if (top < bestTop) {
								bestTop = top;
								best = id;
							}
						}
						if (best !== "") setActiveGroup((current) => (current === best ? current : best));
					},
					{ rootMargin: "-38px 0px -55% 0px", threshold: 0 },
				);
				for (const node of nodes) observer.observe(node);
				return () => observer.disconnect();
			}, []);

			const applyDraft = () => {
				setFailure("");
				const ops = [];
				for (const path of draftPaths) {
					if (sameField(value, path, draft[path])) continue;
					ops.push({ op: "set", path: path.split("."), value: draft[path] });
				}
				if (ops.length === 0) {
					setDraft({});
					return;
				}
				const backup = { ...draft };
				setDraft({});
				/**
				 * @param {Record<string, unknown>} current 当前草稿
				 * @returns {Record<string, unknown>} 合并后的草稿
				 */
				const rollback = (current) => {
					const merged = { ...current };
					for (const item of ops) {
						const path = item.path.join(".");
						if (Object.hasOwn(merged, path)) continue;
						if (Object.hasOwn(backup, path)) merged[path] = backup[path];
					}
					return merged;
				};
				/**
				 * @returns {number} revision
				 */
				const revisionNow = () => {
					try {
						const fresh = form.getSnapshot?.();
						if (fresh !== undefined && Number.isFinite(fresh.revision)) return fresh.revision;
					} catch {}
					return snapshot.revision;
				};
				const retryOneByOne = (note) => {
					const bad = [];
					const step = (index) => {
						if (index >= ops.length) {
							setFailure(bad.length === 0 ? "" : `${note}宿主没接受这几项：${bad.join("、")}`);
							return;
						}
						const item = ops[index];
						const path = item.path.join(".");
						Promise.resolve()
							.then(() => form.mutate([item], revisionNow()))
							.then((ok) => {
								if (ok === false) bad.push(path);
							})
							.catch(() => {
								bad.push(path);
							})
							.then(() => step(index + 1));
					};
					step(0);
					return bad;
				};

				let result;
				try {
					result = form.mutate(ops, revisionNow());
				} catch (error) {
					setSaved(false);
					setDraft(rollback);
					setFailure(`写入失败：${error instanceof Error ? error.message : String(error)}`);
					return;
				}
				setSaved(true);
				const later = globalThis.setTimeout;
				if (typeof later === "function") later(() => setSaved(false), 2000);

				Promise.resolve(result)
					.then((ok) => {
						if (ok === false) {
							setSaved(false);
							setDraft(rollback);
							retryOneByOne("整批被拒（可能是别处刚改过，已按最新版本逐项重试）；");
						}
					})
					.catch((error) => {
						setSaved(false);
						setDraft(rollback);
						retryOneByOne(`写入失败：${error instanceof Error ? error.message : String(error)}；`);
					});
			};

			const discardDraft = () => {
				setFailure("");
				setDraft({});
			};

			/**
			 * @param {{path: string, value: unknown}[]} entries 字段路径与新值
			 */
			const writeMany = (entries) => {
				setFailure("");
				setDraft((current) => {
					const merged = { ...current };
					for (const entry of entries) merged[entry.path] = entry.value;
					return merged;
				});
			};

			const raw = (key) => (Object.hasOwn(draft, key) ? draft[key] : readField(value, key));
			const bool = (key) => raw(key) === true;
			const num = (key) => {
				const current = raw(key);
				return typeof current === "number" ? current : 0;
			};
			const text = (key) => {
				const current = raw(key);
				return typeof current === "string" ? current : "";
			};
			const lines = (key) => {
				const current = raw(key);
				return Array.isArray(current) ? current.map((item) => String(item)) : [];
			};
			const mute = splitRanges(lines("muteRanges"));
			const nowMinutes = new Date().getHours() * 60 + new Date().getMinutes();
			const muted = insideSlots(mute.slots, nowMinutes);

			const resetGroup = (entries) => writeMany(entries.map(([path, next]) => ({ path, value: next })));
			/**
			 * @returns {{ path: string, value: unknown }[]} 全部默认值
			 */
			const allDefaults = () => {
				const merged = new Map();
				for (const [, entries] of GROUP_DEFAULTS) {
					for (const [path, value] of entries) merged.set(path, value);
				}
				merged.set(MACHINE_LOCAL_KEYS[0], "");
				return [...merged].map(([path, value]) => ({ path, value }));
			};

			/**
			 * 宿主只认叶子上的 volatile 字段，整块写 kinds / typography 会被直接拒绝。
			 * @param {string} prefix 前缀路径
			 * @returns {{ path: string, value: unknown }[]} 摊平后的项
			 */
			const flattenConfig = (prefix, value) => {
				if (value === null || typeof value !== "object" || Array.isArray(value)) return [{ path: prefix, value }];
				const out = [];
				for (const [key, child] of Object.entries(value)) out.push(...flattenConfig(prefix + "." + key, child));
				return out;
			};

			const CONFIG_KEYS = [
				"enabled",
				"staySeconds",
				"showWhenFocused",
				"suppressWhenFullscreen",
				"clickToFocus",
				"clickThrough",
				"margin",
				"anchor",
				"width",
				"cardColor",
				"accentColor",
				"mergeWindowMs",
				"maxItems",
				"alertOnToolError",
				"quietToolErrors",
				"muteRanges",
				"kinds",
				"theme",
				"typography",
				"visible",
				"debugPreview",
				"debugPayload",
				"debugFile",
				"rememberPosition",
				"sound",
				// 自定义脚本路径也是配置的一部分，导出/导入别把它丢了（改了要重启才生效）。
				"popupScript",
			];

			/**
			 */
			const MACHINE_LOCAL_KEYS = ["placementFile"];

			/**
			 *
			 * @returns {string} 导出的 JSON 文本
			 */
			const exportText = () => {
				setFailure("");
				const merged = mergeDeep(value, buildDraftPatch());
				const picked = {};
				for (const key of CONFIG_KEYS) {
					const next = readField(merged, key);
					if (next !== undefined) picked[key] = next;
				}
				setDump(JSON.stringify(picked, null, 2));
				setDumpNote(pending > 0 ? `包含 ${pending} 项未保存的改动（还没点「应用」）` : "");
			};
			/**
			 * @returns {object} 嵌套补丁（可能为空对象）
			 */
			const buildDraftPatch = () => {
				const tree = {};
				for (const path of draftPaths) {
					const parts = path.split(".");
					let cursor = tree;
					for (let index = 0; index < parts.length - 1; index += 1) {
						const part = parts[index];
						if (typeof cursor[part] !== "object" || cursor[part] === null) cursor[part] = {};
						cursor = cursor[part];
					}
					cursor[parts[parts.length - 1]] = draft[path];
				}
				return tree;
			};

			const importText = () => {
				setFailure("");
				let parsed;
				try {
					parsed = JSON.parse(dump);
				} catch (error) {
					setFailure("这段文本不是合法 JSON：" + (error instanceof Error ? error.message : String(error)));
					return;
				}
				if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
					setFailure("最外层得是一个对象，里面按设置名写值。");
					return;
				}
				const keys = Object.keys(parsed).filter((key) => CONFIG_KEYS.includes(key));
				if (keys.length === 0) {
					setFailure("没认出任何一项能导入的设置。");
					return;
				}
				const entries = [];
				for (const key of keys) entries.push(...flattenConfig(key, parsed[key]));
				writeMany(entries);
			};

			const roleLabel = (role) => {
				const found = FONT_ROLES.find((item) => item[0] === role);
				return found === undefined ? role : found[1];
			};
			const roleHint = (role) => {
				const found = FONT_ROLES.find((item) => item[0] === role);
				return found === undefined ? "" : found[2];
			};
			const roleSize = (role) => {
				const size = num("typography." + role + ".size");
				return size > 0 ? size : ROLE_SIZE[role];
			};
			const weightLabel = (role) => {
				const now = text("typography." + role + ".weight");
				if (now === "bold") return "加粗";
				if (now === "normal") return "常规";
				return ROLE_LOOK[role].weight >= 600 ? "半粗（跟随版式）" : "常规（跟随版式）";
			};
			const sizeHint = (role) => {
				const explicit = num("typography." + role + ".size");
				if (explicit > 0) { return "现在是 " + explicit + "；改成 0 就回到默认 " + ROLE_SIZE[role] + "。"; }
				return "现在跟着默认走（" + ROLE_SIZE[role] + "）；改了就一直用新值。";
			};
			/**
			 * @param {string} path 配置键
			 * @param {string} label 显示名
			 * @param {string} placeholder 占位示例
			 */
			const focusedRow = (path, label, placeholder) =>
				h(TextRow, {
					key: path,
					label: label + "（十六进制）",
					hint: "写 #RRGGBB；留空跟随主题。",
					value: text(path),
					placeholder,
					disabled,
					onCommit: (next) => write(path, next),
				});
			const colorNow = (role) => text("typography." + role + ".color");
			/**
			 * @param {string} role 文字类别
			 * @returns {Record<string, string|number>} 可直接给 CSS 的样式
			 */
			const cardFont = (role) => {
				const look = ROLE_LOOK[role];
				const own = text("typography." + role + ".color");
				const accent = typeof look.accent === "string" ? look.accent : null;
				const tint =
					own !== ""
						? own
						: accent !== null
							? accent
							: "color-mix(in srgb, currentColor " + Math.round(look.opacity * 100) + "%, transparent)";
				// 字重三态：留空用这一类的版式默认，normal / bold 覆盖它。
				const weightNow = text("typography." + role + ".weight");
				const weight = weightNow === "bold" ? 700 : weightNow === "normal" ? 400 : look.weight;
				return {
					fontSize: roleSize(role) + "px",
					fontWeight: weight,
					color: tint,
				};
			};
			const themeValue = text("theme") === "" ? "auto" : text("theme");
			const isDarkCard = themeValue === "dark" || (themeValue !== "light" && text("cardColor") !== "" && ((0.299 * parseInt(text("cardColor").slice(1,3) || "0", 16) + 0.587 * parseInt(text("cardColor").slice(3,5) || "0", 16) + 0.114 * parseInt(text("cardColor").slice(5,7) || "0", 16)) / 255) < 0.42);
			const cardWidth = num("width") > 0 ? num("width") : 384;
			/**
			 */
			const themeLabel = themeValue === "auto" ? "跟随系统" : themeValue === "light" ? "浅色" : "深色";
			const anchorNow = text("anchor") === "" ? "bottom-right" : text("anchor");
			const anchorLabel = (() => {
				const found = ANCHOR_CELLS.find((cell) => cell.id === anchorNow);
				return found === undefined ? anchorNow : found.hint.replace("（默认）", "");
			})();
			const kindsLabel = (() => {
				const names = [["completed", "完成"], ["needs_choice", "待选"], ["failed", "失败"]];
				const on = names.filter(([key]) => bool("kinds." + key)).map(([, label]) => label);
				if (!bool("enabled")) return "已关闭";
				if (on.length === names.length) return "三类都弹";
				return on.length === 0 ? "三类都不弹" : "只弹 " + on.join(" / ");
			})();
			const voiceLabel = (() => {
				if (!bool("sound.enabled")) return "不出声";
				if (text("sound.source") === "preset") {
					const found = PRESET_VOICES.find(([id]) => id === text("sound.presetVoice"));
					return "预制语音 · " + (found === undefined ? text("sound.presetVoice") : found[1]) + " · " + num("sound.volume");
				}
				if (text("sound.source") === "file") {
					const file = text("sound.file");
					if (file === "") return "未选文件";
					const name = file.split(/[\\/]/u).filter((part) => part !== "").pop() ?? file;
					return "本地音频 · " + name;
				}
				const phrase = text("sound.phrase");
				const what = phrase === "detail" ? "完整(含原因)" : phrase === "custom" ? "自定义模板" : "只报类别";
				const voice = text("sound.voice") === "" ? "系统默认语音" : text("sound.voice");
				return what + " · " + voice + " · " + num("sound.volume");
			})();			const clickLabel = bool("clickThrough") ? "穿透：只当提示" : bool("clickToFocus") ? "点击回到 DSH" : "点击只收起";
			const whenLabel = (() => {
				const parts = [];
				if (!bool("showWhenFocused")) parts.push("前台不弹");
				if (bool("suppressWhenFullscreen")) parts.push("全屏不弹");
				if (bool("nativeNoticeWhenBackground")) parts.push("后台走原生通知");
				if (bool("quietToolErrors")) parts.push("中途报错先忍");
				if (bool("alertOnToolError")) parts.push("工具报错单独弹");
				return parts.length === 0 ? "不设条件" : parts.join(" · ");
			})();
			const mergeLabel = (() => {
				const window = num("mergeWindowMs");
				const mute = lines("muteRanges").filter((line) => line.trim() !== "").length;
				const head = window <= 0 ? "不合并" : window + "ms 内合并 · 最多 " + num("maxItems") + " 条";
				return mute === 0 ? head : head + " · 静音 " + mute + " 段";
			})();
			const skin = (() => {
				const base = Object.hasOwn(THEME_SKIN, themeValue) ? Object.assign({}, THEME_SKIN[themeValue]) : {};
				// 样卡自身默认白底；auto 或自定义底色时必须明确基准字色，否则会继承设置页 currentColor。
				const luminance = (hex) => {
					const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
					if (!m) return 1;
					const n = parseInt(m[1], 16);
					return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
				};
				if (!Object.prototype.hasOwnProperty.call(base, "color")) base.color = "#0F172A";
				base.width = cardWidth + "px";
				base.maxWidth = "100%";
				if (text("cardColor") !== "") {
					base.background = text("cardColor");
					base.color = luminance(text("cardColor")) < 0.42 ? "#F5F7FB" : "#0F172A";
				}
				return Object.keys(base).length === 0 ? null : base;
			})();
			const accentStyle = text("accentColor") === "" ? undefined : { background: text("accentColor") };
			/**
			 * @param {string} role 文字类别
			 */
			const partOn = (part) => raw("visible." + part) !== false;
			/**
			 * @param {string} role 文字类别
			 * @returns {string} 示例文字
			 */
			const roleSample = (role) => {
				if (role !== "footer") return ROLE_SAMPLE[role];
				if (bool("clickThrough")) return "仅提示 · 点击穿透，点得到后面的窗口";
				if (!bool("clickToFocus")) return "仅提示 · 点击不跳转，点一下收起";
				return "点击卡片回到 DeepSeek Harness";
			};
const cardLine = (role, over) =>
				h(
					"span",
					{
						key: role,
						className: "dsh-nudge-card-hit",
						"data-role": role,
						"data-on": fontRole === role ? "1" : "0",
style: over ? Object.assign({}, cardFont(role), over) : cardFont(role),
						onClick: () => setFontRole(role),
						title: "点一下改「" + roleLabel(role) + "」",
					},
					roleSample(role),
				);
			const iconColor = text("accentColor") !== "" ? text("accentColor") : (themeValue === "dark" ? "#6EE7B7" : "#047857");
			const mutedIconColor = "rgba(128,138,156,.9)";
			const chipDone = { color: isDarkCard ? "#6EE7B7" : "#065F46", background: isDarkCard ? "rgba(110,231,183,.14)" : "rgba(6,95,70,.10)" };
			const chipFail = { color: isDarkCard ? "#FDA4AF" : "#B91C1C", background: isDarkCard ? "rgba(253,164,175,.14)" : "rgba(185,28,28,.10)" };
			const badgeSkin = { background: text("accentColor") === "" ? "rgba(16,185,129,.14)" : "color-mix(in srgb, " + text("accentColor") + " 14%, transparent)", borderColor: text("accentColor") === "" ? "rgba(16,185,129,.24)" : "color-mix(in srgb, " + text("accentColor") + " 24%, transparent)" };
			const tagInk = isDarkCard ? "#6EE7B7" : "#065F46";
			const heroColor = isDarkCard ? "#F5F7FB" : "#0F172A";
			const heroTaskOver = Object.assign({}, num("typography.task.size") > 0 ? {} : { fontSize: "17px" }, text("typography.task.weight") === "" ? { fontWeight: 600 } : {}, text("typography.task.color") === "" ? { color: heroColor } : {}, { lineHeight: "24px" });
			const rowTaskOver = Object.assign({}, num("typography.task.size") > 0 ? {} : { fontSize: "14px" }, text("typography.task.weight") === "" ? { fontWeight: 600 } : {}, text("typography.task.color") === "" ? { color: heroColor } : {}, { lineHeight: "22px" });
			const sampleHeader = (countText) => partOn("title") || (sampleMode !== "multi" && partOn("project")) ? h("div", { className: "dsh-nudge-card-head", key: "head" }, [
				h("div", { className: "dsh-nudge-card-headleft", key: "hl" }, [
					partOn("title") ? h("span", { className: "dsh-nudge-card-badge", key: "badge", style: { color: text("typography.title.color") || tagInk } }, [svgIcon("bi", ["M4.5 10.5l3.2 3.2L15.5 6.5"], 15, text("typography.title.color") || tagInk)]) : null,
					partOn("title") ? cardLine("title", text("typography.title.color") === "" ? { color: tagInk } : undefined) : null,
					partOn("title") && countText !== "1" ? h("span", { className: "dsh-nudge-card-count", key: "cnt" }, countText) : null,
					sampleMode !== "multi" && partOn("project") ? h("span", { className: "dsh-nudge-card-ctx", key: "ctx" }, [h("span", { className: "dsh-nudge-card-ctxsep", key: "sep" }), svgIcon("fi", ["M2.5 5.5h5l2 2h8v10h-15z"], 12, isDarkCard ? "rgba(179,188,203,.85)" : "rgba(71,85,105,.8)", "5px"), h("span", { style: { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, [cardLine("project", { whiteSpace: "nowrap" })])]) : null,
				]),
				h("span", { key: "hr", style: { display: "inline-flex", alignItems: "center", gap: "8px", flex: "none" } }, [cardLine("time"), svgIcon("x", ["M6 6l8 8", "M14 6l-8 8"], 12, mutedIconColor)]),
			]) : null;
			const sampleFooter = () => partOn("footer") ? h("div", { className: "dsh-nudge-card-footer", key: "footer" }, [
				h("span", { key: "fl", style: { display: "inline-flex", alignItems: "center", minWidth: 0 } }, [svgIcon("ai", ["M5.5 14.5l9-9", "M7 5.5h7.5V13"], 9, mutedIconColor, "4px"), cardLine("footer")]),
				h("span", { className: "dsh-nudge-card-dwell", key: "dwell" }, [h("div", { className: "dsh-nudge-card-dwellfill", style: accentStyle })]),
			]) : null;
			const samplePlate = () => partOn("status") ? h("div", { className: "dsh-nudge-card-plate", key: "plate", style: { background: "color-mix(in srgb, " + (text("accentColor") || "#6EE7B7") + " 7%, transparent)", borderColor: "color-mix(in srgb, " + (text("accentColor") || "#6EE7B7") + " 14%, transparent)" } }, [
				h("span", { className: "dsh-nudge-card-spine", key: "sp", style: { background: text("accentColor") || "#6EE7B7" } }),
				h("div", { style: { display: "flex", alignItems: "flex-start", minWidth: 0, flex: 1 } }, [
					h("span", { className: "dsh-nudge-card-tag", key: "tag", style: { color: text("typography.status.color") || tagInk, background: "color-mix(in srgb, " + tagInk + " 12%, transparent)" } }, [cardLine("status")]),
					h("div", { className: "dsh-nudge-card-platereason", key: "pr" }, [cardLine("reason")]),
				]),
			]) : null;
			const singleBodyKids = () => [
				sampleHeader("1"),
				partOn("task") ? h("div", { className: "dsh-nudge-card-task", key: "task" }, [cardLine("task", heroTaskOver)]) : null,
				samplePlate(),
				sampleFooter(),
			].filter((node) => node !== null);
			const multiBodyKids = () => [
				sampleHeader("2"),
				partOn("items") ? h("div", { className: "dsh-nudge-miniitems", key: "items" }, [
					h("div", { className: "dsh-nudge-minirow", key: "r1" }, [
						h("div", { className: "dsh-nudge-minileft" }, [
							h("span", { className: "dsh-nudge-minidot", style: { background: isDarkCard ? "#6EE7B7" : "#10B981" } }),
							h("div", { style: { minWidth: 0, flex: 1 } }, [
								partOn("task") ? h("div", { className: "dsh-nudge-minitask" }, [cardLine("task", rowTaskOver)]) : null,
								partOn("project") ? h("div", { className: "dsh-nudge-miniproj" }, [cardLine("project")]) : null,
								partOn("reason") ? h("div", { className: "dsh-nudge-miniproj", style: { marginTop: "2px" } }, [cardLine("reason")]) : null,
							]),
						]),
						h("div", { className: "dsh-nudge-miniright" }, [partOn("status") ? h("span", { className: "dsh-nudge-minichip", style: chipDone }, [cardLine("status")]) : null, h("span", { style: { fontSize: "11px", opacity: 0.75 } }, "12:04")]),
					]),
					h("div", { className: "dsh-nudge-card-rule", key: "sep", style: { margin: "11px 0" } }),
					h("div", { className: "dsh-nudge-minirow", key: "r2" }, [
						h("div", { className: "dsh-nudge-minileft" }, [
							h("span", { className: "dsh-nudge-minidot", style: { background: "#E74C3C" } }),
							h("div", { style: { minWidth: 0, flex: 1 } }, [
								h("div", { className: "dsh-nudge-minitask" }, "构建前端"),
								h("div", { className: "dsh-nudge-miniproj" }, "web-console"),
							]),
						]),
						h("div", { className: "dsh-nudge-miniright" }, [partOn("status") ? h("span", { className: "dsh-nudge-minichip", style: chipFail }, "失败") : null, h("span", { style: { fontSize: "11px", opacity: 0.75 } }, "12:02")]),
					]),
				]) : null,
				partOn("more") ? h("div", { className: "dsh-nudge-card-more", key: "more" }, [cardLine("more")]) : null,
				sampleFooter(),
			].filter((node) => node !== null);

			/** 一组设置卡片的头：标题 + 状态摘要 + 「恢复默认」。与内联写法产生完全相同的节点树。 */
			const groupHead = (group, title, note) =>
				h("div", { className: "dsh-nudge-group-head", key: "head" }, [
					h("p", { className: "dsh-nudge-group-title", key: "title" }, title),
					h("span", { className: "dsh-nudge-hint", key: "note" }, note),
					h(ResetRow, { key: "reset", group, disabled, onReset: resetGroup }),
				]);
			const svgIcon = (key, paths, size, color, marginRight) =>
				h("span", { key, style: { display: "inline-flex", alignItems: "center", flex: "none", color: color || iconColor, marginRight: marginRight || 0 } },
					h("svg", { viewBox: "0 0 20 20", width: size, height: size, fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" }, ...paths.map((d, i) => h("path", { key: i, d }))),
				);

			return h("div", { className: "dsh-nudge-settings" }, [
				h("h2", { key: "title" }, "提醒弹窗"),
				h(
					"p",
					{ className: "dsh-nudge-status", key: "status" },
					"配置状态：" +
						String(snapshot.status) +
						(snapshot.writable === true ? " · 可写" : " · 只读") +
						" · 待保存 " +
						pending +
						" 项",
				),
				h(
					"nav",
					{ className: "dsh-nudge-nav", key: "nav" },
					NAV_GROUPS.map(([id, label]) =>
						h(
							"button",
							{
								key: id,
								type: "button",
								className: "dsh-nudge-navbtn",
								"data-on": activeGroup === id ? "1" : "0",
								"aria-current": activeGroup === id ? "true" : "false",
								onClick: () => jumpTo(id),
							},
							label,
						),
					),
				),
				h(
					"p",
					{ className: "dsh-nudge-intro", key: "intro" },
					"这里改的是 nudge 插件的配置，存在当前 profile 的 cordis.patch.yml 里；改完点最下面的「应用」存下来，不用重启。",
				),
				!ready
					? h("p", { className: "dsh-nudge-warn", key: "loading" }, "正在读取配置…")
					: snapshot.writable !== true
						? h("p", { className: "dsh-nudge-warn", key: "readonly" }, "当前 profile 的配置是只读的，这里只能看不能改。")
						: null,

				h("div", { className: "dsh-nudge-group", key: "preview", id: "dsh-nudge-g-preview" }, [
					h("div", { className: "dsh-nudge-group-head", key: "head" }, [
						h("p", { className: "dsh-nudge-group-title", key: "title" }, "预览"),
						h("span", { className: "dsh-nudge-hint", key: "note" }, "样卡，改完当场变"),
					]),
					h(
						"p",
						{ className: "dsh-nudge-intro", key: "intro" },
						"桌面上的卡片就是这个样子。点样卡上任一行，会跳到「文字」去调那一类的字号和颜色。",
					),
						h(
							"div",
							{ className: "dsh-nudge-card", key: "card", style: skin === null ? undefined : skin },
							[h("div", { className: "dsh-nudge-card-body", key: "body" }, (sampleMode === "multi" ? multiBodyKids() : singleBodyKids()))],
						),
						// 操作按钮放在卡片外面：卡片最底行永远是 footer 提示，跟真卡一致。
						h("div", { className: "dsh-nudge-card-bar", key: "bar" }, [
							h("div", { key: "modes", style: { display: "flex", alignItems: "center", gap: "6px" } }, [
								h("button", { key: "single", type: "button", className: "dsh-nudge-btn", "data-sample-mode": "single", "data-on": sampleMode === "single" ? "1" : "0", "aria-pressed": sampleMode === "single" ? "true" : "false", style: { fontSize: "11.5px", padding: "3px 10px" }, onClick: () => setSampleMode("single") }, "单卡"),
								h("button", { key: "multi", type: "button", className: "dsh-nudge-btn", "data-sample-mode": "multi", "data-on": sampleMode === "multi" ? "1" : "0", "aria-pressed": sampleMode === "multi" ? "true" : "false", style: { fontSize: "11.5px", padding: "3px 10px" }, onClick: () => setSampleMode("multi") }, "多条"),
							]),
							h("div", { className: "dsh-nudge-card-bar-space", key: "sp" }),
							h(
								"button",
								{
									key: "try",
									type: "button",
									className: "dsh-nudge-btn",
									disabled: disabled || pending > 0,
									title: pending > 0 ? "先把下面的改动点「应用」，预览卡才会按新设置来。" : "在桌面右下角真弹一张，拖边改尺寸、拖卡身换位置，都记在「位置」那一组里。",
									onClick: () => writeNow("debugPreview", !bool("debugPreview")),
								},
								bool("debugPreview") ? "收起桌面上的卡片" : "在桌面上弹一张看看",
							),
						]),
					h(
						"p",
						{ className: "dsh-nudge-intro", key: "cardhint" },
						"宽 " + cardWidth + "、圆角 14、内边距 16/20（底部 8）；状态与项目收成一行眉标，任务名是视觉主角。点样卡文字可跳到「文字」调字号与颜色。",
					),
				],
				),

				h("div", { className: "dsh-nudge-group", key: "type", id: "dsh-nudge-g-type", "data-dirty": groupDirty("type") > 0 ? "1" : "0" }, [
					groupHead("type", "文字", FONT_ROLES.length + " 类文字"),
					h(
						"p",
						{ className: "dsh-nudge-focusline", key: "focus" },
						[
							"正在调 ",
							h("b", { key: "name" }, roleLabel(fontRole)),
							" · " + roleSize(fontRole) + "px · " + weightLabel(fontRole) + " · " + (text("typography." + fontRole + ".color") === "" ? "颜色跟随主题" : text("typography." + fontRole + ".color")),
						],
					),
					h(
						"div",
						{ className: "dsh-nudge-roles", key: "chips" },
						FONT_ROLES.map(([role, label]) =>
							h(
								"button",
								{
									key: role,
									type: "button",
									className: "dsh-nudge-role",
									"data-role": role,
									"data-on": fontRole === role ? "1" : "0",
									"aria-pressed": fontRole === role ? "true" : "false",
									disabled,
									title: roleHint(role),
									onClick: () => setFontRole(role),
								},
								[
									h("span", { key: "n", className: "dsh-nudge-rolename" }, label),
									h(
										"span",
										{ key: "s", className: "dsh-nudge-rolesize" },
										roleSize(role) + "px",
									),
								],
							),
						),
					),
					h(NumberRow, {
						key: "size",
						label: "字号（" + roleLabel(fontRole) + "）",
						hint: "填 0 回到默认 " + ROLE_SIZE[fontRole] + "px。",
						value: roleSize(fontRole),
						min: 0,
						max: 48,
						step: 0.5,
						disabled,
						onCommit: (next) => write("typography." + fontRole + ".size", next),
					}),
					h(SelectRow, { 						key: "weight", 						label: "字重（" + roleLabel(fontRole) + "）", 						// 微软雅黑没有真正的 SemiBold：半粗在显示上等同加粗，所以对默认半粗的类别
						hint:
							ROLE_LOOK[fontRole].weight >= 600
								? "这一类默认半粗；字体没有真正的半粗，所以选「加粗」看不出差别，想更细选「常规」。"
								: "这一类默认常规，选「加粗」会更醒目。", 						value: text("typography." + fontRole + ".weight"), 						options: [ 							{ value: "", label: "跟随版式" }, 							{ value: "normal", label: "常规" }, 							{ value: "bold", label: "加粗" }, 						], 						disabled, 						onChange: (next) => write("typography." + fontRole + ".weight", next), 					}),
					h("div", { className: "dsh-nudge-swatches", key: "colors" }, COLOR_CHOICES.map(([value, name]) =>
						h("button", {
							key: value === "" ? "auto" : value,
							type: "button",
							className: "dsh-nudge-swatch",
							"data-color": value === "" ? "auto" : value,
							"data-on": colorNow(fontRole) === value ? "1" : "0",
							disabled,
							onClick: () => write("typography." + fontRole + ".color", value),
							title: value === "" ? "不指定颜色，跟着主题走" : name + " " + value,
						}, [
							h("span", { key: "dot", className: "dsh-nudge-swatchdot", style: { background: value === "" ? "transparent" : value } }),
						]),
					)),
					h(TextRow, {
						key: "color",
						label: "颜色（" + roleLabel(fontRole) + "）",
						hint: "写 #RRGGBB，留空跟随主题。",
						value: text("typography." + fontRole + ".color"),
						placeholder: "留空跟随主题",
						disabled,
						onCommit: (next) => write("typography." + fontRole + ".color", next),
					}),
				]),

				h("div", { className: "dsh-nudge-group", key: "card", id: "dsh-nudge-g-card", "data-dirty": groupDirty("card") > 0 ? "1" : "0" }, [
					groupHead("card", "卡片", "宽 " + cardWidth + " · " + themeLabel),
					h("div", { className: "dsh-nudge-block", key: "parts" }, [
						h("div", { className: "dsh-nudge-text", key: "text" }, [
							h("span", { className: "dsh-nudge-label", key: "label" }, "显示哪几块"),
							h("span", { className: "dsh-nudge-hint", key: "hint" }, "点一下隐藏、再点一下显示；关掉的块不占位置。"),
						]),
						h(
							"div",
							{ className: "dsh-nudge-parts", key: "parts" },
							CARD_PARTS.map(([part, label]) =>
								h(
									"button",
									{
										key: part,
										type: "button",
										className: "dsh-nudge-role",
										"data-part": part,
										"data-on": partOn(part) ? "1" : "0",
										disabled,
										title: (partOn(part) ? "点一下隐藏「" : "点一下显示「") + label + "」",
										onClick: () => write("visible." + part, !partOn(part)),
									},
									label,
								),
							),
						),
					]),
					h(NumberRow, {
						key: "width",
						label: "卡片宽度",
						hint: "260–900；填 0 用默认 384。拖卡片的边也能改，改完记在「位置」里。",
						value: num("width"),
						min: 0,
						max: 900,
						step: 4,
						disabled,
						onCommit: (next) => write("width", next),
					}),
					h(SelectRow, {
						key: "theme",
						label: "配色",
						hint: "auto 跟随系统深浅色。",
						value: themeValue,
						options: [
							{ value: "auto", label: "跟随系统" },
							{ value: "light", label: "浅色" },
							{ value: "dark", label: "深色" },
						],
						disabled,
						onChange: (next) => write("theme", next),
					}),
					h("div", { className: "dsh-nudge-block", key: "cardcolor" }, [
						h("div", { className: "dsh-nudge-text", key: "text" }, [
							h("span", { className: "dsh-nudge-label", key: "label" }, "卡片底色"),
							h("span", { className: "dsh-nudge-hint", key: "hint" }, "留空跟随主题。" ),
						]),
						h(ColorSwatches, { key: "sw", value: text("cardColor"), disabled, onPick: (next) => write("cardColor", next) }),
						focusedRow("cardColor", "底色", "#1F2430"),
					]),
					h("div", { className: "dsh-nudge-block", key: "accentcolor" }, [
						h("div", { className: "dsh-nudge-text", key: "text" }, [
							h("span", { className: "dsh-nudge-label", key: "label" }, "强调色"),
							h("span", { className: "dsh-nudge-hint", key: "hint" }, "留空按类别：完成绿、待选橙、失败红；作用于图标盒、状态面板与底部进度条。" ),
						]),
						h(ColorSwatches, { key: "sw", value: text("accentColor"), disabled, onPick: (next) => write("accentColor", next) }),
						focusedRow("accentColor", "强调色", "#4DABF7"),
					]),
				]),

				h("div", { className: "dsh-nudge-group", key: "place", id: "dsh-nudge-g-place", "data-dirty": groupDirty("place") > 0 ? "1" : "0" }, [
					groupHead("place", "位置与停留", anchorLabel + " · " + num("staySeconds") + "s"),
					h("div", { className: "dsh-nudge-block", key: "anchor" }, [
						h("div", { className: "dsh-nudge-text", key: "text" }, [
							h("span", { className: "dsh-nudge-label", key: "label" }, "卡片落在哪"),
							h("span", { className: "dsh-nudge-hint", key: "hint" }, "点一格就是那个位置；拖过卡片之后以拖到的地方为准。" ),
						]),
						h(AnchorGrid, { key: "grid", value: text("anchor") === "" ? "bottom-right" : text("anchor"), disabled, onPick: (next) => write("anchor", next) }),
					]),
					h(NumberRow, {
						key: "staySeconds",
						label: "停留秒数",
						hint: "1–600 秒；待你选择的卡片按三倍算（不少于 30 秒）。",
						value: num("staySeconds"),
						min: 1,
						max: 600,
						disabled,
						onCommit: (next) => write("staySeconds", next),
					}),
					h(NumberRow, {
						key: "margin",
						label: "距屏幕边缘",
						hint: "0–400 像素。",
						value: num("margin"),
						min: 0,
						max: 400,
						disabled,
						onCommit: (next) => write("margin", next),
					}),
					h(SwitchRow, {
						key: "rememberPosition",
						label: "记住拖过的位置",
						hint: "拖过之后下次还在那儿；拖边改的尺寸也一起记住。换了落点就回到那个角落。",
						checked: bool("rememberPosition"),
						disabled,
						onChange: (next) => write("rememberPosition", next),
					}),
				]),

				h("div", { className: "dsh-nudge-group", key: "basic", id: "dsh-nudge-g-basic", "data-dirty": groupDirty("basic") > 0 ? "1" : "0" }, [
					groupHead("basic", "提醒", kindsLabel),
					h(SwitchRow, {
						key: "enabled",
						label: "启用提醒弹窗",
						hint: "关掉就不再弹任何卡片。",
						checked: bool("enabled"),
						disabled,
						onChange: (next) => write("enabled", next),
					}),
					h(SwitchRow, {
						key: "completed",
						label: "任务完成",
						hint: "回合正常结束时提醒。",
						checked: bool("kinds.completed"),
						disabled,
						onChange: (next) => write("kinds.completed", next),
					}),
					h(SwitchRow, {
						key: "needs_choice",
						label: "需要你选择",
						hint: "等你确认或者提问时提醒。",
						checked: bool("kinds.needs_choice"),
						disabled,
						onChange: (next) => write("kinds.needs_choice", next),
					}),
					h(SwitchRow, {
						key: "failed",
						label: "执行失败",
						hint: "报错、工具失败时提醒。",
						checked: bool("kinds.failed"),
						disabled,
						onChange: (next) => write("kinds.failed", next),
					}),
				]),

				h("div", { className: "dsh-nudge-group", key: "click", id: "dsh-nudge-g-click", "data-dirty": groupDirty("click") > 0 ? "1" : "0" }, [
					groupHead("click", "点击", clickLabel),
					h(SwitchRow, {
						key: "clickToFocus",
						label: "点击卡片回到 DSH",
						hint: "关掉后点一下只是把卡片收起来：不跳回 DSH，也不往剪贴板写这批提醒。和下面的「鼠标穿透」是二选一，打开一个会自动关掉另一个。",
						checked: bool("clickToFocus"),
						disabled,
						onChange: (next) =>
							next
								? writeMany([
										{ path: "clickToFocus", value: true },
										{ path: "clickThrough", value: false },
									])
								: write("clickToFocus", false),
					}),
					h(SwitchRow, {
						key: "clickThrough",
						label: "鼠标穿透（纯提示）",
						hint: "卡片完全不接鼠标：点下去落到后面的窗口上，等于它不存在。想彻底只当提示，把上面那颗也关掉；代价是不能拖、不能右键关，只等停留时间到点自己消失。预览卡不受影响。",
						checked: bool("clickThrough"),
						disabled,
						onChange: (next) =>
							next
								? writeMany([
										{ path: "clickThrough", value: true },
										{ path: "clickToFocus", value: false },
									])
								: write("clickThrough", false),
					}),
				]),

				h("div", { className: "dsh-nudge-group", key: "voice", id: "dsh-nudge-g-voice", "data-dirty": groupDirty("voice") > 0 ? "1" : "0" }, [
					groupHead("voice", "语音", voiceLabel),
					h(SwitchRow, {
						key: "sound.enabled",
						label: "卡片弹出时出声",
						hint: "提醒送达或原生通知提交成功后才出提示音；全屏改为系统通知加后台播报，静音时段和关闭的提醒类别不出声。默认念「类别 + 任务名 + 状态原因」。",
						checked: bool("sound.enabled"),
						disabled,
						onChange: (next) => write("sound.enabled", next),
					}),
					bool("sound.enabled")
						? null
						: h("p", { className: "dsh-nudge-warn", key: "soundoff" },
							"语音现在是关的，所以提醒不会出声。如果你没主动关过，多半是 profile 配置被重写过、回到默认值了。"),
					h(SelectRow, {
						key: "sound.source",
						label: "声音来源",
						hint: "预制语音用一个自然音色念完整内容（需装 dsh-voice 并联网）；系统朗读无需联网、能念任务与原因；本地文件支持 wav / mp3 / m4a。",
						value: ["preset", "tts", "file"].includes(text("sound.source")) ? text("sound.source") : "tts",
						options: [
							{ value: "preset", label: "预制语音（自然·需 dsh-voice）" },
							{ value: "tts", label: "系统朗读（默认·念任务与原因）" },
							{ value: "file", label: "本地音频文件" },
						],
						disabled,
						onChange: (next) => write("sound.source", next),
					}),
					text("sound.source") === "preset"
						? h(SelectRow, {
								key: "sound.presetVoice",
								label: "预制语音",
								hint: "晓晓 / 云希 / 晓伊：整句都由同一个自然音色念完（含任务名与原因）。",
								value: PRESET_VOICES.some(([id]) => id === text("sound.presetVoice")) ? text("sound.presetVoice") : "xiaoxiao",
								options: PRESET_VOICES.map(([id, label]) => ({ value: id, label })),
								disabled,
								onChange: (next) => write("sound.presetVoice", next),
							})
						: null,
					text("sound.source") === "preset"
						? h("p", { className: "dsh-nudge-warn", key: "presetreq" },
							"前置需求：需安装 dsh-voice 插件并保持联网；未装或断网时自动改用系统朗读（仍是一个音色念完整内容）。")
						: null,
					text("sound.source") === "file"
						? h(TextRow, {
								key: "sound.file",
								label: "音频文件",
								hint: "填绝对路径；找不到文件就静默跳过，卡片照常显示。",
								value: text("sound.file"),
								placeholder: "D:\sounds\ding.mp3",
								disabled,
								onCommit: (next) => write("sound.file", next),
							})
						: text("sound.source") === "tts" || text("sound.source") === "preset"
							? h(SelectRow, {
								key: "sound.phrase",
								wide: true,
								label: "念什么",
								hint: "选「完整」念类别 + 任务名 + 状态/原因，选「简版」只念类别，选「自定义模板」按你的模板念（可用 {kind} 类别、{project} 项目、{task} 任务名、{detail} 原因/进度、{count} 条数）。预制语音合成需装 dsh-voice 并联网，失败时自动回落系统朗读。",
								value: text("sound.phrase") === "" ? "auto" : text("sound.phrase"),
								options: [
									{ value: "auto", label: "简版：只报类别" },
									{ value: "detail", label: "完整：类别 + 任务名 + 状态/原因（默认）" },
									{ value: "custom", label: "自定义模板" },
								],
								disabled,
								onChange: (next) => write("sound.phrase", next),
							})
							: null,
					(text("sound.source") === "tts" || text("sound.source") === "preset") && text("sound.phrase") === "custom"
						? h(TextRow, {
								key: "sound.template",
								label: "播报模板",
								hint: "可用 {kind} 类别、{project} 项目名、{task} 任务名、{detail} 状态/原因/进度、{count} 条数；留空就等于「只报类别」。",
								value: text("sound.template"),
								placeholder: "{project} {kind}：{task} {detail}",
								disabled,
								onCommit: (next) => write("sound.template", next),
							})
						: null,
					text("sound.source") === "tts"
						? h(SelectRow, {
								key: "sound.voice",
								label: "朗读语音",
								hint: "系统里装的语音；列出来的是常见的几个，也可以用下面的框写任意名字（子串匹配）。",
								value: VOICE_PRESETS.some(([id]) => id === text("sound.voice")) ? text("sound.voice") : text("sound.voice") === "" ? "" : "custom",
								options: VOICE_PRESETS.map(([id, label]) => ({ value: id, label })),
								disabled,
								onChange: (next) => {
									if (next === "custom") return;
									write("sound.voice", next);
								},
							})
						: null,
					text("sound.source") === "tts"
						? h(TextRow, {
								key: "sound.voice.custom",
								label: "自定义语音名",
								hint: "留空用上面的选择；写名字的一部分即可，比如 Huihui。",
								value: VOICE_PRESETS.some(([id]) => id === text("sound.voice")) ? "" : text("sound.voice"),
								placeholder: "Huihui",
								disabled,
								onCommit: (next) => write("sound.voice", next),
							})
						: null,
					text("sound.source") === "tts"
						? h(NumberRow, {
								key: "sound.rate",
								label: "语速（-10–10）",
								hint: "0 是正常；负数更慢，正数更快。",
								value: num("sound.rate"),
								min: -10,
								max: 10,
								disabled,
								onCommit: (next) => write("sound.rate", next),
							})
						: null,
					text("sound.source") === "tts" || text("sound.source") === "preset"
						? h(NumberRow, {
								key: "sound.maxChars",
								label: "最多念几个字",
								hint: "10–200；太长的报错不该念半分钟。预置语音也按这个长度截断。",
								value: num("sound.maxChars"),
								min: 10,
								max: 200,
								step: 10,
								disabled,
								onCommit: (next) => write("sound.maxChars", next),
							})
						: null,
					h(NumberRow, {
						key: "sound.volume",
						label: "音量（0–100）",
						hint: "只影响这一声，不动系统音量。",
						value: num("sound.volume"),
						min: 0,
						max: 100,
						step: 5,
						disabled,
						onCommit: (next) => write("sound.volume", next),
					}),
					h("div", { className: "dsh-nudge-actions", key: "trysound" }, [
						h(
							"button",
							{
								key: "listen",
								type: "button",
								className: "dsh-nudge-btn",
								disabled,
								title: "按现在的设置播一次（语音总开关只影响真实提醒，试听照样出声）；语音相关的改动会一起生效（其它改动仍留在草稿里）",
								onClick: () => {
									const ops = Object.entries(draft)
										.filter(([path]) => path.startsWith("sound."))
										.map(([path, value]) => ({ op: "set", path: path.split("."), value }));
									ops.push({ op: "set", path: ["sound", "previewNonce"], value: String(Date.now()) });
									setFailure("");
									Promise.resolve(form.mutate(ops, freshRevision()))
										.then((ok) => {
											if (ok === false) setFailure("宿主没接受这次修改，已刷新成当前值。");
										})
										.catch((error) => {
											setFailure(`写入失败：${error instanceof Error ? error.message : String(error)}`);
										});
								},
							},
							"试听",
						),
					]),
					h(
						"p",
						{ className: "dsh-nudge-intro", key: "tryhint" },
						"「试听」按现在的设置播一次，不弹卡片、也不占卡片槽位。语音相关的改动会随试听一起写入（其它改动仍留在草稿里），所以改完直接点就能听。",
					),
				]),

				h("div", { className: "dsh-nudge-group", key: "when", id: "dsh-nudge-g-when", "data-dirty": groupDirty("when") > 0 ? "1" : "0" }, [
					groupHead("when", "什么时候弹", whenLabel),
					h(SwitchRow, {
						key: "showWhenFocused",
						label: "DSH 在前台时也弹",
						hint: "关掉就只在 DSH 不是前台窗口时提醒。",
						checked: bool("showWhenFocused"),
						disabled,
						onChange: (next) => write("showWhenFocused", next),
					}),
					h(SwitchRow, {
						key: "suppressWhenFullscreen",
						label: "全屏时不打扰",
						hint: "看视频、打游戏、演示时不在画面上弹卡；Windows 通知能力可用且未关闭时，改用不抢前台的原生通知并播报。关闭 Windows 通知仍会跳过提醒。",
						checked: bool("suppressWhenFullscreen"),
						disabled,
						onChange: (next) => write("suppressWhenFullscreen", next),
					}),
					h(SwitchRow, {
						key: "nativeNoticeWhenBackground",
						label: "其他应用在前台时用 Windows 原生通知",
						hint: "开着时，DSH 不是前台窗口就改发原生通知并后台播报，不弹卡片；DSH 在前台仍正常弹卡。关闭 Windows 通知时不会显示自定义卡片。",
						checked: bool("nativeNoticeWhenBackground"),
						disabled,
						onChange: (next) => write("nativeNoticeWhenBackground", next),
					}),
					h(SwitchRow, {
						key: "quietToolErrors",
						label: "回合中途报错不弹",
						hint: "AI 还在跑的时候工具出错先不打扰，等这一回合真的出错结束再提醒。",
						checked: bool("quietToolErrors"),
						disabled,
						onChange: (next) => write("quietToolErrors", next),
					}),
					h(SwitchRow, {
						key: "alertOnToolError",
						label: "工具报错也单独提醒",
						hint: bool("quietToolErrors")
							? "上面「回合中途报错不弹」开着，这一条现在不生效——工具报错会攒到回合结束再弹。想立刻弹，先关掉那一条。"
							: "单个工具调用失败时立刻弹一条（关掉就只在回合结束时提醒）。",
						checked: bool("alertOnToolError"),
						muted: bool("quietToolErrors"),
						disabled,
						onChange: (next) => write("alertOnToolError", next),
					}),
				]),

				h("div", { className: "dsh-nudge-group", key: "merge", id: "dsh-nudge-g-merge", "data-dirty": groupDirty("merge") > 0 ? "1" : "0" }, [
					groupHead("merge", "合并与静音", mergeLabel),
					h(NumberRow, {
						key: "mergeWindowMs",
						label: "合并窗口（毫秒）",
						hint: "这么近的多条提醒合并成一张清单卡（0–60000）。",
						value: num("mergeWindowMs"),
						min: 0,
						max: 60000,
						step: 100,
						disabled,
						onCommit: (next) => write("mergeWindowMs", next),
					}),
					h(NumberRow, {
						key: "maxItems",
						label: "清单最多几条",
						hint: "合并卡里最多列几条，多的收成「还有 N 条」（1–20）。",
						value: num("maxItems"),
						min: 1,
						max: 20,
						disabled,
						onCommit: (next) => write("maxItems", next),
					}),
					h(LinesRow, {
						key: "muteRanges",
						label: "静音时段",
						hint: "一行一段，写法是 22:00-08:00，可以跨零点；留空就是全天都提醒。",
						value: lines("muteRanges"),
						placeholder: "22:00-08:00",
						disabled,
						onCommit: (next) => write("muteRanges", next),
					}),
					mute.bad.length === 0
						? null
						: h(
								"p",
								{ className: "dsh-nudge-error", key: "mutebad", role: "alert" },
								"这几行写法不对，会被跳过：" + mute.bad.join("、") + "；写成 22:00-08:00 这样。",
							),
					mute.odd.length === 0
						? null
						: h(
								"p",
								{ className: "dsh-nudge-warn", key: "muteodd", role: "alert" },
								"这几行超出 24 小时，宿主不会跳过、而是照原样算：" +
									mute.odd
										.map((item) => `${item.line} → 实际按 ${clockText(item.from)}–${clockText(item.to)} 静音`)
										.join("；") +
									"。建议改成 00:00 起算的写法。",
							),
					mute.slots.length === 0 && mute.bad.length === 0
						? null
						: h(
								"p",
								{ className: "dsh-nudge-warn", key: "mutestate" + clock },
								muted ? "现在正处于静音时段，卡片不会弹。" : "现在不在静音时段。",
							),
				]),

				h("div", { className: "dsh-nudge-group", key: "debug", id: "dsh-nudge-g-debug", "data-dirty": groupDirty("debug") > 0 ? "1" : "0" }, [
					h("div", { className: "dsh-nudge-group-head", key: "head" }, [
						h(
							"button",
							{
								key: "title",
								type: "button",
								className: "dsh-nudge-group-toggle",
								"data-on": debugOpen ? "1" : "0",
								"aria-expanded": debugOpen ? "true" : "false",
								onClick: () => setDebugOpen(!debugOpen),
							},
							debugOpen ? "调试（点一下收起）" : "调试（点一下展开）",
						),
						h(ResetRow, { key: "reset", group: "debug", disabled, onReset: resetGroup }),
					]),
					debugOpen
						? h(
								"p",
								{ className: "dsh-nudge-intro", key: "previewhint" },
								"想看真卡长什么样、或者拖一拖摆位置：回「预览」组，点样卡底下那颗「在桌面上弹一张看看」。",
							)
						: null,
					debugOpen ? h(SwitchRow, {
						key: "debugPayload",
						label: "把每次弹出的内容落盘",
						hint: "排查「为什么没弹 / 弹得不对」时打开。",
						checked: bool("debugPayload"),
						disabled,
						onChange: (next) => write("debugPayload", next),
					}) : null,
					debugOpen ? h(TextRow, {
						key: "debugFile",
						label: "落盘文件",
						hint: "留空就是 %TEMP%\\dsh-nudge-payloads.jsonl。",
						value: text("debugFile"),
						placeholder: "留空使用默认路径",
						disabled,
						onCommit: (next) => write("debugFile", next),
					}) : null,
					debugOpen
						? h("div", { className: "dsh-nudge-row", key: "io" }, [
							h("div", { className: "dsh-nudge-text", key: "text" }, [
								h("span", { className: "dsh-nudge-label", key: "label" }, "导出 / 导入"),
								h(
									"div",
									{ className: "dsh-nudge-hint", key: "hint" },
									"「导出」把当前配置写成一段文本；把一段配置粘进来点「导入」就整段覆盖。换机器、让别人复现问题都靠它。",
								),
							]),
							h("textarea", {
								key: "dump",
								className: "dsh-nudge-areas",
								"aria-label": "导出或导入的配置文本",
								value: dump,
								placeholder: "点「导出」把当前配置写到这里，或者把别处的配置粘进来再点「导入」。",
								spellCheck: false,
								onChange: (event) => setDump(event.target.value),
							}),
						])
					: null,
					debugOpen
						? h("div", { className: "dsh-nudge-actions", key: "iobtn" }, [
							dumpNote === ""
								? null
								: h("p", { className: "dsh-nudge-warn", key: "dumpnote" }, dumpNote),
							h("button", { key: "dumpbtn", type: "button", className: "dsh-nudge-btn", disabled, onClick: exportText }, "导出"),
							h(
								"button",
								{
									key: "loadbtn",
									type: "button",
									className: "dsh-nudge-btn",
									disabled: disabled || dump.trim() === "",
									onClick: importText,
								},
								"导入",
							),
						])
					: null,
				]),

				h("div", { className: "dsh-nudge-applybar", key: "applybar", "data-dirty": pending > 0 ? "1" : "0", role: "status" }, [
					h(
						"span",
						{ className: "dsh-nudge-applytext", key: "text" },
						pending > 0
							? pending + " 项改动还没保存"
							: saved === true
								? "已保存"
								: "没有未保存的改动",
					),
					pending > 0 && dirtyGroupNames.length > 0
						? h(
								"span",
								{ className: "dsh-nudge-applywhere", key: "where" },
								dirtyGroupNames.map((name, index) => [
									index === 0 ? null : h("span", { key: "sep" + index, className: "dsh-nudge-applysep" }, " · "),
									h(
										"button",
										{
											key: "jump" + name,
											type: "button",
											className: "dsh-nudge-applylink",
											title: "跳到「" + name + "」",
											onClick: () => jumpTo((NAV_GROUPS.find(([, label]) => label === name) ?? ["", ""])[0]),
										},
										name,
									),
								]),
							)
						: null,
					h(
						"button",
						{
							key: "apply",
							type: "button",
							className: "dsh-nudge-btn",
							"data-on": "1",
							disabled: disabled || pending === 0,
							onClick: applyDraft,
						},
						"应用",
					),
					h(
						"button",
						{
							key: "discard",
							type: "button",
							className: "dsh-nudge-btn",
							disabled: disabled || pending === 0,
							onClick: discardDraft,
						},
						"放弃",
					),
					failure === ""
						? null
						: h("p", { className: "dsh-nudge-error dsh-nudge-applyerror", key: "applyerror", role: "alert" }, failure),
				]),
				h("div", { className: "dsh-nudge-resetall", key: "resetall" }, [
					h(
						"span",
						{ className: "dsh-nudge-applytext", key: "text" },
						resetAllArmed
							? "再点一下就把全部 " + allDefaults().length + " 项写回出厂值（还没保存，可以「放弃」）"
							: "把全部设置一起写回出厂值",
					),
					h(
						"button",
						{
							key: "resetallbtn",
							type: "button",
							className: "dsh-nudge-btn",
							"data-armed": resetAllArmed ? "1" : "0",
							disabled,
							onClick: () => {
								if (!resetAllArmed) {
									setResetAllArmed(true);
									return;
								}
								setResetAllArmed(false);
								writeMany(allDefaults());
							},
						},
						resetAllArmed ? "确认全部恢复" : "全部恢复默认",
					),
				]),
				h("p", { className: "dsh-nudge-stamp", key: "stamp" }, "提醒弹窗设置页 · 修订 " + PANEL_REVISION),
			]);
		}

		/**
		 * @param {object} ctx 客户端插件上下文
		 */
		function apply(ctx) {
			const form = ctx.configForms.get(ENTRY);
			ctx.slots.inject(SECTION, () =>
				ctx.slots.register(
					{
						name: SECTION,
						id: ENTRY,
						order: ORDER,
						label: () => "提醒弹窗",
						inject: () => ({ configForm: form }),
					},
					NudgeSettingsSection,
				),
			);
		}

		const inject = ["slots", "configForms"];

		exports.apply = apply;
		exports.inject = inject;
		exports.groupDefaults = GROUP_DEFAULTS;
		exports.name = "dsh-nudge";
		return module.exports;
	},
});