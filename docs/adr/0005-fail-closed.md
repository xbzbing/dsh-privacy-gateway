# ADR-0005：脱敏失败时不发请求（fail-closed）

- 状态：Accepted（2026-10-31）
- 相关：`src/dispatcher.ts`

模式范围：下文 body 读取、编码与非 JSON 放行描述属于 `dispatcher`。`llm/stream` 在序列化前处理已支持的文本字段，后续非 JSON body 不影响已完成的脱敏；已支持字段的载荷形状错误会失败，不代表未知块和任意扩展字段都被扫描或阻断。见 [ADR-0040](0040-llm-stream-and-intercept-modes.md)。

## Context

脱敏器抛异常时只有两种选择：照原样发出（fail-open），或不发（fail-closed）。fail-open 等于静默把密钥发给厂商，与本插件的首要目标冲突。fail-closed 的代价是：插件的 bug 会让全部 LLM 流量中断。

## Decision

- 脱敏器抛异常：不发这个请求，向调用方抛出带明确文案的错误（`dsh-privacy-gateway: masking failed, request not sent`）。pi-ai 会把它归一化成 provider 错误，agent 能看到。
- 交给下游之前的任何一步出错（构造 body、请求头等）都按脱敏失败处理，不会变成未处理的 rejection。
- 异常的 message 和 stack 可能引用请求内容：日志只记错误的类名，返回给调用方的错误不带 `cause`。
- body 不可解析、不是 JSON、或不是模型请求：不是失败，原样透传。例外见 ADR-0025：未知或解不开的 `content-encoding`、`content-type` 是 JSON 但不是 UTF-8 的 body，都不发。
- 读取请求 body 失败（调用方中途取消等）：把读取错误交还调用方，不发请求。
- 连续失败也不自动降级为放行；止血靠 `/privacy off`（只改本次运行的开关，脱敏器不参与，脱敏失败时照样可用）或配置开关 `enabled: false`。

## Consequences

- 密钥不会因为插件 bug 静默外泄。
- 插件 bug 会表现为所有模型请求失败；止血路径必须在脱敏失败时仍然可用。
- 备选「fail-open + 大声告警」已否决：它让插件 bug 直接变成密钥外泄。

## 裸私钥数组的类型边界

「请求体任何位置」指 dispatcher 的候选模型 JSON body；stream 仅在支持的文本与工具调用 JSON arguments 中执行相应检测，不遍历任意 `metadata`、顶层扩展字段或未知内容块，不能把这一类型策略当成这些位置已被扫描的保证。

Solana 64-byte seed/public 数组能被确定性校验，但现有字符串占位符无法无损表达裸数组类型。因此普通文本及 JSON 字符串内容里的完整数组正常脱敏；请求体任何位置（工具参数、`metadata`、content 块、顶层字段）的裸数组在 mask 策略下检测后阻断，不悄悄转成字符串也不漏发。字符串型 arguments 与 Anthropic/Gemini 对象参数采用相同策略；原始 JSON 字符串归属由 `inStrings` 按原始成员关系判定，不靠全局解码后的引号状态猜测。

受保护区域、明确 allow、关闭的类别仍按原策略；warn 保留原类型发出并记录安全元信息，block 按动作阻断。不是对任意数字数组或普通数值的宽泛阻断，不新增值表/占位符类型协议。电话格式补充同样保持 personal 开关语义，近邻 ID、金额、技术上下文及被拒绝完整 run 的片段不能被旧规则重新当作电话。

JSON 私钥数组按解析后的 64 个 byte 值校验，合法空白或等价数字写法不改变策略；错误不携带输入或 cause。不能完成结构化脱敏、或因裸数组类型阻断时，不持久化未经确认的 model/title/workspace 展示标签，避免失败路径把种子片段写进记录；路由与会话引用仍独立投影。

为避免病态排版把固定 64-byte 值扩张成无界内存条目，私钥数组的待还原原文上限与 PEM 量级相同，为 16,384 字符；超出时按处理失败阻断而非保存巨大值，warn 也不能绕过这个存储安全限额。散文形态的扫描窗口同为 16,384 字符；每请求最多 256 次 Ed25519 派生。明确 allow 与受保护区域仍保留原文，普通 JSON/密码数值不因此扩大阻断。
