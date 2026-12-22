import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

for (const friendId of [undefined, "  ", "AUTO"]) {
  const enabled = friendId === "AUTO";
  test(`MCP friend tools and daily-only guidance, RENPHO_FRIEND_ID=${JSON.stringify(friendId)}`, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "renpho-friend-"));
    const client = new Client({ name: "test", version: "1" });
    t.after(async () => {
      await client.close();
      rmSync(cwd, { force: true, recursive: true });
    });
    const env: Record<string, string> = {
      RENPHO_EMAIL: "test@example.invalid",
      RENPHO_PASSWORD: "fixture-password",
    };
    if (friendId !== undefined) env.RENPHO_FRIEND_ID = friendId;
    const blockNetwork =
      "globalThis.fetch = () => { throw Error('Unexpected request') }";
    const transport = new StdioClientTransport({
      command: process.execPath,
      cwd,
      env,
      args: [
        "--import",
        import.meta.resolve("tsx"),
        "--import",
        "data:text/javascript," + encodeURIComponent(blockNetwork),
        fileURLToPath(new URL("../../src/index.ts", import.meta.url)),
      ],
    });
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.filter((tool) => !tool.description).map((tool) => tool.name),
      [],
      "every tool needs a description",
    );
    const names = tools.map((tool) => tool.name);
    assert.equal(names.includes("list_friends"), enabled);
    assert.equal(names.includes("get_friend_daily_measurements"), enabled);
    if (!enabled) {
      // Account mode still runs the normal path: with the network blocked it
      // fails at login instead of returning the friend-mode pointer.
      const result = await client.callTool({
        name: "get_latest_measurement",
        arguments: {},
      });
      assert.equal(result.isError, true);
      assert.doesNotMatch(
        JSON.stringify(result.content),
        /get_friend_daily_measurements|friend mode/i,
      );
      return;
    }
    for (const name of [
      "get_latest_measurement",
      "get_scale_users",
      "get_measurements",
      "get_body_composition",
      "get_weight_trend",
      "get_sync_diagnostics",
    ]) {
      const result = await client.callTool({ name, arguments: {} });
      assert.ok(!result.isError);
      assert.match(
        JSON.stringify(result.content),
        /get_friend_daily_measurements/,
      );
    }
    for (const args of [
      { days: 0 },
      { days: 366 },
      { days: 1.5 },
      { metrics: [] },
      { metrics: ["unknown"] },
    ]) {
      const result = await client.callTool({
        name: "get_friend_daily_measurements",
        arguments: args,
      });
      assert.equal(result.isError, true);
      assert.doesNotMatch(JSON.stringify(result.content), /Network error/);
    }
  });
}
