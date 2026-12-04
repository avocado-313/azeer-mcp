import { AUTOMATION_TOOLS } from "./automation.js";
import { BROADCAST_TOOLS } from "./broadcasts.js";
import { CONTACT_TOOLS } from "./contacts.js";
import { DIRECTORY_TOOLS } from "./directory.js";
import { INBOX_TOOLS } from "./inbox.js";
import { INSIGHTS_TOOLS } from "./insights.js";
import { MESSAGING_TOOLS } from "./messaging.js";
import type { AnyToolSpec } from "./registry.js";
import { SETTINGS_TOOLS } from "./settings.js";
import { WEBHOOK_TOOLS } from "./webhooks.js";
import { WORK_ITEM_TOOLS } from "./work_items.js";

/** Every tool, in catalogue order. */
export const ALL_TOOLS: AnyToolSpec[] = [
  ...DIRECTORY_TOOLS,
  ...CONTACT_TOOLS,
  ...INBOX_TOOLS,
  ...MESSAGING_TOOLS,
  ...BROADCAST_TOOLS,
  ...SETTINGS_TOOLS,
  ...AUTOMATION_TOOLS,
  ...INSIGHTS_TOOLS,
  ...WEBHOOK_TOOLS,
  ...WORK_ITEM_TOOLS,
];

const names = new Set<string>();
for (const t of ALL_TOOLS) {
  if (names.has(t.name)) throw new Error(`duplicate tool name: ${t.name}`);
  names.add(t.name);
}
