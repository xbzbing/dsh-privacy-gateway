# 隐私网关

在 dsh 的进程里装一层脱敏网关：发给模型的请求里出现密钥、令牌、cookie 等敏感值时，先换成占位符再发出；模型回复里的占位符默认原样交给 agent、原样写进会话日志，不将它们还原成真值，打开 `restoreLog` 才在落盘前换回真值。用户输入和工具输出早于网关落盘，仍可能在会话日志里包含原文。

## 项目仓库

[dsh-privacy-gateway](https://github.com/xbzbing/dsh-privacy-gateway)：配置项、设计决策（ADR）和完整说明见仓库 README。

如果项目对你有帮助，请为项目点亮一个小星星吧🌟

## 功能

- **脱敏**：API key（OpenAI、Anthropic、GitHub、AWS、阿里云、腾讯云等前缀）、JWT、PEM 私钥、URL 和字段里的密码、cookie；钱包导出（WIF、BIP32、Solana/NEAR、Sui/Aptos、Stellar、Nostr、age、Zcash Sapling、带语境的 EVM hex）、带提示词的英语 BIP39 助记词、大写凭据 `*_KEY` / `*_PASS` 按格式与校验识别，不依赖模型；可选脱敏邮箱、手机号（大陆及支持格式的国际号与固话）、身份证号、银行卡号，以及自己配置的词。
- **回复占位符默认不还原**：回复里的占位符原样进会话日志和 agent；打开 `restoreLog` 后 JSON 回复整包还原，SSE 流式回复逐条事件还原，占位符被切在两条事件之间也能拼回。
- **保持缓存**：同一个值每轮都是同一个占位符，prompt cache 照常命中。
- **按 kind 选动作**：脱敏、照发并记录（warn），或整个请求不发（block）。
- **外带守卫**：`restoreLog` 打开时，工具调用参数里还原出真值、又指向本机以外的 host 时，告警，或者不还原。
- **同形伪装**：可选把密钥换成前缀、长度、字符类别都相同的假 key，模型看不出被脱敏过；不足 8 个字符或含特殊字符的值仍用占位符。
- **记录与统计**：只记脱敏和还原过的请求，记录里不写值本身；`/privacy` 命令查看状态和预览，插件详情页有统计卡，也可以在会话顶部打开「隐私保护」标签页。
- **历史记录**：统计卡下方只有一张记录表，列与展开方式跟「最近记录」一致；范围（今日 / 7 天 / 30 天，与上面的数字同一个控件）与类型决定读哪些记录，按日文件读取保留期内的全部记录，不受内存里那几条的限制；扫描可分片续扫，已发布的页不随后续扫描改变；每页可选 10 / 20 / 50 条（默认 20），也能直接输入页码跳到目标页；点开一条会重新核对盘上的那一行；关闭记录时退回内存里的最近记录。
- **发出内容对照**：可选在内存里保留副本；受保护区域、allow 与未命中内容可能仍含敏感原文，副本与会话日志同等敏感，不是原始数据的安全导出。
- **失败不放行**：脱敏出错时请求不发出；`/privacy off` 可以临时关掉。
- **两种工作模式**：两层用同一套识别规则、占位符协议、值表与记录，区别在脱敏发生在哪一步、这一步能看到什么。`dispatcher`（默认）装在 undici 全局 dispatcher 前面，在 adapter 序列化之后处理最终请求体：只认能读出内容的 JSON 模型请求，看到的是 adapter 最终生成的内容（含它加的字段与键名），所以也覆盖绕过 `llm/stream` 但仍走全局 `fetch()` 的请求；绕过全局 dispatcher 的传输（WebSocket、独立 HTTP 客户端）与非 JSON body 不在这一层。`stream` 在 `llm/stream` 结构化层脱敏，处理 adapter 序列化之前已支持的文本字段（messages、system、工具定义、`toolHistory`、`stop`），所以之后用 fetch、WebSocket、`node:http` 还是 multipart 都不影响；它看不到绕过 `llm/stream` 的调用，也看不到 adapter 序列化后新增的内容。两层不是包含关系：按调用场景 `stream` 更宽，按单条请求最终发出的内容 `dispatcher` 更宽。剩下的差别是这一层手上有什么：`maskKeys` 与「保留发出内容」只在 `dispatcher` 生效（配置页在 `stream` 置灰并说明），`stream` 下记录的 host 是 provider 路由。默认用 `dispatcher` 不是因为它覆盖更全，而是因为 DSH 的 waterfall `next()` 不接受替换后的 options，`stream` 改写后只能自己再调一次 `llm.stream`——上游 listener、adapter 与 model 解析会重做一次（厂商仍只收到一个请求）；要一次走完又看得见最终内容，需要宿主提供可替换 options 的语义或统一的最终请求拦截点，当前两者都没有。模式由配置页的「拦截层」（`intercept`，也可直接写进 `cordis.patch.yml`）切换，不用重启；配置页摘要与 `/privacy status`、统计卡都写明当前层，选回 `dispatcher` 即恢复默认。
