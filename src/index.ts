#!/usr/bin/env node
import "dotenv/config";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { RenphoApiService } from "./services/renpho-api.js";
import { FRIEND_METRICS } from "./services/friend.js";
import { loadConfig } from "./config.js";
import {
  formatUser,
  formatMeasurement,
  formatBodyComposition,
  formatWeightTrend,
  formatMeasurementList,
  formatScaleUsers,
  formatSyncDiagnostics,
} from "./utils/formatting.js";
import { createLogger, format, transports } from "winston";

const config = loadConfig();

const logger = createLogger({
  level: config.logLevel,
  format: format.combine(
    format.timestamp(),
    format.errors({ stack: true }),
    format.json(),
  ),
  transports: [
    new transports.File({ filename: "renpho-error.log", level: "error" }),
    new transports.File({ filename: "renpho-combined.log" }),
  ],
});

const renphoApi = new RenphoApiService(
  config.email,
  config.password,
  config.friendId,
);

const server = new McpServer({
  name: "renpho-mcp-server",
  version: "1.3.1",
});

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function friendModeHint() {
  return textResult(
    "Friend mode provides daily data only. Use get_friend_daily_measurements instead.",
  );
}

if (config.friendId) {
  server.tool(
    "list_friends",
    "List linked friends and exact user IDs for RENPHO_FRIEND_ID.",
    async () => {
      try {
        return textResult(JSON.stringify(await renphoApi.listFriends()));
      } catch (error) {
        logger.error("Failed to list friends", {
          error: (error as Error).message,
        });
        throw error;
      }
    },
  );

  server.tool(
    "get_friend_daily_measurements",
    "Read daily values for the configured friend, oldest first. Missing metrics are omitted.",
    {
      days: z.number().int().min(1).max(365).default(30),
      metrics: z
        .array(z.enum(FRIEND_METRICS))
        .min(1)
        .max(FRIEND_METRICS.length)
        .optional(),
    },
    async ({ days, metrics }) => {
      try {
        const result = await renphoApi.getFriendDailyMeasurements(
          days,
          metrics,
        );
        return textResult(
          "Daily resolution only: each metric's last reading that day, so one row can combine weigh-ins. " +
            "Composition only when measured. No segmental, impedance or girth data.\n" +
            JSON.stringify(result),
        );
      } catch (error) {
        logger.error("Failed to get friend daily measurements", {
          error: (error as Error).message,
        });
        throw error;
      }
    },
  );
}

server.tool(
  "get_current_user",
  "Get current Renpho user information",
  async () => {
    try {
      const user = await renphoApi.getCurrentUser();
      return {
        content: [
          {
            type: "text" as const,
            text: formatUser(user),
          },
        ],
      };
    } catch (error) {
      logger.error("Failed to get current user", {
        error: (error as Error).message,
      });
      throw error;
    }
  },
);

server.tool(
  "get_scale_users",
  "Get linked Renpho scale-user IDs and table mappings discovered from the account",
  async () => {
    if (config.friendId) return friendModeHint();
    try {
      const scaleUsers = await renphoApi.getScaleUsers();
      return {
        content: [
          {
            type: "text" as const,
            text: formatScaleUsers(scaleUsers),
          },
        ],
      };
    } catch (error) {
      logger.error("Failed to get scale users", {
        error: (error as Error).message,
      });
      throw error;
    }
  },
);

server.tool(
  "get_latest_measurement",
  "Get the most recent body composition measurement from Renpho scale",
  async () => {
    if (config.friendId) return friendModeHint();
    try {
      const measurement = await renphoApi.getLatestMeasurement();
      if (!measurement) {
        return {
          content: [
            {
              type: "text" as const,
              text: "No measurements found.",
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: formatMeasurement(measurement),
          },
        ],
      };
    } catch (error) {
      logger.error("Failed to get latest measurement", {
        error: (error as Error).message,
      });
      throw error;
    }
  },
);

server.tool(
  "get_body_composition",
  "Get detailed body composition analysis with health classifications",
  async () => {
    if (config.friendId) return friendModeHint();
    try {
      const composition = await renphoApi.getBodyComposition();
      if (!composition) {
        return {
          content: [
            {
              type: "text" as const,
              text: "No body composition data available.",
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: formatBodyComposition(composition),
          },
        ],
      };
    } catch (error) {
      logger.error("Failed to get body composition", {
        error: (error as Error).message,
      });
      throw error;
    }
  },
);

server.tool(
  "get_weight_trend",
  "Summarize weight change over the last N days: start, current, lowest, highest and average weight in kg, from at most the newest 500 readings",
  {
    days: z
      .number()
      .min(1)
      .max(365)
      .default(30)
      .describe("Number of days to analyze (default: 30)"),
  },
  async ({ days }: { days: number }) => {
    if (config.friendId) return friendModeHint();
    try {
      const trend = await renphoApi.getWeightTrend(days);
      if (!trend) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No weight data available for the past ${days} days.`,
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: formatWeightTrend(trend),
          },
        ],
      };
    } catch (error) {
      logger.error("Failed to get weight trend", {
        error: (error as Error).message,
        days,
      });
      throw error;
    }
  },
);

server.tool(
  "get_measurements",
  "List weight, body fat, muscle and BMI readings from the last N days, newest first. Returns at most `limit` readings and says when older ones may be missing.",
  {
    days: z
      .number()
      .min(1)
      .max(365)
      .default(30)
      .describe("Number of days to retrieve (default: 30)"),
    limit: z
      .number()
      .min(1)
      .max(500)
      .default(100)
      .describe("Maximum number of measurements (default: 100)"),
  },
  async ({ days, limit }: { days: number; limit: number }) => {
    if (config.friendId) return friendModeHint();
    try {
      const startTimestamp = Math.floor(
        (Date.now() - days * 24 * 60 * 60 * 1000) / 1000,
      );
      const measurements = await renphoApi.getMeasurements(
        undefined,
        startTimestamp,
        limit,
      );
      return {
        content: [
          {
            type: "text" as const,
            text: formatMeasurementList(measurements, limit),
          },
        ],
      };
    } catch (error) {
      logger.error("Failed to get measurements", {
        error: (error as Error).message,
        days,
        limit,
      });
      throw error;
    }
  },
);

server.tool(
  "get_sync_diagnostics",
  "Find out why a reading taken on the scale does not show up: checks linked scale users and devices for hidden or delayed measurements",
  {
    days: z
      .number()
      .min(1)
      .max(30)
      .default(7)
      .describe(
        "How many recent days to inspect for hidden or delayed measurements (default: 7). Also reports every raw device/count category on the account (including ones this server does not read yet) and the device model behind each recent measurement.",
      ),
  },
  async ({ days }: { days: number }) => {
    if (config.friendId) {
      return textResult(
        "Sync diagnostics are not available in friend mode. Use get_friend_daily_measurements for the friend's daily data.",
      );
    }
    try {
      const diagnostics = await renphoApi.getSyncDiagnostics(days);
      return {
        content: [
          {
            type: "text" as const,
            text: formatSyncDiagnostics(diagnostics),
          },
        ],
      };
    } catch (error) {
      logger.error("Failed to get sync diagnostics", {
        error: (error as Error).message,
        days,
      });
      throw error;
    }
  },
);

server.tool(
  "refresh_data",
  "Clear Renpho auth/measurement caches and re-fetch account state. Useful after taking a new measurement or after the mobile app syncs.",
  async () => {
    try {
      renphoApi.invalidateCaches();
      const user = await renphoApi.getCurrentUser();
      return {
        content: [
          {
            type: "text" as const,
            text: `Renpho cache cleared and session refreshed for ${user.email}.`,
          },
        ],
      };
    } catch (error) {
      logger.error("Failed to refresh data", {
        error: (error as Error).message,
      });
      throw error;
    }
  },
);

server.tool(
  "health_check",
  "Check the health status of the Renpho MCP server and API connection",
  async () => {
    try {
      const user = await renphoApi.getCurrentUser();
      return {
        content: [
          {
            type: "text" as const,
            text: `Renpho MCP Server Health Check\n\nStatus: Healthy\nTimestamp: ${new Date().toISOString()}\nAPI Connection: OK\nUser: ${user.email}\nVersion: 1.3.1`,
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Renpho MCP Server Health Check\n\nStatus: Unhealthy\nTimestamp: ${new Date().toISOString()}\nAPI Connection: Failed\nError: ${(error as Error).message}`,
          },
        ],
      };
    }
  },
);

async function main() {
  try {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    logger.info("Renpho MCP Server started successfully");
  } catch (error) {
    logger.error("Failed to start server", { error: (error as Error).message });
    process.exit(1);
  }
}

process.on("SIGTERM", () => {
  logger.info("Received SIGTERM, shutting down gracefully");
  process.exit(0);
});

process.on("SIGINT", () => {
  logger.info("Received SIGINT, shutting down gracefully");
  process.exit(0);
});

main().catch((error) => {
  logger.error("Unhandled error", { error: (error as Error).message });
  process.exit(1);
});
