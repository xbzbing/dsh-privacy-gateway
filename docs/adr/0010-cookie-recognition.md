# ADR-0010：COOKIE 按上下文识别，一个 cookie 值是一个值

- 状态：Accepted（2026-10-31）
- 相关：`src/redact/cookie.ts`、`src/redact/mask.ts`、设计稿 §5.5

## Context

magpie 没有 cookie 规则。会话 cookie 是登录凭据，常出现在 agent 读到的命令、抓包和浏览器导出里，但它的值没有固定形状：可能是随机串，可能本身是 JWT，可能里面带 `token=`。只按值的形状找，会漏掉随机串，也会把一个 cookie 拆成好几个占位符；`Set-Cookie` 的 `Path`、`Expires` 这类属性也会被误脱敏。

## Decision

- 按上下文找，不按值的形状找：
  - 键名含 cookie 的字段或头（`Cookie:`、`"cookie": "…"`）；`Set-Cookie` 只取第一对 `名=值`，属性不动；
  - `curl -b` / `--cookie` 的参数；参数里没有 `=` 时是文件名，不脱敏；
  - Netscape cookies.txt 的第 7 列；
  - Playwright storageState 与 HAR 里的 cookie 对象，只脱敏 `value`，`domain`、`path`、`expires` 不动；
  - 名单 cookie（`BDUSS`、`JSESSIONID` 等，加 `cookieNames`，以及 `__Secure-` / `__Host-` 前缀）在任何地方写成 `名=值` 时都脱敏，包括 URL 查询串。
- 值不足 8 个字符的不脱敏；`cookieKeep` 里的名字不脱敏（默认 `lang`、`locale`、`theme`、`tz`）。
- 一个 cookie 值是一个值：COOKIE 的发现与其它规则的发现重叠时，COOKIE 胜出，值里的 JWT 或 `token=` 不再单独出占位符。用户词（`words`）不受此限。
- 记录里 COOKIE 的 head 是 cookie 名，不是值的首字符：名字不是秘密，可以按名字统计。
- COOKIE 归 `secrets` 开关管，不另设开关。

## Consequences

- 一串 cookie 逐值占位、名字保留，还原后 `curl -b '…'` 与原文逐字节相同。
- 上下文之外、不在名单里的 cookie 值认不出来；要覆盖就把名字加进 `cookieNames`。
- 名单 cookie 的 `名=值` 在正文里出现也会被脱敏，代价是偶尔换掉文档里的示例值。

## 补充（2026-11-05）：对象与按名索引的 dict 分开认

`cookie={…}` 后面那个对象既可能是「按 cookie 名索引的 dict」（`{"BDUSS": "…"}`），也可能是 cookie 对象（`{"name": "…", "value": "…", "domain": "…", "expires": "…"}`）。原来的实现一律按 dict 逐对取，于是对象的 `domain`、`expires`、`path` 被当成 cookie 值脱敏（与本节「只脱敏 `value`」相违），对象后面跟着的别的 JSON（记录文件里的一条 `{"key": …, "time": …}`）也被一起当成 cookie 对，`time`、`host`、`session` 这些字段的值因此进了知识表，之后在任何请求里以 `known` 命中。线上表现为：`127.0.0.1`（`http://127.0.0.1:61216` 这类 URL 里的地址）被学成 cookie 值，此后每个会话的地址都被换成同形假值，记录里看着像「COOKIE 却是个 IP/域名」。

- 只有带 `name` 与 `value` 两个字段的对象才算 cookie 对象，也只脱敏它的 `value`；其余 `{…}` 才按 cookie 名索引的 dict 处理。
- 对象的范围按配对的 `}` 找，引号里的 `}` 不算结束（原来取第一个 `}`，会把后面的 JSON 圈进来）。
- 值的字面量才脱敏：`"value": value`（变量）没有值可脱。

## 补充（2026-12-09）：找不到配对 `}` 的对象不算 dict

2026-12-08 的一个会话里 `deploy` 被当成 cookie 值：之后 375 次请求里出现这个词的地方都换成同形假值（`shape` 打开）。来源是一次请求里用户贴的 diff——`const COOKIE_SECURE_FAILURE_CODES = {` 之后的 `}` 不在文本里，`objectEnd` 扫到 4096 字符上限就返回窗口末端，整个窗口被当成「按 cookie 名索引的 dict」逐对脱敏；4 KB 之后另一处代码的三元表达式 `'panel' : 'deploy'` 因此以 `kind=COOKIE` 进了进程级值表，`known` 再按内容命中，扩散到所有会话，直到重启。

- `objectEnd` 在窗口内找不到配对 `}` 时返回 -1；`namedFields` 不再把这 4 KB 当对象，继续找后面的 cookie 字段。不再把窗口末端当对象边界。
- 与 2026-11-05 的补充同一条原则：对象范围只能由配对 `}` 决定，拿不到边界就不按 dict 读。代价是真正超过 4 KB 的 cookie 对象不再脱敏——原来的上限本来就会给它一个错误边界，取舍上宁可不遮也不污染值表。
- 未收紧的：`COOKIE_*` 命名的常量如果对象在窗口内闭合（`COOKIE_ATTRIBUTES = {…}`），它的字符串值仍按 cookie 处理；「键名含 cookie」是本节原有的范围。已有误判值仍在内存值表里，安装新版本并重新加载插件才会清除（ADR-0009）。已有记录与日志不重写。（2026-12-31 已收紧，见下一节）

## 补充（2026-12-31）：cookie 字段名按末位词判断

2026-12-30 的一个会话里，`COOKIE_NAME_FAILURE_CODES`、`COOKIE_SECURE_FAILURE_CODES` 两个在窗口内闭合的常量对象被当成「按 cookie 名索引的 dict」：它们的值是服务端错误码（会话失效、OTP 验证与持久化失败等），因此以 `kind=COOKIE` 进入进程级值表，随后在所有会话里以 `known` 命中；模型读到的工具输出只剩占位符，并把占位符当成错误码抄进了 GitHub review 评论。这与上一节「未收紧的」是同一类问题，本次把它收紧。

- cookie 字段名按 `nameWords` 的**末位词**判断：末位词是 `cookie` 或 `cookies` 才算 cookie 字段（`Cookie`、`Set-Cookie`、`cookies`、`document.cookie`、`BAIDU_COOKIE` 仍算；`COOKIE_NAME_FAILURE_CODES`、`COOKIE_SECURE_FAILURE_CODES`、`COOKIE_ATTRIBUTES` 不算）。与 ADR-0038 的「字段名末位词」判定一致。
- 字段名后的对象仍按原来的两种读法：有 `name` 与 `value` 字段的是 cookie 对象，只脱敏 `value`；其余 `{…}` 才按 cookie 名索引的 dict 逐对取值。
- 残余漏遮面：字段名末位词不是 `cookie` / `cookies`、也不是紧跟其后的闭合容器词的对象（如 `cookieValue`、`cookieString`、`cookie_name`、`COOKIE_NAME_HEADER`）都不再按 cookie 处理；需要时把内容写成 `cookie=…`/`cookies=…`，或把单个 cookie 值改成 `名=值` 并用 `cookieNames` 覆盖。这比把 `COOKIE_*` 常量的错误码误判进值表并扩散到所有会话的代价小。
- 已进入值表的误判值仍需安装新版本并重新加载插件才会清除（ADR-0009）；已有记录与日志不重写。

## 补充（2027-01-02）：cookie 容器词

2026-12-31 的收紧把 `cookieJar`、`cookieStore`、`cookieHeader` 这类容器名也漏掉了。现在字段名除了末位是 `cookie`/`cookies`，还接受紧跟在 `cookie`/`cookies` 后的闭合容器词（`jar`、`store`、`dict`、`map`、`values`、`pairs`、`header`、`headers`、`bag`、`cache` 及其复数）；前缀可有可无（`myCookieJar`）。

- 只认紧邻的容器词：`COOKIE_NAME_HEADER`、`COOKIE_NAME_FAILURE_CODES`、`COOKIE_ATTRIBUTES` 的 `cookie` 与末位词之间还有别的词，仍不算 cookie 字段。
- 全大写下划线常量（`COOKIE_HEADER`、`COOKIE_STORE`、`COOKIE_JAR`）也不算 cookie 字段；容器字段用 `cookieHeader`/`cookieStore`/`cookieJar` 这类非全大写名字。`BAIDU_COOKIE`、`COOKIE` 仍按末位词规则识别。
- `cookieValue`、`cookieString`、`cookie_name` 仍不按 cookie dict 处理；需要时改写为 `cookie=…`/`cookies=…` 或把单个值写成 `名=值` 并用 `cookieNames` 覆盖。
- 2026-12-31 的回归（错误码常量不脱敏）保持不变。
