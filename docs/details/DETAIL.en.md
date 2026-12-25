# Privacy Gateway

Matched, non-exempt secrets, credentials, personal data and custom terms in text sent to DSH models become placeholders. By default, replies keep placeholders and local file tools restore values from the current session when writing files. User input and tool output can still appear in plain text in session logs.

## Core features

- **Outbound redaction** uses deterministic rules to recognize supported keys, tokens, passwords, private keys, wallet exports, labelled English mnemonic phrases and cookies appearing in text. Personal data requires a separate switch. You can add internal terms to the custom word list. Masking failures stop the request.
- **Two working modes**: process the final JSON request body or supported structured text before adapter serialization. Model traffic goes through one mode only; the two share rules, a value table and records. The dispatcher stays installed in both modes.
- **One-way egress masking**: per-host masking for a storage or memory service, replacing content with non-restorable egress markers before it leaves this machine; MCP child processes are not covered.
- **Records and statistics**: a statistics card and record queries on the plugin detail page, with an optional session Privacy tab. Records do not store complete originals of masked values. A new record on the model path says which layer masked it (`dispatcher` or `llm/stream`): the first model call after a switch logs the change, and records after it carry the new layer name; a record written before the field existed simply shows no layer. Egress records carry no layer — that path runs under either layer — and name themselves “egress”. Records claim no origin either, because the call stack available inside the process does not reach the real caller ([ADR-0043](https://github.com/xbzbing/dsh-privacy-gateway/blob/main/docs/adr/0043-outbound-inventory.md)); the “from” column holds the workspace and session only. Three outbound figures (requests, declared traffic, destinations) sit on the second row of numbers; after the three distributions a “Request destinations” list names each host, busiest first, showing 8 at a time with a button for the rest and a separate line for those past the limit. Below that, two tabs — masking records and outbound requests — show one list at a time, with the detail (declared traffic, methods, paths, handling, last request) still in the outbound tab.
- **Outbound inventory**: counts the requests that pass through the global dispatcher during the current run, those never sent included, and per destination lists count, declared traffic, methods, hottest paths, handling (masked here, egress masked, handed to the stream layer, passed through, not sent) and the last one, plus a latest-requests table of up to 10 rows; a session's Privacy tab shows that session's own share. For now it records only: tightening a destination is still `egressHosts`'s job. The list keeps no query strings or request content, lives in memory and starts over on restart; MCP child processes, `node:http` calls, bytes after a WebSocket upgrade and other processes are not covered. Declared traffic is the `content-length` a request declared: a streamed or compressed body is counted as declared, and 0 when it declared none.

## Working mode

Choose “Layer” (`intercept`) on the configuration page. Changes apply from the next model call without a restart.

| Dimension | `dispatcher` (default) | `llm/stream` (`intercept: stream`) |
| --- | --- | --- |
| Input | Recognizable final POST JSON model bodies through the undici global dispatcher, including adapter-added content | Supported text fields in structured DSH `llm/stream` calls; content added or rewritten after interception is not visible |
| Multipart / forms and other non-JSON bodies | Not processed; passed through unchanged | Pre-serialization text masking needs no extra switch. Later body formats do not affect completed substitutions; this does not mean parsing files or arbitrary fields |
| Other transports | WebSocket, `node:http` and other transports bypassing the global dispatcher are not covered | Supported text fields are already masked before later transport if the call passes through `llm/stream`; calls bypassing it are not covered |
| `maskKeys` | Can mask matching, unprotected keys in the final JSON body | Final-key masking is inapplicable, not text redaction being disabled. JSON text in messages is still masked by content, without distinguishing keys from values |
| Keep sent content (`vendorView`) | Can keep an in-memory copy of the final body | Inapplicable: no final body is visible; switching clears retained copies |
| Reply restoration (requires `restoreLog`) | SSE or whole JSON responses | Structured reply chunks; arguments restored before tools run |

Supported `llm/stream` text includes messages, system prompts, tool arguments and results, relevant tool-definition and `toolHistory` text, and stop sequences. Tool definitions and host `<env>` blocks are protected by default and go out unchanged.

Neither mode contains the other. Choose `dispatcher` for final JSON content or global JSON model requests bypassing `llm/stream`; choose `llm/stream` to mask text in DSH calls before transports such as multipart / forms or `node:http`. With current DSH, a rewritten `llm/stream` request runs the waterfall again, so upstream listeners and adapter/model resolution may execute twice, while the vendor receives only one request. Host compatibility is why `dispatcher` remains the default.

## File writes and reply restoration

- `restoreLog` is off by default. Enabling it restores the entire reply, including tool arguments, before it reaches the agent and session log. Tools run without a second restoration pass. Restoration statistics count only replies and exclude file writes.
- `restoreTools` is on by default and applies only when `restoreLog` is off. For direct local file calls, it restores values masked in the current session in `write.content`, `edit.old_string`, `edit.new_string` and patch content lines in `apply_patch.input`. It skips paths, patch directives, `bash` and MCP tools. DSH runs approval, validation and guard checks again on restored arguments. File restoration has been verified only on DSH `0.4.0-alpha.1`.
- One write may prompt for approval twice. Execution plugins can see restored arguments and file results before masking. In DSH `0.4.0-alpha.1`, Auto review rejects the write with `AUTO_REVIEW_FAILED` when the restored arguments differ from the session log.
- While enabled, the gateway refuses the entire write if recognizable markers remain in the file arguments, even with `restoreTools` off. It refuses writes containing markers for remote or nested calls, when it cannot confirm the model step, when restoration policies conflict, or when DSH lacks the required API.
- `shape` replaces eligible keys with same-shape fake keys. Once the current run has issued `maxValues` fake keys, new values use standard placeholders. Expired fake keys still block writes. The gateway cannot recognize old fake keys after a restart.
- `toolGuard` now defaults to `block`. Existing explicit `off` or `warn` settings still apply. Both restoration paths check for external hosts in URLs and scp/git addresses in tool arguments. On a match, `block` keeps placeholders in the affected tool arguments during reply restoration and refuses the write during file restoration.

## Egress masking

List a `host` or `host:port` in `egressHosts`. Requests with a readable body to that host are masked before they leave this machine: matched values become `⟦EGRESS_REDACTED:…⟧`, nothing is written to the value table, replies are not restored, and an existing model placeholder in the same content moves to the egress namespace. `role`, `type`, exact-name ids, URIs and status enums are kept by shape; every other string, keys included, goes through the same rules. The model path's `allow`, `shape`, `<env>` and tool-definition protection do not apply.

A body that is not JSON or not valid UTF-8, exceeds `egressMaxBytes`, has an unreadable coding, or fails to mask is not sent; `egressNonJson: 'pass'` sends those unreadable bodies as they arrived, with one log line per host. `enabled` and `/privacy off` turn the path off; per-session switches, `excludeProviders` and `excludeHosts` do not exempt it. It works under either layer.

Not covered: the MCP child process and `node:http` / WebSocket, URLs and query strings, attachments and multipart contents (the whole request is refused by default), originals in the local pending queue, hook state and notes, uploaded history, and other harnesses' processes. See [ADR-0042](https://github.com/xbzbing/dsh-privacy-gateway/blob/main/docs/adr/0042-egress-to-stores.md).

## Capability boundaries

- Files, images, archives and base64 attachments are not parsed or OCR'd. Pre-serialization text masking for non-JSON transports does not redact attachments or scan arbitrary structured fields.
- Provider authentication headers, request URLs, logs already on disk and other outbound channels are not rewritten. Opt-outs, protected regions and unrecognized content may retain sensitive originals.
- With `restoreLog` on, tools, session logs and their sync, sharing, backups and exports may contain restored real values. The plugin does not stop a model writing exfiltration scripts.
- `vendorView` copies may contain exempt or unmatched originals and are as sensitive as session logs. Records prove a substitution happened, not that nothing was missed.
- On an egress host, a secret that sits exactly in a protocol slot and reads as a lower-case identifier or URI is kept; the same value elsewhere is still replaced. When an egress host also serves model calls, egress wins and those model requests are not restored either.

## Repository

[dsh-privacy-gateway](https://github.com/xbzbing/dsh-privacy-gateway): see the README for common settings and full boundaries, and the ADRs for advanced settings and design limits.
