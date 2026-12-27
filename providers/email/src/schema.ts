import * as v from "valibot";

export const EmailSourceSchema = v.object({
  type: v.literal("email"),
  account: v.string(),
  profile: v.optional(v.string()),
  match: v.optional(v.string()),
  exclude: v.optional(v.string()),
});

export const EmailCursorSchema = v.object({
  primed: v.boolean(),
  seenIds: v.array(v.string()),
});
