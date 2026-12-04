import { z } from "zod";
import { seg, single } from "../azeer/client.js";
import { AzeerToolError } from "../util/errors.js";
import { csv, cursorArg, cursorList, defined, idempotencyKey, limitArg, pick, requestIdArg, uuidId } from "./common.js";
import { type AnyToolSpec, defineTool } from "./registry.js";

/**
 * Workflows: list them, start the ones with an Incoming Webhook trigger for a
 * contact, follow a run, and hand a conversation to a "Handoff requested"
 * workflow. Building and publishing workflows stays in the Azeer app.
 */

const WF_FIELDS = [
  "id",
  "name",
  "description",
  "status",
  "trigger_type",
  "published_version",
  "has_unpublished_changes",
  "health",
  "stats_7d",
  "input_fields",
  "run_contact",
  "updated_at",
];

const listWorkflows = defineTool({
  name: "list_workflows",
  title: "List workflows",
  description:
    "Workflows with their trigger and 7-day stats. Workflows triggered by Incoming Webhook can be started with azeer_run_workflow; input_fields lists the variables they take.",
  toolset: "automation",
  scopes: ["workflows:read"],
  risk: "read",
  inputSchema: {
    status: z.array(z.enum(["draft", "published", "paused", "archived"])).optional().describe("Default: all but archived."),
    trigger_type: z
      .array(z.string().max(64))
      .max(10)
      .optional()
      .describe("Only these triggers, e.g. incoming_webhook, handoff_requested."),
    search: z.string().max(200).optional(),
    cursor: cursorArg,
    limit: limitArg(100, 25),
  },
  handler: async (a, { signal }) => {
    const page = await cursorList<Record<string, unknown>>(
      "workflows",
      "/v2/workflows",
      a,
      25,
      { status: csv(a.status), trigger_type: csv(a.trigger_type), q: a.search, include: "input_fields" },
      signal,
    );
    return { ...page, items: page.items.map((w) => pick(w, WF_FIELDS)) };
  },
});

const runWorkflow = defineTool({
  name: "run_workflow",
  title: "Start a workflow",
  description:
    "Start a published Incoming Webhook workflow, usually for one contact, with variables for its input fields. It runs in the background: follow it with azeer_get_workflow_run. The workflow may message the contact.",
  toolset: "automation",
  scopes: ["workflows:run"],
  risk: "write",
  inputSchema: {
    workflow_id: uuidId("workflow"),
    contact: z
      .object({
        id: z.number().int().positive().optional().describe("An existing contact's id."),
        phone: z.string().max(32).optional().describe("Or a phone number (international format)."),
        email: z.string().email().optional(),
        name: z.string().max(200).optional().describe("Name for a contact created by this run."),
        create_if_missing: z.boolean().optional().describe("Create the contact if no match (default true for phone)."),
        channel_id: z.string().max(200).optional().describe("Channel (ch_…) for a new phone contact."),
      })
      .optional()
      .describe("Who the run is for. Required unless the workflow runs without a contact."),
    variables: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Values for the workflow's input fields, by key (see input_fields in azeer_list_workflows)."),
    request_id: requestIdArg,
  },
  handler: async (a, { signal }) => {
    const c = a.contact;
    return single(`/v2/workflows/${seg(a.workflow_id)}/runs`, {
      method: "POST",
      idempotencyKey: idempotencyKey(a.request_id),
      body: defined({
        contact: c
          ? defined({
              id: c.id,
              phone: c.phone,
              email: c.email,
              name: c.name,
              create_if_missing: c.create_if_missing,
              channel: c.channel_id,
            })
          : undefined,
        variables: a.variables,
      }),
      signal,
    });
  },
});

const getRun = defineTool({
  name: "get_workflow_run",
  title: "Workflow run status",
  description: "Where a run started with azeer_run_workflow stands: pending, running, waiting, completed, exited, failed or cancelled.",
  toolset: "automation",
  scopes: ["workflows:read"],
  risk: "read",
  inputSchema: {
    request_id: z.string().min(1).max(100).describe("The request_id azeer_run_workflow returned."),
    workflow_id: uuidId("workflow").optional(),
  },
  handler: async (a, { signal }) =>
    single(`/v2/workflows/runs/requests/${seg(a.request_id)}`, { query: { workflow_id: a.workflow_id }, signal }),
});

const handoff = defineTool({
  name: "request_handoff",
  title: "Hand a conversation to a workflow",
  description:
    "Hand a conversation over to a published workflow triggered by \"Handoff requested\" (for example to route it to the right team), with a reason and a summary for whoever picks it up.",
  toolset: "automation",
  scopes: ["workflows:handoff"],
  risk: "write",
  inputSchema: {
    workflow_id: uuidId("workflow"),
    conversation_id: z.string().uuid().describe("The conversation's id (UUID)."),
    reason: z.string().max(500).optional(),
    summary: z.string().max(4000).optional().describe("What happened so far, for the next handler."),
  },
  handler: async (a, { signal }) => {
    if (!a.reason && !a.summary) throw new AzeerToolError("invalid_input", "Give a reason or a summary for the handoff.");
    return single(`/v2/workflows/${seg(a.workflow_id)}/handoff`, {
      method: "POST",
      body: defined({ conversation_id: a.conversation_id, reason: a.reason, summary: a.summary }),
      signal,
    });
  },
});

export const AUTOMATION_TOOLS: AnyToolSpec[] = [listWorkflows, runWorkflow, getRun, handoff];
