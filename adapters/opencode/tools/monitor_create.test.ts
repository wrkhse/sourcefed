import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import type { OpenCodeBridge } from "../bridge.ts";
import monitorCreate from "./monitor_create.ts";

describe("opencode monitor_create tool", () => {
  test("exposes the slack-mentions variant and sends its ids to the bridge", async () => {
    const calls: Array<{
      name: string;
      arguments: Record<string, unknown>;
      sessionID: string;
    }> = [];
    const bridge = {
      callTool: async (
        name: string,
        arguments_: Record<string, unknown>,
        sessionID: string,
      ) => {
        calls.push({ name, arguments: arguments_, sessionID });
        return { ok: true };
      },
    } as unknown as OpenCodeBridge;
    const tool = monitorCreate(bridge);

    const branches = (
      tool.input as {
        properties: {
          source: { anyOf: Array<{ properties: Record<string, unknown> }> };
        };
      }
    ).properties.source.anyOf;
    const branch = branches.find(
      (item) =>
        (item.properties.type as { enum?: string[] }).enum?.[0] ===
        "slack-mentions",
    );
    assert.ok(branch, "slack-mentions branch in the tool schema");
    assert.ok(branch.properties.mentions, "mentions field in the tool schema");
    assert.ok(branch.properties.from, "from field in the tool schema");

    const result = await tool.execute(
      {
        name: "x",
        source: {
          type: "slack-mentions",
          mentions: ["U078VACGWMC", "U0BN1FNDNDA"],
          from: ["U999"],
        },
      },
      { sessionID: "ses_x" } as ToolContext,
    );
    assert.match(result.content, /"ok":true/);
    assert.deepEqual(calls, [
      {
        name: "monitor_create",
        arguments: {
          name: "x",
          sourceType: "slack-mentions",
          mentions: ["U078VACGWMC", "U0BN1FNDNDA"],
          from: ["U999"],
        },
        sessionID: "ses_x",
      },
    ]);
  });
});
