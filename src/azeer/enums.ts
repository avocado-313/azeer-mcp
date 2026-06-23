/**
 * Enum values mirrored from core `database/db_models/types.go`. Keeping these
 * in one place lets every tool schema validate against the real platform
 * vocabulary instead of accepting arbitrary strings.
 */

/** Channel / platform a contact or message belongs to (PlatformType). */
export const PLATFORMS = ["whatsapp", "instagram", "telegram", "facebook", "phone", "sms", "rcs", "avocado"] as const;
export type Platform = (typeof PLATFORMS)[number];

/** Channels the MCP can actually SEND on (core has outbound endpoints only for these). */
export const SENDABLE_CHANNELS = ["whatsapp", "instagram", "email"] as const;
export type SendableChannel = (typeof SENDABLE_CHANNELS)[number];

/** Message content types (MessageType). */
export const MESSAGE_TYPES = [
  "text",
  "image",
  "audio",
  "voice",
  "video",
  "sticker",
  "document",
  "location",
  "interactive",
  "template",
  "contacts",
  "reaction",
] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

/** Delivery statuses (StatusMessage). */
export const MESSAGE_STATUSES = ["sent", "delivered", "read", "failed", "received", "unknown"] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

/** Conversation lifecycle states (StatusConversation). */
export const CONVERSATION_STATUSES = [
  "unanswered",
  "assigned",
  "unassigned",
  "closed",
  "snoozed",
  "archived",
  "mentioned",
] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

/** Assignment targets for a conversation. */
export const ASSIGN_TARGET_TYPES = ["agent", "team", "bot"] as const;
export type AssignTargetType = (typeof ASSIGN_TARGET_TYPES)[number];

/** Custom field data types (CustomFieldType). */
export const CUSTOM_FIELD_TYPES = ["text", "dropdown", "checkbox", "email", "date"] as const;
export type CustomFieldType = (typeof CUSTOM_FIELD_TYPES)[number];

/** Custom field visibility (CustomFieldVisibility). */
export const CUSTOM_FIELD_VISIBILITY = ["always_show", "hide_when_empty", "always_hide"] as const;
export type CustomFieldVisibility = (typeof CUSTOM_FIELD_VISIBILITY)[number];

/** Workspace user roles (PermissionRole). */
export const USER_ROLES = [
  "agent",
  "superagent",
  "admin",
  "superadmin",
  "finance",
  "developer",
  "salesman",
  "view",
] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** Broadcast lifecycle states (BroadcastStatus) — read-only in this server. */
export const BROADCAST_STATUSES = [
  "draft",
  "submitted",
  "scheduled",
  "in_review",
  "processing",
  "completed",
  "failed",
  "invalidated",
  "halted",
] as const;
export type BroadcastStatus = (typeof BROADCAST_STATUSES)[number];
