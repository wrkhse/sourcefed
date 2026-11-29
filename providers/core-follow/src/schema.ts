import * as v from "valibot";

/** The Rust follow job's byte cap, shared with sourcefed-core. */
export const MAX_JOB_BYTES = 128;

/** One sourcefed-core follow child: a job and a period in seconds. */
export const CoreFollowSourceSchema = v.object({
  type: v.literal("core-follow"),
  job: v.string(),
  every: v.string(),
});

export type CoreFollowSource = v.InferOutput<typeof CoreFollowSourceSchema>;

/** The instant up to which this source has checked its child. */
export type CoreFollowCursor = { checkedAt: string };

/** The create input the bridge validates before it spawns a child. */
export type CoreFollowCreateInput = {
  job?: string;
  every?: string;
};
