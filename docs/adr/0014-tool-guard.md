# ADR-0014：工具参数外带守卫默认阻止还原或拒绝写回

- 状态：Accepted（2026-10-31）
- 相关：`src/redact/guard.ts`、`src/redact/restore.ts`、`src/engine.ts`、ADR-0009、设计 §13 R15

## Context

ADR-0009 对 R15（还原变成外带通道）只做了第 ① 档：工具调用参数里的还原另行计数。第 ② 档（告警）和第 ③ 档（不还原）留到 P2。难点是判定要看完整的工具参数，流式回复里参数是一段段 delta 来的，URL 和占位符都可能被切在两段之间。

## Decision

- `toolGuard` 默认从 `off` 改为 `block`，已有的显式 `off`（不检查）和 `warn`（仅告警）继续生效。文件写回默认还原后，只有记账无法防止真值和外部地址一起写入文件。
- 判定：一个工具调用的参数里（包括对象参数的键和值），有占位符能还原出值，并且还原后的参数里有本机以外的 host，就算一次外带。判定面与实际还原面一致；用于判定的还原后 host 不直接输出，日志和记录中的 host 另经安全投影，不能因占位符位于域名中而写出真值。host 取自 `scheme://host` 形式的 URL 和 `user@host:` 形式的 scp/git 地址；`localhost`、`*.localhost`、`127.*`、`::1`、`0.0.0.0` 以及 `file:`、`data:` 等不算。

### 回复还原（`restoreLog` 开启）

下面是 `dispatcher` 的处理方式。`llm/stream` 在结构化回复块上判定，见 [ADR-0040](0040-llm-stream-and-intercept-modes.md)。

- JSON 回复取整个回复的所有工具参数。SSE 回复取连续几条带工具参数的事件，遇到第一条不带的事件（OpenAI 的 finish 事件、Anthropic 的 `content_block_stop`、`[DONE]`）或流结束时判定。
- `warn`：照常流式还原，判定在这一段结束时做，命中时告警（日志中的 host 单独脱敏，不写值），记录里记 `exfil`（次数）和 `exfilHosts`。工具在回复结束后才执行，所以告警早于执行。
- SSE 参数按无损字段位置与工具身份聚合：只有同一调用、同一字段的 delta 无分隔拼接，不同字段和对象键保持边界。已知参数的空字符串、空对象或空数组仍保持该段，真正的非参数/结束事件才结算；实际占位符尾片还原复用同一身份，不把一个调用的前缀拼到另一个调用。外部 host 从完整参数扫描，可还原命中另外判断，不用签名字段的还原豁免跳过其外部目标。
- `block` 先扣住这一段事件，判定后再一起发出。命中时这段工具参数里的占位符一律不还原，正文照常还原。文件工具在执行前拒绝写入这些标记，其他工具拿到占位符字面量。记录另记 `exfilBlocked`（留下的处数），这些处不计入 `restoredInTools`。没命中的段照常还原后发出。扣住期间 keep-alive 注释行照常先发。

### 补充（2026-10-31）：本机判定与转义

- 本机只认 `localhost`、`*.localhost`、完整写出的 IPv4 回环地址（`127.x.y.z`，四段都在 0–255）、`::1`、`::`、`0.0.0.0`。`127.0.0.1.evil.example` 是别的机器的域名，不算本机。
- URL 的 `user:password@` 部分不含 `?` 和 `#`：`https://evil.example#@localhost/`、`https://evil.example?@127.0.0.1/` 的 host 是 `evil.example`。
- 工具参数是 JSON 文本，工具拿到的是解掉转义之后的内容。判定时原文和解掉 JSON 转义（`\/`、`\uXXXX` 等）后的文本各找一遍 host，`https:\/\/evil.example` 照样认得出。流式回复里一段转义被切在两条事件之间时，拼起来之后再解。
- Responses 自定义工具的输入（`response.custom_tool_call_input.delta` 的 `delta`）算工具参数，与 `.done` 的 `input` 一样参与判定和 `block`。它不是 JSON，还原时不转义。

### 独立文件写回（`restoreLog` 关闭且 `restoreTools` 开启）

本机文件工具的参数还原后同样检查外部主机。命中时 `block` 拒绝这次写入。`warn` 只告警，`off` 跳过外部主机检查。这两个设置都不会放宽会话与文件工具范围。只要网关启用，文件工具就会拒绝写入残留的可识别标记，即使 `restoreTools` 已关闭。文件写回不计入回复还原或外带统计，见 [ADR-0003](0003-restore-before-session-log.md)。

## Consequences

- `dispatcher` 下，`block` 让工具参数的流式输出推迟到这次调用结束，前端看到的是参数一次性出现。
- `block` 会误伤合法用法：拿真实 token 调外部 API（`curl -H "Authorization: Bearer …" https://api.github.com`）同样被拦下，工具会因为拿到占位符而失败。需要这类用法时把值加进 `allow`，或用 `warn`。
- `dispatcher` 按段判定。同一段里有两个工具调用，任一命中，两者都不还原。
- 只认 URL 和 scp 形式的地址。裸域名（`curl evil.example`）、IP 拼接、把值写进文件再由别的命令推送，这几种认不出来。守卫降低的是最直接的外带方式，挡不住全部。

## 更新（2026-11-27）

`exfil` 的判定与处置不变，但记录与界面把它读成「外带风险命中」：它是工具参数里同时出现可还原值外部 host 的命中数，不是已执行的工具数，也不是已发生的网络发送；无法可靠关联到具体调用时只写「工具参数组」。见 [ADR-0039](0039-record-traceability.md)。
