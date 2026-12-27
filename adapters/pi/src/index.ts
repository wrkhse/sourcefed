import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { eventToText, type QueuedMonitorEvent } from "@sourcefed/core";
import type { LogEntryView, MonitorView } from "@sourcefed/daemon";
import {
  connectDaemonClient,
  daemonCommand,
  daemonEnvironment,
  monitorCreateToolSchema,
  spawnLocalDaemon,
  toDaemonCreateInput,
  type DaemonClient,
  type MonitorCreateToolInput,
} from "@sourcefed/daemon";
import { logLines, showSourcefedDialog } from "./dialog.ts";
import { MonitorManager, type MonitorAction } from "./monitors-dialog.ts";

const STATUS_REFRESH_MS = 3_000;

const SOURCE_ICONS: Record<string, string> = {
  jira: "󰌃",
  "jira-query": "󰌃",
  github: "󰊤",
  "github-issues": "󰊤",
  slack: "󰒱",
  email: "󰇮",
  schedule: "󰃰",
  timer: "󰔛",
};

type PiTarget = { kind: "pi-session"; id: string };

export default async function sourcefedExtension(
  pi: ExtensionAPI,
): Promise<void> {
  const listeners = new Map<string, { close(): Promise<void> }>();
  let client: DaemonClient | undefined;
  let lastAttemptAt = 0;
  let lastError: string | undefined;
  let statusTimer: ReturnType<typeof setInterval> | undefined;
  let statusCtx: ExtensionContext | undefined;

  pi.on("session_start", async (_event, ctx) => {
    if (statusTimer) clearInterval(statusTimer);
    statusCtx = ctx;
    await ensureTarget(ctx);
    void refreshStatus();
    statusTimer = setInterval(() => void refreshStatus(), STATUS_REFRESH_MS);
  });

  pi.on("session_shutdown", async () => {
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = undefined;
    statusCtx = undefined;
    for (const listener of listeners.values()) await listener.close();
    listeners.clear();
    await client?.close();
    client = undefined;
  });

  pi.registerTool({
    name: "sourcefed_monitor_create",
    label: "Sourcefed monitor create",
    description:
      "Create or reuse a Jira issue, Jira query, GitHub PR, GitHub issues, Slack thread, Slack DM, schedule, timer (once in 20m or at a time, or every 45m), or email inbox monitor for the current Pi session. Pick one source by its type and give only that source's fields.",
    parameters: Type.Unsafe<MonitorCreateToolInput>(monitorCreateToolSchema()),
    execute: async (_toolCallID, input, _signal, _onUpdate, ctx) => {
      const request = toDaemonCreateInput(input) as unknown as Record<
        string,
        unknown
      >;
      return toolResult(await call(ctx, "monitor_create", request));
    },
  });

  pi.registerTool({
    name: "sourcefed_monitor_list",
    label: "Sourcefed monitor list",
    description: "List Sourcefed monitors for the current Pi session.",
    parameters: Type.Object({}),
    execute: async (_toolCallID, _input, _signal, _onUpdate, ctx) =>
      toolResult(await call(ctx, "monitor_list", {})),
  });

  pi.registerTool({
    name: "sourcefed_monitor_status",
    label: "Sourcefed monitor status",
    description: "Read one Sourcefed monitor for the current Pi session.",
    parameters: Type.Object({ id: Type.String() }),
    execute: async (_toolCallID, input, _signal, _onUpdate, ctx) =>
      toolResult(await call(ctx, "monitor_status", input)),
  });

  pi.registerTool({
    name: "sourcefed_monitor_stop",
    label: "Sourcefed monitor stop",
    description: "Stop one Sourcefed monitor for the current Pi session.",
    parameters: Type.Object({ id: Type.String() }),
    execute: async (_toolCallID, input, _signal, _onUpdate, ctx) =>
      toolResult(await call(ctx, "monitor_stop", input)),
  });

  pi.registerTool({
    name: "sourcefed_monitor_start",
    label: "Sourcefed monitor start",
    description:
      "Start (re-enable) a stopped Sourcefed monitor for the current Pi session.",
    parameters: Type.Object({ id: Type.String() }),
    execute: async (_toolCallID, input, _signal, _onUpdate, ctx) =>
      toolResult(await call(ctx, "monitor_start", input)),
  });

  pi.registerCommand("sourcefed", {
    description:
      "Show, stop, start, or delete Sourcefed monitors for the current Pi session",
    handler: async (_args, ctx) => {
      const monitors = await listMonitors(ctx);
      const run = async (
        action: MonitorAction,
        id: string,
      ): Promise<MonitorView[]> => {
        const result = (await call(ctx, `monitor_${action}`, { id })) as {
          ok?: boolean;
          error?: string;
        };
        if (result?.ok === false)
          throw new Error(result.error ?? `monitor ${action} failed`);
        void refreshStatus();
        return listMonitors(ctx);
      };
      await ctx.ui.custom<null>(
        (tui, theme, keybindings, done) =>
          new MonitorManager(monitors, {
            theme,
            keys: keybindings,
            run,
            requestRender: () => tui.requestRender(),
            close: () => done(null),
          }),
      );
    },
  });

  pi.registerCommand("sourcefed-logs", {
    description:
      "Show recent Sourcefed notifications for the current Pi session",
    handler: async (_args, ctx) => {
      const result = (await call(ctx, "monitor_logs", {})) as {
        logs?: LogEntryView[];
      };
      const logs = Array.isArray(result?.logs) ? result.logs : [];
      await ctx.ui.custom((tui, theme, _keybindings, done) =>
        showSourcefedDialog(
          tui,
          theme,
          done,
          `Sourcefed notifications (${logs.length})`,
          logLines(logs, theme),
        ),
      );
    },
  });

  async function refreshStatus(): Promise<void> {
    const ctx = statusCtx;
    if (!ctx) return;
    try {
      await updateStatus(ctx);
    } catch {
      // ctx went stale after a session reload/replacement, or the daemon
      // hiccuped. Drop this cycle and stop the timer; the next session_start
      // installs a fresh ctx and timer. Never let it reject an interval tick.
      if (statusTimer) clearInterval(statusTimer);
      statusTimer = undefined;
    }
  }

  async function listMonitors(ctx: ExtensionContext): Promise<MonitorView[]> {
    const result = (await call(ctx, "monitor_list", {})) as {
      monitors?: MonitorView[];
    };
    return Array.isArray(result?.monitors) ? result.monitors : [];
  }

  async function updateStatus(ctx: ExtensionContext): Promise<void> {
    const monitors = await listMonitors(ctx);
    // Only active monitors count; stopped/removed ones drop out entirely.
    const active = monitors.filter((monitor) => monitor.enabled);
    if (active.length === 0) {
      ctx.ui.setStatus("sourcefed", undefined);
      return;
    }
    // Group by source: icon + active count. Red only when a monitor of that
    // source is unresponsive (error); otherwise the normal accent color.
    const bySource = new Map<
      string,
      { count: number; unresponsive: boolean }
    >();
    for (const monitor of active) {
      const type = String(
        monitor.source &&
          typeof monitor.source === "object" &&
          "type" in monitor.source
          ? monitor.source.type
          : "",
      );
      const entry = bySource.get(type) ?? { count: 0, unresponsive: false };
      entry.count += 1;
      if (monitor.unresponsive) entry.unresponsive = true;
      bySource.set(type, entry);
    }
    const parts = [...bySource.entries()].map(([type, entry]) => {
      const icon = SOURCE_ICONS[type] ?? "?";
      const colored = entry.unresponsive
        ? ctx.ui.theme.fg("error", icon)
        : ctx.ui.theme.fg("success", icon);
      return `${colored}${entry.count}`;
    });
    ctx.ui.setStatus("sourcefed", parts.join(" "));
  }

  async function call(
    ctx: ExtensionContext,
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const target = await ensureTarget(ctx);
    if (!client)
      return {
        ok: false,
        error: `sourcefed daemon unavailable: ${lastError ?? "not started"}`,
      };
    return client.request(name.replace(/_/g, "."), { ...args, target });
  }

  async function ensureTarget(
    ctx: ExtensionContext,
  ): Promise<PiTarget | undefined> {
    await ensureClient();
    const target = {
      kind: "pi-session" as const,
      id: ctx.sessionManager.getSessionId(),
    };
    if (client && !listeners.has(target.id)) {
      const listener = await client.subscribe(target, async (events) => {
        await routeEvents(pi, events);
      });
      listeners.set(target.id, listener);
    }
    return target;
  }

  async function ensureClient(): Promise<void> {
    if (client) return;
    if (Date.now() - lastAttemptAt < 15_000) return;
    lastAttemptAt = Date.now();
    try {
      const url = process.env.SOURCEFED_DAEMON_URL;
      if (url) {
        client = await connectDaemonClient({ name: "sourcefed-pi", url });
      } else {
        const local = daemonCommand(cliEntry());
        const spawned = await spawnLocalDaemon({
          command: local.command,
          args: local.args,
          env: daemonEnvironment(),
        });
        client = await connectDaemonClient({
          name: "sourcefed-pi",
          url: spawned.url,
        });
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      console.error(`[sourcefed] daemon unavailable: ${lastError}`);
    }
  }
}

async function routeEvents(
  pi: ExtensionAPI,
  events: QueuedMonitorEvent[],
): Promise<void> {
  for (const queued of events) {
    await pi.sendMessage(
      {
        customType: "sourcefed-monitor",
        content: eventToText(queued.event),
        display: true,
        details: { actionable: queued.event.actionable, eventID: queued.id },
      },
      { triggerTurn: queued.event.actionable, deliverAs: "steer" },
    );
  }
}

function cliEntry(): string {
  const bundled = fileURLToPath(new URL("./cli.js", import.meta.url));
  if (existsSync(bundled)) return bundled;
  return fileURLToPath(import.meta.resolve("@sourcefed/cli"));
}

function toolResult(result: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: {},
  };
}
