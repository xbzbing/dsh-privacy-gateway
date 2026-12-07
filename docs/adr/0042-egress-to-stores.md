# ADR-0042：存储类出口的单向脱敏

- 状态：Accepted（2026-12-07）
- 相关：`src/egress/`、`src/dispatcher.ts`、`src/engine.ts`、`src/config.ts`、`src/redact/egress.ts`、`src/redact/placeholder.ts`、`src/redact/key.ts`、`src/transport/`、ADR-0001、ADR-0002、ADR-0003、ADR-0005、ADR-0008、ADR-0019、ADR-0037、ADR-0040、ADR-0041

## Context

有些插件把会话原文交给这台机器之外的存储服务，之后再由那边用模型提取长期记忆（OpenViking 的 `dsh-memory-plugin` 是第一个：采集与召回都走插件自己的 `fetch`，见 `shared/batch-send.mjs`、`shared/recall-core.mjs`）。这些请求不是模型调用：

- 它们的 body 有一半不是模型形状（单条回退 `{role, parts}`、`{query}`、`PATCH /config`），模型路径的 `isModelRequest` 不认；
- 批量 body 恰好带根级 `messages`，会被模型路径当模型请求处理，但那只是形状巧合：换成单条或换一层就不成立；
- 它们不经过 `llm/stream`，所以把 `intercept` 切到 `stream` 反而让 dispatcher 整体退出；而 `stream` 也看不到这些 HTTP 写入；
- `restoreLog` 只决定模型回复是否还原，不改变用户输入、工具输出和已落盘历史，所以关掉它并不等于这些内容不会被交出去。

存储服务收到内容后，服务端会再调模型分析，因此「服务端收到」等于「内容已经离开本机」。要保住的核心功能是技术方案、决策理由与工具执行证据照常进入长期记忆，去掉的是密钥、凭据与（可选的）个人信息。

**被否掉的备选**（都试过论证，都不如现方案）：

- **只靠模型路径覆盖**：上面四条决定了它只能碰巧命中一部分 body，`{query}` 与 `PATCH /config` 完全不覆盖。
- **按 URL 路径白名单命中**：记忆服务的路由随版本变（`/sessions/{id}/messages/batch`、`/messages`、`/search/search`…），漏一条就是静默明文出网；按 host 命中没有这个失效模式。
- **在记忆服务侧脱敏**：那台机器不受这台机器控制，「发出去之后」才处理等于没有保证。
- **出口也写值表，召回后还原**：看起来能保留可读性，实际把「存储里有一份真值」变成了「存储里有一份随时能还原的密文」，一次表命中就能把长期记忆里的标记换回真值，与「单向」直接冲突。
- **出口复用模型的 `KEPT`／`shape`／`<env>`／工具定义豁免**：那些是厂商兼容语义（猜错就 400），对第三方存储没有理由，而且会把明文放回来。

## Decision

在 dispatcher 上增加一条**与模型路径正交**的出口路径，按配置的目标 host 生效，默认关闭。判定顺序是安全不变式：出口在会话开关、`excludeProviders`、`excludeHosts` 与模型路径之前。

- **目标由配置给出**：`egressHosts` 列出 `host` 或 `host:port`（不区分大小写，空 = 关闭）。粘贴整条 URL 也可以：解析后只留 host，scheme、凭据、路径、查询与默认端口（80、443）去掉；逗号、空格或换行粘贴的多条按多条处理。**两侧共用 `src/egress/host.ts` 的 `canonicalHost`**：配置条目和请求目标都经 `URL` 读一遍，于是尾点、国际化域名的 punycode、长写 IPv6、端口前导零、裸条目里的 userinfo 不会让「配了却没命中」。不带端口的条目覆盖该 host 的所有端口。不猜 body 形状，也不按路径前缀白名单。
- **单向**：出口不改写回复，也不参与还原。凡命中都被换成 `EGRESS_REDACTED` 命名空间的标记，**不写入值表**。标记的 hash 不是模型 hash，而是**由模型 hash 再派生一次**（`HMAC(key, 'EGRESS\0' + head)`）：同一份内容里的 `DSH_REDACTED` 占位符被改写成派生标记，kind 保留、hash 换成派生值。这样即使有人把存储里的标记改回 `DSH_REDACTED`，它指到的 8 位也不是值表里的任何一个，重启后重新登记同一个值也一样（ADR-0002 的模型 hash 不变，已落盘占位符照旧可还原）。
- **规则复用，豁免不复用**：finders、HMAC key、`words`、`cookieNames`、`secrets` 与模型路径相同；`allow`、`actions`、`shape`、`protectEnvBlock`、`protectTools` 与模型的 `KEPT`／`isID`／签名 URL 例外都不继承。JSON 键与值一样检查。
- **个人信息单独开关**：`egressPersonal` 与模型的 `personal` 相互独立，默认都关。理由不同：模型侧关个人信息是因为它影响可读性与成本，存储侧关是因为长期记忆要保住技术方案与工单号一类的数字串，而手机号、证件号、卡号进了长期记忆就再也拿不出来。两者互不影响，任一方向都能单独改（`reconfigure` 同时重建两个 masker）。
- **只保留协议槽位，且 finder 优先**：`role`、`type`、`message_kind`、`tool_status`、`context_type`、`memory_type` 按小写标识符保留；`uri`／`tool_uri`／`skill_uri`／`target_uri`／`resource_uri` 按 scheme URI 保留；`id`、`tool_id`、`call_id`、`tool_use_id`、`turn_id`、`session_id`、`peer_id`、`actor_peer_id`、`source_message_ids`、`created_at`、`updated_at` 按标识符形状保留，按**精确键名**判断（不做 `*_id` 后缀）。**先跑 finder，只有它什么都没命中时才按形状保留**：值表里已知的密钥、落在 `id` 下的 JWT、`?access_token=…` 这类签名 URL 都会被换掉，代价是那条 URI 不再能被存储端打开——宁可请求失败，也不留未脱敏的一份。
- **两条开关分层**：`enabled`、`/privacy off` 与 `egressHosts` 决定出口是否生效；会话开关、`excludeProviders`、`excludeHosts` 一律不豁免出口——记忆是跨会话的。命中出口的 host 上，模型请求也让给出口路径。
- **两种拦截模式下都在**：`intercept: stream` 时 dispatcher 保持安装，`skip()` 让所有模型请求通过，只剩出口路径；切回 `dispatcher` 不重复安装（ADR-0040 的补充）。
- **失败语义**：下面的情形都不发请求（ADR-0005），以 `DSH_PRIVACY_GATEWAY_EGRESS` 失败，并留一条 `failed: true` 的出口记录（只记 host，不记 body）：
  - 读不出来的 body——不是 JSON、不是有效 UTF-8、body 类型读不了。`egressNonJson: 'pass'` **只**把这一类改成原样发送（字节照原样，编码头照旧），每个 host 在日志里提示一次；默认 `block`。
  - 读不准的 JSON（重复键）、超过 `egressMaxBytes`、`content-encoding` 解不开、脱敏抛错、运行中的引擎没有出口能力。这些**不受 `egressNonJson` 影响**。
  - 零字节 body 不在此列：没有内容可漏，原样发送。BOM 开头的 JSON 按 JSON 处理，字节原样保留。
- **有界读取**：`egressMaxBytes`（默认 8 MiB，下限 1024）同时约束累计读取与每一层解压输出；解压把上限交给 zlib（`maxOutputLength`），超限在解压器内部就失败。已知长度的 body（字符串、`ArrayBuffer`、视图、`Blob`／`File`）先看长度再读，磁盘上的大文件不会先被读进内存。
- **记录**：`what: 'egress'`，只记目标 host、替换处数与首尾提示（ADR-0008、0019），不归属会话、不写 `vendorView`、不写 `detection`；位置用的是**已改名的键**。出口记录**不参与**模型路径的「连续脱敏失败」告警：否则一次成功的记忆写入会清掉那个告警，而告警建议的 `/privacy off` 对出口无效。`Content-Length` 与 `Content-Encoding` 按改写结果重算。
- **代码位置**：出口的读体、解码、脱敏与失败处理在 `src/egress/intercept.ts`，wire 处理在 `src/transport/coding.ts`、`wire.ts`、`target.ts`；dispatcher 只保留判定顺序与模型路径。

## Consequences

- 覆盖的是宿主进程里、经 undici 全局 dispatcher 的出口请求：采集（批量与单条回退）、离线重放、召回查询、`PATCH /config`。切换拦截层不再让这条路径消失，带 body 的 `GET`／`HEAD` 也包括在内。
- **不覆盖**：独立 MCP 子进程（`servers/mcp-proxy.mjs`，自己的 `fetch`）与任何非本进程的 harness；`node:http`、WebSocket 与独立 HTTP 客户端；URL 与查询串（只看 body）；附件与 multipart 内容；本地 `~/.openviking/pending`、`hook-state` 与笔记文件里的原文；已经上传的历史；规则没认出的未知凭据。
- 打到出口 host 的 WebSocket／CONNECT 一律拒绝：升级后的字节不经过网关，无法脱敏。CONNECT 的目标从 `path` 解析，经与普通请求相同的 `canonicalHost`，IPv6 字面量也按带括号的形式比较。
- 与模型 host 重叠时以出口为先，代价是该 host 的模型请求也不会还原；文档要求 `egressHosts` 只填存储或记忆服务，并在配置页二次确认「移除一个 host 会恢复原样发送」与「非 JSON 原样发送」。
- 出口 body 会被完整缓冲到上限，大 body 的延迟与内存随之上限；超限的请求失败，插件的重试策略可能把它排进本地待发队列（原文仍只在本机），下次重放仍经过出口。
- `egressNonJson: 'pass'` 明确破坏了「目标 host 上不出现未脱敏内容」的承诺，只适合确认该 host 不接受读不出来的 body、且更在意可用性的场景。
- 协议槽位按形状保留仍有残留，但比按形状先行时窄得多：一个**finder 没认出**、恰好落在这些键下、且形如小写标识符或 URI 的密钥不会被换；同样的值出现在别处、或已被值表记住，仍会被换。
- `shape` 生成的伪密钥在出口 body 里不再当作「已脱敏区域」抄过去：它按普通命中换成出口标记，存储端拿到的不是一份本地能还原的替身。
- 私钥数字数组（64 个字节值）在出口 body 里一律拒发，与模型路径同一条理由：换成字符串会改变类型，不换就是明文。
