# dsh-privacy-gateway

[English](README.en.md) | 简体中文

![隐私网关：命中规则且未被豁免的敏感文本发给模型前换成占位符，回复默认保留占位符](docs/assets/screenshots/0-banner.png)

DSH 的进程级脱敏网关。发给模型的文本中，命中规则且未被豁免的密钥、凭据、个人信息和自定义敏感词换成占位符；模型回复默认保留占位符，打开 `restoreLog` 才换回真值。支持 `dispatcher` 与 `llm/stream` 两种工作模式，分别在最终 JSON 请求体和 adapter 序列化前的结构化文本上脱敏。

如果你在使用**中转站**，或处理**敏感信息、线上数据**，请务必保护好信息安全。

请先了解[能力边界](#能力边界)：插件不解析附件，也不清洗已经写入会话日志的用户输入和工具输出。

## 安装

```bash
# 正式版（npm）
dsh plugin --profile web add dsh-privacy-gateway@latest

# 同一版本的 GitHub Release 附件（预发布也发在这里）
dsh plugin --profile web add https://github.com/xbzbing/dsh-privacy-gateway/releases/download/v0.7.0/dsh-privacy-gateway-0.7.0.tgz
```

默认 web profile 首次安装即用，无需重启。更新已安装的插件，使用插件页的更新功能；手动替换时，先停用并卸载旧版本，再安装并启用新版本。

## 核心功能

- **出站脱敏**：使用确定性规则识别密钥、凭据及可选的个人信息，支持自定义敏感词。默认脱敏密钥与凭据，个人信息需单独开启；脱敏失败时请求不发出。
- **两种工作模式**：`dispatcher`（默认）处理最终 JSON 模型请求；`llm/stream` 处理序列化前已支持的文本字段，不受后续传输方式或 body 格式影响。
- **可选回复还原**：默认让占位符原样到达 agent 和会话日志；打开 `restoreLog` 后在工具执行和日志落盘前还原可映射的值，两者都可能拿到真值。
- **记录与统计**：查看替换位置、类型和异常记录；记录不保存已脱敏值的完整原文。插件详情页提供统计卡，也可开启会话「隐私保护」标签页。

## 工作模式

在配置页的「拦截层」（`intercept`）选择模式，从下一次模型调用起生效，不用重启。两种模式**互斥**，共用同一套规则、占位符、内存值表与记录；差别在于脱敏时机和能看到的内容，并非一层包含另一层。

| 维度 | `dispatcher`（默认） | `llm/stream`（`intercept: stream`） |
| --- | --- | --- |
| 脱敏位置与对象 | adapter 序列化之后，处理经过 undici 全局 dispatcher、可识别为模型请求的 POST JSON body | adapter 序列化之前，处理经过 DSH `llm/stream` 的结构化请求中已支持的文本字段 |
| adapter 新增的内容 | 最终 JSON body 中符合规则且未被豁免的内容可脱敏 | 拦截之后新增或改写的内容不在范围内 |
| 非 JSON body（multipart／表单） | 不处理，原样放行 | **支持序列化前的文本脱敏，无需额外开启**；adapter 随后生成 multipart、表单或其他非 JSON body 不影响已完成的替换，不代表解析其中的文件或任意字段 |
| 绕过全局 dispatcher 的传输（WebSocket、`node:http`、独立 HTTP 客户端） | 不覆盖这些传输上的内容 | 只要调用经过 `llm/stream`，已支持的文本字段仍会在传输前脱敏 |
| 绕过 `llm/stream` 的模型调用 | 其中仍走全局 dispatcher 的 JSON 模型请求可处理 | 不覆盖，即使之后仍用全局 `fetch()` |
| `maskKeys`（最终 JSON 键名） | 可用；协议键、工具定义与工具参数名按保护规则保留 | **该功能不适用，不是文本脱敏失效**：这一层不改结构键；消息中写成文本的 JSON 仍按内容脱敏，不区分其中的键和值 |
| `vendorView`（保留发出内容） | 可保留最终 body 的内存副本供对照 | 不适用：看不到最终 body，切换后清除已保留的副本 |
| 回复还原（需 `restoreLog`） | 处理同一请求的 SSE 或整段 JSON 响应 | 处理结构化回复块，在工具执行前还原参数 |

`llm/stream` 支持的文本包括消息与 system、工具调用参数、工具结果、工具定义及 `toolHistory` 中的相关文本、停止序列；两种模式都遵守保护与放行配置。默认保护工具定义和宿主生成的 `<env>` 块，不对这些区域脱敏。

**如何选择**：需要处理最终 JSON 内容，或覆盖绕过 `llm/stream` 的全局 JSON 模型请求，选 `dispatcher`；需要让 DSH 模型调用中的文本在 multipart／表单、`node:http` 等后续传输前完成脱敏，选 `llm/stream`。

当前 DSH 的 `llm/stream` 模式改写请求后会重走一次水瀑，上游监听器与 adapter/model 解析可能执行两次，但**厂商仍只收到一个请求**。默认保持 `dispatcher` 是出于宿主兼容，而不是它覆盖更全面。实现约束与已知限制见 [ADR-0040](docs/adr/0040-llm-stream-and-intercept-modes.md)。

## 脱敏范围

两种模式使用相同规则，但只作用于各自可见且未被豁免的内容。

| 类别 | 内容 | 默认 |
| --- | --- | --- |
| 密钥与凭据 | 支持格式的 API key、token、密码、私钥与钱包导出、带提示词的英语助记词、文本中的 cookie | 开启（`secrets`） |
| 个人信息 | 邮箱、手机号及支持格式的国际号／固话、身份证号、银行卡号 | 关闭（`personal`） |
| 自定义敏感词 | 项目代号、客户名、内部术语等自行配置的词 | 配置 `words` 后生效 |

识别依赖格式、语境、校验和词表，不证明凭据真实可用，也不是完整全球号码库。未支持的格式、编码或拆分后的值可能漏检；人名和地址不自动识别，可加入 `words`。详细识别范围见 [ADR-0041](docs/adr/0041-deterministic-detection-scope.md)。

## 配置与使用

在插件页本插件的「配置」中修改日常设置，即时保存，从下一次模型调用起生效。关闭总开关、排除 provider 或关闭会话脱敏，会让相应请求原样发出、回复不还原。

| 常用项 | 默认 | 作用 |
| --- | --- | --- |
| `intercept` | `dispatcher` | 「拦截层」，选择 `dispatcher` 或 `stream`，范围见上表 |
| `enabled` | `true` | 脱敏总开关 |
| `secrets` | `true` | 脱敏密钥与凭据 |
| `personal` | `false` | 脱敏个人信息 |
| `words` | `[]` | 自定义敏感词，替换为 `TERM` 占位符 |
| `allow` | `[]` | 永不脱敏的值，整值匹配、不分大小写 |
| `restoreLog` | `false` | 将回复占位符换回真值；开启后 agent、工具及会话日志都可能拿到真值，同步、分享、备份与导出也会带走真值 |
| `maskKeys` | `true` | 仅 `dispatcher`：脱敏最终 JSON 中符合规则的非保护键名；不控制 `llm/stream` 的文本脱敏 |
| `excludeProviders` | `[]` | 选择不脱敏的 provider |
| `record` | `true` | 保存脱敏记录；关闭后只保留内存统计与最近记录 |
| `vendorView` | `false` | 仅 `dispatcher`：保留发出内容供对照，只留内存、不落盘 |
| `showPanel` | `false` | 在会话顶部显示「隐私保护」标签页，可查看本会话记录与切换本会话脱敏 |

`/privacy status` 查看状态，`/privacy test <文本>` 预览当前规则的替换效果。预览不是安全导出：未命中或被 `allow` 放行的原文仍可能出现在回答里。

高级配置与设计说明见 [ADR 索引](docs/adr/README.md)。需要直接改配置时，写入 profile 的 `~/.dsh/profiles/<profile>/cordis.patch.yml`，放在本插件条目的 `config` 下；不要修改插件包自带的 patch 文件。

## 能力边界

它保护的是**发往模型的那一份文本**，不是所有出站流量，也不是磁盘上的静态数据。

| 场景 | 边界 |
| --- | --- |
| 用户输入、工具输出与已有历史 | 在网关脱敏前就可能写入会话日志，仍是原文；插件不清洗已落盘内容。默认不还原只约束模型回复里的占位符 |
| 文件、图片、压缩包与 base64 附件 | 不解析、不做 OCR，二进制内容可能原样到模型服务；`llm/stream` 支持 multipart／表单中的前置文本脱敏，不等于附件内容脱敏 |
| 请求头、URL 与其他出站通道 | 不改 provider 的认证头或请求 URL；普通 API、插件发消息、写文件和独立进程不在保护范围内。模型请求的传输覆盖按[工作模式](#工作模式)区分 |
| 保护与放行配置 | 工具定义、宿主 `<env>` 块、带签名的 URL 等受保护内容，以及 `allow`、排除项与关闭的类别可能原样发出 |
| 未识别内容 | 漏检和误伤都可能存在；短口令、明显占位写法、算法名及符合文件名判据的值有意不按通用凭据规则脱敏 |
| 发出内容对照 | `vendorView` 副本仍可能含豁免或未命中的敏感原文，与会话日志同等敏感，不能当作无秘密的安全数据 |
| 工具执行与合规 | 不阻止模型编写外发脚本；可选 `toolGuard` 只覆盖部分还原值外带场景，不能替代出口控制。记录证明发生过替换，不证明没有遗漏，也不构成合规认证 |

真值与占位符的映射只留在当前进程内存，重启清空；仅靠值表记忆、当前规则无法识别的值，重启后仍可能原样发出。日志边界见 [ADR-0003](docs/adr/0003-restore-before-session-log.md)，保护区域见 [ADR-0004](docs/adr/0004-protected-regions.md)。

## 界面

| 插件配置 | 会话「隐私保护」 |
| :---: | :---: |
| ![插件配置：脱敏设置与工作模式](docs/assets/screenshots/1-plugin-config.png) | ![会话「隐私保护」：本会话开关、统计与记录](docs/assets/screenshots/2-privacy-panel.png) |

## 开发

```sh
pnpm install
pnpm verify   # typecheck + test
pnpm build    # 构建 host 与 client
```

开发约定见 [AGENTS.md](AGENTS.md)，架构与发布流程见 [ADR 索引](docs/adr/README.md)。

## 致谢

- [@fansID512](https://github.com/fansID512)：[#2](https://github.com/xbzbing/dsh-privacy-gateway/issues/2) 报出占位符与模板语法冲突。
- [@xixka](https://github.com/xixka)：[#6](https://github.com/xbzbing/dsh-privacy-gateway/issues/6) 报出 YAML 多行块漏脱敏；[#11](https://github.com/xbzbing/dsh-privacy-gateway/pull/11) 贡献了 `llm/stream` 结构化拦截层的主体实现。

脱敏设计参考了 [magpie](https://github.com/yetone/magpie)，代码用 TypeScript 重写。

## 许可

[MIT](LICENSE)
