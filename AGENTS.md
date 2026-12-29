# AGENTS.md

dsh-privacy-gateway 是 DSH 的进程级脱敏网关（Cordis 插件，host + client 两半）。命中规则且未被豁免的敏感文本在发给模型前换成占位符。默认 `restoreLog=false`，回复中的占位符原样交给 agent 和会话日志，`restoreTools=true` 仅在本机文件写回时还原当前会话的值（ADR-0003）。用户输入和工具输出仍可能以原文落盘。

volatile 的 `intercept` 在两种模式间切换，两者互斥，共用规则、值表和记录（ADR-0040）；dispatcher 在两种模式下都保持安装，`stream` 时 `skip()` 让所有模型请求通过，只剩出口脱敏（ADR-0042）：`dispatcher`（默认）处理经过 undici 全局 dispatcher、可识别为模型请求的最终 POST JSON body，能看到 adapter 新增的内容与最终键名；非 JSON body（multipart／表单）原样放行，绕过全局 dispatcher 的传输不覆盖。`stream` 在 DSH `llm/stream` 上、adapter 序列化前处理支持的文本字段，后续用 multipart／表单、WebSocket、`node:http` 或独立 HTTP 客户端不影响已完成的脱敏，但附件、任意结构字段、绕过 `llm/stream` 的调用与拦截后新增的内容不覆盖。`maskKeys` 仅最终 JSON 键名功能不适用，消息中的 JSON 文本仍按内容脱敏；`vendorView` 也只适用于 dispatcher。`excludeHosts` 只用于 dispatcher，stream 尚未取得实际 host，应使用 `excludeProviders`。因为宿主 `next()` 不接受替换后的 options，stream 改写后会再调一次 `llm.stream`，厂商仍只收到一个请求。ESM（`"type": "module"`）、TypeScript、Node >= 24.22.3（随 DSH 0.3.0）、pnpm。

每个决策都有 ADR，见 [docs/adr/README.md](docs/adr/README.md)。改行为前先读相关 ADR。

## 仓库布局

```
src/
  index.ts        插件入口：读配置、装网关、注册 /privacy、挂 Remote 服务、监听 llm/stream 与 tools/execute
  first.ts        FirstSending：每个值在会话里第一次发出的位置（ADR-0030），一值一条，内存有上限
  steps.ts        StepBook：会话最近的 turn／step（ADR-0030），由 session/event 的 step/start 写入
  config.ts       schemastery 配置；volatile 字段、LIVE_FIELDS、liveMark、resolveConfig、defaults
  dispatcher.ts   MaskingDispatcher：请求侧——改写请求 body、出口分流、出站记账、ADR-0012 层链；脱敏失败则不发（fail closed）
  install.ts      installGateway：把网关设在全局 dispatcher 前面，并在被换掉后自愈重装
  stream.ts       llm/stream 半：adapter 序列化前脱敏支持的文本，回复块在工具执行前还原；支持字段的载荷形状错误时不发，未知块原样保留；记录与 dispatcher 半同样带 detection 与匿名 unknown
  tool-restore.ts 文件工具执行前检查标记，按策略还原并重新审批，交由宿主发布结果（ADR-0003）
  engine.ts       PrivacyEngine：Masker/Restorer/值表/记录的组合；reconfigure 热替换规则
  providers.ts    AsyncLocalStorage 上下文：把 llm/stream 的 provider 与会话 id 带到 dispatcher
  sessions.ts     关闭了脱敏的会话名单（状态目录的 sessions.json）
  records.ts      脱敏记录：内存环 + 按天 JSONL（状态目录的 masking/）与统计
  query.ts        历史查询（ADR-0039）：按天文件分片扫描、冻结快照与分页，时间片用完留下可续的位置
  views.ts        「保留发出内容」的内存副本（vendorView）
  outbound.ts     出站清单：本进程经全局 dispatcher 的请求按目标聚合，目前只记录不拦截（ADR-0043）
  remote.ts       typert Remote 服务 privacyGateway/*（overview、providers、reset、sessionMasking、records、record、vendorView）
  command.ts      /privacy 命令
  protect.ts      必须原样发出的区域（<env> 块、工具定义）
  paths.ts        状态目录：当前实例自己的目录，DSH_PRIVACY_GATEWAY_HOME 可改（ADR-0027）
  errors.ts       请求失败用的 PrivacyGatewayError 与 EGRESS_CODE
  logger.ts       GatewayLogger 与只输出错误名的 errorName（日志不引原文，ADR-0005）
  egress/         存储类出口（ADR-0042）：host（两侧共用的 canonicalHost/normalizeEgressHost，客户端也用）、
                  intercept（EgressInterceptor：读体、解压、调用 maskEgress、原样放行与失败关闭）
  transport/      undici 层：request（缓冲读取、BodyTooLarge）、reply（RestoringHandler 回复管线）、decoder（回复解码）、
                  coding（content-coding 与解压上限）、limits（请求与回复的 body 上限，ADR-0044）、
                  wire（headers、failRequest）、target（目标 host、CONNECT、requestInfo）
  redact/         查找、脱敏、还原：placeholder（占位符协议）/rules/checks/personal/cookie/find/mask/restore/known/shape/guard/json/key/ids/kinds/multiline，
                  file-write（文件内容还原和补丁检查）、file-result（生成差异前对本次还原的值脱敏），
                  audit（写记录前按当前规则再投影一次，ADR-0008），
                  egress（出口 body 的单向脱敏：协议槽位、派生标记、模型占位符改写），
                  确定性检测：crypto（钱包导出）/mnemonic/bip39-english（词表）/phones/credentials
  client/         Web 端，一项一个文件：
                  index（注册配置槽、统计卡与 Privacy 标签）、ConfigSection（配置页）、
                  configControls（配置页的开关、选择与列表控件、折叠分组）、fields（页面可编辑字段；fields.test.ts 核对默认值）、
                  controls（自建控件：Button、Input、Switch、Checkbox、Tag、Menu、SegmentedControl、
                  SegmentedTabs、HoverCard、RiskConfirmation 与图标的标记和交互；样式在 styles.ts）、
                  ids（注册名）、providerChoice（excludeProviders 的可选项）、
                  StatsCard（统计卡与会话内的 Privacy 标签页）、StatsParts（卡片的各块）、
                  RecordsSection（记录表与分页）、OutboundSection（出站清单）、
                  PrincipleDiagram（空状态示意图）、VendorView（发出内容对照）、
                  sidebar（conversation.view 的「隐私保护」标签）、panelConfig（showPanel 的跟随）、
                  rpc（Remote 调用）、view（不依赖 DOM 与 React 的展示计算）、
                  store（useSyncExternalStore 的 store）、writeQueue（配置写串行化）、
                  styles（卡片与控件 CSS）、locales/（zh.ts、en.ts）与门面 locales.ts
test/             node:test 单测，文件名 *.test.ts（package.json 的 test 脚本按通配符收集）；
                  support.ts 是共用的本地 origin、状态目录与关闭 server 的助手
scripts/          build-client.mjs（client 打包）、assert-pack.mjs（打包检查）、test-tool-restore.mjs（宿主文件工具集成测试）
docs/adr/         ADR，编号递增；docs/details/ 是插件详情页文档（随包分发）
docs/assets/      README 用的截图（根目录的 screenshots.json 列出它们的路径；截图随包分发）
locale/           插件管理页的标题、描述字典（zh.json / en.json）
```

## 命令

```sh
pnpm verify   # tsc（host + client 两套 tsconfig）+ 全部单测；每次改动后必跑
pnpm build    # tsdown 构建 lib/index.js，esbuild 构建 lib/client.js
pnpm test:host # 在 DSH 0.4.0-alpha.1 的 shell 中运行，使用真实文件工具、临时目录和内存会话
```

改完的固定流程：`pnpm verify` → `pnpm build`。`lib/` 不入库（ADR-0006）。

## 本地调试

- 装进 dsh profile 用 `file:`：在仓库根目录执行 `dsh plugin --profile web remove dsh-privacy-gateway`，再 `dsh plugin --profile web add file:$PWD`。`file:` 是拷贝，所以 `pnpm build` 之后必须重装才生效——host 与 client 都读 profile 里那份拷贝，只刷新页面不够。重装不用重启 dsh，但要连停用与启用一起做，只跑 remove/add 会留下半更新状态，见下面第三条。
- 重装后确认 `plugin_manager` 里 `include:dsh-privacy-gateway` 是 active；不是就对它 `set_plugin` 关再开，强制重挂载。不要替用户杀进程或另起实例。
- 换版本必须让宿主经历一次卸载与装载，四步走完：`plugin_manager` 把 `include:dsh-privacy-gateway` 置 `disabled` → `dsh plugin --profile web remove` → `dsh plugin --profile web add …` → 置回 `enabled`。`dsh plugin` 只是把参数转给 profile 目录里的 pnpm，只改磁盘上的 `package.json`、`pnpm-lock.yaml` 与 `node_modules`，不通知运行中的宿主：插件还挂在宿主里时替换文件，宿主既不会卸载旧条目也不会登记新条目，设置服务里属于本插件的那个命名空间就缺了。症状是网关、统计卡与「隐私保护」标签页照常工作（它们走 Remote），只有配置页显示「读不到设置：宿主没有提供设置服务，或插件的 host 端还没加载新版本」；重启 dsh 不恢复，缺的是那次卸载/装载，重启只是拿同一份旧账本重新挂一次。只做 remove/add 两步就会留下这个半更新状态，见 2026-12-04 从 `file:` 切到 npm `0.7.0` 的那次。
- 不要用 `link:`：那时插件的模块从**本仓库**的 `node_modules` 解析，`@deepseek-ai/cordis` 与 `@deepseek-ai/dsh-typert-protocol` 的 devDependencies 必须与宿主成对，错配时 `TypertRemoteService` 在子 fiber 里抛错（旧组合 typert 0.2.2 在 cordis 4.2 上读 `ctx.root` 就会这样），网关照跑而统计卡与配置页的数据全部 404；宿主还会缓存旧的解析路径，重装撞 ENOENT，只能重启 dsh。`test/mount.test.ts` 用真实 Cordis 挂载并取一次 overview，这类问题先在这里失败。

## 约定

- **只用 dsh/Cordis 官方扩展点**，包括 `ctx.effect`、`ctx.inject`、`ctx.on('llm/stream')`、`ctx.on('tools/execute')`、`@deepseek-ai/dsh-tools/pipeline` 的公开导出、`ctx.plugin`、`slots`（`plugins.row.config`、`plugins.bundle.config`、`conversation.view`）、`dsh.bundle` patch、client `inject` 声明。不碰宿主运行时内部。
- 包名、Cordis 行名、loader id、设置命名空间都是 `dsh-privacy-gateway`；schema 不放 `.transform()` 或带回调的节点，不挂安装期生命周期脚本。其它 dispatcher 插件按 ADR-0012 的 `chainTo`、`below`、`release`、`downstreams` 合成契约接入。
- **界面不加载宿主客户端包**：插件客户端不得以模块方式 `import`/`require` `@deepseek-ai/dsh-client-ui-primitives` 或其他 Harness Client 包（`dsh.client.inject` 里的包名只用于激活排序）。控件在 `src/client/controls.ts` 自建：按需复制宿主控件的标记、CSS 与交互（Modal 焦点与 Escape、`role="switch"` 与 `aria-checked` 等），类名统一 `pgw-` 前缀；颜色、圆角、边框用 `--dsw-*` 主题变量，文案走 locale，位置用 slots。`scripts/build-client.mjs` 在 esbuild 解析期拒绝 `@deepseek-ai/*`，构建后再检查 `lib/client.js` 的 require 只含允许的 react / react-dom；误引入会直接失败。排版照官方设置页：标题和说明在左，开关和下拉框在右。
- **安全不变量**：
  - 记录、日志、统计、Remote 返回值里永远不出现被脱敏的真值（ADR-0008）。记录里的提示只有首尾几个字符（ADR-0019）；上下文文字取自发出的内容，warn 照发的值也换成占位符（ADR-0024）。改这些路径时要有「不含真值」的断言。
  - 脱敏出错时请求不发出（ADR-0005）。
  - `restoreLog` 打开时还原整条回复（含工具参数），执行时不再还原。关闭时才看 `restoreTools`，仅还原本机直接调用的 `write.content`、`edit.old_string`、`edit.new_string` 和 `apply_patch.input` 的内容行。`bash`、MCP 等其他工具不参与。回复统计不计文件写回。
  - 网关启用时，文件参数中残留可识别的标记就拒绝整次写入。关闭 `restoreTools`、请求与执行时的还原策略冲突、远程或嵌套调用、缺少宿主接口时，带标记的文件操作都要拒绝。`shape` 索引最多记住 `maxValues` 个同形假值。值表淘汰后只留假值和类别用于识别，不保留原值或重新绑定。索引满后新值使用标准占位符（ADR-0015）。
  - `tools/execute` 不修改只读参数。使用公开的 `ToolExecutionPipeline.prepare` 和 `dispatch` 让还原后的参数重新经过审批、守卫和工具校验。只在外层发布结果和写会话日志。生成差异前按本次还原的原值精确匹配内容字段，覆盖 CRLF 转 LF 的形式，保留路径和协议枚举（ADR-0003）。仅在 DSH `0.4.0-alpha.1` 验证。
  - `toolGuard` 默认 `block`，保留显式 `off` 和 `warn`。两条路径共用外部主机判定。`block` 命中时，回复中相关工具参数保留占位符，文件工具拒绝写入（ADR-0014）。
  - `protectEnvBlock`、`protectTools` 覆盖的区域必须逐字节原样发出（ADR-0004）。
  - 放行（`enabled` 关、排除的 provider、关闭了脱敏的会话）只能由明确的条件触发。空串、`undefined` 不能被当成放行：曾经因为 `provider: ''` 被当成排除，所有带会话 id 的请求都没脱敏。改 `skip` 或 `providers.ts` 时，补一条「带会话 id、未排除的请求必须脱敏」的回归测试。
  - 出口脱敏（ADR-0042）只写 `EGRESS_REDACTED` 标记、不写值表，**标记的 hash 由模型 hash 派生**（改回 `DSH_REDACTED` 也查不到值表）：任何让出口命中进入还原器、复用模型 `allow`／`shape`／`<env>`／工具定义豁免、或在失败时原样发出的改动，都要补一条「出口标记不可还原、失败不发」的断言。出口不受会话开关、`excludeProviders`、`excludeHosts` 豁免；出口记录不参与模型的「连续失败」告警。协议槽位的形状豁免必须排在 finder 之后，先跑 finder 再决定保留（否则已识别的值会从 `role`／`id`／URI 漏出去）。
  - 落盘文件权限 0600，原子写（临时文件 + rename）。
  - 模型请求与回复的体量上限是 64 MiB（ADR-0044）：请求在读入与解压两处都按上限停、超限不发；回复在 `whole`、`lines`、压缩解码以及 SSE 待处理文本与 `block` 工具事件组按上限停、超限以 `ReplyTooLarge` 让回复在下游失败。压缩回复必须记在**解码输出**上——`zlib` 流的 `maxOutputLength` 只对同步便捷方法生效，对流不生效。
  - 出站清单（ADR-0043）目前只观测：不加开关、不拦截、不影响任何请求的结果，不进记录文件也不落盘；观测代码自己抛错一律吞掉并只 warn 一次（`begin` 挂住请求或 `verdict` 变成未处理拒绝都是回归）。只存 `host:port`、方法、去标识且去查询串的路径、声明字节数、时间、处理方式；header、body、完整 URL、查询串一律不存（查询串正是放 token 的地方，ADR-0008）。会话只做分桶的键，不随某一行出网。**路径去标识是白名单**：只有小写单词（字母开头、≤24 字符、之后只含字母或 `-`、`_`）与 `v1`／`v1beta` 这类版本段原样保留，其余一律 `:id`——反过来列形状会被 JWT、带 `=` 的 base64、`;token=`、百分号编码的问号绕过（2026-12-08 评审实测）。**处理方式在请求交出去之后才落定**：出口失败、下游抛错、交接时抛错都记 `refused`；`stream` 模式下由 `llm/stream` 处理的**模型调用**（`inModelCall()`）记 `stream` 而不是 `passed`，插件自己的 JSON `POST` 仍记 `passed`，`excludeHosts` 不参与判定（它只对 dispatcher 生效）；总量 `requests` 含超出 64 目标上限的请求与未发出的请求，`dropped` 分别给目标数、请求数、字节数与是否已到名字上限（`capped`）。**不抓调用栈、不做发起方归因**：2026-12-08 实测栈在异步边界就断了，拿到的永远是传输实现（`@anthropic-ai/sdk`、`@earendil-works/pi-ai`）或包装层（`dsh-cost-meter`），不是真正的调用方；要恢复这个能力，得先让宿主把插件身份传进请求上下文。
  - 会让内容原样发出或删除数据的操作，界面上要二次确认（RiskConfirmation）。
- **宿主共享的包用可选 peer，开发依赖钉宿主同一发布带**：`devDependencies` 里的 `@deepseek-ai/*` 取 DSH 当前发布带的版本（现在是 `0.3.0-alpha.1` 那组：cordis `4.2.0-alpha.4`、schemastery `3.20.0-alpha.4`、typert-protocol `0.3.0-alpha.1`）；宿主在 alpha 线时跟随 alpha 线，不自行升到另一条线。`engines.node`（`>=24.22.3`，取依赖的 DSH 0.3.0 自己声明的下限）与 `engines.dsh`（`>=0.2.2-rc.1`，**不设上限**）是宿主的版本闸门：宿主只按 `engines.dsh` 判兼容，并用 `includePrerelease` 判范围；不设上限意味着 0.3 预发布、0.3 正式版和以后的主版本都会放行，代价是未验证的宿主也会加载，运行期问题靠装机后的实测发现，而不是装机前拒掉。`@deepseek-ai/schemastery` 与 `@deepseek-ai/dsh-typert-protocol` 由宿主提供，写在 `peerDependencies` + `peerDependenciesMeta.optional`（只在 `devDependencies` 里留一份给构建与测试），并在启动期用 `createRequire` 包在 `try` 里加载、**只在成功时缓存**；`apply()` 里按 250ms × 20 次重试后才放弃——装卸其它插件会让 profile 的 `node_modules` 短暂不可解析，这种一次性失败不能变成「这个进程没有卡片」。写成 `dependencies` 时 pnpm 会在 profile 里为插件另装一份（`^3.18.4` 配宿主的 `3.20.0-alpha.2` 实测装成 3.19.0），装卸插件时那份副本被删掉再物化，运行中的宿主恰好 import 到就会把这次失败记到进程结束；而顶层静态 import 一个可选的包，缺了就是整个插件不再加载。
- `@deepseek-ai/dsh-tools` 也是宿主提供的可选 peer，开发依赖与仓库的 DSH 发布带对齐，固定为 `0.3.0-alpha.1`。文件还原时按需加载宿主的 `@deepseek-ai/dsh-tools/pipeline`。实际验证的宿主版本为 `0.4.0-alpha.1`。
- **配置页上的字段必须是 volatile**：dsh-settings 只能写 volatile 字段。新增页面字段时同步改 `config.ts`（schema、defaults、resolveConfig，需要热重建的加进 `LIVE_FIELDS`）、`client/fields.ts`、`client/locales/zh.ts` 与 `client/locales/en.ts` 的 `cfg.f.<key>` 与 `.hint`；`test/fields.test.ts` 会核对这些。并排显示的字段（`half`）在组内必须成对。
- **文案**：`locales/zh.ts` 以 `zh` 为键的来源，`en` 必须有同样的键和同样的 `{参数}`。中文一律写「脱敏」，不写「遮蔽」。
- **代码注释**用英文，按现有风格写成完整句子，说清原因；不写过程性注释。

## 文档与提交

- README.md（中文）与 README.en.md 逐条对应，成对修改。README 不提 oc2dsh；安装命令带 `--profile web`。README 只写用户要用的东西：小功能、排障步骤、依赖与实现取舍不进 README，写进 AGENTS.md 或代码注释。
- 两模式的边界逐层写明：不要把 dispatcher 的非 JSON／传输限制推广为整个插件的限制；stream 的 `maskKeys` 是最终键名功能不适用，不是文本脱敏失效。非 JSON 支持必须限定为序列化前已支持文本的替换，不承诺解析附件或任意 body 字段。README、详情页与双语配置提示同步。
- 行为或界面有决策性变化时新增 ADR（中文，编号接着最大号），并在 `docs/adr/README.md` 的表里加一行；修改已有决策时在原 ADR 里补充说明。
- 提交信息用中文 Conventional Commits（`feat:`、`fix:`、`docs:`…），只描述最终状态，不写过程。
- 只在用户要求时推送：`git push origin main`。发布流程见 ADR-0007，`package.json` 带 `"private": true` 时不会发布。
