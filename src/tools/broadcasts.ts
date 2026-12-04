import { z } from "zod";
import { seg, single } from "../azeer/client.js";
import { AzeerToolError } from "../util/errors.js";
import { csv, cursorArg, cursorList, dateArg, defined, idempotencyKey, intId, limitArg, pagedList, pick, requestIdArg } from "./common.js";
import { type AnyToolSpec, defineTool } from "./registry.js";

/**
 * WhatsApp template broadcasts (v2 engine). The safe path is: create a draft,
 * estimate it, then submit, which asks the person to confirm with the
 * audience size and cost in front of them. Nothing reaches customers before
 * submit.
 */

const STATUSES = ["draft", "submitted", "scheduled", "in_review", "processing", "completed", "failed", "invalidated", "halted"] as const;

const RECIPIENT_TYPES = [
  "contact",
  "tag",
  "team",
  "agent",
  "country",
  "custom_field",
  "last_activity",
  "customer_created",
  "all_contacts",
  "all_unread_chats",
  "all_closed_chats",
  "segment",
] as const;

const target = z
  .object({
    recipient_type: z.enum(RECIPIENT_TYPES).describe("Who this target adds. Targets are combined (union)."),
    contact_id: z.number().int().positive().optional().describe("For contact."),
    tag_id: z.number().int().positive().optional().describe("For tag."),
    team_id: z.number().int().positive().optional().describe("For team (contacts assigned to the team)."),
    agent_id: z.number().int().positive().optional().describe("For agent (contacts assigned to the user)."),
    country: z.string().length(2).optional().describe("For country: ISO-2 code, e.g. sa."),
    custom_field_id: z.string().uuid().optional().describe("For custom_field: the field id."),
    custom_field_value: z.string().max(500).optional().describe("For custom_field: the value to match."),
    date_range: z
      .tuple([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)])
      .optional()
      .describe("For last_activity / customer_created: [from, to], inclusive, workspace time zone."),
    segment_id: z.string().uuid().optional().describe("For segment."),
  })
  .describe("One audience target.");

const NEEDS: Partial<Record<(typeof RECIPIENT_TYPES)[number], string[]>> = {
  contact: ["contact_id"],
  tag: ["tag_id"],
  team: ["team_id"],
  agent: ["agent_id"],
  country: ["country"],
  custom_field: ["custom_field_id", "custom_field_value"],
  last_activity: ["date_range"],
  customer_created: ["date_range"],
  segment: ["segment_id"],
};

type Target = z.infer<typeof target>;

function wireTarget(t: Target, i: number): Record<string, unknown> {
  for (const f of NEEDS[t.recipient_type] ?? []) {
    if ((t as Record<string, unknown>)[f] === undefined) {
      throw new AzeerToolError("invalid_input", `audience.targets[${i}]: ${t.recipient_type} needs ${f}.`);
    }
  }
  const out: Record<string, unknown> = { recipient_type: t.recipient_type };
  for (const f of NEEDS[t.recipient_type] ?? []) out[f] = (t as Record<string, unknown>)[f];
  if (out.country) out.country = String(out.country).toLowerCase();
  return out;
}

const audience = z
  .object({
    targets: z.array(target).min(1).max(200),
    exclude_contact_ids: z.array(z.number().int().positive()).max(1000).optional().describe("Contacts never to send to."),
    exclude_tag_ids: z.array(z.number().int().positive()).max(100).optional().describe("Skip contacts with these tags."),
  })
  .describe("Who receives the broadcast.");

function wireAudience(a: z.infer<typeof audience>): Record<string, unknown> {
  return {
    targets: a.targets.map(wireTarget),
    blacklist: [
      ...(a.exclude_contact_ids ?? []).map((id) => ({ recipient_type: "contact", contact_id: id })),
      ...(a.exclude_tag_ids ?? []).map((id) => ({ recipient_type: "tag", tag_id: id })),
    ],
  };
}

const templateArguments = z
  .object({
    HEADER: z.array(z.string().max(2000)).max(10).optional(),
    BODY: z.array(z.string().max(2000)).max(50).optional(),
    BUTTONS: z.array(z.string().max(2000)).max(10).optional(),
  })
  .describe(
    "Values for the template's variables, in order, per component. Each list must have exactly as many values as the component has variables (see azeer_get_template).",
  );

const SUMMARY_FIELDS = ["id", "name", "status", "stage", "engine", "template_id", "counts", "schedule", "created_at", "started_at", "ended_at", "created_by", "version"];
const FULL_FIELDS = [
  "id",
  "name",
  "status",
  "stage",
  "engine",
  "template",
  "template_arguments",
  "audience",
  "filter_opted_out",
  "consent",
  "schedule",
  "counts",
  "estimate",
  "wallet_hold",
  "timings",
  "created_by",
  "failed_reason",
  "version",
];
const full = (b: Record<string, unknown>) => pick(b, FULL_FIELDS);

const broadcastId = intId("broadcast");

const listBroadcasts = defineTool({
  name: "list_broadcasts",
  title: "List broadcasts",
  description: "Broadcasts, newest first, with delivery counts.",
  toolset: "broadcasts",
  scopes: ["broadcasts:read"],
  risk: "read",
  inputSchema: {
    status: z.array(z.enum(STATUSES)).optional(),
    search: z.string().max(200).optional().describe("Part of the broadcast name."),
    from_date: dateArg("Created on or after (YYYY-MM-DD)."),
    to_date: dateArg("Created on or before (YYYY-MM-DD)."),
    cursor: cursorArg,
    limit: limitArg(100, 20),
  },
  handler: async (a, { signal }) => {
    const page = await pagedList<Record<string, unknown>>(
      "broadcasts",
      "/v2/broadcasts",
      a,
      20,
      { status: csv(a.status), search: a.search, from_date: a.from_date, to_date: a.to_date },
      signal,
    );
    return { ...page, items: page.items.map((b) => pick(b, SUMMARY_FIELDS)) };
  },
});

const getBroadcast = defineTool({
  name: "get_broadcast",
  title: "Get a broadcast",
  description: "One broadcast: template, audience, schedule, counts and version (needed to update a draft).",
  toolset: "broadcasts",
  scopes: ["broadcasts:read"],
  risk: "read",
  inputSchema: { broadcast_id: broadcastId },
  handler: async (a, { signal }) => full(await single(`/v2/broadcasts/${seg(a.broadcast_id)}`, { signal })),
});

const createDraft = defineTool({
  name: "create_broadcast_draft",
  title: "Create a broadcast draft",
  description:
    "Create a draft WhatsApp template broadcast. Nothing is sent: estimate it with azeer_estimate_broadcast, then send with azeer_submit_broadcast. Use an approved template (azeer_list_templates).",
  toolset: "broadcasts",
  scopes: ["broadcasts:write"],
  risk: "write",
  inputSchema: {
    name: z.string().trim().min(1).max(100),
    template_id: z.number().int().positive().describe("The template's numeric id from azeer_list_templates."),
    template_language: z.string().max(20).optional().describe("Must match the template's language if given."),
    template_arguments: templateArguments.optional(),
    audience: audience.optional(),
    skip_opted_out: z.boolean().optional().describe("Skip contacts who opted out of marketing (recommended: true)."),
    request_id: requestIdArg,
  },
  handler: async (a, { signal }) => {
    const b = await single<Record<string, unknown>>("/v2/broadcasts", {
      method: "POST",
      idempotencyKey: idempotencyKey(a.request_id),
      body: defined({
        name: a.name,
        template_id: a.template_id,
        template_language: a.template_language,
        template_arguments: a.template_arguments,
        audience: a.audience ? wireAudience(a.audience) : undefined,
        filter_opted_out: a.skip_opted_out ?? true,
      }),
      signal,
    });
    return full(b);
  },
});

const updateDraft = defineTool({
  name: "update_broadcast_draft",
  title: "Update a broadcast draft",
  description: "Change a draft's name, template, variables or audience (audience is replaced whole). Pass the version from azeer_get_broadcast.",
  toolset: "broadcasts",
  scopes: ["broadcasts:write"],
  risk: "write",
  inputSchema: {
    broadcast_id: broadcastId,
    version: z.number().int().positive().describe("The draft's current version; a stale one is refused."),
    name: z.string().trim().min(1).max(100).optional(),
    template_id: z.number().int().positive().optional(),
    template_language: z.string().max(20).optional(),
    template_arguments: templateArguments.optional(),
    audience: audience.optional(),
    skip_opted_out: z.boolean().optional(),
  },
  handler: async (a, { signal }) => {
    const body = defined({
      name: a.name,
      template_id: a.template_id,
      template_language: a.template_language,
      template_arguments: a.template_arguments,
      audience: a.audience ? wireAudience(a.audience) : undefined,
      filter_opted_out: a.skip_opted_out,
    });
    if (Object.keys(body).length === 0) throw new AzeerToolError("invalid_input", "Nothing to change.");
    // If-Match carries the version; core answers 409 STALE_VERSION on a mismatch.
    const b = await single<Record<string, unknown>>(`/v2/broadcasts/${seg(a.broadcast_id)}`, {
      method: "PATCH",
      body,
      headers: { "If-Match": String(a.version) },
      signal,
    });
    return full(b);
  },
});

async function estimate(id: number, breakdown: boolean, signal: AbortSignal) {
  return single<Record<string, unknown>>(`/v2/broadcasts/${seg(id)}/estimate`, {
    query: { breakdown: breakdown || undefined },
    signal,
  });
}

const estimateBroadcast = defineTool({
  name: "estimate_broadcast",
  title: "Estimate a broadcast",
  description: "Recipients, cost by country, wallet balance and messaging-tier headroom for a broadcast, before sending.",
  toolset: "broadcasts",
  scopes: ["broadcasts:read"],
  risk: "read",
  inputSchema: {
    broadcast_id: broadcastId,
    per_target: z.boolean().optional().describe("Also count recipients per audience target."),
  },
  handler: async (a, { signal }) => estimate(a.broadcast_id, Boolean(a.per_target), signal),
});

const schedule = z
  .object({
    send_at: z.string().datetime({ offset: true }).describe("When to send (RFC 3339, at least 30 seconds ahead)."),
    timezone: z.string().max(64).optional().describe("IANA time zone shown to people, e.g. Asia/Riyadh."),
  })
  .describe("Send later instead of now.");

const submitBroadcast = defineTool({
  name: "submit_broadcast",
  title: "Send a broadcast",
  description:
    "Send (or schedule) a draft broadcast to its audience. It reaches real customers and charges the wallet. Asks for confirmation with the recipient count and cost.",
  toolset: "broadcasts",
  scopes: ["broadcasts:write", "broadcasts:read"],
  risk: "destructive",
  inputSchema: { broadcast_id: broadcastId, schedule: schedule.optional() },
  confirm: async (a, { signal }) => {
    const [b, e] = await Promise.all([
      single<Record<string, unknown>>(`/v2/broadcasts/${seg(a.broadcast_id)}`, { signal }),
      estimate(a.broadcast_id, false, signal),
    ]);
    const tpl = (b.template as Record<string, unknown> | undefined)?.template_id;
    const when = a.schedule ? `at ${a.schedule.send_at}` : "now";
    const cost = e.total !== undefined ? `${String(e.total)} ${String(e.currency ?? "")}`.trim() : "unknown";
    const warn = e.sufficient === false ? " The wallet balance is NOT sufficient; the send will be refused." : "";
    return {
      summary: `Send the broadcast "${String(b.name)}" (template ${String(tpl ?? b.template_id ?? "?")}) to ${String(e.total_recipients ?? "?")} recipient(s) ${when}, estimated cost ${cost}?${warn} It cannot be recalled once delivered.`,
      details: pick(e, ["total_recipients", "total", "currency", "country_wise", "available", "sufficient", "tier"]),
    };
  },
  handler: async (a, { signal }) =>
    full(
      await single(`/v2/broadcasts/${seg(a.broadcast_id)}/submit`, {
        method: "POST",
        body: a.schedule ? { schedule: defined({ fire_at: a.schedule.send_at, timezone: a.schedule.timezone }) } : {},
        signal,
      }),
    ),
});

const lifecycle = (
  name: string,
  title: string,
  description: string,
  action: "cancel" | "pause" | "resume",
  risk: "write" | "destructive",
): AnyToolSpec =>
  defineTool({
    name,
    title,
    description,
    toolset: "broadcasts",
    scopes: ["broadcasts:write", "broadcasts:read"],
    risk,
    idempotent: action !== "cancel",
    inputSchema: { broadcast_id: broadcastId },
    confirm:
      risk === "destructive"
        ? async (a, { signal }) => {
            const b = await single<Record<string, unknown>>(`/v2/broadcasts/${seg(a.broadcast_id)}`, { signal });
            const c = (b.counts as Record<string, number> | undefined) ?? {};
            return {
              summary: `Cancel the broadcast "${String(b.name)}" (${String(b.status)})? ${c.published ?? 0} of ${c.total ?? "?"} messages already went out; the rest are dropped and the held funds released. It cannot be restarted.`,
              details: pick(b, ["id", "name", "status", "stage", "counts", "schedule"]),
            };
          }
        : undefined,
    handler: async (a, { signal }) =>
      pick(await single(`/v2/broadcasts/${seg(a.broadcast_id)}/${action}`, { method: "POST", idempotent: action !== "cancel", signal }), SUMMARY_FIELDS),
  });

const cancelBroadcast = lifecycle(
  "cancel_broadcast",
  "Cancel a broadcast",
  "Stop a submitted, scheduled or sending broadcast for good. Asks for confirmation.",
  "cancel",
  "destructive",
);
const pauseBroadcast = lifecycle("pause_broadcast", "Pause a broadcast", "Pause a broadcast that is sending.", "pause", "write");
const resumeBroadcast = lifecycle("resume_broadcast", "Resume a broadcast", "Resume a paused broadcast.", "resume", "write");

const deleteDraft = defineTool({
  name: "delete_broadcast_draft",
  title: "Delete a broadcast draft",
  description: "Delete a draft that was never sent. Asks for confirmation.",
  toolset: "broadcasts",
  scopes: ["broadcasts:write", "broadcasts:read"],
  risk: "destructive",
  inputSchema: { broadcast_id: broadcastId },
  confirm: async (a, { signal }) => {
    const b = await single<Record<string, unknown>>(`/v2/broadcasts/${seg(a.broadcast_id)}`, { signal });
    return { summary: `Delete the draft broadcast "${String(b.name)}"?`, details: pick(b, ["id", "name", "status"]) };
  },
  handler: async (a, { signal }) => single(`/v2/broadcasts/${seg(a.broadcast_id)}`, { method: "DELETE", signal }),
});

const broadcastReport = defineTool({
  name: "get_broadcast_report",
  title: "Broadcast report",
  description: "Delivery, read, failure and reply rates of a sent broadcast, top failure reasons and button replies.",
  toolset: "broadcasts",
  scopes: ["broadcasts:read"],
  risk: "read",
  inputSchema: { broadcast_id: broadcastId },
  handler: async (a, { signal }) => single(`/v2/broadcasts/${seg(a.broadcast_id)}/summary`, { signal }),
});

const RECIPIENT_FIELDS = [
  "contact_id",
  "name",
  "display_name",
  "country",
  "status",
  "message_status",
  "error_code",
  "error_title",
  "skip_reason",
  "finished_at",
];

const listRecipients = defineTool({
  name: "list_broadcast_recipients",
  title: "List broadcast recipients",
  description: "Recipients of a broadcast and what happened to each (for a draft: a preview of who would receive it).",
  toolset: "broadcasts",
  scopes: ["broadcasts:read"],
  risk: "read",
  inputSchema: {
    broadcast_id: broadcastId,
    status: z.string().max(40).optional().describe("Only recipients in this state, e.g. failed, delivered, read."),
    reply: z.enum(["any", "quick_reply", "text", "none"]).optional().describe("Filter by how they replied."),
    country: z.string().length(2).optional(),
    search: z.string().max(200).optional().describe("Name or number."),
    cursor: cursorArg,
    limit: limitArg(200, 50),
  },
  handler: async (a, { signal }) => {
    const page = await cursorList<Record<string, unknown>>(
      `bc-aud-${a.broadcast_id}`,
      `/v2/broadcasts/${seg(a.broadcast_id)}/audience`,
      a,
      50,
      { status: a.status, reply: a.reply, country: a.country?.toLowerCase(), search: a.search },
      signal,
    );
    return { ...page, items: page.items.map((r) => pick(r, RECIPIENT_FIELDS)) };
  },
});

const sendTest = defineTool({
  name: "send_broadcast_test",
  title: "Send a broadcast test message",
  description: "Send the broadcast's template to one phone number to check how it looks. Limited per day.",
  toolset: "broadcasts",
  scopes: ["broadcasts:write"],
  risk: "write",
  inputSchema: {
    broadcast_id: broadcastId,
    to: z.string().regex(/^\+?[0-9]{6,15}$/).describe("Phone number in international format, e.g. +9665…"),
    template_arguments: templateArguments.optional(),
  },
  handler: async (a, { signal }) =>
    single(`/v2/broadcasts/${seg(a.broadcast_id)}/test-message`, {
      method: "POST",
      body: defined({ to: a.to, template_arguments: a.template_arguments }),
      signal,
    }),
});

export const BROADCAST_TOOLS: AnyToolSpec[] = [
  listBroadcasts,
  getBroadcast,
  createDraft,
  updateDraft,
  estimateBroadcast,
  submitBroadcast,
  pauseBroadcast,
  resumeBroadcast,
  cancelBroadcast,
  deleteDraft,
  broadcastReport,
  listRecipients,
  sendTest,
];
