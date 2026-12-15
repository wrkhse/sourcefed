import { deliverWebhook } from "./deliver-webhook.ts";
import { heartbeatWebhooks } from "./heartbeat-webhooks.ts";
import { wakeMonitors } from "./wake-monitors.ts";
import type { MonitorContext } from "#sourcefed/types";

const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

/**
 * One verified delivery for a webhook path. Several sources may share a path (Slack's
 * thread and mentions sources, GitHub's pull-request and issues sources): the first
 * source registered for the path owns verification, the challenge and the delivery-id
 * gate, and every source registered for it parses the delivery, so one delivery can
 * feed monitors of several types.
 */
export async function handleWebhook(
  request: Request,
  context: MonitorContext,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  const sources = context
    .sourcesForWebhookPath(path)
    .filter((source) => source.webhook);
  const [first, ...rest] = sources;
  if (!first?.webhook) return new Response("not found", { status: 404 });
  const body = await readBody(request);
  if (body === undefined)
    return new Response("payload too large", { status: 413 });
  if (!first.webhook.verify(body, request))
    return new Response("invalid signature", { status: 401 });
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return new Response("invalid json", { status: 400 });
  }
  const challenge = first.webhook.challenge?.(payload);
  if (challenge) return Response.json(challenge);
  const deliveryId = first.webhook.deliveryId(request, payload);
  if (!deliveryId) return new Response("missing delivery id", { status: 400 });
  const eventName = first.webhook.eventName(request, payload);
  await wakeMonitors(context, path, payload, eventName);

  let delivered = false;
  let awaited = false;
  for (const source of [first, ...rest]) {
    const webhook = source.webhook!;
    const id =
      source === first ? deliveryId : webhook.deliveryId(request, payload);
    if (!id) continue;
    const event = webhook.parse(payload, eventName, id);
    if (!event) continue;
    delivered = true;
    void heartbeatWebhooks(context, source, event.source, event).catch(
      (error) => console.error("[sourcefed] webhook heartbeat failed:", error),
    );
    if (webhook.acknowledgeBeforeDelivery) {
      void deliverWebhook(context, source, event, id).catch((error) =>
        console.error("[sourcefed] webhook delivery failed:", error),
      );
    } else {
      awaited = true;
      await deliverWebhook(context, source, event, id);
    }
  }
  if (!delivered) return new Response("ignored", { status: 202 });
  return awaited
    ? new Response("ok")
    : new Response("accepted", { status: 202 });
}

async function readBody(request: Request): Promise<string | undefined> {
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_WEBHOOK_BODY_BYTES)
    return undefined;
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_WEBHOOK_BODY_BYTES) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
