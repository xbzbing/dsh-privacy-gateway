# ADR-0038：容器字段名下的 slug 值是名字，不是值

- 状态：Accepted（2026-11-24）
- 相关：`src/redact/checks.ts`、`src/redact/rules.ts`、ADR-0036、ADR-0026、issue #4

## Context

issue #4：`export const GATEWAY_CREDENTIAL_HEADER = 'x-dsh-auth-gateway-…'` 被具名赋值规则判成 SECRET——`credential` 在字段名里（`SECRET_NAMES`），值又通过 `namedValue` 的「纯字母 ≥16」（ADR-0036 放宽后的门槛）。被遮的是 HTTP 头**名**，机密的是头的取值；`shape` 打开时它被换成同形假名，评审 agent 据此得出「头名是随机不可读」的错误结论并公开发表，同一个文件用 `xxd` 读又能解出真值，两种读法不一致。

只看值形状分不开要放行的名字（`x-dsh-auth-gateway-…`）与 ADR-0036 要遮的口令（`avpirux-qtolu-…`）：都是小写、连字符、无数字。能分开它们的是**字段名的末位词**：`DB_PASSWORD`、`api_key`、`token` 这类名字末位就是密语词，值是密语本身；`GATEWAY_CREDENTIAL_HEADER` 的末位是容器词 `header`——装的通常是一个标识，不是密语。

## Decision

- 具名赋值的 `namedAt` 在 `fieldAt` 通过后加一道豁免：字段名的**末位词在容器词表里**（`CONTAINER_WORDS`：`header`、`id`、`uuid`、`guid`、`file`、`path`、`name`、`url`、`uri`、`label`、`prefix`、`suffix` 及其复数，闭合词表）且**值是 slug**（`slugValue`：全小写、以字母开头、只按 `-` `_` 分段、每段短于 16 字符）时，不算值，原样发出。
- 用闭合词表而不是「末位词不是密语词」的反向判定：反向判定会把 `SECRET_V2`、`clientsecret`、`DB_PASSWORD_HASH` 这类名字也当成容器，让其下的值原样发出（PR #5 评审发现的漏遮回归）；闭合词表与文件名（ADR-0026）、算法名（ADR-0033）的既有做法一致。
- 容器词表导出给用例（`test/rules.test.ts`）守卫：12 个基词及其复数逐条断言「容器字段名 + slug 值」放行，断言集合与测试里写死的清单完全一致，并断言与 `SECRET_WORDS` 不相交。以后往表里加 `hash`、`value`、`phrase` 之类的词会让用例失败，必须连同用例一起改，原样发出的面不会静默扩大。
- 中文与「为 / 是」路径（`keyAt`）不豁免：那些名字的词本身就是密语词，值永远是密语（ADR-0036 的门槛不变）。
- `slugValue` 与 `notASlug` 分工：`notASlug` 是 `sk-` 规则的宽测试（单段短词也算 slug），`slugValue` 只认 `-` `_` 分段、无数字无大写的形状，不动 `sk-` 规则。

## Consequences

- 放行的类收窄为：末位是容器词的字段名（`*_HEADER`、`*_ID`、`*_FILE`、`*_NAME`…）下、小写无数字的分段值——协议型 slug 与代号，issue #4 的误伤消失；`allow` 仍是兜底。
- 仍然脱敏的：值含数字或大写、单段 ≥16 字符（ADR-0036 的 `correcthorsebatterystaple` 不受影响）、容器词表之外的一切字段名（`SECRET_V2`、`token_v2`、`clientsecret`、`DB_PASSWORD_HASH`、`credential_phrase` 都仍遮，有回归断言）、密语词收尾的字段名、URL 口令与自由文本路径、中文路径——ADR-0036 的断言原样保留。
- 残余漏报面是「容器字段名 + 恰好小写分段无数字的真实口令」；issue 自己的方案只看值形状，连 `DB_PASSWORD=` 下的口令也会放行，本决策比它更窄。残余误伤面是「容器字段名 + 大写或带数字的非密钥值」，用 `allow` 放行，README 能力边界已写明。

## 更新（2026-12-03）

英文名称与中文分隔符组合中的裸 `key` 增加字段左边界：前一字符不得是 ASCII 字母、数字、下划线、点或连字符，与已有冒号/等号裸 `key` 规则一致。避免把 `projectKey：`、`lookup_key是` 的后缀当成密语词；`SECRET_NAMES` 中的明确密语名称仍可带以 `key` 结尾的字段扩展（中间最多 64 个 ASCII 字段字符，或一个空格），保留 `secretKey`、`tokenSigningKey`、`passwordDerivedKey`、`credentialKey` 等原有识别，不泛化任意字段后缀。`keyAt` 值判定不变，不引入容器词或 URL 豁免；厂商密钥、URL 内密码、已知值和自定义敏感词仍独立脱敏。

误报值已经进入进程级值表时，只改配置不会清除映射。本修复不自动回溯删除：同一值也可能曾作为真实凭据出现，自动删除会失去 `known` 保护并影响在途回复还原。安装修复版并重新加载插件后，新引擎清除旧内存；这也会失去只靠 `known` 识别的真实值，旧占位符在重新遇到原值前可能无法还原，沿用 ADR-0009 的边界。已有会话日志与脱敏记录不重写。

## 补充（2026-12-09）：`*_KEY =` 的点分 slug 是名字

会话里 `const GROUPING_KEY = 'dsh-my-superagent.panel.tasks.grouping.wv'`、`const VIEW_KEY = 'dsh-my-superagent.panel.workline-view.wv'` 被判成 SECRET（263 / 234 次请求）：末位词 `KEY` 是密语词，值 32 / 35 字符、全小写，`namedValue` 的「≥16 字符」把它当密钥。它们其实是 localStorage 键名，`shape` 打开时模型看到同形假名，写回代码会让面板读不到设置。

- `_KEY` / `_PASS` 环境字段规则（`upperCredentialAt`，`ok: namedValue`）加一条：值是 `dottedSlugValue`（全小写，按 `-` `_` `.` 分段，每段短于 16 字符）时不脱敏。localStorage 键名与 CSS 自定义属性都是这个形状；随机密钥不会长成「字典词用点连起来」。
- 不动 `slugValue` 与容器词表：`GATEWAY_CREDENTIAL_HEADER` 那条决策保持不变；本次只处理末位是密语词、值却是名字的 `*_KEY` / `*_PASS` 字段。
- 仍然脱敏：单段 ≥16 字符（`correcthorsebatterystaple`）、含大写或数字块、`API_KEY = 'xk2f9d8s7a6q5w'` 这类随机值；`_KEY` / `_PASS` 之外的字段名与中文路径不变。
- 残余误伤：恰好是点分小写 slug 的真口令（`my-app.secret-v2`）会放行，用 `allow` 兜底；与 ADR-0036 的取舍一致。
