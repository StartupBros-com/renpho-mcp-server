import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

for (const enabled of [false, true]) {
  test(`MCP friend tools and daily-only guidance, enabled=${enabled}`, async (t) => {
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
    if (enabled) env.RENPHO_FRIEND_ID = "auto";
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
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    assert.equal(names.includes("list_friends"), enabled);
    assert.equal(names.includes("get_friend_daily_measurements"), enabled);
    if (!enabled) return;
    for (const name of [
      "get_latest_measurement",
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
