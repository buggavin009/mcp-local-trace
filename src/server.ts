#!/usr/bin/env node
import * as readline from "node:readline";
import { createLocalTracer } from "./index.js";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = {
  name: "mcp-local-trace",
  version: "0.3.0",
};

const TOOLS = [
  {
    name: "get_trace_summary",
    description:
      "Return aggregated call counts, error counts, silent empty-response counts, avg/max latency (ms), request/response tokens, and estimated USD context cost per MCP server and tool.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_schema_overhead",
    description:
      "Return each proxied MCP server's tool count, per-turn tools/list schema token tax, cold-start latency (startup_ms), and whether its tool schema drifted or changed since the previous session (useful for spotting context bloat and tool poisoning).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_top_token_burners",
    description:
      "List individual MCP tool invocations with the highest estimated token footprint (default >= 0; pass min_tokens: 4000 to isolate severe payload bloat).",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          description: "Maximum number of rows to return (1-100, default 10).",
          minimum: 1,
          maximum: 100,
        },
        min_tokens: {
          type: "integer",
          description:
            "Only include calls with at least this many estimated tokens (default 0).",
          minimum: 0,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_failed_calls",
    description:
      "List recent failed, timed-out, isError:true, or silent empty-response MCP tool calls with redacted error details and latency.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          description: "Maximum number of failed calls to return (1-100, default 20).",
          minimum: 1,
          maximum: 100,
        },
        tool: {
          type: "string",
          description: "Optional exact MCP tool name to filter errors by.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "detect_retry_loops",
    description:
      "Detect agent retry loops where the same MCP tool was invoked repeatedly within a short window (e.g. >= 3 consecutive calls within 120s), along with total wasted tokens.",
    inputSchema: {
      type: "object",
      properties: {
        window_seconds: {
          type: "integer",
          description: "Max seconds between consecutive calls to count as a loop (5-3600, default 120).",
          minimum: 5,
          maximum: 3600,
        },
        min_repeats: {
          type: "integer",
          description: "Minimum consecutive calls to trigger a loop alert (2-50, default 3).",
          minimum: 2,
          maximum: 50,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_protocol_anomalies",
    description:
      "List stdio protocol anomalies such as stdout_pollution (stray console.log/print lines that crash MCP clients), slow_startup (>5s cold starts), and unexpected child_exit events.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          description: "Maximum number of anomalies to return (1-100, default 30).",
          minimum: 1,
          maximum: 100,
        },
        server: {
          type: "string",
          description: "Optional server name filter.",
        },
      },
      additionalProperties: false,
    },
  },
];

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export function runMcpServer(dbPathArg?: string): void {
  const dbPath = dbPathArg ?? process.env.MCP_TRACE_DB ?? "./mcp_trace.db";
  const tracer = createLocalTracer({ dbPath });

  function sendMessage(payload: Record<string, unknown>): void {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  function sendResult(id: string | number | null, result: unknown): void {
    sendMessage({ jsonrpc: "2.0", id, result });
  }

  function sendError(id: string | number | null, code: number, message: string): void {
    sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
  }

  function handleToolCall(
    name: string,
    args: Record<string, unknown> = {}
  ): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
    try {
      if (name === "get_trace_summary") {
        const summary = tracer.getSummary();
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ dbPath: tracer.dbPath, tools: summary }, null, 2),
            },
          ],
        };
      }

      if (name === "get_schema_overhead") {
        const servers = tracer.getSchemaOverhead();
        const totalSchemaTokens = servers.reduce((s, x) => s + x.schema_tokens, 0);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  dbPath: tracer.dbPath,
                  total_schema_tokens_per_turn: totalSchemaTokens,
                  servers,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      if (name === "get_top_token_burners") {
        const limit = typeof args.limit === "number" ? args.limit : 10;
        const minTokens = typeof args.min_tokens === "number" ? args.min_tokens : 0;
        const calls = tracer.getTopTokenBurners(limit, minTokens);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ dbPath: tracer.dbPath, calls }, null, 2),
            },
          ],
        };
      }

      if (name === "list_failed_calls") {
        const limit = typeof args.limit === "number" ? args.limit : 20;
        const tool = typeof args.tool === "string" ? args.tool : undefined;
        const failures = tracer.getFailedCalls(limit, tool);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ dbPath: tracer.dbPath, failures }, null, 2),
            },
          ],
        };
      }

      if (name === "detect_retry_loops") {
        const windowSeconds =
          typeof args.window_seconds === "number" ? args.window_seconds : 120;
        const minRepeats =
          typeof args.min_repeats === "number" ? args.min_repeats : 3;
        const loops = tracer.detectRetryLoops(windowSeconds, minRepeats);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ dbPath: tracer.dbPath, loops }, null, 2),
            },
          ],
        };
      }

      if (name === "list_protocol_anomalies") {
        const limit = typeof args.limit === "number" ? args.limit : 30;
        const server = typeof args.server === "string" ? args.server : undefined;
        const anomalies = tracer.getAnomalies(limit, server);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ dbPath: tracer.dbPath, anomalies }, null, 2),
            },
          ],
        };
      }

      return {
        isError: true,
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: "text", text: `Error executing ${name}: ${message}` }],
      };
    }
  }

  function handleRequest(req: JsonRpcRequest): void {
    const { id, method, params } = req;
    if (!method) {
      if (id !== undefined) {
        sendError(id, -32600, "Invalid Request: missing method");
      }
      return;
    }

    // JSON-RPC notifications have no id and must not produce a response
    if (id === undefined) {
      return;
    }

    switch (method) {
      case "initialize":
        sendResult(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
        return;
      case "ping":
        sendResult(id, {});
        return;
      case "tools/list":
        sendResult(id, { tools: TOOLS });
        return;
      case "tools/call": {
        const toolName = typeof params?.name === "string" ? params.name : "";
        const toolArgs =
          params?.arguments && typeof params.arguments === "object"
            ? (params.arguments as Record<string, unknown>)
            : {};
        if (!toolName) {
          sendError(id, -32602, "Invalid params: missing tool name");
          return;
        }
        sendResult(id, handleToolCall(toolName, toolArgs));
        return;
      }
      default:
        sendError(id, -32601, `Method not found: ${method}`);
    }
  }

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as JsonRpcRequest;
      handleRequest(parsed);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      sendError(null, -32700, `Parse error: ${message}`);
    }
  });

  function shutdown(): void {
    tracer.close();
    process.exit(0);
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  rl.on("close", shutdown);
}

// Allow running directly via `node dist/server.js [dbPath]`
const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith("server.js") ||
    process.argv[1].endsWith("mcp-local-trace-server"));

if (isDirectRun) {
  runMcpServer(process.argv[2]);
}
