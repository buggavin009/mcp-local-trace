#!/usr/bin/env node
import { createLocalTracer } from "./index.js";
import { runStdioProxy } from "./proxy.js";
import { runMcpServer } from "./server.js";

function printHelp(): void {
  console.log(`mcp-local-trace v0.3.0 — Zero-cloud MCP stdio proxy, observability MCP server & CLI

Usage:
  mcp-local-trace proxy [--name <server>] [--db <path>] [--rescue-stdout] -- <cmd> [args...]
  mcp-local-trace server [dbPath]
  mcp-local-trace summary [dbPath]
  mcp-local-trace schema [dbPath]
  mcp-local-trace bloat [dbPath] [--limit 10] [--min-tokens 4000]
  mcp-local-trace failures [dbPath] [--limit 20] [--tool <name>]
  mcp-local-trace loops [dbPath] [--window 120] [--min-repeats 3]
  mcp-local-trace anomalies [dbPath] [--limit 30]
  mcp-local-trace watch [dbPath]
  mcp-local-trace export [dbPath] [--json]
`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

function getPositionalDb(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token.startsWith("--")) {
      if (
        ["--db", "--limit", "--min-tokens", "--tool", "--window", "--min-repeats", "--server"].includes(
          token
        )
      ) {
        i++;
      }
      continue;
    }
    return token;
  }
  return getFlagValue(args, "--db") ?? process.env.MCP_TRACE_DB ?? "./mcp_trace.db";
}

const rawArgs = process.argv.slice(2);
const sub = rawArgs[0];

if (!sub || sub === "-h" || sub === "--help") {
  if (!sub) {
    // Default quick summary when invoked with no arguments
    const dbPath = process.env.MCP_TRACE_DB ?? "./mcp_trace.db";
    const tracer = createLocalTracer({ dbPath });
    const rows = tracer.getSummary();
    tracer.close();
    if (rows.length === 0) {
      printHelp();
      console.log(`No MCP tool calls recorded yet in ${dbPath}.`);
      process.exit(0);
    }
    console.log(`\nMCP Local Trace Summary (${dbPath}):\n`);
    console.table(rows);
    process.exit(0);
  }
  printHelp();
  process.exit(0);
}

if (sub === "proxy") {
  const sepIdx = rawArgs.indexOf("--");
  if (sepIdx === -1 || sepIdx + 1 >= rawArgs.length) {
    console.error(
      "Usage: mcp-local-trace proxy [--name <server>] [--db <path>] [--rescue-stdout] -- <command> [args...]"
    );
    process.exit(1);
  }
  const proxyFlags = rawArgs.slice(1, sepIdx);
  const childCmd = rawArgs[sepIdx + 1];
  const childArgs = rawArgs.slice(sepIdx + 2);
  const serverName = getFlagValue(proxyFlags, "--name") ?? childCmd;
  const dbPath = getFlagValue(proxyFlags, "--db") ?? process.env.MCP_TRACE_DB;
  const rescueStdout = proxyFlags.includes("--rescue-stdout");

  runStdioProxy({
    serverName,
    dbPath,
    rescueStdout,
    command: childCmd,
    args: childArgs,
  });
} else if (sub === "server") {
  runMcpServer(rawArgs[1]);
} else if (sub === "schema") {
  const dbPath = getPositionalDb(rawArgs.slice(1));
  const tracer = createLocalTracer({ dbPath });
  const rows = tracer.getSchemaOverhead();
  tracer.close();
  if (rows.length === 0) {
    console.log(`No tools/list schema snapshots recorded yet in ${dbPath}.`);
    process.exit(0);
  }
  const total = rows.reduce((s, r) => s + r.schema_tokens, 0);
  console.log(`\nMCP Schema Token Tax (${dbPath}) — Total: ~${total} tokens/turn:\n`);
  console.table(
    rows.map((r) => ({
      server: r.server,
      tools: r.tool_count,
      schema_tokens: r.schema_tokens,
      startup_ms: r.startup_ms ?? "-",
      drifted: r.schema_changed ? "YES" : "no",
      diff: r.diff_summary ?? "-",
    }))
  );
} else if (sub === "bloat") {
  const rest = rawArgs.slice(1);
  const dbPath = getPositionalDb(rest);
  const limit = Number(getFlagValue(rest, "--limit") ?? 10);
  const minTokens = Number(getFlagValue(rest, "--min-tokens") ?? 0);
  const tracer = createLocalTracer({ dbPath });
  const rows = tracer.getTopTokenBurners(limit, minTokens);
  tracer.close();
  if (rows.length === 0) {
    console.log(`No calls matching min_tokens >= ${minTokens} in ${dbPath}.`);
    process.exit(0);
  }
  console.log(`\nTop Token-Burning MCP Calls (${dbPath}):\n`);
  console.table(
    rows.map((r) => ({
      id: r.id,
      server: r.server,
      tool: r.tool,
      est_tokens: r.est_tokens,
      est_cost_usd: r.est_cost_usd,
      duration_ms: r.duration_ms,
      ts: r.ts,
    }))
  );
} else if (sub === "failures") {
  const rest = rawArgs.slice(1);
  const dbPath = getPositionalDb(rest);
  const limit = Number(getFlagValue(rest, "--limit") ?? 20);
  const tool = getFlagValue(rest, "--tool");
  const tracer = createLocalTracer({ dbPath });
  const rows = tracer.getFailedCalls(limit, tool);
  tracer.close();
  if (rows.length === 0) {
    console.log(`No failed or silent-empty MCP calls recorded in ${dbPath}.`);
    process.exit(0);
  }
  console.log(`\nFailed & Silent-Empty MCP Calls (${dbPath}):\n`);
  console.table(
    rows.map((r) => ({
      id: r.id,
      server: r.server,
      tool: r.tool,
      kind: r.failure_kind ?? "error",
      duration_ms: r.duration_ms,
      error: (r.error ?? "").slice(0, 80),
      ts: r.ts,
    }))
  );
} else if (sub === "loops") {
  const rest = rawArgs.slice(1);
  const dbPath = getPositionalDb(rest);
  const windowSec = Number(getFlagValue(rest, "--window") ?? 120);
  const minRepeats = Number(getFlagValue(rest, "--min-repeats") ?? 3);
  const tracer = createLocalTracer({ dbPath });
  const alerts = tracer.detectRetryLoops(windowSec, minRepeats);
  tracer.close();
  if (alerts.length === 0) {
    console.log(`No retry loops (>= ${minRepeats} repeats within ${windowSec}s) found in ${dbPath}.`);
    process.exit(0);
  }
  console.log(`\nDetected Agent Retry Loops (${dbPath}):\n`);
  console.table(alerts);
} else if (sub === "anomalies") {
  const rest = rawArgs.slice(1);
  const dbPath = getPositionalDb(rest);
  const limit = Number(getFlagValue(rest, "--limit") ?? 30);
  const server = getFlagValue(rest, "--server");
  const tracer = createLocalTracer({ dbPath });
  const rows = tracer.getAnomalies(limit, server);
  tracer.close();
  if (rows.length === 0) {
    console.log(`No protocol anomalies (stdout pollution / crashes) recorded in ${dbPath}.`);
    process.exit(0);
  }
  console.log(`\nProtocol Anomalies (${dbPath}):\n`);
  console.table(
    rows.map((r) => ({
      id: r.id,
      server: r.server,
      kind: r.kind,
      rescued: r.rescued ? "YES" : "no",
      detail: r.detail.slice(0, 90),
      ts: r.ts,
    }))
  );
} else if (sub === "watch") {
  const dbPath = getPositionalDb(rawArgs.slice(1));
  const tracer = createLocalTracer({ dbPath });
  let { callId, anomalyId } = tracer.getLatestIds();
  console.log(`Watching ${dbPath} for live MCP calls & anomalies (Ctrl+C to stop)...\n`);

  const timer = setInterval(() => {
    const newCalls = tracer.getRecentCallsSince(callId);
    for (const c of newCalls) {
      callId = c.id;
      const status =
        c.ok === 0
          ? `ERR:${c.failure_kind ?? "fail"}`
          : c.failure_kind === "empty_response"
            ? "WARN:empty"
            : c.est_tokens >= 4000
              ? "BLOAT"
              : "OK";
      console.log(
        `[${c.ts.slice(11, 19)}] [${status}] ${c.server}/${c.tool}  ${c.duration_ms}ms  ~${c.est_tokens} tok ($${c.est_cost_usd.toFixed(5)})${c.error ? `  | ${c.error.slice(0, 80)}` : ""}`
      );
    }

    const newAnomalies = tracer.getRecentAnomaliesSince(anomalyId);
    for (const a of newAnomalies) {
      anomalyId = a.id;
      console.log(
        `[${a.ts.slice(11, 19)}] [ANOMALY:${a.kind}${a.rescued ? " rescued" : ""}] ${a.server}  | ${a.detail.slice(0, 100)}`
      );
    }
  }, 500);

  const stop = () => {
    clearInterval(timer);
    tracer.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
} else if (sub === "export") {
  const dbPath = getPositionalDb(rawArgs.slice(1));
  const tracer = createLocalTracer({ dbPath });
  const payload = tracer.exportAll();
  tracer.close();
  console.log(JSON.stringify(payload, null, 2));
} else {
  // Backward-compatible: `mcp-local-trace summary [dbPath]` or `mcp-local-trace ./mcp_trace.db`
  const dbPath = sub === "summary" ? getPositionalDb(rawArgs.slice(1)) : sub;
  const tracer = createLocalTracer({ dbPath });
  const rows = tracer.getSummary();
  tracer.close();
  if (rows.length === 0) {
    console.log(`No MCP tool calls recorded yet in ${dbPath}.`);
    process.exit(0);
  }
  console.log(`\nMCP Local Trace Summary (${dbPath}):\n`);
  console.table(rows);
}
