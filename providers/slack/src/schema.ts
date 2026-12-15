import * as v from "valibot";

export const SlackSourceSchema = v.object({
  type: v.literal("slack"),
  channelId: v.string(),
  threadTs: v.optional(v.string()),
});

export const SlackMentionsSourceSchema = v.object({
  type: v.literal("slack-mentions"),
  mentions: v.pipe(v.array(v.string()), v.minLength(1)),
  from: v.optional(v.pipe(v.array(v.string()), v.minLength(1))),
});

export const SlackCursorSchema = v.object({
  primed: v.boolean(),
  messageIds: v.array(v.string()),
  latestTs: v.optional(v.string()),
});
