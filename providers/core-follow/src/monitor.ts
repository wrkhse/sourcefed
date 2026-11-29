import * as v from "valibot";
import { defineSource, type SourceDefinition } from "@sourcefed/sdk";
import {
  coreFollowAckStatus,
  coreFollowRefusalsFor,
  coreFollowSourceKey,
  pollCoreFollow,
  RESTART_LIMIT_DETAIL,
  restartLimitLabelFor,
} from "./poll.ts";
import {
  CoreFollowSourceSchema,
  MAX_JOB_BYTES,
  type CoreFollowSource,
} from "./schema.ts";

/** The thin bridge source: one sourcefed-core follow child per monitor. */
export const coreFollowSource: SourceDefinition<CoreFollowSource> = {
  type: "core-follow",
  schema: CoreFollowSourceSchema,
  cursor: v.object({ checkedAt: v.string() }),
  input: {
    description: "A sourcefed-core follow child: a job and a period in seconds",
    properties: {
      job: { type: "string", minLength: 1 },
      every: {
        type: "string",
        description: "seconds between firings, 1 to 3600",
      },
    },
    required: ["job"],
  },
  build: (input) => {
    const job = input.job;
    if (typeof job !== "string" || !job)
      return { error: "core-follow-job-empty" };
    if (Buffer.byteLength(job, "utf8") > MAX_JOB_BYTES)
      return { error: "core-follow-job-too-long" };

    const every = input.every ?? "60";
    if (!/^[0-9]+$/.test(every)) return { error: "core-follow-every-invalid" };
    const seconds = Number(every);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600)
      return { error: "core-follow-every-invalid" };

    return { type: "core-follow", job, every };
  },
  key: (source) => `core-follow:${source.job}:${source.every}`,
  label: (source) => source.job,
  detail: (source) => {
    const key = coreFollowSourceKey(source);
    const parts = ["every " + source.every + "s"];
    if (restartLimitLabelFor(key)) parts.push(RESTART_LIMIT_DETAIL);
    parts.push(...coreFollowRefusalsFor(key));
    return parts.join(" · ");
  },
  describe: (source) => `Core follow ${source.job} (every ${source.every}s)`,
  status: (monitorID: string) => coreFollowAckStatus(monitorID),
  icon: "󰐅",
  defaultPollIntervalSec: 15,
  poll: ({ source, cursor, monitorId, now }) =>
    pollCoreFollow({
      source,
      cursor,
      monitorId,
      http: {} as never,
      mcp: {} as never,
      now,
    }),
};

/** The monitor the daemon registers. */
export const CoreFollowMonitor = defineSource(coreFollowSource);
