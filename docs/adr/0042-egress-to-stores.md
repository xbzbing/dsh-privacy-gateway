# ADR-0042：存储类出口的单向脱敏

- 状态：Accepted（2026-12-07）
- 相关：`src/redact/egress.ts`、`src/dispatcher.ts`、`src/engine.ts`、`src/config.ts`、`src/redact/placeholder.ts`、`src/transport/request.ts`、ADR-0001、ADR-0003、ADR-0005、ADR-0008、ADR-0037、ADR-0040

## Context

有些插件把会话原文交给这台机器之外的存储服务，之后再由那边用模型提取长期记忆（OpenViking 的 `dsh-memory-plugin` 是第一个：采集与召回都走插件自己的 `fetch`，见 `shared/batch-send.mjs`、`shared/recall-core.mjs`）。这些请求不是模型调用：

- 它们的 body 有一半不是模型形状（单条回退 `{role, parts}`、`{query}`、`PATCH /config`），模型路径的 `isModelRequest` 不认；
- 批量 body 恰好带根级 `messages`，会被模型路径当模型请求处理，但那只是形状巧合：换成单条或换一层就不成立；
- 它们不经过 `llm/stream`，所以把 `intercept` 切到 `stream` 反而让 dispatcher 整体退出；而 `stream` 也看不到这些 HTTP 写入；
- `restoreLog` 只决定模型回复是否还原，不改变用户输入、工具输出和已落盘历史，所以关掉它并不等于这些内容不会被交出去。

存储服务收到内容后，服务端会再调模型分析，因此「服务端收到」等于「内容已经离开本机」。要保住的核心功能是技术方案、决策理由与工具执行证据照常进入长期记忆，去掉的是密钥、凭据与（可选的）个人信息。

## Decision

在 dispatcher 上增加一条**与模型路径正交**的出口路径，按配置的目标 host 生效，默认关闭。

- **目标由配置给出**：`egressHosts` 列出 `host` 或 `host:port`（不区分大小写，空 = 关闭）。粘贴整条 URL 也可以：解析后只留 host，scheme、凭据、路径与默认端口（80、443）去掉，因为 URL 的 host 本来就不带它们；带非默认端口时 `host:port` 与目标的 `host` 精确匹配。不猜 body 形状，也不按路径前缀白名单：命中的 host 上，带可读 body 的请求一律按出口处理。
- **单向**：出口不改写回复，也不参与还原。凡命中都被换成带 `EGRESS_REDACTED` 命名空间的标记，**不写入值表**；模型路径已经写下的 `DSH_REDACTED` 占位符在同一份内容里改为出口命名空间，保留 kind 与 hash，但回复还原器不再匹配（ADR-0037）。因此长期记忆里的标记不会在之后某个模型轮次被换回真值，重启后重新登记同一个值也一样。
- **规则复用，豁免不复用**：finders、HMAC key、`words`、`cookieNames`、`secrets` 与模型路径相同，所以同一份内容两边认出的是同一批值；`allow`、`actions`、`shape`、`protectEnvBlock`、`protectTools` 与模型的 `KEPT`／`isID`／签名 URL 例外都不继承——它们是厂商兼容语义，对第三方存储没有理由。JSON 键与值一样检查。
- **只保留协议槽位**：`role`、`type`、`message_kind`、`tool_status`、`context_type`、`memory_type` 的值按小写标识符保留；`uri`／`tool_uri`／`skill_uri`／`target_uri`／`resource_uri` 按 scheme URI 保留；`id`、`tool_id`、`call_id`、`tool_use_id`、`turn_id`、`session_id`、`peer_id`、`actor_peer_id`、`source_message_ids`、`created_at`、`updated_at` 按标识符形状保留。按**精确键名**判断，不做 `*_id` 后缀豁免：`credential_id` 之类不在名单里。协议槽位之外的一切字符串都过 finder；数字不扫描（与模型路径一致）。
- **两条开关分层**：`enabled`、`/privacy off` 与 `egressHosts` 决定出口是否生效；会话开关、`excludeProviders`、`excludeHosts` 一律不豁免出口——记忆是跨会话的，一个关了脱敏的会话不应污染它。命中出口的 host 上，模型请求也让给出口路径（宁可少还原，也不留未脱敏的一份）。
- **两种拦截模式下都在**：`intercept: stream` 时 dispatcher 保持安装，`skip()` 让所有模型请求原样通过，只剩出口路径；切回 `dispatcher` 不重复安装（ADR-0040 的补充）。
- **失败语义**：`walkJSON` 认不出（重复键、不是 JSON）、不是 UTF-8、超过 `egressMaxBytes`、脱敏抛错，都不发请求（ADR-0005），并以 `DSH_PRIVACY_GATEWAY_EGRESS` 失败；不伪造状态码。`egressNonJson: 'pass'` 只放行「不是单个 JSON 值」的 body（原样发出，每个 host 提示一次）；**重复键这类歧义 JSON 一律不发**，因为读不准就谈不上脱敏。运行中的引擎没有出口能力时同样不发，而不是放行。
- **有界读取**：`egressMaxBytes`（默认 8 MiB）同时约束累计读取与每一层解压输出；解压把上限交给 zlib（`maxOutputLength`），超限在解压器内部就失败，不先分配完整输出，随后停读并释放生产者。
- **记录**：`what: 'egress'`，只记目标 host、替换处数与首尾提示（ADR-0008、0019），不归属会话、不写 `vendorView`、不写 `detection`；位置用的是**已改名的键**，键里的真实值不会经 `at.path` 回到记录里。`Content-Length` 与 `Content-Encoding` 按改写结果重算。

## Consequences

- 覆盖的是宿主进程里、经 undici 全局 dispatcher 的出口请求：采集（批量与单条回退）、离线重放、召回查询、`PATCH /config`。切换拦截层不再让这条路径消失。
- **不覆盖**：独立 MCP 子进程（`servers/mcp-proxy.mjs`，自己的 `fetch`）与任何非本进程的 harness；`node:http`、WebSocket 与独立 HTTP 客户端；附件与 multipart 内容；本地 `~/.openviking/pending`、`hook-state` 与笔记文件里的原文；已经上传的历史；规则没认出的未知凭据。
- 打到出口 host 的 WebSocket／CONNECT 一律拒绝：升级后的字节不经过网关，无法脱敏。
- 与模型 host 重叠时以出口为先，代价是该 host 的模型请求也不会还原；文档要求 `egressHosts` 只填存储或记忆服务，并建议在配置页二次确认「移除一个 host 会恢复原样发送」。
- 出口 body 会被完整缓冲到上限，大 body 的延迟与内存随之上限；超限的请求失败，插件的重试策略可能把它排进本地待发队列（原文仍只在本机），下次重放仍经过出口。
- `egressNonJson: 'pass'` 明确破坏了「目标 host 上不出现未脱敏内容」的承诺，只适合确认该 host 不接受 JSON 之外的东西、且更在意可用性的场景。
- 协议槽位按形状保留，存在一处有界残留：恰好落在这些键下、且形如小写标识符（或 URI）的密钥不会被换掉；同样的值出现在别处仍会被换。
