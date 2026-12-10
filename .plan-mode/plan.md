# 计划：语音"时有时无"——消除静默降级

## Goal

让语音**每次都出声、且尽量都是自然音**，而不是"网络好就自然音、网络差就机械音、甚至无声"。

## 已查证的根因（三者叠加）

1. **2.5 秒硬超时 → 静默降级**：`ensureNeuralAudioWithin` 只等 `NEURAL_SYNTH_WAIT_MS = 2500`，
   超时返回 `''`；随后 `soundFor()` 查缓存未命中就把 `source` 改成 `tts`（机械音）。
   网络抖动时自然音、网络慢时机械音——这是"一会儿有效一会儿没效"的主因。
2. **进程重启后内存缓存为空**：`neuralAudioCache` 是 Map；`restoreNeuralCache()` 依赖
   `%TEMP%` 下的索引 JSON，重启后首次提醒通常冷缓存 → 必走机械音。
3. **配置可能再被重写**：`sound.enabled` 曾因 `cordis.patch.yml` 被覆盖而复位成 `false`，
   此时**完全无声**（比机械音更像"没生效"）。

实测：本机网络正常时合成约 1.4s 内完成，拿到 `neuralFile`；冷缓存时 `source=tts`。

## Ordered steps

1. **超时不再静默降级**：超时后不立刻把 `source` 改成 `tts`，而是
   - 若**上次同一文案**已合成好（缓存有），直接用它；
   - 否则**先播系统朗读保住"有声"**，同时后台继续合成，下一句起用自然音；
   - 把降级原因写进状态行（`reason=synth-timeout`），便于排查。
2. **启动预热**：`restoreNeuralCache()` 之后，用最近用过的文案预合成一次（fire-and-forget），
   提高重启后首句命中率。
3. **配置丢失自愈提示**：设置页检测 `sound.enabled` 为 `false` 时给一句明确提示
   （"语音当前是关闭的，可能是配置被重置"），避免用户误判为"坏了"。
4. 补断言：超时不产生 `source=tts` 静默；预热存在；设置页提示存在。
5. 自检 + 探针 + 文档 + 发版 2.3.8。

## Acceptance checks

| ID | 命令 | 期望 |
| --- | --- | --- |
| C1 | `grep -n 'synth-timeout' lib/index.js lib/popup.ps1` | 状态行带上超时原因 |
| C2 | `grep -n 'function warmNeuralCache' lib/index.js` | 预热函数存在并被调用 |
| C3 | 单测：模拟合成永远挂起，检查 payload `sound.enabled` 仍为 true 且 `text` 非空 | 保底有声 |
| C4 | `node scripts/selftest.mjs 2>&1 \| tail -1` | ALL PASS (>=327) |
| C5 | `python -c "print(sum(1 for b in open('lib/popup.ps1','rb').read() if b>=128))"` | 0 |
| C6 | 4 个 probe-*.ps1 | 全 PROBE OK |

## Risks

- 超时保底"先播系统朗读"意味着该次仍是机械音；但**至少有声**，且后台合成后下次是自然音。
  （若要求"宁可晚一点也要自然音"，可把超时调大到 5–6 秒，代价是卡片晚出。）
- 启动预热会发一次网络请求；失败静默，不影响启动。
- 设置页提示只是文案，不改行为。
