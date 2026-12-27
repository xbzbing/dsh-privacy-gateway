# ADR-0044：模型请求与回复的体量上限

- 状态：Accepted（2026-12-08）
- 相关：`src/dispatcher.ts`、`src/install.ts`、`src/transport/limits.ts`、`src/transport/request.ts`、`src/transport/coding.ts`、`src/transport/decoder.ts`、`src/transport/reply.ts`、`src/redact/restore.ts`、ADR-0005、ADR-0025、ADR-0042

## Context

网关要把模型请求的 body 读进内存才谈得上脱敏：`BufferedRequest.read()` 先整个读出来，压缩过的再交给 `decodeBody` 解压。回复同理，`RestoringHandler` 在 `whole` 模式下把整段回复攒在 `#chunks` 里，压缩的回复还要先过 `ReplyDecoder`。

这三处原本都没有上限：`read()` 与 `decodeBody()` 的默认是 `Number.MAX_SAFE_INTEGER`，`#chunks` 只有数组。出口路径（ADR-0042）从第一天起就传了 `egressMaxBytes`，模型路径没有——不是有意的取舍，是漏了：ADR-0001 与 ADR-0025 都没记录过「模型路径故意不设上限」。

后果是一个几 KB 的压缩体（zstd／gzip／br）可以在解压时占掉数 GB，这条路径由**对端**决定本进程花多少内存：中间人、被接管的代理或敌意厂商都能触发。回复侧同理，而且 `whole` 模式还会把结果再攒一份。

## Decision

**两处常量，不进配置**。`src/transport/limits.ts` 里 `MAX_MODEL_BODY_BYTES` 与 `MAX_REPLY_BYTES` 都是 64 MiB。不新增配置项的理由：

- 这不是用户可以调的偏好。模型请求超过 64 MiB 已经不在一次调用能承载的范围，回复超过 64 MiB 也不是有人会读的东西；
- 加一个可调上限，就要回答「调到 2 GB 之后还防不防炸弹」，而答案是防不住——上限的意义是「这个值以内本进程可以保证」，不是一个旋钮。

需要更小值的测试通过 `installGateway` 的 `maxBodyBytes`／`maxReplyBytes` 注入，这两个选项只给测试用，不进配置页。

**超限即不发**（请求）与**超限即失败**（回复）：

- 请求：`read(max)` 在读到上限时抛 `BodyTooLarge`，`decodeBody(raw, codings, max)` 在解压后超过上限时抛同一个错。两者都走 ADR-0005 的同一规则——不能安全读的 body 不发出——日志只写「超过多少字节」，不回显 body。
- 回复：`whole` 模式按累计字节数停，`lines` 模式按单行缓冲的**字节数**停（不是 UTF-16 码元：一行 CJK 三字节一个字符），压缩回复在 `ReplyDecoder` 把解码后的字节数记在交付处停（`zlib` 流的 `maxOutputLength` 只对同步便捷方法生效，对流不生效，实测如此）。停止的方式是 `#fail(ReplyTooLarge)`：回复在下游失败，网关不把半截内容交出去。

**终止回调不能在自己还在线路回调里时同步发出**（2026-12-08 实测）。上限是在 `onResponseData`／`#flush` 里发现的，而 undici 会丢掉从它自己的回调里同步发出的终止回调：调用方 `await` 的 body promise 于是永远不落定，回复变成「挂住」而不是「失败」。Node 24 上必现（`Promise resolution is still pending but the event loop has already resolved`），Node 26 上不出现——所以本机测不出来，CI 上把整个 job 拖到 15 分钟超时。修法：`#fail` 只在「自己仍在线路回调里」时把终止回调放到下一个 tick（`setImmediate`），undici 自己报上来的 abort／error 仍然同步——那已经是终态，而且主动 abort 的调用方期望错误回调在下一条语句之前到达（`test/transport-audit.test.ts` 的 R7 就是这条约定）。`#done` 之后所有回调都被吞掉，所以调用方恰好被告知一次，且绝不会拿到一段被截断却读起来像完整的 body。

**计数位置比配置更关键**。压缩回复必须在**解码输出**这一层计数，不能在 `#chunks.push` 处数：后者只看得到解码后的成品，炸弹早已在 zlib 里展开。`ReplyDecoder.resume` 是唯一把解码结果交给调用方的地方，所以上限记在那里。

## Consequences

- 一个合法的超大请求会失败而不是被脱敏后发出。这是有意选的方向：无法完整读入的 body 无法脱敏，脱敏不了就不发（ADR-0005）。
- 上限是常量，改它要改代码并发版。若将来确有超过 64 MiB 的合法调用，先补一个「流式脱敏」的设计，而不是调大这个数字。
- 出口路径的 `egressMaxBytes` 仍然独立：它按 host 配置、默认 8 MiB，且回的是「转成拒绝记录」而不是「这一层不发」，两者语义不同，不合并。
- `test/dispatcher.test.ts` 覆盖三条：body 本身超限不发、body 解码后超限不发、回复超限失败；请求在上限以内仍然正常发出，避免把上限写成开关。

## 更新（2026-12-26）：SSE 待处理文本与工具事件组也按回复上限停

`text/event-stream` 回复边收边还原，不在 `whole` 或 `lines` 缓冲里攒整条，但有三类会跨分片持有的内存：尚未以空行结束的事件留在待切分文本里；跨事件占位符的前半段（`full` 与去尾 `cut` 两种渲染）留待下一事件核对；`toolGuard: block` 下尚未判定的工具参数事件组留在内存里，等这一组结束后统一判定。这三类原先没有上限，恶意厂商或代理只需持续发送一个不结束的事件或一组不结束的工具调用，就能让本进程无限增长。

现在 `RestoringHandler` 把同一个回复上限（`maxReplyBytes`，默认 64 MiB）传给 `streamRestorer`：

- 待处理文本按分片保存在片段数组里，只在注释行或事件结束（以及流结束）时合并一次；扫描只检查新解出的文本与上一片末尾最多 3 个字符，前导注释与空行也按分片增量识别。待处理字节数按**解码后的 UTF-8 字节数**增量维护：每片只量新解出的文本，每交出一个完整注释行或事件再扣除其字节数。单个长事件或长注释行被切成许多片时不会反复扫描或展平整段缓冲，不退化成 O(n²)。结束时先计入解码器收尾的文本，再处理剩余内容。
- 跨事件占位符的 `full` 与 `cut` 两份渲染之和、`toolGuard: block` 事件组累计的参数文本、键名与被持有的事件字节，都受同一上限约束。
- 超限由还原器抛 `RestoreBufferExceeded`，`RestoringHandler` 转成 `ReplyTooLarge` 并让回复在下游失败，与 `whole`、`lines` 和压缩解码三处一致；不交出半截或尚未判定的内容，回复按部分回复收口。

`stream` 模式仍然逐事件释放已交出的内容，不按整条回复累计，正常的长流不会因为总长度触顶；只有尚未判定的待处理字节受此约束。`test/review-fixes.test.ts` 覆盖未闭合事件、跨事件的工具事件组，以及多字节字符跨分片和已完成事件不累计字节的计数回归。
