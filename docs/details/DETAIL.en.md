# Privacy Gateway

Text redaction for DSH model calls: matched, non-exempt secrets, credentials, personal data and custom terms become placeholders before they are sent. Replies keep placeholders by default; enable `restoreLog` to restore real values before tool execution and logging. User input and tool output may be logged before the gateway acts; those originals are not sanitized.

## Core features

- **Outbound redaction**: deterministic rules recognize supported keys, tokens, passwords, private keys, wallet exports, labelled English mnemonic phrases and cookies appearing in text. Personal data requires a separate switch; internal terms can be added to the custom word list.
- **Two working modes**: process the final JSON request body or supported structured text before adapter serialization. The modes are exclusive and share rules, a value table and records.
- **Optional reply restoration**: placeholders reach the agent and log unchanged by default; with `restoreLog` on, both may receive real values. Masking failures stop the request.
- **Records and statistics**: a statistics card and record queries on the plugin detail page, with an optional session Privacy tab. Records do not store complete originals of masked values.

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

## Capability boundaries

- Files, images, archives and base64 attachments are not parsed or OCR'd. Pre-serialization text masking for non-JSON transports does not redact attachments or scan arbitrary structured fields.
- Provider authentication headers, request URLs, logs already on disk and other outbound channels are not rewritten. Opt-outs, protected regions and unrecognized content may retain sensitive originals.
- With `restoreLog` on, tools, session logs and their sync, sharing, backups and exports may contain restored real values. The plugin does not stop a model writing exfiltration scripts.
- `vendorView` copies may contain exempt or unmatched originals and are as sensitive as session logs. Records prove a substitution happened, not that nothing was missed.

## Repository

[dsh-privacy-gateway](https://github.com/xbzbing/dsh-privacy-gateway): see the README for common settings and full boundaries, and the ADRs for advanced settings and design limits.
