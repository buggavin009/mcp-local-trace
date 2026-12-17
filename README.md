> **Visual Local Dashboard (`MCPPulse`) Early Access ($19 One-Time, Zero Cloud Egress):** [Join the $0 Waitlist](https://buggavin.gumroad.com/l/MCPPulse)

# mcp-local-trace

A **100% local, zero-cloud SQLite tracer** for Model Context Protocol (MCP) servers.

Drop in 3 lines of TypeScript to catch **silent tool timeouts**, **hidden errors**, and **token-bloating JSON payloads**—without paying €59–€199/mo for cloud telemetry or sending proprietary payloads to third-party servers.

## Why This Exists
When a custom MCP server is wired into Claude Code, Cursor, or an internal agent:
1. A tool fails or times out, and the LLM quietly hallucinates around it.
2. One unfiltered JSON response silently dumps 15,000+ tokens into every subsequent turn.
3. Dedicated cloud MCP analytics jump to €59+/mo after 100 sessions, and enterprise APMs (Datadog/Grafana) are overkill for local/indie servers.

`mcp-local-trace` keeps every trace on your machine in a single `mcp_trace.db` SQLite file (`WAL` mode, near-zero overhead).

## Quickstart (3 Lines)

```bash
npm install mcp-local-trace
```

Wrap any MCP tool handler in your TypeScript server (`@modelcontextprotocol/sdk`):

```ts
import { createLocalTracer } from "mcp-local-trace";

const tracer = createLocalTracer({
  dbPath: "./mcp_trace.db",
  serverName: "my-mcp-server",
});

server.tool(
  "search_docs",
  { query: z.string() },
  tracer.wrapTool("search_docs", async ({ query }) => {
    // your existing tool logic
    return { content: [{ type: "text", text: "result..." }] };
  })
);
```

## Inspect Token Hogs & Errors in Your Terminal

```bash
npx mcp-local-trace ./mcp_trace.db
```

Example output:

```text
MCP Local Trace Summary (./mcp_trace.db):
┌─────────┬──────────────────┬───────┬────────┬────────┬────────┬──────────────────┐
│ (index) │ tool             │ calls │ errors │ avg_ms │ max_ms │ total_est_tokens │
├─────────┼──────────────────┼───────┼────────┼────────┼────────┼──────────────────┤
│ 0       │ 'read_repo_tree' │ 42    │ 0      │ 128    │ 410    │ 622440           │
│ 1       │ 'db_query'       │ 19    │ 4      │ 1420   │ 5002   │ 18200            │
└─────────┴──────────────────┴───────┴────────┴────────┴────────┴──────────────────┘
```

## Free MIT Core vs. Upcoming Local Visual UI (`MCPPulse`)
- **`mcp-local-trace` (This Repo — Free & MIT Forever)**: Local SQLite tracing wrapper + CLI summary table.
- **`MCPPulse` Visual Dashboard (Validating Demand — $19 Early Bird / $29 One-Time)**: Local `localhost:4319` web UI with token-bloat heatmaps, JSON payload diffs, latency P95 charts, and error replay—100% offline, no recurring SaaS fees.
  - Want it? Drop your email & SDK preference (TypeScript / Python) on the **$0 Waitlist**: [https://buggavin.gumroad.com/l/MCPPulse](https://buggavin.gumroad.com/l/MCPPulse)

## Privacy Guarantee
- **0 bytes cloud egress.** No telemetry, no analytics beacons, no external HTTP requests. Everything stays in your local SQLite file.

## License
MIT
