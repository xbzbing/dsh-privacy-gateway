# ADR-0021：配置页编辑日常配置项，改了即时生效

- 状态：Accepted（2026-10-31）
- 相关：`src/config.ts`、`src/index.ts`、`src/engine.ts`、`src/records.ts`、`src/client/fields.ts`、`src/client/ConfigSection.ts`、`src/client/configControls.ts`、ADR-0017、ADR-0018

## Context

配置页原先只有 `showPanel` 和 `excludeProviders` 两项，其余都要改 `cordis.patch.yml`。这两项能在页面上改，是因为它们声明了 `.volatile()`：dsh-settings 的插件条目表单只投影 volatile 字段，写非 volatile 字段直接报错（`Config field "…" is not volatile`）。要把别的配置项放上页面，它们也得是 volatile。

volatile 字段改了，cordis 不重新挂载插件，只把新值放进同一个活引用里。插件必须自己读到新值并生效。

## Decision

- 页面上放日常要改的项，按组排列：
  - 脱敏组包括 `enabled`、`intercept`、`secrets`、`personal`、`shape`、`toolGuard`、`restoreTools`、`restoreLog` 和 `maskKeys`。开启 `restoreLog` 时，`restoreTools` 保留原设置，控件暂时禁用。
  - 词表：`words`、`allow`
  - 记录：`record`、`keepDays`、`recordContext`、`vendorView`
  - 标签页与 provider：`showPanel`、`excludeProviders`
- 每组是一个可折叠的区块。折叠时标题行右侧用一行字概括该组状态（如「写盘，保留 30 天」「敏感词 2 个 · 放行 1 个」），关闭类的状态用警示色；组内有错误提示时显示「有提示，展开查看」。第一次打开只展开「脱敏」，之后展开了哪些组记在浏览器的 localStorage 里。
- 开关、单选、天数的控件放在标题和说明右边，和设置页一致；词表和 provider 选择放在说明下方。页面宽度够时，短的项两两并排（`fields.ts` 里标 `half`），窄于 600px 时改为单列，按容器宽度判断，不按窗口宽度。
- 这些字段在 schema 里都声明 `.volatile()`。`resolveConfig` 逐个字段读活引用的当前值。
- 插件保存一个指纹（`liveMark`，即 `LIVE_FIELDS` 的 JSON）。每个请求进入 dispatcher 时、`/privacy` 和统计卡读状态时，重新解析配置；指纹变了才重建：
  - `PrivacyEngine.reconfigure`：按新配置重建 Masker 和 Restorer，值表保留。已经发出的请求，`restoreLog` 打开时回复照样还原，用的是发出时的 Restorer；新 Masker 的「已发送」缓存从空开始，因为旧缓存是按旧规则算的。
  - `RecordStore.configure`：`record` 打开时开始写盘，第一次打开时把盘上已有的天数读进统计，只读一次；关掉时队列里还没写的也不写。`keepDays` 变小时，下次写盘就清理。
  - `vendorView`：`ViewStore` 一直创建，开着才存 body；关掉时清空已存的。
- `enabled` 关掉时网关仍然安装，dispatcher 对每个请求都放行（不读 body、不还原、不记录），统计卡显示「已关闭」。以前关掉时插件直接不安装网关；现在关掉后再打开，下一次请求起就恢复，不用重启。要彻底卸下网关，在插件页停用本插件。
- 页面控件用 Web 壳自己的组件：开关用 `Switch`，单选和 provider 多选用 `Menu` 加设置页同款选择按钮（填充底色、36px 高、带下拉箭头），词表用 `Input`、`Button` 和带移除按钮的 `Tag`，天数用 `Input` 在失焦或回车时保存。provider 选择去掉了手填 id 的输入框：列表里有但当前没注册的 id 仍然列出，可以取消勾选。
- 留在 `cordis.patch.yml` 的项：`actions`、`cookieNames`、`cookieKeep`、`protectEnvBlock`、`protectTools`、`excludeHosts`、`maxValues`、`keepMegabytes`、`keepRecords`。它们是接入网关时配置的，改了照旧重新挂载插件。
- `src/client/fields.ts` 列出页面上的字段、默认值和所属组。客户端不引用 host 的 schema（会把 schemastery 打进页面），由 `test/fields.test.ts` 核对：默认值与 `config.ts` 的 `defaults` 一致，每个字段在 schema 里是 volatile，`LIVE_FIELDS` 与页面字段一致，每个字段在中英文里都有文案。

## Consequences

- 模型请求和回复沿用请求发出时的配置，改动从下一次模型调用起生效。文件写回还会检查执行时的策略。请求与执行时的还原策略冲突时，网关拒绝带标记的写入（[ADR-0003](0003-restore-before-session-log.md)）。
- 每个请求多一次配置解析和一次 JSON 序列化，规模是十几个字段，开销可以忽略；重建只在指纹变化时发生。`/privacy test` 也先读当前配置，因此热更新后的第一次预览就按新规则运行，不依赖先发请求或读取 status。
- 关掉 `secrets` 或 `personal` 后，之前换掉的值仍在值表里，`restoreLog` 打开时回复里出现它们的占位符照样还原。
- 新加一个页面字段需要同时改：schema 标 volatile、`LIVE_FIELDS`（如果插件要据此重建）、`fields.ts`、`locales/zh.ts` 与 `locales/en.ts` 的文案；测试会指出漏掉的那一处。

## 补充（2026-10-31）：写入排队，危险改动先确认

- 页面的写入一次只发一个，按先后顺序。前一个还在路上时，新的改动排在后面，不再丢掉；同一字段还没发出的改动合并成最后一次的值。下一次改动从「排队的都写进去之后」的值算起：provider 菜单连续勾选几项，每一项都加在前一项上，菜单也不会因为正在保存而关上（菜单只在表单没准备好或不可写时禁用）。
- 一次写入中第一个用页面读到的 revision 作 fence，排在它后面的用设置服务里最新的 revision。宿主拒绝或调用失败时，排在后面的改动一并放弃（它们是从没写进去的值算出来的），页面显示「没能保存」。
- 会让内容原样发出、删除数据、开启还原或放宽守卫的改动，写之前先弹出官方 `RiskConfirmation`，勾选确认后才写，和会话标签页的本会话开关（ADR-0023）一样。`fields.ts` 里给字段标 `risk`，由 `riskOf` 判断改动方向。
  - 开启 `restoreTools`（`tools`）或 `restoreLog`（`log`）需要确认。将 `toolGuard` 从 `block` 调为 `warn` 或 `off`，或从 `warn` 调为 `off`，也要确认（`guard`）。
  - `send`：关掉 `enabled`、`secrets`、`personal`；`excludeProviders` 新勾选 provider；`allow` 新加值；`words` 去掉词（列表字段用 `risky` 标出哪个方向危险）。
  - `delete`：`keepDays` 改小（超出的记录文件会被删）；关掉 `vendorView`（已保留的副本清空）；关掉 `record`（排队未写的记录不再写）。
  - 反方向的改动（重新打开、`allow` 与 `excludeProviders` 去掉一项、`words` 新加词、天数改大）不用确认。取消确认时值不变，词表输入框里的内容和天数输入框保持可再次提交。
