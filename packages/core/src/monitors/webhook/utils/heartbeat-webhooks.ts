import type { MonitorContext, MonitorEvent } from "#sourcefed/types";
import type { Monitor } from "../../monitor";
import { selectEventSource } from "./deliver-webhook.ts";

/**
 * Stamp the monitors this delivery reached as webhook-heartbeated. A source with a
 * `matches` predicate stamps the monitors it accepts, since its events need not key to
 * one monitor; any other source stamps the same-type monitors with the event's key.
 */
export async function heartbeatWebhooks(
  context: MonitorContext,
  source: Monitor,
  eventSource: unknown,
  event?: MonitorEvent,
): Promise<void> {
  const deliverySource = selectEventSource(context, source, eventSource);
  const matches = deliverySource.webhook?.matches;
  const monitors = await context.service.list();
  if (event && matches) {
    for (const monitor of monitors) {
      if (!monitor.enabled || monitor.source.type !== deliverySource.type)
        continue;
      if (!matches(deliverySource.validateSource(monitor.source), event))
        continue;
      await context.service.updateCursor(
        monitor,
        "__webhookHeartbeatAt",
        Date.now(),
      );
    }
    return;
  }
  const sourceKey = deliverySource.key(
    deliverySource.validateSource(eventSource),
  );
  for (const monitor of monitors) {
    if (!monitor.enabled || monitor.source.type !== deliverySource.type)
      continue;
    if (
      deliverySource.key(deliverySource.validateSource(monitor.source)) !==
      sourceKey
    )
      continue;
    await context.service.updateCursor(
      monitor,
      "__webhookHeartbeatAt",
      Date.now(),
    );
  }
}
