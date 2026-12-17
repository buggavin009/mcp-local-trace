#!/usr/bin/env node
import { createLocalTracer } from "./index.js";

const dbPath = process.argv[2] ?? process.env.MCP_TRACE_DB ?? "./mcp_trace.db";
const tracer = createLocalTracer({ dbPath });
const rows = tracer.getSummary();
tracer.close();

if (rows.length === 0) {
  console.log(`No MCP tool calls recorded yet in ${dbPath}.`);
  process.exit(0);
}

console.log(`\nMCP Local Trace Summary (${dbPath}):\n`);
console.table(rows);
