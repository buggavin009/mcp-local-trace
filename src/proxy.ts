import { spawn } from "node:child_process";
import * as readline from "node:readline";
import { createLocalTracer, FailureKind } from "./index.js";
import { estimateTokens, truncatePreview } from "./redact.js";

export interface ProxyOptions {
  serverName: string;
  dbPath?: string;
  rescueStdout?: boolean;
  command: string;
  args: string[];
}

interface PendingRequest {
  method: string;
  tool?: string;
  start: number;
  reqTokens: number;
  argsPreview: string | null;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

function isEmptyToolResult(result: Record<string, unknown> | undefined): boolean {
  if (!result) return true;
  const content = result.content;
  if (!Array.isArray(content)) return false;
  if (content.length === 0) return true;
  return content.every((item) => {
    if (!item || typeof item !== "object") return false;
    const obj = item as Record<string, unknown>;
    return obj.type === "text" && typeof obj.text === "string" && obj.text.trim() === "";
  });
}

export function runStdioProxy(options: ProxyOptions): void {
  const tracer = createLocalTracer({
    dbPath: options.dbPath,
    serverName: options.serverName,
  });

  const spawnStart = performance.now();
  let startupMs: number | null = null;
  const pending = new Map<string, PendingRequest>();

  const child = spawn(options.command, options.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
    shell: false,
  });

  // Always pass child stderr straight through to host stderr
  child.stderr.on("data", (chunk: Buffer) => {
    process.stderr.write(chunk);
  });

  // Client -> Child (verbatim forwarding + lightweight request tracking)
  const clientRl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  clientRl.on("line", (line: string) => {
    if (child.stdin.writable) {
      child.stdin.write(`${line}\n`);
    }
    const trimmed = line.trim();
    if (!trimmed) return;

    try {
      const msg = JSON.parse(trimmed) as JsonRpcMessage;
      if (msg.id !== undefined && msg.id !== null && typeof msg.method === "string") {
        const key = String(msg.id);
        if (msg.method === "tools/call") {
          const toolName =
            typeof msg.params?.name === "string" ? msg.params.name : "unknown_tool";
          const toolArgs = msg.params?.arguments;
          pending.set(key, {
            method: msg.method,
            tool: toolName,
            start: performance.now(),
            reqTokens: estimateTokens(toolArgs),
            argsPreview: truncatePreview(toolArgs, 300),
          });
        } else if (
          msg.method === "initialize" ||
          msg.method === "tools/list" ||
          msg.method === "server/discover"
        ) {
          pending.set(key, {
            method: msg.method,
            start: performance.now(),
            reqTokens: estimateTokens(msg.params),
            argsPreview: null,
          });
        }
      }
    } catch {
      // Never break client traffic if a non-JSON line arrives on stdin
    }
  });

  // Child -> Client (verbatim forwarding + stdout pollution detection & optional rescue)
  const childRl = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
  });

  childRl.on("line", (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) {
      process.stdout.write(`${line}\n`);
      return;
    }

    let parsed: JsonRpcMessage | null = null;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      // Non-JSON line on stdout is the #1 cause of stdio MCP disconnects
      const rescued = Boolean(options.rescueStdout);
      tracer.recordAnomaly(
        options.serverName,
        "stdout_pollution",
        trimmed,
        rescued
      );
      if (rescued) {
        process.stderr.write(`[mcp-local-trace rescued stdout] ${line}\n`);
      } else {
        process.stdout.write(`${line}\n`);
      }
      return;
    }

    // Valid JSON-RPC: forward immediately with zero artificial delay
    process.stdout.write(`${line}\n`);

    if (parsed.id === undefined || parsed.id === null) return;
    const key = String(parsed.id);
    const req = pending.get(key);
    if (!req) return;
    pending.delete(key);

    const durationMs = Math.round(performance.now() - req.start);

    if (req.method === "initialize" || req.method === "server/discover") {
      if (startupMs === null) {
        startupMs = Math.round(performance.now() - spawnStart);
        if (startupMs > 5000) {
          tracer.recordAnomaly(
            options.serverName,
            "slow_startup",
            `Cold start took ${startupMs}ms before ${req.method} completed`
          );
        }
      }
      // 2026-07-28 server/discover may include tools inline
      if (Array.isArray(parsed.result?.tools)) {
        tracer.recordSchemaSnapshot(
          options.serverName,
          parsed.result.tools as unknown[],
          startupMs
        );
      }
      return;
    }

    if (req.method === "tools/list") {
      if (Array.isArray(parsed.result?.tools)) {
        tracer.recordSchemaSnapshot(
          options.serverName,
          parsed.result.tools as unknown[],
          startupMs
        );
      }
      return;
    }

    if (req.method === "tools/call") {
      const resTokens = estimateTokens(parsed.result ?? parsed.error);
      let ok = true;
      let failureKind: FailureKind | null = null;
      let errorMsg: string | null = null;

      if (parsed.error) {
        ok = false;
        failureKind = "jsonrpc_error";
        errorMsg = `[${parsed.error.code ?? "ERR"}] ${parsed.error.message ?? "Unknown JSON-RPC error"}`;
      } else if (parsed.result && parsed.result.isError === true) {
        ok = false;
        failureKind = "tool_is_error";
        errorMsg = truncatePreview(parsed.result.content ?? parsed.result, 500);
      } else if (isEmptyToolResult(parsed.result)) {
        failureKind = "empty_response";
      }

      tracer.recordProxyCall({
        server: options.serverName,
        tool: req.tool ?? "unknown_tool",
        durationMs,
        reqTokens: req.reqTokens,
        resTokens,
        ok,
        failureKind,
        error: errorMsg,
        argsPreview: req.argsPreview,
        resultPreview: truncatePreview(parsed.result ?? parsed.error, 400),
      });
    }
  });

  child.on("error", (err: Error) => {
    tracer.recordAnomaly(
      options.serverName,
      "child_exit",
      `Failed to spawn "${options.command}": ${err.message}`
    );
    process.stderr.write(`[mcp-local-trace] Spawn error: ${err.message}\n`);
    tracer.close();
    process.exit(1);
  });

  child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
    if (code && code !== 0) {
      tracer.recordAnomaly(
        options.serverName,
        "child_exit",
        `Upstream exited with code ${code}${signal ? ` (signal ${signal})` : ""}`
      );
    }
    tracer.close();
    process.exit(code ?? 0);
  });

  const forwardSignal = (sig: NodeJS.Signals) => {
    if (!child.killed) {
      child.kill(sig);
    }
  };

  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));
  clientRl.on("close", () => {
    if (child.stdin.writable) {
      child.stdin.end();
    }
  });
}
