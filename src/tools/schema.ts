import { z, type ZodRawShape } from "zod";

/**
 * The JSON Schema a tool advertises for its input in tools/list.
 *
 * Clients send every tool definition to the model on every request, so each
 * byte here is paid for on every turn of every conversation. Converting the
 * Zod shape verbatim (as the MCP SDK does) also emits keywords that describe
 * how Zod validates rather than what the tool accepts. This builds the same
 * schema without them:
 *
 * - `$schema`: MCP reads an input schema that declares none as JSON Schema
 *   2020-12, so the schema is generated for that dialect and the declaration
 *   is left out.
 * - `pattern` beside a `format` Zod implements with a regex (uuid, email,
 *   date-time…): that pattern is Zod's own regex for the format, which the
 *   format already names. Zod moves a custom regex into `allOf` and drops the
 *   format when both are present, so a custom pattern never matches this rule.
 * - The ±Number.MAX_SAFE_INTEGER bounds Zod puts on every integer: they are
 *   the range of a JavaScript number, not a limit of the tool.
 *
 * Every constraint of the tool itself (types, enums, required properties,
 * lengths, item counts, descriptions) is kept, and the arguments of each call
 * are still validated against the full Zod schema before the handler runs.
 */

export type JsonSchema = Record<string, unknown>;

/** Formats Zod 4 implements with a regex, which it emits beside the format as `pattern`. */
const FORMATS_WITH_ZOD_PATTERN = new Set(["uuid", "email", "date-time", "date", "duration", "ipv4", "ipv6"]);

/** Keywords whose value is a map of subschemas, a list of subschemas, or one subschema (2020-12). */
const SUBSCHEMA_MAPS = new Set(["properties", "patternProperties", "dependentSchemas", "$defs"]);
const SUBSCHEMA_LISTS = new Set(["prefixItems", "allOf", "anyOf", "oneOf"]);
const SUBSCHEMA_ONE = new Set([
  "items",
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
]);

/** The input schema to advertise for a tool whose arguments are `shape`. */
export function advertisedInputSchema(shape: ZodRawShape): JsonSchema {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(z.object(shape), { target: "draft-2020-12", io: "input" });
  return compactSchema(schema);
}

/** Drop the keywords that restate Zod's implementation from a 2020-12 schema; see the module comment. */
export function compactSchema(schema: JsonSchema): JsonSchema {
  const out: JsonSchema = {};
  for (const [keyword, value] of Object.entries(schema)) {
    if (isImplementationDetail(schema, keyword, value)) continue;
    out[keyword] = compactKeywordValue(keyword, value);
  }
  return out;
}

function isImplementationDetail(schema: JsonSchema, keyword: string, value: unknown): boolean {
  switch (keyword) {
    case "pattern":
      return typeof schema.format === "string" && FORMATS_WITH_ZOD_PATTERN.has(schema.format);
    case "maximum":
      return value === Number.MAX_SAFE_INTEGER;
    case "minimum":
      return value === Number.MIN_SAFE_INTEGER;
    default:
      return false;
  }
}

/** Recurse only where the keyword holds subschemas; values such as `enum` or `default` are data. */
function compactKeywordValue(keyword: string, value: unknown): unknown {
  if (SUBSCHEMA_ONE.has(keyword)) return compactSubschema(value);
  if (SUBSCHEMA_LISTS.has(keyword) && Array.isArray(value)) return value.map(compactSubschema);
  if (SUBSCHEMA_MAPS.has(keyword) && isSchemaObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, compactSubschema(sub)]));
  }
  return value;
}

/** A subschema may also be a boolean (`true` / `false`), which passes through. */
function compactSubschema(value: unknown): unknown {
  return isSchemaObject(value) ? compactSchema(value) : value;
}

function isSchemaObject(value: unknown): value is JsonSchema {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
