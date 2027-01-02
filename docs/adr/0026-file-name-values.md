# ADR-0026：字段值是一个文件名时不算密钥

- 状态：Accepted（2026-11-01）
- 相关：`src/redact/checks.ts`（`fileNameValue`、`fieldAt`）、`src/redact/find.ts`（`push`、`takes`）、`src/redact/mask.ts`（`ruleSpans` 传入解码视图）、`src/redact/rules.ts`、ADR-0015、issue #1

## Context

issue #1：ComfyUI 的会话里，agent 用 PowerShell 打印工作流，形如：

```text
'18'=@{class_type='LatentUpscaleModelLoader';inputs=[ordered]@{$key='<模型文件名>.safetensors'}}
```

`$key` 被当成一个名为 `key` 的字段（`bareKey` 允许前面是 `$`），值是模型文件名 `minimax_h3_latent_upscaler_3d_conv_v1_bf16.safetensors`：54 个字符、字母数字加 `_` 和 `.`、字母数字都有，正好满足 `secretValue`（≥16 字符、字母数字都有）。它被当成 SECRET 换了：那台机器开了 `shape`，模型看到的是同形的随机名字 `htlpymx_m8_qrpgjo_bgokyoak_8i_mvmy_x6_xu36.bjnoahbqisj`；统计卡里多出一条 SECRET 记录，同一个值在后续每轮都从值表里再换一次。

已有的判据都是「这是名字，不是值」：`pathValue`（路径）、`fileField`（字段名本身是文件名）、`namesASecret`（代码里给密钥起的名字）、`skillName`、`versionValue`。模型权重、图片、压缩包这类**文件名**属于同一类，之前没有覆盖。

## Decision

- `checks.ts` 新增 `fileNameValue(v)`：文件名只由字母、数字、`.`、`_`、`-` 组成，且最后一个 `.` 之后是已知的、密钥不会被保存在其中的扩展名时，英文具名规则不把它当作密钥。允许 `/` 相对目录段的条件见下方补充。扩展名按大类固定写死：
  - 模型权重与运行数据：`safetensors ckpt pt pth bin gguf ggml onnx sft h5 pb tflite mlmodel npz npy pkl msgpack engine plan trt`
  - 压缩包：`zip tar gz tgz bz2 xz zst 7z rar lz4 whl`
  - 图片、音频、视频：`png jpg jpeg webp gif bmp svg ico tif tiff avif heic mp4 mov mkv webm avi m4v wav mp3 flac ogg m4a`
  - 文档与数据：`txt md pdf doc docx xls xlsx ppt pptx csv tsv json jsonl yaml yml xml html toml ini cfg conf log sqlite db parquet`
- 这个判据放在 `fieldAt` 里，和 `pathValue`、`fileField`、`versionValue` 并列，对走 `fieldAt` / `namedAt` 的英文具名 SECRET 规则（`password =`、`api_key:`、`"key":`，以及对应的 YAML/TOML 块）生效，不包括 CJK 写法。
- 只有「文件名形状 + 已知扩展名」同时成立才放行：`"key": "Qb2vN7kLp4wZ8tR1mX6c.y9d8"` 仍按密钥脱敏。

## Consequences

- `$key='…safetensors'`、`"token": "model.gguf"`、`password=models/vae.bin` 这类值不再脱敏，记录里也不再出现对应的 SECRET。
- 一条真密钥如果恰好以这些扩展名结尾（`a1b2c3.bin`），并且字段名就叫 `key`，会被当成文件名放行。这种形状的密钥不常见，而误脱敏模型文件名会让 agent 干不了活（issue #1 里就是模型看到一个乱码文件名）；取舍上宁可不脱敏。
- 新的文件类型出现时，在 `FILE_EXT` 里加一个词。清单不分大小写。

## 补充（2026-12-01）：相对文件路径与转义工具参数

- 相对文件路径的目录与文件名属于同一判据。原实现拒绝 `/`，因此模型词表这类相对路径会在 `tokens=` 下被判成 SECRET；已有的 `password=models/vae.bin` 放行说明也未由实现覆盖。
- `fileNameValue` 只允许以 `/` 分隔的非空相对目录段，每段只含字母数字与 `.` `_` `-`；末段仍须有非空文件名和已有 `FILE_EXT` 扩展名。不因出现 `/` 就放行：无扩展名、未知扩展名、空段以及带 `+`、`=` 的不透明凭据不享受这个新增豁免。原有绝对路径与显式 `~/`、`./`、`../` 的规则不变。
- Windows 反斜杠相对路径不在新增豁免内：文件判据的字符集只接受 `/`，而反斜杠同时是 JSON 转义的起始符，`decodedView` 会把转义过的反斜杠在规则视图里写成 `~`，命中的跨度可能在反斜杠前就结束。要支持 `\` 路径，既要让文件判据接受两种分隔符，也要处理规则视图与解码文本在转义反斜杠处的跨度差异，超出本补丁“只认 `/`”的范围，留作后续跟进。现状是既有行为，且既不是完整放行也不是完整脱敏：纯文本里 `tokens="models-v2\vae.bin"` 只把反斜杠前的 `models-v2` 换成占位符，JSON 工具参数里通常整段换掉；两种都不保留完整路径。本 PR 不改这个行为。
- 工具参数内紧随赋值分隔符的 JSON 转义起始引号不是值的一部分。规则校验与实际替换采用相同起点；只有规则前缀止于 `:` 或 `=` 时才处理这个引号替身，字段上下文在此使用解码后的实际引号。JSON 字符串自己的开引号之后的字面引号属于凭据内容，不裁掉、不授予文件豁免；其它规则上下文仍用原规则视图。否则纯文本里已被排除的相对路径会因前面多了一个引号替身而在工具参数里再次误判。
- 这只扩展走 `fieldAt` / `namedAt` 的英文具名规则文件判据，两种拦截层共用；CJK 写法走 `keyAt` 或 CJK 口令规则，不享受此文件判据豁免。不覆盖 `words`、已知值或独立厂商密钥规则。曾被误判并进入值表的路径仍可能以 `known` 命中，本补丁不删除旧映射；重启后重新建立值表才能清除此类旧误判。
- 转义工具参数里，只有引号写成 `\u0022` 这类 Unicode 转义时，归类才会从旧的 `SECRET` 对齐为纯文本的 `API_KEY`：旧实现会把开引号一起替换（工具拿到 `password=<占位符>"`），现在保留 `\u0022`（`password="<占位符>"`）。常见的 `\"` 写法在旧实现里已经是 `API_KEY`，本轮不改它的归类。统计和按 kind 配置的 `actions` 使用对齐后的类别；这不是新动作策略，`API_KEY` 与 `SECRET` 动作不同时需留意配置。
- 一条未被其它规则识别、却恰好满足完整相对文件路径和已知扩展名的真凭据仍可能放行。这是原文件名取舍的延伸，不是文件存在性检查；不通过放行所有含 `/` 的字符串扩大此边界。占位符协议、回复还原、重入保护和 `unmapped` 语义不变。

## 补充（2026-12-09）：CJK 写法与源码文件名

`令牌：design-platform.css`（宿主主题包 `src/styles` 下一个 19 字符的样式表名）被判成 SECRET；`shape` 打开时换成同形假名，模型把它当真实文件名抄进文档和代码，401 次请求里一直带着。原来「CJK 走 `keyAt`，不享受文件豁免」的限定在 `令牌：` 这种文档写法上稳定误报，本节改掉它。

- `keyAt` 与 CJK 口令规则也加 `fileNameValue`：`令牌：styles.css`、`密码：styles.css`、`密钥为 styles.css` 都不再脱敏。文件名里装不下密钥，与英文路径同一条理由，不再按语言分叉。
- `fileNameValue` 的扩展名表加入源码扩展名（`SOURCE_EXT`：`ts tsx js jsx mjs cjs css scss md json yaml…`）。源码文件名与模型权重、图片、文档同属「名字」，原表只收后者，样式表名正好落在缺口上。
- 仍然脱敏：`密钥为12231241`（无扩展名）、`密码：tokens.txt`（未知扩展名）、反斜杠路径（字符集只认 `/`）。
- 英文具名规则共用同一张表：`token="index.ts"` 之类一并放行。`test/relative-paths.test.ts`、`test/rules.test.ts` 的断言按新边界更新；误判值已进值表的仍以 `known` 命中，重新加载插件后清除。

## 补充（2027-01-02）：Windows 反斜杠路径

`fileNameValue` 与 `pathValue` 现在同时接受 `\` 与 `/` 作为目录分隔符；`~\`、`.\`、`..\` 相对路径和 `C:\` 盘符路径按路径处理。CJK 口令规则改为在解码上下文里做文件名判定，JSON 工具参数里被转义的反斜杠不再变成规则视图里的 `~`。

- `tokens="models\vae.bin"`、`密码：models\vae.bin`、`密钥为 models\vae.bin` 在纯文本与 JSON 工具参数里都放行；`model\`、双分隔符空段、未知扩展名仍不享受豁免。
- 反斜杠在 JSON 里是转义起始符；规则读取解码后的实际值（`at` 上下文），不再要求 `fileNameValue` 把 `~` 当分隔符。
- 残余漏遮面与 `/` 路径相同：真凭据恰好是带已知扩展名的路径形状时会放行；无扩展名、未知扩展名、空段仍脱敏。
- UNC 路径（`\\server\share\...`）不在本次范围内；只支持 `~\`、`.\`、`..\` 与 `C:\`/`C:/` 盘符路径。

本节取代 2026-12-01「Windows 反斜杠相对路径不在新增豁免内」与 2026-12-09「反斜杠路径仍然脱敏」的结论；两条旧结论保留作历史记录。
