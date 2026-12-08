# 隐私网关

为 DSH 模型调用提供文本脱敏：命中规则且未被豁免的密钥、凭据、个人信息和自定义敏感词先换成占位符再发出。模型回复默认保留占位符，打开 `restoreLog` 才在工具执行和日志落盘前换回真值。用户输入和工具输出可能早于网关写入日志，插件不会清洗这些原文。

## 核心功能

- **出站脱敏**：确定性规则识别支持格式的密钥、token、密码、私钥、钱包导出、带提示词的英语助记词与文本中的 cookie；个人信息需单独开启，内部术语可加入自定义词表。
- **两种工作模式**：处理最终 JSON 请求体，或在 adapter 序列化前处理支持的结构化文本；模型流量只走其中一层，共用规则、值表和记录；dispatcher 在两种模式下都保持安装。
- **可选回复还原**：默认占位符原样进入 agent 和日志，打开 `restoreLog` 后两者都可能拿到真值；脱敏失败时请求不发出。
- **出口脱敏（单向）**：按 host 为存储或记忆服务开一条单向路径，内容离开本机前换成不还原的出口标记；不覆盖 MCP 子进程。
- **记录与统计**：插件详情页提供统计卡和记录查询，可开启会话「隐私保护」标签页；记录不保存已脱敏值的完整原文。模型路径的新记录标明由哪一层处理（`dispatcher` 或 `llm/stream`）：切换后第一次模型调用时，插件日志记下这次变化，之后的记录带新的层名；升级前的旧记录没有这个字段，记录行就不显示层名。出口记录不带层名——它在两种拦截层下都生效——行里以「出口」标出。记录不标「发起方」，因为进程内抓到的调用栈到不了真正的调用方（[ADR-0043](https://github.com/xbzbing/dsh-privacy-gateway/blob/main/docs/adr/0043-outbound-inventory.md)）；「来源」列只写工作区与会话。统计卡的数字与分布下方是「脱敏记录」与「出站请求」两个标签页，一次看一份；出站那部分另有三个数字（请求数量、声明流量、请求 host 数）放在统计数字的第二行，只是汇总，明细在「出站请求」标签页里。
- **出站清单**：统计本次运行中本进程经过全局 dispatcher 的请求（含没有发出去的），按目标列出次数、声明流量、方法、最热路径、处理方式（经脱敏／出口脱敏／交由流式层／原样放行／未发出）与最近一次，另有一张最多 10 条的「最近请求」表；会话「隐私保护」标签页显示该会话自己的那一份。目前只做记录、不拦截：要收紧某个目标，仍由 `egressHosts` 决定。清单不保存查询串与请求内容，内存态，重启清零；不含 MCP 子进程、`node:http` 直连、WebSocket 升级之后与其他进程。声明流量取自请求声明的 `content-length`，流式或压缩的请求按声明值记，没有声明就记 0。

## 工作模式

在配置页的「拦截层」（`intercept`）选择，从下一次模型调用起生效，无需重启。

| 维度 | `dispatcher`（默认） | `llm/stream`（`intercept: stream`） |
| --- | --- | --- |
| 扫描对象 | 经过 undici 全局 dispatcher、可识别为模型请求的最终 POST JSON body，包括 adapter 新增的内容 | 经过 DSH `llm/stream` 的结构化请求中已支持的文本字段；看不到拦截后新增或改写的内容 |
| multipart／表单等非 JSON body | 不处理，原样放行 | 无需额外开启，支持序列化前的文本脱敏；后续 body 格式不影响已完成的替换，不代表解析文件或任意字段 |
| 其他传输 | 绕过全局 dispatcher 的 WebSocket、`node:http` 等传输不覆盖 | 只要经过 `llm/stream`，支持的文本字段在后续传输前已脱敏；绕过 `llm/stream` 的调用不覆盖 |
| `maskKeys` | 可脱敏最终 JSON 中符合规则的非保护键名 | 最终键名功能不适用，不是文本脱敏失效；消息中的 JSON 文本仍按内容脱敏，不区分其中的键和值 |
| 保留发出内容（`vendorView`） | 可保留最终 body 的内存副本 | 不适用：没有最终 body，切换后清除已保留副本 |
| 回复还原（需 `restoreLog`） | SSE 或整段 JSON 响应 | 结构化回复块，工具执行前还原参数 |

`llm/stream` 支持消息、system、工具参数与结果、工具定义及 `toolHistory` 中的相关文本、停止序列。工具定义与宿主 `<env>` 块默认受保护，仍原样发出。

两种模式不是包含关系：需要看最终 JSON 内容或覆盖绕过 `llm/stream` 的全局 JSON 模型请求，选 `dispatcher`；需要先脱敏 DSH 调用的文本、再交给 multipart／表单或 `node:http` 等传输，选 `llm/stream`。当前 DSH 下，`llm/stream` 改写请求后会重走水瀑，上游监听器与 adapter/model 解析可能执行两次，但厂商只收到一个请求。这是默认保持 `dispatcher` 的宿主兼容原因。

## 出口脱敏

`egressHosts` 填 `host` 或 `host:port`。命中的 host 上，带可读 body 的请求在离开本机前脱敏：命中值换成 `⟦EGRESS_REDACTED:…⟧`，不写值表，回复不还原，内容里已有的模型占位符也改为出口标记。`role`、`type`、精确键名的 id、URI 与状态枚举按形状保留，其余字符串（含键名）按同一套规则处理；不继承模型的 `allow`、`shape`、`<env>` 与工具定义保护。

读不出来的 body（不是 JSON、不是有效 UTF-8）、超过 `egressMaxBytes`、编码解不开或脱敏出错时不发送；`egressNonJson: 'pass'` 可把读不出来的这一类改为原样发送并提示。`enabled` 与 `/privacy off` 会关闭它；会话开关、`excludeProviders`、`excludeHosts` 不豁免出口。两种拦截层下都生效。

不覆盖：MCP 子进程与 `node:http`／WebSocket、URL 与查询串、附件与 multipart 内容（默认整条请求被拒）、本地 pending／hook-state／笔记里的原文、已上传历史、其他 harness 进程。详见 [ADR-0042](https://github.com/xbzbing/dsh-privacy-gateway/blob/main/docs/adr/0042-egress-to-stores.md)。

## 能力边界

- 不解析文件、图片、压缩包或 base64 附件，不做 OCR；非 JSON 传输的前置文本脱敏不等于附件脱敏，也不扫描任意结构字段。
- 不修改 provider 的认证头、请求 URL、已落盘日志或其他出站通道。放行项、保护区域和未识别内容可能仍含敏感原文。
- 打开 `restoreLog` 后，工具、会话日志及其同步、分享、备份与导出可能包含还原的真值；插件不阻止模型编写外发脚本。
- `vendorView` 副本可能含豁免或未命中的原文，与会话日志同等敏感；记录只能证明发生过替换，不能证明没有遗漏。
- 出口目标 host 上，恰好落在协议槽位、且形如小写标识符或 URI 的密钥不换；同样的值出现在别处仍会换。命中的 host 同时用于模型调用时以出口为先，该 host 的模型请求也不还原。

## 项目仓库

[dsh-privacy-gateway](https://github.com/xbzbing/dsh-privacy-gateway)：常用配置和完整边界见 README，高级配置与设计限制见 ADR。
