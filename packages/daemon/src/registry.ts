import path from "node:path";
import type {
  Monitor,
  MonitorCreateInput,
  MonitorSource,
  SourceInput,
} from "@sourcefed/core";
import { CoreFollowMonitor } from "@sourcefed/provider-core-follow";
import { GithubIssuesMonitor, GithubMonitor } from "@sourcefed/provider-github";
import { JiraMonitor, JiraQueryMonitor } from "@sourcefed/provider-jira";
import { ScheduleMonitor } from "@sourcefed/provider-schedule";
import { SlackMonitor } from "@sourcefed/provider-slack";
import { TimerMonitor } from "@sourcefed/provider-timer";
import { YabMonitor } from "@sourcefed/provider-yab";

export const SOURCE_MAP: Record<string, Monitor<any>> = {
  jira: JiraMonitor,
  "jira-query": JiraQueryMonitor,
  github: GithubMonitor,
  "github-issues": GithubIssuesMonitor,
  slack: SlackMonitor,
  yab: YabMonitor,
  schedule: ScheduleMonitor,
  timer: TimerMonitor,
};

const configuredBinary = process.env.SOURCEFED_CORE_FOLLOW_BIN;

if (configuredBinary && path.isAbsolute(configuredBinary))
  SOURCE_MAP["core-follow"] = CoreFollowMonitor;

export const SOURCE_TYPES = Object.keys(SOURCE_MAP) as [string, ...string[]];

export const SOURCE_UNAVAILABLE: Record<string, string> = Object.create(
  null,
) as Record<string, string>;
if (!configuredBinary)
  SOURCE_UNAVAILABLE["core-follow"] = "core-follow-not-configured";
else if (!path.isAbsolute(configuredBinary))
  SOURCE_UNAVAILABLE["core-follow"] = "core-follow-binary-not-absolute";

export function sourceDefinition(source: MonitorSource): Monitor<any> {
  return SOURCE_MAP[source.type as keyof typeof SOURCE_MAP];
}

export function isSource(input: SourceInput): input is MonitorSource {
  return typeof (input as { type?: unknown }).type === "string";
}

export function sourceForInput(
  type: MonitorSource["type"],
  input: MonitorCreateInput,
): SourceInput {
  const source = SOURCE_MAP[type as keyof typeof SOURCE_MAP];
  return source.build(input) as SourceInput;
}

export function sourceForWebhookPath(
  pathname: string,
): Monitor<any> | undefined {
  const sources = Object.values(SOURCE_MAP);
  for (const source of sources) {
    if (source.webhook?.path === pathname) return source;
  }
  return undefined;
}
