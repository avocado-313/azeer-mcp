# Azeer MCP Server

A [Model Context Protocol](https://modelcontextprotocol.io) server that lets AI assistants
(Claude Code/Desktop/Web, ChatGPT, and any MCP-compatible client) operate the
**Azeer** customer-communication platform: manage contacts, send messages, triage
conversations, read workspace settings, mention teammates, and read broadcast status.

It is a thin, **least-privilege proxy** in front of the Azeer REST API:

- It holds **no credentials of its own** and never touches the database. Every call is
  made with **your** Azeer API key, and Azeer enforces workspace (tenant) isolation from
  that key. Cross-workspace access is impossible.
- It exposes **only** a curated allowlist of tools. It **cannot send, create, schedule,
  or delete broadcasts**, and it performs **no destructive bulk actions** — those
  endpoints are simply not wired in.
- Every tool input is validated against a strict schema; write actions are audit-logged
  (tenant fingerprint + target ids only, never your token or message content).

## Requirements

- Node.js 20+
- An Azeer API key (a long-lived Bearer token). Create one in the Azeer app
  (`POST /v1/auth/apikey.create`) and keep it secret.

## Install & build

```bash
npm install
npm run build
```

## Transports

The same server runs in two modes, selected by `MCP_TRANSPORT`.

### STDIO (local subprocess)

Best for desktop/CLI clients. The API key is supplied via `AZEER_API_KEY`.

```bash
AZEER_API_KEY=<your-key> AZEER_API_BASE_URL=https://api.mottasl.ai node dist/index.js
```

### Streamable HTTP

Best for shared/hosted deployments. Exposes `POST /mcp` and `GET /health`. **Each request
carries its own** `Authorization: Bearer <your-key>` header — one server can serve many
workspaces with no cross-tenant leakage.

```bash
MCP_TRANSPORT=http PORT=8080 AZEER_API_BASE_URL=https://api.mottasl.ai node dist/index.js
# health: curl localhost:8080/health
```

## Connect a client

### Claude Code

```bash
# STDIO
claude mcp add azeer --env AZEER_API_KEY=<your-key> \
  --env AZEER_API_BASE_URL=https://api.mottasl.ai \
  -- node /abs/path/to/azeer-mcp/dist/index.js

# Streamable HTTP (server already running)
claude mcp add --transport http azeer https://your-host/mcp \
  --header "Authorization: Bearer <your-key>"
```

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "azeer": {
      "command": "node",
      "args": ["/abs/path/to/azeer-mcp/dist/index.js"],
      "env": {
        "AZEER_API_KEY": "<your-key>",
        "AZEER_API_BASE_URL": "https://api.mottasl.ai"
      }
    }
  }
}
```

### ChatGPT / OpenAI

Add a custom connector pointing at your `https://your-host/mcp` URL and configure the
`Authorization: Bearer <your-key>` header. (Run the server in HTTP mode behind TLS.)

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `MCP_TRANSPORT` | `stdio` | `stdio` or `http`. |
| `AZEER_API_BASE_URL` | `https://api.mottasl.ai` | Azeer core API base URL (no trailing slash); the server appends `/v1` and `/v2`. Production: `https://api.mottasl.ai`; testing: `https://test.api.avocad0.dev`. |
| `AZEER_API_KEY` | — | Required for `stdio`. Ignored for `http` (per-request header). |
| `PORT` | `8080` | HTTP listen port. |
| `CORS_ALLOWED_ORIGINS` | — | Comma-separated allowlist for browser clients (`*` allows all). |
| `LOG_LEVEL` | `info` | `fatal`…`trace`/`silent`. Logs go to stderr. |
| `REQUEST_TIMEOUT_MS` | `15000` | Per-request timeout to Azeer. |
| `RATE_LIMIT_RPS` | `10` | Per-token local rate limit (token bucket). |
| `AZEER_READ_ONLY` | `false` | When `true`, all write/destructive tools are disabled. |
| `AUDIT_HASH_SALT` | — | Salt for hashing tokens in audit logs. Set to a random secret in production. |
| `POSTHOG_PROJECT_TOKEN` | — | PostHog project token (`phc_…`). Enables [PostHog MCP analytics](https://posthog.com/docs/mcp-analytics) (`$mcp_tool_call`, `$mcp_initialize`, …); unset = disabled. |
| `POSTHOG_HOST` | `https://us.i.posthog.com` | PostHog ingestion host (`https://eu.i.posthog.com` for EU Cloud). |
| `POSTHOG_CAPTURE_PAYLOADS` | `false` | When `true`, raw tool arguments and results are sent to PostHog. Off by default because they can contain contact PII. |

## Tools

Read-only unless marked **(write)**. All list tools accept `page`/`limit` and return a
normalized `{ items, page, limit, total?, total_pages?, has_more }` envelope.

**Contacts:** `azeer_get_contact`, `azeer_list_contacts`, `azeer_create_contact` (write),
`azeer_update_contact` (write), `azeer_upsert_contact` (write, idempotent by
`platform_id`+`platform`), `azeer_add_contact_tags` (write), `azeer_remove_contact_tags`
(write), `azeer_set_contact_custom_fields` (write).

**Messaging:** `azeer_send_message` (write — WhatsApp text/media/template, Instagram
text/media), `azeer_list_templates`, `azeer_get_message`, `azeer_get_message_status`,
`azeer_list_contact_messages`.

> Sending a WhatsApp template: pass `template.id` (the numeric Azeer template id) **or**
> `template.template_id` + `template.language` (the registered name like `utility_one`
> plus its language code). The display "name" is not a lookup key. Use
> `azeer_list_templates` to find the exact id / name / language of approved templates.

**Conversations:** `azeer_list_conversations`, `azeer_get_conversation`,
`azeer_list_conversation_messages`, `azeer_assign_conversation` (write),
`azeer_unassign_conversation` (write), `azeer_open_conversation` (write),
`azeer_close_conversation` (write — with closing reason + note).

**Workspace:** `azeer_list_users`, `azeer_get_user`, `azeer_list_custom_fields`,
`azeer_get_custom_field`, `azeer_create_custom_field` (write), `azeer_list_closing_notes`,
`azeer_list_workspace_tags`, `azeer_create_workspace_tag` (write),
`azeer_update_workspace_tag` (write), `azeer_delete_workspace_tag` (write, **destructive**).

**Comments:** `azeer_add_comment` (write — internal note, optional @-mention).

**Broadcasts (read-only):** `azeer_list_broadcasts`, `azeer_list_processing_broadcasts`,
`azeer_get_broadcast`, `azeer_get_broadcast_report`.

> Note: SMS/Telegram outbound and email sending are not exposed (no corresponding Azeer
> endpoint / out of scope). There is no get-user-by-id endpoint upstream, so
> `azeer_get_user` scans the user list.

## Docker

```bash
docker compose up --build           # HTTP mode on :8080
# or
docker build -t azeer-mcp .
docker run -p 8080:8080 -e AZEER_API_BASE_URL=https://api.mottasl.ai azeer-mcp
```

The image runs as a non-root user and ships a `HEALTHCHECK` wired to `/health`.

## Development

```bash
npm run dev          # tsx watch (stdio)
npm run typecheck
npm test             # vitest + msw (mocked Azeer API)
npm run inspect      # MCP Inspector against the stdio server
```

## License

MIT
