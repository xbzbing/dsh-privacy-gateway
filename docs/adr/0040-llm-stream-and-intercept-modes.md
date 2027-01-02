# ADR-0040：llm/stream 结构化脱敏与 intercept 双模式互斥

- 状态：Accepted（2026-11-27）。原编号 0039，因上游 v0.4.1 先行占用（0039-record-traceability）重编为 0040。
- 相关：`src/stream.ts`、`src/engine.ts`、`src/index.ts`、`src/config.ts`、`src/redact/restore.ts`、`src/redact/mask.ts`、ADR-0001、ADR-0003、ADR-0004、ADR-0005、ADR-0008、ADR-0014、ADR-0016、ADR-0021、ADR-0029、ADR-0034、ADR-0037、ADR-0039

## Context

dispatcher 在 adapter 序列化之后处理 HTTP body，覆盖面广，但需要处理 JSON 转义、内容编码、传输升级和 AsyncLocalStorage 传递 provider（ADR-0001、ADR-0025）。`llm/stream` 则在序列化之前给出结构化请求与回复块，可以直接覆盖当前消息、历史、system、工具参数和辅助调用，不必猜 body 的形状，也没有升级连接可拒（ADR-0025 的升级拒绝只在 dispatcher 模式成立，见该 ADR 的 2026-11-28 更新）——但它只覆盖经过水瀑的模型调用，绕过它的插件 fetch、`node:http` 直连不在这层的覆盖范围内。

两套机制同时处理一个请求会重复计数、重复记录，并让回复经过两套还原器；模式切换若只在 `apply()` 时读一次配置，volatile 修改后可能留下旧的 dispatcher，或两个半都没有有效工作。

## Decision

新增 stream 脱敏半（`src/stream.ts`），由 volatile `intercept: 'stream' | 'dispatcher'` 选择，**默认保持 `dispatcher`**：不改 ADR-0001 的既定拦截点，已有安装的配置与行为原样不变。

- **互斥装配**：一个稳定的 `llm/stream` 多路复用监听在每次调用读取当前配置。dispatcher 由 `ensureMode` 按需安装，切到 stream 时调用其 disposer，双向切换都使旧路径退出；插件卸载时统一释放并关闭记录存储。两模式共享同一个引擎、值表和记录存储，切换不清空值表。
- **出站**（stream 半）：遍历 `messages` 的 text/reasoning、递归 tool-result（数组形式的内容递归处理，字符串形式的内容按整段文本脱敏）、tool-call 的 escaped arguments、`system`（字符串，或 ADR-0004 列为已覆盖形状的块数组）、`tools[].description`、`toolHistory` 里同一份工具定义，以及 `protectTools` 关闭时 `tools[].parameters` / `toolHistory[].parameters` 的字符串。只浅拷贝发生变化的子树，原请求与未变子树保持原样和引用；仅用进程内 WeakSet 识别重入，不接受请求对象上可伪造的标记属性。改写过的请求经宿主 `llm.stream()` 重新派发并标记，排除条件之外失败时不发请求（fail closed），空 provider 不会命中排除项。缺 `llm` 服务时同样不发请求。
- **认不出的形状不发**：`system` 既不是字符串也不是块数组、`messages[].content` / `tool-result.content` 既不是字符串也不是数组、text/reasoning 块的载荷不是字符串、`messages` / `tools` / `toolHistory` 不是数组，都在脱敏前抛 `UnhandledShape`，请求不发出（ADR-0005）。静默放行等于把这些字段里的值原样交给厂商。
- **入站**（stream 半）：每个请求快照 `restoreLog`，并以值表非空为前提（与 dispatcher 的 `restoring()` 一致）。关闭（默认）或值表为空时回复块严格原样通过；打开时才按 block 增量扣尾还原 text/reasoning（复用 ADR-0037 的 `tailLen` 与值表 `shapeTail`），block-end 权威还原，并在工具执行前经 `restoreTool` 处理 arguments。扣留的文本在 usage/finish 之前或正常 EOF 时释放；取消与异常路径不从清理块产出 chunk，而是在一次 `return()`/异常中立即完成记录。工具参数复用 `toolGuard`：`off` 只还原，`warn` 还原并记录，`block` 对外带参数保留占位符。
- **计数不翻倍**：text/reasoning 的 delta 与 block-end 是同一份内容的两种宿主表达，宿主 `BlockAssembler` 收到 block-end 后以 block 为准，所以只有 block-end（权威）把还原处数并入请求的 tally；delta 用按 index 的临时 tally，只用于展示。没有等到 block-end 的 index（delta-only 流）在 usage/finish/EOF 或结束时把自己的计数并入，不漏计也不重计。
- **delta-only 的工具调用**：按 index 累积 `argumentsDelta`，在 usage/finish/正常 EOF 时仍未闭合的调用合成一条 `block-end`（还原并经 `toolGuard` 判定）再结束，否则宿主会从占位符自行组装参数、把占位符交给工具；连名字都没有的调用无法合成，直接不发（fail closed）。
- **审计边界**（ADR-0008 在 v0.4.0 的加强同样适用）：结构化请求的记录经同一套 audit 投影清洗——host、session、title、workspace、model、kind 的 head/tail、上下文与外带 host 全部投影；`FirstSending` 的 get/note 分离语义照搬（block 只能引用更早的发送，不能凭空制造）。
- **能力门控**：`protectEnvBlock` 只保护宿主 system/developer 文本；`protectTools` 开启时工具定义完全不进入脱敏；`maskKeys` 与 `vendorView` 只在 dispatcher 模式存在——stream 半看不到 wire JSON 的键，也看不到 adapter 最终序列化的 body。stream 下 Overview 与 vendorView RPC 都不提供发出内容副本，并清除已保留的 body。
- **内部开关，界面不联动**：`intercept` 是内部实验开关，不进配置页的 FIELDS，只在 cordis.patch.yml 里改（配置说明的中英描述与 README、docs/details 都写明它是实验能力、会二次派发、`maskKeys` 与 `vendorView` 不生效）。配置页不读取也不显示当前模式，不为它加 RPC 往返；当前有效模式由日志确认（装上哪个半各打一条，stream 另有一条一次性的实验提示）。`maskKeys` 与 `vendorView` 两个开关在 stream 模式下无效一事写在文档里，不在界面上按模式隐藏。

## Consequences

- 默认安装的行为与此前逐字节一致：仍装在 undici 全局 dispatcher 前面，配置页、命令与记录不因升级而变。切到 stream 是显式选择，从下一次调用生效，无需重启。
- stream 模式不再依赖 HTTP body 形状、压缩编码或 AsyncLocalStorage 传递 provider，也没有升级连接可拒；代价是绕过 `llm/stream` 的流量不经过这一层。
- 记录仍在回复结束时才完整可见；正常结束、异常与一次取消 `return()` 都会完成记录，调用方不能丢弃迭代器而不关闭。stream 的逐请求日志不带原始 session id。
- text delta 与 block-end 是同一份模型内容的两种宿主表达，二者都要还原；计数只取权威的那一处（block-end），delta-only 的 index 在结束时补计，一条含一个占位符的回复恒记 `restored: 1`。
- 模式切换以一次新调用为边界，不强行中断在途回复；在途回复保留各自请求时的 restorer 与配置快照。
- **宿主兼容限制**：当前 DSH 的 waterfall `next()` 不接收替换后的 options，因此重跑 `llm.stream()` 会重放排在本插件之前的 listener；浅拷贝也不会继承宿主按对象身份保存的 agent-loop 标记，prepared call 会重新解析 adapter/model。真实 `@deepseek-ai/dsh-llm` 集成验证中，一次 prepared call 表现为两次 waterfall 访问、两次 resolve，第二次 LOOP 身份丢失。默认 dispatcher 不受影响；在宿主提供可替换 options 的官方 transform/next 语义前，stream 只能作为受限的实验能力，不能宣称与宿主中间件语义完全等价。因此 `intercept` 的配置描述与随包文档都标「实验」，并写明只覆盖 `llm/stream`、会二次派发、`maskKeys` 与 `vendorView` 不生效；切回 `dispatcher` 即可回退，无需重启。
- **真实链路验证**：本 PR 只在单测里覆盖了结构化半与两种模式的切换，尚未在真实 dsh 实例上跑过 stream 模式；已验证的宿主版本与调用组合待补，不把 `llm/stream` 接口存在当作兼容的证明。2026-11-29 在 DSH 0.2.3-alpha.2 上切过一次：所有带工具历史的调用都在 `toolHistory` 处 fail closed（见文末更新，形状按数组处理是错的），修正后还没有再跑通一次完整调用。

## 更新（2026-11-29）

合入后的遗留问题按下述处理，之前与本更新冲突的段落以本更新为准。

- **`stop` 与 `dispatcher` 一致脱敏**：上文的「出站」清单没有单列 `stop`，代码一直按普通文本处理。复核时考虑过放行（停止序列按原样由厂商匹配，占位符永远匹配不到），最后仍保留脱敏：放行等于把一个被识别出来的值原样交给厂商，这与 ADR-0005 的取向相反；只有停止序列里真的含被识别的值时才可能改变行为，而那种写法本身就在把凭据交给厂商。代价显式化：日志里 warn 一次（每进程一条，不含值），说明该停止序列不再匹配；记录里照常保留 `stop.<i>` 这一处。`stop` 里没有值可换时请求与原来逐字节相同。
- **delta-only 工具调用不再看占位符文本**：原先用 `args.includes('_')` 判断「这段参数里有没有占位符」，而占位符的 kind 与 hash 之间恰好是下划线——协议一改就漏，`shape` 模式下的同形假 key 里没有占位符，也不会计入。改为由还原器自己判断：用一次不计数（scratch tally）的 `restoreText` 看会不会有值被换回，没有就不合成 `block-end`，让宿主用它已经累积的增量自行组装；有才合成，并在这时把计数并入请求的 tally。占位符与 `shape` 假 key 都覆盖，也不必再依赖协议文本。
- **记录与 dispatcher 半对齐**（ADR-0039）：结构化请求的记录现在同样带 `detection`（`settings` 与 `unknown`、`exfil` 两条路径的 `executed`/`skipped`/`partial` 及固定原因）和匿名的 `unknown[]`（`id` 为 `unknown-<n>`，只留已知 kind、次数与是否发生在工具参数里）。`finish(partial)` 由回复迭代器判断：正常读完才算 `executed`，异常、取消或认不出的形状记 `partial`（`incomplete-reply`）。`detection` 的 `restoreLog`/`toolGuard` 是请求发出时的快照，与 dispatcher 相同。
- **记录的 host**：stream 半在 adapter 选端点之前运行，拿不到 host，记录沿用 `host` 字段写 provider 路由（`isLoopback` 因此不会误判 relay）。这一处是已知的语义近似，没有为它新增字段：字段标注与文档写明这一点，统计卡的「按 host」在 stream 模式下实际按 provider 分组。
- **模式可见且可切换**（取代上文「内部开关，界面不联动」一条）：一个开着的开关看起来正在生效、而它其实做不到，比一处多余的界面状态更糟；改 `cordis.patch.yml` 手工切模式则在真实实例上出过一次事故（形状缺陷见上，逐个会话 fail closed），模式不该只靠改文件。于是：`intercept` 进配置页 FIELDS，作为「拦截层」下拉（choice，`dispatcher` / `stream`，默认 `dispatcher`），写入走 volatile 通道，`current()` 在下一次调用读到，`ensureMode` 随即换装另一半，不用重启；配置页折起时的摘要第一段写明当前层，stream 下把 `maskKeys`、`vendorView` 置灰并在原处写明原因（这两个判断读的是同一份表单值，不另加 RPC）；`overview` 增加 `intercept`，统计卡在 stream 下显示「llm/stream（实验）」标记（悬停说明覆盖范围与回退方式），`/privacy status` 增加一行「拦截层」。切换不设二次确认：它不会让内容原样发出，只是覆盖变窄，且出错方向是 fail closed；`cordis.patch.yml` 里的 `intercept` 仍然可用，两者写的是同一个字段。

未变的判断：真实 `@deepseek-ai/dsh-llm` 上的 prepared call / agent-loop 身份二次派发问题仍需宿主提供可替换 options 的语义才能根治；在下一次实测之前，本 ADR 的「真实链路验证」一段仍然有效。

- **`toolHistory` 是对象，不是数组**（2026-11-29 实测修正）：上文「出站」一段只说「`toolHistory` 里同一份工具定义」，代码却按数组遍历，并把「不是数组」当成认不出的形状 fail closed。DSH 的 `GenerateOptions.toolHistory` 是 `{ tools, updates: [{ messageId, additions }] }`：在真实实例上把 `intercept` 切到 `stream` 后，所有带工具历史的调用（含本会话自己的）都在 `maskStructuredRequest` 里抛 `UnhandledShape`，记录为 `failed: true`，模型调用报 `masking failed, request not sent`，会话随即暂停。已改为按对象遍历 `tools` 与每个 `updates[].additions`，形状不对仍 fail closed；并补了一条按 `GenerateOptions` 与全部内容块类型构造请求的回归测试，避免再拿想象的形状做单测。
- **认不出的形状经错误原样上报**：这类错误的文案只点名字段（如 `a toolHistory whose tools are not an array`），不含任何值，过去却被换成统一的 `masking failed, request not sent`，现场只剩日志里的错误名。现在 `UnhandledShape` 原样抛出，fail closed 的语义不变（ADR-0005）。

## 更新（2026-12-01）：两种覆盖面不是包含关系

上文的配置说明、README 对比表与详情页都按「dispatcher 覆盖更广、stream 是更窄的实验层」来写：只列了 stream 的缺口（看不到 wire JSON 的键、会二次派发），没写它补上的那部分。实际要分两个维度看：

- **按调用路径**：`llm/stream` 更宽。凡是经过它的模型调用都在里面，adapter 之后用哪个 HTTP 客户端都一样——接管了 `fetch` 的转发插件、`node:http` 直连、multipart／表单 body 都覆盖；dispatcher 只认经过 undici 全局 dispatcher 的请求。
- **按单条请求的内容**：`dispatcher` 更宽。它拿到最终 body，adapter 自己加的字段与键名都能处理；stream 只看得到结构化请求里带文本的字段（DSH 下就是 messages、system、工具定义、`toolHistory`、`stop`），所以实际差别主要在键名。

默认选 `dispatcher` 的理由不是覆盖更全，而是宿主兼容：stream 要把改写过的请求二次派发，prepared call 与 agent-loop 身份不随浅拷贝走（见上文「宿主兼容限制」）。README 的对比表原先还把「接管 `fetch` 后的请求、`node:http` 直连」写进了 stream 的「不覆盖」一栏——那两样恰好是 dispatcher 看不到、stream 看得到的，已改正；配置说明、`/privacy status`、统计卡提示与详情页同步改成上面的表述。

## 更新（2026-12-01，第二次）：按「场景范围」与「单条内容」分层表述

前一条只说了两个维度，落到文案上仍容易被读成「stream 补上了 dispatcher 的盲区」。实际不是：两者是互补，不是接力。核算实现后，表述改成「同一套规则，脱敏时机不同，因此看到的对象不同」：

- **两层共用一套机制**：同一份 `MaskOptions`（`secrets`、`personal`、`words`、`allow`、`actions`、`shape`…）、同一个占位符协议（ADR-0037）、同一张值表与同一份记录。差异不在识别能力，在扫描对象。
- **`dispatcher` 的扫描对象**：`maskJSON` 在 `#maskable` 放行之后解析最终 body，只处理能识别成模型请求的 JSON（`messages`/`input`/`contents`/`prompt`），所以它看得见 adapter 序列化后新增的字段、最终字符串与键名；看不到 WebSocket、独立 HTTP 客户端、非 JSON body。
- **`llm/stream` 的扫描对象**：`maskStructuredRequest` 遍历 `messages`、`system`、`tools`、`toolHistory`、`stop` 里的文本字段，所以它不受 adapter 之后用什么传输影响；看不到绕过 `llm/stream` 的调用，也看不到 adapter 序列化后才出现的内容。
- **因此没有「更全面」的整体结论**：按 DSH 模型调用场景 stream 更宽，按单条请求最终发出的内容 dispatcher 更宽；`maskKeys`、`vendorView` 与记录里的 host 属于「这一层手上有什么」，是次要差异，不再作为选层的主要理由。
- **`llm/stream` 的 multipart 能力要说准**：它能覆盖 multipart／表单，指序列化之前已支持的文本字段已被替换；文件内容、图片数据与这一层不认识的字段仍不在范围内，不能写成「multipart 一律覆盖」。
- **当前 DSH 没有统一的最佳拦截点**：要「一次调用只走一遍水瀑、又看得见最终内容」，需要宿主提供可替换 options 的 transform/next 语义，或一个位于 adapter 序列化之后、具体传输之前的统一拦截点；两者当前都没有，所以只能二选一，同时启用两个半会重复脱敏、重复记录、重复还原。这一条已写进 README「工作模式 → 当前 DSH 的限制」与详情页，配置页的拦截层说明同步改成场景范围表述（`white-space: pre-line` 保留分段）。

## 文档范围补充

不改变上述行为，现行用户文档统一按以下边界表述；先前「不生效」只指相应功能，不表示 stream 文本脱敏失效：

- **`maskKeys` 不控制 stream 文本脱敏**：它只改 dispatcher 最终 JSON 的非保护键名。stream 不改结构键；消息中写成文本的 JSON 仍按内容脱敏，不区分其中的键和值。
- **非 JSON 支持不需要额外开关**：选择 stream 后，默认规则就对已支持且未被豁免的文本字段脱敏，adapter 随后序列化成 multipart／表单不影响替换；默认模式仍是 dispatcher，不是默认安装就扫描任意非 JSON body。附件、未知块、任意 metadata／顶层字段和拦截后才新增的内容不在这项保证里。
- **按模式限定传输能力**：非 JSON 原样放行、HTTP 编码处理与升级拒绝都是 dispatcher 路径的描述。`node:http` 或独立 HTTP 客户端只要在 DSH `llm/stream` 拦截之后运行，支持的文本已脱敏；不经过这条调用路径的请求仍不覆盖。
- **排除与记录的 host**：stream 尚未取得 adapter 的实际端点，记录沿用 provider 路由，`excludeHosts` 仅用于 dispatcher；stream 的明确放行使用 `enabled`、会话开关与 `excludeProviders`。
- **用户说明分层**：README 与详情页保留核心功能、模式对比、常用配置和安全边界，细小功能与实现取舍留在相关 ADR 和 AGENTS。历史发布说明保留当时状态。

## 更新（2026-12-07）：dispatcher 常驻，模式互斥只针对模型流量

出口脱敏（ADR-0042）要求两种模式下都有一条处理存储类请求的路径，而 `llm/stream` 看不到插件自己的 HTTP 写入。因此两半不再「装上这半就卸掉那半」：

- **dispatcher 常驻**：`intercept` 只决定模型流量走哪一层。切到 `stream` 时不再 dispose gateway，而是让 `skip()` 为真——所有模型请求原样通过，由 `llm/stream` 半处理；dispatcher 里只剩出口路径。切回 `dispatcher` 时不会重复安装第二个 gateway。
- **装配语义变了，模型路径没变**：`dispatcher` 模式的行为与之前逐字节一致；`stream` 模式多一个只做出口的 pass-through 层，模型请求不经过脱敏、还原或记录。
- **隧道**：`stream` 下模型调用开的升级连接仍由 `llm/stream` 半负责，dispatcher 不拒绝；打到 `egressHosts` 的升级连接一律拒绝，因为升级后的字节不过网关，无法脱敏。
- **代价**：`stream` 模式下请求多经过一层 dispatcher（每请求一次配置快照、一次 host 比较与直接放行），换来出口覆盖不随拦截层消失。ADR-0040 上文「模式互斥」「切到 stream 时调用 disposer」的描述以本更新为准，其余结论不变。
- **失败域变了**：`stream` 模式原来完全不碰全局 dispatcher，现在 `apply()` 必须装配成功；装配失败会让插件整体不加载，而不是「只是没有出口脱敏」。`installGateway` 抛错的概率很低（它只设置全局 dispatcher 并做一次自检），接受这一点，换成「出口静默失效」不值得。

## 更新（2026-12-07）：记录与日志带上拦截层

两种模式的覆盖范围不同，切一次之后同一份记录文件里就有两种来源的行，事后翻记录分不出哪条是哪层写的——尤其 stream 的 `host` 记的是 provider 路由（如 `baidu-oneapi`），看起来像一个真实主机。

- **每条记录带 `layer`**：`dispatcher` 或 `stream`，由各自那半在构造 `RequestInfo` 时写入；早期记录没有这个字段，记录行就不显示层名，不猜也不写「未知」占位。
- **统计不按层拆分**：曾有一张「按拦截层」分布卡，但它和其余三张挤在一起反而看不清重点，2026-12-08 去掉；层名留在每条记录与记录行上，需要时看行或看日志，不在统计里单独成表。
- **记录行显示**：行内模型那一格追加层名（`chat · dispatcher`／`chat · llm/stream`），无障碍名称同样带上；翻页行从查询摘要里读同一个字段。
- **切换本身写日志**：`intercept changed from dispatcher to llm/stream; …; records from here on carry layer=stream`，首次装配仍说 `masking on …`。日志里因此能直接定位「异常是从哪次切换之后开始的」。
- **切换时清掉不适用状态**：进入 `stream` 时丢弃 `vendorView` 保留的最终 body——那是 dispatcher 半的副本，stream 下既不再产生也不会有人读，留着等于让人以为它还对应真正发出去的内容。值表不清：两种模式共用，清了会让后续回复无法还原。

不变的部分：切换仍是 volatile、即时生效，不需要重启；`stream` 下 dispatcher 常驻，出口路径不受影响。

## 补充（2027-01-02）：stream + toolHistory 的真实宿主集成测试

ADR-0040 上文「真实链路验证」提到的 `toolHistory` 形状问题此前只有单测；`pnpm test:host` 现在在真实 DSH 0.4.0-alpha.1 宿主上覆盖 `intercept: 'stream'` 的 `llm/stream` waterfall：请求携带 DSH 的 `{ tools, updates: [{ messageId, additions }] }` 形状，验证请求被接受、`messages` 被脱敏；关闭 `protectTools` 时 `toolHistory.tools` 与 `additions` 的 `description`/`parameters` 也被脱敏（默认 `protectTools` 开启时工具定义按保护区域原样发出）。

- 测试位于 `scripts/test-tool-restore.mjs`，通过 `pnpm test:host` 运行；不修改宿主兼容根因，也不改变默认拦截层。
- 仍未验证/未解决：宿主 `next()` 不接受替换后的 options，prepared call / agent-loop 身份二次派发问题仍需宿主提供可替换 options 的语义；本次只把真实宿主上的 `toolHistory` 形状与 stream 处理路径钉住。
