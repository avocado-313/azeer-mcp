import { z } from "zod";
import { DEFAULT_LIMIT, MAX_LIMIT } from "../azeer/pagination.js";

/** Standard pagination inputs shared by every list tool. */
export const pageField = z.number().int().min(1).default(1).describe("1-indexed page number.");
export const limitField = z
  .number()
  .int()
  .min(1)
  .max(MAX_LIMIT)
  .default(DEFAULT_LIMIT)
  .describe(`Items per page (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}).`);

/** A contact custom-field value to upsert. */
export const customFieldValue = z.object({
  field_id: z.string().min(1).describe("The custom field's field_id (from azeer_list_custom_fields)."),
  value: z.string().describe("The value to set; send an empty string to clear."),
});
