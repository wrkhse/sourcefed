import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as v from "valibot";
import { MonitorService } from "../../service.ts";
import { Monitor } from "../../monitor.ts";
import { WebhookMonitor } from "../monitor.ts";
import type { MonitorRecord } from "../../types";
import type { MonitorContext, MonitorEventSink } from "#sourcefed/types";
import { InMemoryMonitorStore } from "../../../storage/in-memory-monitor-store.ts";
import { handleWebhook } from "./handle-webhook.ts";

type AlphaSource = { type: "alpha"; key: string };
type BetaSource = { type: "beta"; key: string };

const alphaSchema = v.object({ type: v.literal("alpha"), key: v.string() });
const betaSchema = v.object({ type: v.literal("beta"), key: v.string() });

class TestMonitor<T extends { type: string; key: string }> extends Monitor<T> {
  readonly key = (source: T): string => source.key;
  readonly input = {
    description: "A test source",
    properties: {},
    required: [],
  };
  readonly icon = "?";
  readonly label = (source: T): string => source.key;
  readonly detail = (): string => "";
  readonly describe = (source: T): string => `${source.type}:${source.key}`;
  readonly webhook: WebhookMonitor<T>;
  parses = 0;

  constructor(
    type: T["type"],
    schema: v.BaseSchema<unknown, T, v.BaseIssue<unknown>>,
  ) {
    super({ type, schema });
    this.webhook = new WebhookMonitor<T>({
      path: "/webhooks/shared",
      configured: () => true,
      verify: () => true,
      acknowledgeBeforeDelivery: true,
      deliveryId: () => "d1",
      eventName: () => "test",
      parse: () => {
        this.parses += 1;
        return {
          source: { type: this.type, key: "key-1" },
          kind: "comment",
          id: "e1",
          at: "2026-08-04T12:00:00.000Z",
          summary: "test event",
          actionable: true,
        };
      },
    });
  }

  build(): T {
    return { type: this.type, key: "key-1" } as T;
  }
}

async function createRecord(
  service: MonitorService,
  type: string,
): Promise<MonitorRecord> {
  return (
    await service.create({
      name: type,
      source: { type, key: "key-1" },
      delivery: "webhook",
      target: { kind: "test", id: `session-${type}` },
      pollIntervalSec: 60,
    })
  ).monitor;
}

describe("handleWebhook", () => {
  test("rejects oversized payloads before provider parsing", async () => {
    const source = { webhook: {} } as unknown as Monitor;
    const context = {
      sourcesForWebhookPath: () => [source],
    } as unknown as MonitorContext;
    const request = new Request("http://sourcefed.test/webhooks/test", {
      method: "POST",
      body: "too large",
      headers: { "content-length": String(1024 * 1024 + 1) },
    });

    const response = await handleWebhook(request, context);
    assert.equal(response.status, 413);
  });

  test("a path shared by several sources parses and delivers for each", async () => {
    const service = new MonitorService(new InMemoryMonitorStore());
    const alpha = new TestMonitor<AlphaSource>("alpha", alphaSchema);
    const beta = new TestMonitor<BetaSource>("beta", betaSchema);
    const delivered: string[] = [];
    const sink: MonitorEventSink = {
      deliver: async ({ monitor }) => {
        delivered.push(monitor.source.type);
        return { ok: true };
      },
    };
    const context: MonitorContext = {
      service,
      sink,
      sources: { alpha, beta },
      sourcesForWebhookPath: (path) =>
        path === "/webhooks/shared"
          ? ([alpha, beta] as unknown as Monitor[])
          : [],
    };
    await createRecord(service, "alpha");
    await createRecord(service, "beta");

    const response = await handleWebhook(
      new Request("http://sourcefed.test/webhooks/shared", {
        method: "POST",
        body: "{}",
      }),
      context,
    );
    assert.equal(response.status, 202);
    for (let i = 0; i < 200 && delivered.length < 2; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(alpha.parses, 1);
    assert.equal(beta.parses, 1);
    assert.deepEqual(delivered.sort(), ["alpha", "beta"]);
  });
});
