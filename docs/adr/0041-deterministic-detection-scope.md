# ADR-0041：确定性检测的格式与语境边界

- 状态：Accepted（2026-12-04）
- 相关：`src/redact/crypto.ts`、`mnemonic.ts`、`bip39-english.ts`、`phones.ts`、`credentials.ts`、`mask.ts`、ADR-0005、ADR-0036

## Context

此前无模型检测只覆盖厂商密钥前缀与具名赋值：钱包导出、助记词、国际电话和部分厂商前缀（Ark、Cloudflare）只能靠模型或人工识别。本次把它们做成不调用模型的扫描器——先证明格式（校验和、标量范围、Ed25519 seed/public 对应关系），再按语境决定是否脱敏。随之必须固定几个边界：哪些格式凭算法算值、哪些只凭语境；助记词是否校验 checksum；裸私钥数组在什么位置阻断；派生运算的成本上限。

## Decision

扫描位置按模式限定：以下规则只作用于所选层可见且未被豁免的内容。「请求体任何位置」指 dispatcher 的候选模型 JSON；stream 的裸数组类型检测限于支持的文本与工具调用 JSON arguments，不扫描任意 metadata、顶层扩展字段、未知内容块或附件。识别规则相同不代表两层扫描对象相同，见 [ADR-0040](0040-llm-stream-and-intercept-modes.md)。

1. **钱包导出只认能自证的格式**：WIF（base58check + 版本 + 标量）、BIP32/SLIP-132 私有版本、Solana 64 字节 seed‖public（Ed25519 实算）、NEAR `ed25519:`、Sui `suiprivkey`、Aptos AIP-80、Stellar seed、Nostr `nsec`、age、Zcash Sapling。EVM 64 位 hex 与 64 字节 base58 需要邻近的私钥语境；public/hash/address 提示是否决项。xpub、npub、G 地址、签名等公开派生不遮。
2. **助记词**：只认带明确提示词（seed/mnemonic/recovery/助记词…）的英语 BIP39 词表短语，接受 12/15/18/21/24 词（25 词只是词表兼容候选）；**不校验 BIP39 checksum**——词表与长度不是钱包真实性的证明。整个短语记为一个 `SECRET`。词数组、编号/逗号列表、无提示文本不在范围内；完整短语后跟散文、中文标点或 YAML 下一字段时仍按短语脱敏。
3. **电话**：多格式（E.164、国家码、国内分组、分机），固定位数与本地语境结合。空格/制表符分隔的多个号码各自独立；扩展号标记后没有数字时保留号码本身，1–6 位扩展（可带一个字母）并入 span；货币或时间单位后缀、相邻标识符与数字片段是否决项。
4. **大写凭据字段**：`*_KEY` / `*_PASS` 看后缀前一个词，结构词（public/cache/sort/request/project/repo/order/index…）不算凭据；Ark、Cloudflare 与 tunnel token 用各自前缀和形状校验。
5. **裸 64 字节 seed‖public 数组**：在请求体任何位置（工具参数、`metadata`、content 块、顶层字段）检测到即按 mask 策略阻断（`PrivateArrayTypeError`），因为字符串占位符无法保持数组类型。字符串内容里的同一数组按文本脱敏；`arguments` 字符串会被厂商解析为 JSON，因此仍阻断。warn 原样发出并记录安全元信息，block 阻断；`allow` 与受保护区域例外。原文上限 16,384 字符，散文形态的扫描窗口同为 16,384。
6. **成本上限**：每请求最多 256 次 Ed25519 派生；超出后不再验证候选，避免 1MB 合法 base58 让请求路径停顿约一秒。数字密集文本先用格式形状预筛，再读取语境。
7. **不覆盖**：人名、地址、IBAN、非英语词表、词数组导出、无提示的助记词。

## Consequences

- 命中都有格式或校验依据，不引入模型、依赖或新的配置字段。
- 误报面：`ark-` 这类宽前缀仍可能遮发布标签或文件名，用 `allow` 放行；EVM hex 与长 base58 靠语境和密钥对应关系排除。
- fail closed 的位置变多（裸数组、超限、检测到无法安全替换的形状）；失败路径仍不持久化 model/title/workspace 标签（ADR-0005）。
- 普通请求新增约 1–2ms；数字密集的 1MB 文本仍需数十毫秒，派生总量由预算封顶。
