> **Visual Local Dashboard (`MCPPulse`) Early Access ($19 One-Time, Zero Cloud Egress):** [Join the $0 Waitlist](https://buggavin.gumroad.com/l/MCPPulse)

# mcp-local-trace

A **100% local, zero-cloud stdio proxy, MCP observability server, and SQLite tracer** for Model Context Protocol (MCP).

1. **Zero-Code Stdio Proxy (`proxy` mode)**: Wrap *any* third-party or custom MCP server (Node, Python, Go, Rust) without touching its source code. Captures tool latency, `tools/list` schema token tax, schema drift (`sha256` diff), silent `isError: true` / empty responses, retry loops, and `stdout` pollution (with optional `--rescue-stdout`).
2. **Stdio MCP Server (`server` mode)**: Connect `mcp-local-trace` directly into Claude Code, Claude Desktop, or Cursor so your AI assistant can query its own token bills, schema bloat, failures, and protocol anomalies via 6 read-only MCP tools.
3. **Real-Time CLI & 3-Line TypeScript Wrapper**: Stream live calls with `watch`, inspect tables (`summary`, `schema`, `bloat`, `failures`, `loops`, `anomalies`, `export`), or wrap custom handlers directly in TypeScript.

## Why This Exists
When MCP servers run inside Claude Code, Cursor, or an internal agent:
1. **`stdout` pollution kills stdio servers**: One stray `console.log` or library banner breaks the JSON-RPC stream and makes the server silently stop responding.
2. **Hidden schema token tax**: Connecting 10–15 MCP servers silently burns 3,000–12,000+ context tokens on every single turn before you type anything.
3. **Silent failures & retry loops**: Tools return `isError: true` or empty `content: []` inside a 200 JSON-RPC result, causing the LLM to hallucinate or burn tokens retrying the same call.
4. **Cloud APM overkill**: Dedicated cloud MCP analytics start at €59+/mo and require sending proprietary payloads off your machine.

`mcp-local-trace` keeps every trace in a single local `mcp_trace.db` SQLite file (`WAL` mode, 0 bytes cloud egress) with automatic secret redaction (`sk-`, `ghp_`, `Bearer`, passwords -> `[REDACTED]`).

## 1. Zero-Code Stdio Proxy (Trace Any MCP Server)

Build once locally:

```bash
npm install
npm run build
```

Prefix *any* existing MCP server command in `claude_desktop_config.json`, `.cursor/mcp.json`, or Claude Code MCP settings with `node /path/to/mcp-local-trace/dist/cli.js proxy`:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "node",
      "args": [
        "/absolute/path/to/mcp-local-trace/dist/cli.js",
        "proxy",
        "--name", "filesystem",
        "--rescue-stdout",
        "--",
        "npx", "-y", "@modelcontextprotocol/server-filesystem", "/path/to/workspace"
      ],
      "env": {
        "MCP_TRACE_DB": "/absolute/path/to/mcp_trace.db"
      }
    }
  }
}
```

- **Zero server edits**: Works with Python (`uvx`/`python -u`), Node (`npx`), Go, and Rust MCP servers. Environment variables and `initialize` handshakes pass through verbatim.
- **`--rescue-stdout` (optional)**: Diverts non-JSON lines printed to `stdout` into `stderr` so stray `console.log` statements do not crash your MCP client, while still logging the exact offending line in SQLite.

## 2. Connect as an MCP Observability Server (6 Tools)

Add `mcp-local-trace` itself to your MCP client config so Claude Code / Cursor can inspect the same local SQLite database:

```json
{
  "mcpServers": {
    "mcp-local-trace": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-local-trace/dist/server.js"],
      "env": {
        "MCP_TRACE_DB": "/absolute/path/to/mcp_trace.db"
      }
    }
  }
}
```

### Exposed MCP Tools
- **`get_trace_summary`** — Per-server & per-tool call counts, error counts, silent empty responses, avg/max latency, req/res tokens, and estimated USD context cost (`MCP_INPUT_PRICE_PER_M`, default `$3/1M`).
- **`get_schema_overhead`** — Per-server tool count, per-turn `tools/list` schema token tax, cold-start latency (`startup_ms`), and `sha256` schema drift detection (catches unexpected tool edits or tool poisoning across updates).
- **`get_top_token_burners`** (`limit?`, `min_tokens?`) — Largest individual token-burning calls to isolate payload bloat.
- **`list_failed_calls`** (`limit?`, `tool?`) — Recent `jsonrpc_error`, `isError: true`, and `empty_response` calls with redacted errors.
- **`detect_retry_loops`** (`window_seconds?`, `min_repeats?`) — Flags clusters where an agent called the same tool repeatedly (e.g. >= 3 times within 120s).
- **`list_protocol_anomalies`** (`limit?`, `server?`) — Lists `stdout_pollution`, `slow_startup` (> 5s cold start), and unexpected `child_exit` crashes.

Example prompts in Claude Code / Cursor:
- *"Use `get_schema_overhead` to show which MCP servers are eating the most context tokens per turn."*
- *"Run `detect_retry_loops` and `list_protocol_anomalies` to see what went wrong in my last session."*

## 3. Terminal CLI & Live `watch` Stream

```bash
# Live tail of MCP calls, token bloat warnings, and stdout anomalies
node dist/cli.js watch ./mcp_trace.db

# Aggregated cost & latency summary
node dist/cli.js summary ./mcp_trace.db

# Audit tools/list schema token tax & schema drift
node dist/cli.js schema ./mcp_trace.db

# Inspect top token-burning calls (> 4,000 tokens), failures, retry loops, anomalies
node dist/cli.js bloat ./mcp_trace.db --min-tokens 4000
node dist/cli.js failures ./mcp_trace.db
node dist/cli.js loops ./mcp_trace.db
node dist/cli.js anomalies ./mcp_trace.db

# Full JSON report export
node dist/cli.js export ./mcp_trace.db --json
```

## 4. Optional: 3-Line TypeScript Wrapper

If you build your own TypeScript MCP server and want in-process tracing without the proxy:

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
    return { content: [{ type: "text", text: "result..." }] };
  })
);
```

## Free MIT Core vs. Upcoming Local Visual UI (`MCPPulse`)
- **`mcp-local-trace` (This Repo — Free & MIT Forever)**: Zero-code stdio proxy + 6-tool MCP observability server + SQLite tracer + real-time CLI.
- **`MCPPulse` Visual Dashboard (Validating Demand — $19 Early Bird / $29 One-Time)**: Local `localhost:4319` web UI with token-bloat heatmaps, JSON payload diffs, latency P95 charts, and error replay—100% offline, no recurring SaaS fees.
  - Want it? Drop your email & SDK preference (TypeScript / Python) on the **$0 Waitlist**: [https://buggavin.gumroad.com/l/MCPPulse](https://buggavin.gumroad.com/l/MCPPulse)

## Privacy Guarantee
- **0 bytes cloud egress.** No telemetry, no analytics beacons, no external HTTP requests. Everything stays in your local SQLite file.

## License
MIT
