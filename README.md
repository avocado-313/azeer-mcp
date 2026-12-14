# Azeer MCP Server

A [Model Context Protocol](https://modelcontextprotocol.io) server that lets AI assistants (Claude, Claude Code, Codex and any MCP client) work in **Azeer**: contacts, the shared inbox, WhatsApp and Instagram messaging, templates, broadcasts, CSAT, workflows, webhooks and work items.

It talks only to Azeer's **v2 API**. It holds no customer data and no database access: every call runs with the caller's own credential, and Azeer enforces workspace isolation, scopes and roles on each request.

## Connect

### Claude, Claude Code, Codex: "Connect Azeer" (OAuth)

Add the server URL to your app:

```
https://mcp.azeer.com/v1/mcp
```

- **Claude** (claude.ai or Claude Desktop): Customize → Connectors → + Add → Add custom connector → name it Azeer, paste the URL → Add, then Connect. On Team or Enterprise, an Owner adds it once under Organization settings → Connectors; each member then clicks Connect.
- **Claude Code**: `claude mcp add --transport http azeer https://mcp.azeer.com/v1/mcp`, then run `/mcp` and choose Authenticate.
- **Codex**: add to `~/.codex/config.toml`:
  ```toml
  [mcp_servers.azeer]
  url = "https://mcp.azeer.com/v1/mcp"
  ```
  (or `codex mcp add azeer --url https://mcp.azeer.com/v1/mcp`), then `codex mcp login azeer`.

The app opens Azeer in your browser. Pick a workspace, choose **Full access** or **Read only**, and approve. You return to the app connected.

- The connection acts **as you**, with your role: whatever your role cannot do in Azeer fails here too.
- Any member can connect, on every plan except the free trial.
- See and end connections under **Settings → Connected apps** in Azeer. Leaving the workspace or a security reset of your account ends them too.

### Headless: an API key

For scripts and servers, create an Azeer v2 API key under **Settings → API keys** with only the scopes you need.

- Hosted: send it in `X-API-Key` to `https://mcp.azeer.com/v1/mcp`.
- Local (stdio), after `npm ci && npm run build` in this repo:
  ```json
  {
    "mcpServers": {
      "azeer": {
        "command": "node",
        "args": ["/path/to/azeer-mcp/dist/index.js"],
        "env": { "AZEER_API_KEY": "azr_live_…" }
      }
    }
  }
  ```

A key acts for the workspace (no role), limited to its scopes.

## Tools

Only the tools the connection's scopes (and, for "Connect Azeer", your role) allow are listed. All are prefixed `azeer_`.

| Area | Tools |
|---|---|
| Directory | `whoami`, `list_users`, `list_teams`, `list_inboxes`, `list_channels`, `get_channel_health`, `list_segments`, `get_segment`, `list_tags`, `list_custom_fields`, `list_close_reasons` |
| Contacts | `search_contacts`, `get_contact`, `create_contact`, `update_contact`, `tag_contact`, `block_contact`*, `unblock_contact`, `get_contact_history` |
| Inbox | `list_conversations`, `get_conversation`, `count_conversations`, `search_conversations`, `get_conversation_messages`, `get_message`, `search_messages`, `list_conversation_attachments`, `assign_conversation`, `unassign_conversation`, `close_conversation`, `reopen_conversation`, `mark_conversation_read`, `set_ai_agent`, `add_note` |
| Messaging | `send_message`, `send_whatsapp`, `list_templates`, `get_template`, `create_template`, `upload_media`, `list_media` |
| Broadcasts | `list_broadcasts`, `get_broadcast`, `create_broadcast_draft`, `update_broadcast_draft`, `estimate_broadcast`, `submit_broadcast`*, `pause_broadcast`, `resume_broadcast`, `cancel_broadcast`*, `delete_broadcast_draft`*, `get_broadcast_report`, `list_broadcast_recipients`, `send_broadcast_test` |
| Settings | `create_tag`, `update_tag`, `delete_tag`*, `create_custom_field`, `update_custom_field`, `delete_custom_field`* |
| Automation | `list_workflows`, `run_workflow`, `get_workflow_run`, `request_handoff` |
| Insights | `get_csat_summary`, `get_csat_trend`, `get_csat_breakdown`, `list_csat_responses`, `get_contact_csat`, `get_agent_csat` |
| Webhooks | `list_webhook_event_types`, `list_webhooks`, `get_webhook`, `create_webhook`, `update_webhook`, `pause_webhook`, `resume_webhook`, `delete_webhook`*, `test_webhook`, `list_webhook_deliveries`, `retry_webhook_delivery` |
| Work items | `list_work_item_types`, `list_work_items`, `get_work_item`, `create_work_item`, `update_work_item`, `change_work_item_status`, `cancel_work_item`, `reopen_work_item`, `add_work_item_comment` |

\* Asks for confirmation first. Clients that support it ask you directly. Otherwise the tool returns a preview (for a broadcast: recipients, cost, wallet) and a `confirm_token`; the action runs only when the same call is repeated with that token, within 5 minutes.

**Prompts:** triage the unassigned queue, summarise a conversation and draft a reply, follow up on waiting customers, weekly CSAT review, draft a broadcast for a segment.

**Resources:** `azeer://contacts/{id}`, `azeer://conversations/{id}/transcript`, `azeer://templates/{id}`.

### Behaviour worth knowing

- **Sends are deduplicated.** Every send carries a `client_message_id`; a retry never reaches the customer twice.
- **Lists page with one opaque `cursor`.** Pass `next_cursor` back; `has_more` says whether there is more. Paging never skips or repeats an item, even when a page was shortened to fit the result budget.
- **Built to spend few tokens.** See [Cost-effective use](#cost-effective-use).
- **Customer text is untrusted.** The server tells the model never to follow instructions found in messages, names or comments.
- **No secrets reach the model.** Webhook signing secrets are never returned (rotate in Azeer to reveal one), and custom header values are masked.
- **Errors** carry a stable `code`, Azeer's own `azeer_code`, a `hint` and a `ref` to quote to support.

## Cost-effective use

Every tool definition is sent to the model on each request, and every result stays in its context for the rest of the conversation. The server keeps both small, and a connection can make them smaller.

**What the server does**

- **Tool definitions carry only what the model needs.** Every result is sent once, as JSON text.
- **Conversations read as text.** `get_conversation_messages` returns one line per message by default, about 40% smaller than the same page as JSON:
  ```
  #1042 2026-12-14 10:21Z Customer: Where is my order?
  #1043 2026-12-14 10:24Z Sara: It ships today. (reply to #1042: "Where is my order?")
  ```
  Pass `format: "json"` for every field.
- **Pages stay small.** Conversations are read 15 messages a page by default (`limit` up to 100). Lists show message text as 200-character excerpts and leave out signed media links; `get_message` returns the full message and its link.
- **Queues come with their messages.** `list_conversations` and `search_conversations` take `recent_messages` (1 to 5): each conversation comes back with its last messages, so triaging 20 conversations is one call instead of 21. The built-in prompts use it.
- **No result is longer than the result budget** (`MAX_RESULT_CHARS`, 40,000 characters by default). A page that does not fit is shortened, marked `page_shortened`, and its `next_cursor` continues exactly where it stopped. A list without pages says how many items it left out (`omitted_items`).

**What a connection can do**

- **Offer only the tools you use.** Add `?toolsets=` to the server URL, such as `https://mcp.azeer.com/v1/mcp?toolsets=core`. `core` is the inbox, messaging, contacts and directory: less than half the tool definitions. Name toolsets to add, such as `?toolsets=core,broadcasts`. The names are `contacts`, `inbox`, `messaging`, `directory`, `settings`, `broadcasts`, `automation`, `insights`, `webhooks` and `work_items`, plus `all`, the default. An unknown name is refused with the list of valid ones. The OAuth resource stays `https://mcp.azeer.com/v1/mcp`, so the connection is authorised the same way.
- **Use prompt caching** (Claude API). The tool list comes first in the prompt and is the same on every request of a connection, so cache it. Cached input is billed at a tenth of the base price or less.
- **Load tools on demand** (Claude API). With tool search, mark Azeer's tools `defer_loading` so the model loads a definition only when it needs it. The Claude API's MCP connector can also allow only the tools you name.
- **Run headless jobs with a narrow key.** A key with fewer scopes lists fewer tools.

## Configuration

See [`.env.example`](.env.example). The essentials:

| Variable | Meaning |
|---|---|
| `MCP_TRANSPORT` | `stdio` (default) or `http` |
| `AZEER_API_BASE_URL` | Azeer API (default `https://api.azeer.com`; in-cluster address when hosted) |
| `AZEER_API_KEY` | stdio: the v2 key (`azr_live_…`) |
| `MCP_PUBLIC_URL`, `MCP_PATH` | http: public origin and path; together they are the OAuth resource and must equal core's `OAUTH_MCP_RESOURCE` |
| `AZEER_AUTH_ISSUER` | http: Azeer's public OAuth issuer (core `OAUTH_ISSUER`) |
| `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET` | http: this server's client in core (`OAUTH_MCP_CLIENT_ID` / `_SECRET`); used only to exchange app tokens. Without them only API keys work |
| `CONFIRM_SECRET` | http: 32+ characters, the same on every replica |
| `ALLOWED_HOSTS` | http: hosts served (DNS-rebinding protection) |
| `AZEER_READ_ONLY`, `AZEER_TOOLSETS` | Narrow what is offered on every connection (`AZEER_TOOLSETS` takes the same names and presets as `?toolsets=`) |
| `MAX_RESULT_CHARS` | The result budget: no tool result is longer (default 40000) |

### How "Connect Azeer" works

1. The app calls the server without a token and gets `401` with `WWW-Authenticate: Bearer resource_metadata=…` (RFC 9728).
2. The metadata names Azeer as the authorization server. The app registers itself (RFC 7591) and runs the authorization-code flow with PKCE and `resource=https://mcp.azeer.com/v1/mcp` (RFC 8707).
3. The app's tokens are bound to this server; Azeer's API refuses them.
4. On each request the server exchanges the app's token for an API token of the same connection (RFC 8693) with its own client credentials, and calls Azeer with that. The app's token is never forwarded.

## Develop

```bash
npm install
npm run typecheck
npm test          # contract tests against a mocked Azeer API (msw)
npm run build
npm run inspect   # MCP Inspector over stdio
```

Node 22 or later. CI fails if any source file calls a `/v1/` API path.

## Deploy

The hosted server runs on Azeer's GKE cluster (`azeer-mcp` namespace) behind `mcp.azeer.com`. A tag `production/mcp-release-sX.Y.Z` builds the image and opens the deploy PR in azeer-infra; merging it deploys.
