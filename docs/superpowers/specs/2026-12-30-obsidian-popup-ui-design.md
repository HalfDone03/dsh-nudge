# Obsidian Atelier 弹窗 UI 重构设计规格

日期：2026-12-30。状态：用户已通过双主题矢量小样选定方向 1（Obsidian 黑曜光影），并确认设置页样卡同步更新。

## 1. 目标与不可破坏契约
- 全面替换桌面卡片视觉层（抛弃左侧分离竖条、Segoe 图标字体 `0xE73E`、整块彩色底色 verdict 框与重复冒号前缀）。
- 保持 `popup.ps1` 纯 ASCII（中文全部由 payload 下发；标点用 `[char]`）。
- 保持全部参数、stdout JSON 协议字段与顺序（`shown` 先于 `Start-CardSound`）、单卡槽位互斥/替换、全屏与前台抑制、原生通知兜底、声音全链路、位置记忆与九宫格锚点、拖拽移动与四边四角原生缩放文字自适应、点击跳转+复制/点击不跳转/右键收起/点击穿透、预览常驻与 StopFile/payload 原地刷新、看门狗强退。
- `ShadowPad` 仍为 14，`$script:CardWidth` 仍为 384，`$card.Margin = $script:ShadowPad` 与快照外框 12px 留白不变（默认快照宽仍为 436，`width + 52` 规则不变）。

## 2. 视觉令牌（深/浅双主题）
- 表面：深色 `#F21B1E28`→`#FC12141C` 纵向渐变；浅色 `#FEFFFFFF`→`#FFF4F6FA`。圆角 `CardRadius = 14`，1px 细描边（failed/needs_choice 带淡状态色边，hover 提亮），柔和环境阴影（Blur 26 / Depth 7，dark opacity 0.5 / light 0.20），`FrameBg` 保留。
- 文本全部改为高对比度实色（不再用 30–36% 透明度的灰白字）：深色 Primary `#F5F6FA`、Body `#E2E7F2`、Muted `#B5BDCE`、Faint `#A3ABBD`、Footer `#A3ACBE`；浅色 Primary `#16181F`、Body `#2D323F`、Muted `#555D6E`、Faint `#626A7B`。所有文字角色与卡片底色对比度 >= 4.5:1，并新增自测 WCAG 对比度断言。
- 状态墨水（文字/图标用高可读色，圆点/进度条/竖线用 payload accent）：深色 failed `#FDA4AF`、needs_choice `#FCD34D`、completed `#6EE7B7`；浅色对应 `#BE123C` / `#B45309` / `#047857`。尊重 `Get-FontColor` / `Get-FontWeight` 用户覆盖。

## 3. 结构与排版
- 顶层：内容 `StackPanel`，Margin `22,19,22,16`，无外贴色条。
- Header（`visible.title`）：左侧 32x32 圆角 9px 细边方糖图标盒 + 1.5px 线性矢量 Path 图标（completed 勾、failed 圆叉、needs_choice 三角叹号，或保留 `Payload.glyph` 判断兜底）；`label`（title 角色默认 13 SemiBold）+ 空心细边计数胶囊（count>1，Consolas 数字）；右侧 `at` 时间（Consolas tabular，time 角色默认 10.5）+ 竖细线分隔 + 24x24 细线关闭 `×` 按钮（Preview 或 clickThrough 时隐藏）。
- 单条正文：项目行（13px 文件夹矢量图标 + `context`，project 角色默认 13 Medium，`visible.project`）→ 任务大标题（`headline`，task 角色默认 18 SemiBold，Wrap，3 行上限，`visible.task`）→ 原因区（2px 圆角 accent 细竖线拉伸全高 + 流式 TextBlock：状态词 Run（status 角色 Semibold 状态墨水）+ ` · ` + 原因 Run（reason 角色 11.5，`VerdictText` 色），无重复冒号前缀、无厚重底色板，`visible.status`）。
- 多条列表（`visible.items`）：顶部发丝分隔线 + 行组件：首行 5px 状态圆点 + 项目（12 SemiBold）+ 同行状态词（10.5 状态墨水），右侧等宽时间（10.5 TextFaint）；下方缩进 12px 对齐的任务标题（12.5 Wrap）与原因（11 Wrap，最多 4 行）；行间发丝线分隔。
- More（`visible.more`）与 Footer（`visible.footer`）：底部发丝分隔线 + 左箭头矢量图标 + `footer` 文字（11px TextFaint/FooterText），右侧实时倒计时秒数（如 `12s`）。
- 进度条：footer 下方 2px 圆角细轨道，accent 填充随停留时间线性收缩（100ms DispatcherTimer 更新，Preview 模式隐藏）；悬停、拖拽、缩放、SizeChanged 重启 `$timer` 时同步重置 `dwellUntil` 与进度条。

## 4. 交互增量（不改变旧契约）
- 保留 `$firstCarrier` 去上边距机制与 `$header`/`$divider`/`$footer` 变量名，保证关闭所有区块组合下顶对齐不塌。
- 新增右上角关闭 `×` 命中区：点击只收起（reason=`dismissed`），不跳转、不写剪贴板；通过 `$script:overClose` 标记与事件 Handled 确保不误触发拖动或主卡点击，原有鼠标计时器/拖拽/缩放逻辑不动。
- 保留 320ms pressGrace、悬停 BorderBrush 高亮与 timer 重置、`Update-CardInPlace` 原地刷新（`$Window.MinHeight = 90`）、`Get-FontWeight` >= 14 处调用点。

## 5. 设置页样卡与自测同步
- `client.js`：`ROLE_SIZE` 更新为 `{ title: 13, project: 13, task: 18, reason: 11.5, status: 11, time: 10.5, more: 11, footer: 11 }`；`ROLE_LOOK` 字重与浓淡同步新令牌；样卡改为 Obsidian 结构（32px 图标盒 + SVG 线性图标 + 标题 + 时间、项目行、18px 任务、竖线原因区、发丝线与底部提示、预览进度线），保留点行选角色、`.dsh-nudge-card-body > *:first-child{margin-top:0}` 与「在桌面上弹一张看看」按钮；「左侧竖条」设置项文案改为「强调色」（同时更新 `lib/index.js` 注释）。
- `lib/index.js`：仅更新 `accentColor` 注释，逻辑与 `DEFAULTS` 键值不动。
- `scripts/selftest.mjs`：同步更新少量绑定旧实现字符串的断言（project 13、task 18、强调色 label、样卡 CSS 字符串），新增矢量图标无图标字体（禁 `0xE73E`/`$script:IconFont`）、关闭按钮/倒计时条存在、全角色 WCAG >= 4.5 对比度断言；用 `--update-baseline` 重生成快照基线后，再跑默认完整自测确认全部 PASS。