# 计划：修复"全屏游戏时任务完成不弹窗"

## Goal

用户前台玩全屏游戏、后台任务完成时，**应该弹出提醒**。当前不弹，因为 `suppressWhenFullscreen` 默认开。

## 根因（已查证）

- `lib/index.js:205` `DEFAULTS.suppressWhenFullscreen: true`
- `lib/index.js:1153` 开启时给 helper 传 `-SuppressWhenFullscreen`
- `lib/popup.ps1:1744-1751` helper 在前台是全屏应用（游戏/放映）时写 `suppressed; reason=fullscreen` 后直接退出，整批丢弃（不排队）
- `client.js:602`、`cordis.patch.yml:24` 同为 `true`
- `scripts/selftest.mjs:212` 断言"默认全屏时不打扰"为 true

行为是**刻意设计**（避免卡片打断游戏），但默认值让用户"任务完成却没提醒"，与插件核心用途冲突。

## Ordered steps

1. 把默认值改为 **false**：`lib/index.js` DEFAULTS、`client.js` GROUP_DEFAULTS、`cordis.patch.yml` 三处。
2. 更新 schema 描述（`lib/index.js:497`）与 README 配置注释，说明默认改为"全屏也弹"，想避免打断游戏时可手动开。
3. 更新自检：`scripts/selftest.mjs:212` 改为断言默认 false；补充"默认 false 时宿主不传 `-SuppressWhenFullscreen`"的断言。
4. 自检全绿 + 端到端验证（配置 false 时 spawn 参数不含该开关；helper 在普通前台正常弹卡）。
5. 文档（CHANGELOG、README 时机会弹小节）+ 发版 2.3.7。

## Acceptance checks

| ID | 命令 | 期望 |
| --- | --- | --- |
| C1 | `node -e "import('./lib/index.js').then(m=>console.log(m.DEFAULTS.suppressWhenFullscreen))"` | `false` |
| C2 | `grep -n 'suppressWhenFullscreen: ' cordis.patch.yml` | `false` |
| C3 | `grep -n '"suppressWhenFullscreen", false' client.js` | 命中 |
| C4 | 端到端：`normalizeConfig({})` 后看 PopupRunner 生成的 args | 不含 `-SuppressWhenFullscreen` |
| C5 | `node scripts/selftest.mjs 2>&1 \| tail -1` | ALL PASS (>=327) |
| C6 | `python -c "print(sum(1 for b in open('lib/popup.ps1','rb').read() if b>=128))"` | `0` |

## Risks

- 默认开→关是行为变更：全屏时卡片会弹出在游戏画面上。这是用户明确要求的行为；不想被打断的人可手动打开该开关。
- 技术上，置顶窗口压在**独占全屏**游戏上可能导致游戏最小化/闪烁。保留开关可让用户在这种情况自行关闭该功能；默认改为开后，该风险由用户自行判断。
- 改动只动默认值，逻辑不变，回归面小。
