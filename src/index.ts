import * as crypto from "node:crypto";
import Database from "better-sqlite3";
import {
  estimateCostUsd,
  estimateTokens,
  redactSecrets,
  truncatePreview,
} from "./redact.js";

export type FailureKind =
  | "jsonrpc_error"
  | "tool_is_error"
  | "empty_response"
  | "exception";

export type AnomalyKind =
  | "stdout_pollution"
  | "parse_error"
  | "child_exit"
  | "slow_startup";

export interface LocalTraceOptions {
  /** Path to local SQLite file. Defaults to "./mcp_trace.db" */
  dbPath?: string;
  /** Optional server identifier when tracing multiple MCP servers in one DB */
  serverName?: string;
}

export interface ToolCallSummary {
  server: string;
  tool: string;
  calls: number;
  errors: number;
  empty_responses: number;
  avg_ms: number;
  max_ms: number;
  total_req_tokens: number;
  total_res_tokens: number;
  total_est_tokens: number;
  est_cost_usd: number;
}

export interface ToolCallRecord {
  id: number;
  ts: string;
  server: string;
  tool: string;
  duration_ms: number;
  req_tokens: number;
  res_tokens: number;
  est_tokens: number;
  est_cost_usd: number;
  ok: number;
  failure_kind: FailureKind | null;
  error: string | null;
  args_preview: string | null;
  result_preview: string | null;
}

export interface SchemaSnapshotRecord {
  id: number;
  ts: string;
  server: string;
  tool_count: number;
  schema_tokens: number;
  schema_sha256: string;
  schema_changed: number;
  diff_summary: string | null;
  startup_ms: number | null;
}

export interface ProtocolAnomalyRecord {
  id: number;
  ts: string;
  server: string;
  kind: AnomalyKind;
  rescued: number;
  detail: string;
}

export interface RetryLoopAlert {
  server: string;
  tool: string;
  repeat_count: number;
  error_count: number;
  window_start: string;
  window_end: string;
  total_est_tokens: number;
}

export interface ProxyCallInput {
  server?: string;
  tool: string;
  durationMs: number;
  reqTokens: number;
  resTokens: number;
  ok: boolean;
  failureKind?: FailureKind | null;
  error?: string | null;
  argsPreview?: string | null;
  resultPreview?: string | null;
}

interface McpToolDescriptor {
  name?: string;
  description?: string;
  inputSchema?: unknown;
}

function ensureColumn(
  db: Database.Database,
  table: string,
  column: string,
  definition: string
): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function diffToolSchemas(
  prevTools: McpToolDescriptor[],
  nextTools: McpToolDescriptor[]
): string {
  const prevMap = new Map<string, string>();
  const nextMap = new Map<string, string>();

  for (const t of prevTools) {
    if (t.name) prevMap.set(t.name, JSON.stringify(t));
  }
  for (const t of nextTools) {
    if (t.name) nextMap.set(t.name, JSON.stringify(t));
  }

  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];

  for (const [name, serialized] of nextMap) {
    if (!prevMap.has(name)) {
      added.push(name);
    } else if (prevMap.get(name) !== serialized) {
      modified.push(name);
    }
  }
  for (const name of prevMap.keys()) {
    if (!nextMap.has(name)) {
      removed.push(name);
    }
  }

  const parts: string[] = [];
  if (added.length) parts.push(`+${added.length} added (${added.slice(0, 5).join(", ")})`);
  if (removed.length) parts.push(`-${removed.length} removed (${removed.slice(0, 5).join(", ")})`);
  if (modified.length) parts.push(`~${modified.length} modified (${modified.slice(0, 5).join(", ")})`);
  return parts.join("; ") || "schema changed";
}

export function createLocalTracer(options: LocalTraceOptions = {}) {
  const dbPath = options.dbPath ?? process.env.MCP_TRACE_DB ?? "./mcp_trace.db";
  const defaultServer = options.serverName ?? "default";
  const db = new Database(dbPath);

  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      server TEXT NOT NULL,
      tool TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      req_tokens INTEGER NOT NULL DEFAULT 0,
      res_tokens INTEGER NOT NULL DEFAULT 0,
      est_tokens INTEGER NOT NULL,
      est_cost_usd REAL NOT NULL DEFAULT 0,
      ok INTEGER NOT NULL,
      failure_kind TEXT,
      error TEXT,
      args_preview TEXT,
      result_preview TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_tool_calls_tool ON tool_calls(tool);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_ts ON tool_calls(ts);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_server ON tool_calls(server);

    CREATE TABLE IF NOT EXISTS schema_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      server TEXT NOT NULL,
      tool_count INTEGER NOT NULL,
      schema_tokens INTEGER NOT NULL,
      schema_sha256 TEXT NOT NULL,
      schema_changed INTEGER NOT NULL DEFAULT 0,
      diff_summary TEXT,
      tools_json TEXT NOT NULL,
      startup_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_schema_snapshots_server ON schema_snapshots(server);

    CREATE TABLE IF NOT EXISTS protocol_anomalies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      server TEXT NOT NULL,
      kind TEXT NOT NULL,
      rescued INTEGER NOT NULL DEFAULT 0,
      detail TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_protocol_anomalies_server ON protocol_anomalies(server);
  `);

  // Backward-compatible migrations for v0.1 / v0.2 databases
  ensureColumn(db, "tool_calls", "req_tokens", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "tool_calls", "res_tokens", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "tool_calls", "est_cost_usd", "REAL NOT NULL DEFAULT 0");
  ensureColumn(db, "tool_calls", "failure_kind", "TEXT");
  ensureColumn(db, "tool_calls", "args_preview", "TEXT");
  ensureColumn(db, "tool_calls", "result_preview", "TEXT");

  const insertCallStmt = db.prepare(`
    INSERT INTO tool_calls (
      ts, server, tool, duration_ms, req_tokens, res_tokens, est_tokens,
      est_cost_usd, ok, failure_kind, error, args_preview, result_preview
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertSchemaStmt = db.prepare(`
    INSERT INTO schema_snapshots (
      ts, server, tool_count, schema_tokens, schema_sha256,
      schema_changed, diff_summary, tools_json, startup_ms
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertAnomalyStmt = db.prepare(`
    INSERT INTO protocol_anomalies (ts, server, kind, rescued, detail)
    VALUES (?, ?, ?, ?, ?)
  `);

  function recordProxyCall(input: ProxyCallInput): void {
    const totalTokens = input.reqTokens + input.resTokens;
    const costUsd = estimateCostUsd(totalTokens);
    const cleanError = input.error ? redactSecrets(input.error).slice(0, 1000) : null;
    insertCallStmt.run(
      new Date().toISOString(),
      input.server ?? defaultServer,
      input.tool,
      Math.max(0, Math.round(input.durationMs)),
      Math.max(0, Math.round(input.reqTokens)),
      Math.max(0, Math.round(input.resTokens)),
      Math.max(0, Math.round(totalTokens)),
      costUsd,
      input.ok ? 1 : 0,
      input.failureKind ?? null,
      cleanError,
      input.argsPreview ?? null,
      input.resultPreview ?? null
    );
  }

  /**
   * Wrap any async MCP tool handler to log latency, estimated token size, and errors locally.
   */
  function wrapTool<TArgs extends unknown[], TResult>(
    toolName: string,
    handler: (...args: TArgs) => Promise<TResult>
  ): (...args: TArgs) => Promise<TResult> {
    return async (...args: TArgs): Promise<TResult> => {
      const start = performance.now();
      const reqTokens = estimateTokens(args);
      const argsPreview = truncatePreview(args, 300);
      try {
        const result = await handler(...args);
        const durationMs = Math.round(performance.now() - start);
        const resTokens = estimateTokens(result);
        const resultObj = result as { isError?: boolean; content?: unknown[] } | null;
        const isToolError = Boolean(resultObj && resultObj.isError === true);
        const isEmpty =
          !isToolError &&
          Boolean(
            resultObj &&
              Array.isArray(resultObj.content) &&
              resultObj.content.length === 0
          );

        recordProxyCall({
          server: defaultServer,
          tool: toolName,
          durationMs,
          reqTokens,
          resTokens,
          ok: !isToolError,
          failureKind: isToolError
            ? "tool_is_error"
            : isEmpty
              ? "empty_response"
              : null,
          error: isToolError ? truncatePreview(result, 500) : null,
          argsPreview,
          resultPreview: truncatePreview(result, 400),
        });
        return result;
      } catch (err: unknown) {
        const durationMs = Math.round(performance.now() - start);
        const message = err instanceof Error ? err.message : String(err);
        recordProxyCall({
          server: defaultServer,
          tool: toolName,
          durationMs,
          reqTokens,
          resTokens: 0,
          ok: false,
          failureKind: "exception",
          error: message,
          argsPreview,
          resultPreview: null,
        });
        throw err;
      }
    };
  }

  function recordSchemaSnapshot(
    server: string,
    tools: unknown[],
    startupMs?: number | null
  ): { schemaTokens: number; schemaChanged: boolean; diffSummary: string | null } {
    const serialized = JSON.stringify(tools);
    const schemaTokens = estimateTokens(serialized);
    const sha256 = crypto.createHash("sha256").update(serialized).digest("hex");

    const prev = db
      .prepare(
        `
        SELECT schema_sha256, tools_json
        FROM schema_snapshots
        WHERE server = ?
        ORDER BY id DESC
        LIMIT 1
      `
      )
      .get(server) as { schema_sha256: string; tools_json: string } | undefined;

    let schemaChanged = false;
    let diffSummary: string | null = null;
    if (prev && prev.schema_sha256 !== sha256) {
      schemaChanged = true;
      try {
        const prevTools = JSON.parse(prev.tools_json) as McpToolDescriptor[];
        diffSummary = diffToolSchemas(prevTools, tools as McpToolDescriptor[]);
      } catch {
        diffSummary = "schema hash changed";
      }
    }

    insertSchemaStmt.run(
      new Date().toISOString(),
      server,
      tools.length,
      schemaTokens,
      sha256,
      schemaChanged ? 1 : 0,
      diffSummary,
      serialized,
      startupMs ?? null
    );

    return { schemaTokens, schemaChanged, diffSummary };
  }

  function recordAnomaly(
    server: string,
    kind: AnomalyKind,
    detail: string,
    rescued = false
  ): void {
    insertAnomalyStmt.run(
      new Date().toISOString(),
      server,
      kind,
      rescued ? 1 : 0,
      redactSecrets(detail).slice(0, 1000)
    );
  }

  function getSummary(): ToolCallSummary[] {
    return db
      .prepare(
        `
        SELECT
          server,
          tool,
          COUNT(*) AS calls,
          SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS errors,
          SUM(CASE WHEN failure_kind = 'empty_response' THEN 1 ELSE 0 END) AS empty_responses,
          CAST(ROUND(AVG(duration_ms)) AS INTEGER) AS avg_ms,
          MAX(duration_ms) AS max_ms,
          SUM(req_tokens) AS total_req_tokens,
          SUM(res_tokens) AS total_res_tokens,
          SUM(est_tokens) AS total_est_tokens,
          ROUND(SUM(est_cost_usd), 5) AS est_cost_usd
        FROM tool_calls
        GROUP BY server, tool
        ORDER BY total_est_tokens DESC
      `
      )
      .all() as ToolCallSummary[];
  }

  function getSchemaOverhead(): SchemaSnapshotRecord[] {
    return db
      .prepare(
        `
        SELECT s.id, s.ts, s.server, s.tool_count, s.schema_tokens,
               s.schema_sha256, s.schema_changed, s.diff_summary, s.startup_ms
        FROM schema_snapshots s
        INNER JOIN (
          SELECT server, MAX(id) AS max_id
          FROM schema_snapshots
          GROUP BY server
        ) latest ON s.id = latest.max_id
        ORDER BY s.schema_tokens DESC
      `
      )
      .all() as SchemaSnapshotRecord[];
  }

  function getTopTokenBurners(limit = 10, minTokens = 0): ToolCallRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const safeMin = Math.max(0, Math.floor(minTokens));
    return db
      .prepare(
        `
        SELECT id, ts, server, tool, duration_ms, req_tokens, res_tokens,
               est_tokens, est_cost_usd, ok, failure_kind, error,
               args_preview, result_preview
        FROM tool_calls
        WHERE est_tokens >= ?
        ORDER BY est_tokens DESC, id DESC
        LIMIT ?
      `
      )
      .all(safeMin, safeLimit) as ToolCallRecord[];
  }

  function getFailedCalls(limit = 20, tool?: string): ToolCallRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    if (tool && tool.trim().length > 0) {
      return db
        .prepare(
          `
          SELECT id, ts, server, tool, duration_ms, req_tokens, res_tokens,
                 est_tokens, est_cost_usd, ok, failure_kind, error,
                 args_preview, result_preview
          FROM tool_calls
          WHERE (ok = 0 OR failure_kind = 'empty_response') AND tool = ?
          ORDER BY id DESC
          LIMIT ?
        `
        )
        .all(tool.trim(), safeLimit) as ToolCallRecord[];
    }
    return db
      .prepare(
        `
        SELECT id, ts, server, tool, duration_ms, req_tokens, res_tokens,
               est_tokens, est_cost_usd, ok, failure_kind, error,
               args_preview, result_preview
        FROM tool_calls
        WHERE ok = 0 OR failure_kind = 'empty_response'
        ORDER BY id DESC
        LIMIT ?
      `
      )
      .all(safeLimit) as ToolCallRecord[];
  }

  function detectRetryLoops(
    windowSeconds = 120,
    minRepeats = 3
  ): RetryLoopAlert[] {
    const safeWindowMs = Math.max(5, Math.min(3600, windowSeconds)) * 1000;
    const safeMin = Math.max(2, Math.min(50, Math.floor(minRepeats)));
    const rows = db
      .prepare(
        `
        SELECT id, ts, server, tool, est_tokens, ok
        FROM tool_calls
        ORDER BY id DESC
        LIMIT 500
      `
      )
      .all() as Array<{
      id: number;
      ts: string;
      server: string;
      tool: string;
      est_tokens: number;
      ok: number;
    }>;

    // Walk chronologically to detect clusters of repeated calls to the same (server, tool)
    const chrono = rows.reverse();
    const alerts: RetryLoopAlert[] = [];
    let cluster: typeof chrono = [];

    const flushCluster = () => {
      if (cluster.length >= safeMin) {
        const errorCount = cluster.filter((c) => c.ok === 0).length;
        const totalTokens = cluster.reduce((sum, c) => sum + c.est_tokens, 0);
        alerts.push({
          server: cluster[0].server,
          tool: cluster[0].tool,
          repeat_count: cluster.length,
          error_count: errorCount,
          window_start: cluster[0].ts,
          window_end: cluster[cluster.length - 1].ts,
          total_est_tokens: totalTokens,
        });
      }
      cluster = [];
    };

    for (const row of chrono) {
      if (cluster.length === 0) {
        cluster.push(row);
        continue;
      }
      const prev = cluster[cluster.length - 1];
      const deltaMs = Date.parse(row.ts) - Date.parse(prev.ts);
      if (
        row.server === prev.server &&
        row.tool === prev.tool &&
        Number.isFinite(deltaMs) &&
        deltaMs <= safeWindowMs
      ) {
        cluster.push(row);
      } else {
        flushCluster();
        cluster.push(row);
      }
    }
    flushCluster();

    return alerts.reverse();
  }

  function getAnomalies(limit = 30, server?: string): ProtocolAnomalyRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    if (server && server.trim().length > 0) {
      return db
        .prepare(
          `
          SELECT id, ts, server, kind, rescued, detail
          FROM protocol_anomalies
          WHERE server = ?
          ORDER BY id DESC
          LIMIT ?
        `
        )
        .all(server.trim(), safeLimit) as ProtocolAnomalyRecord[];
    }
    return db
      .prepare(
        `
        SELECT id, ts, server, kind, rescued, detail
        FROM protocol_anomalies
        ORDER BY id DESC
        LIMIT ?
      `
      )
      .all(safeLimit) as ProtocolAnomalyRecord[];
  }

  function getRecentCallsSince(lastId: number): ToolCallRecord[] {
    return db
      .prepare(
        `
        SELECT id, ts, server, tool, duration_ms, req_tokens, res_tokens,
               est_tokens, est_cost_usd, ok, failure_kind, error,
               args_preview, result_preview
        FROM tool_calls
        WHERE id > ?
        ORDER BY id ASC
        LIMIT 100
      `
      )
      .all(lastId) as ToolCallRecord[];
  }

  function getRecentAnomaliesSince(lastId: number): ProtocolAnomalyRecord[] {
    return db
      .prepare(
        `
        SELECT id, ts, server, kind, rescued, detail
        FROM protocol_anomalies
        WHERE id > ?
        ORDER BY id ASC
        LIMIT 100
      `
      )
      .all(lastId) as ProtocolAnomalyRecord[];
  }

  function getLatestIds(): { callId: number; anomalyId: number } {
    const c = db.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM tool_calls").get() as {
      max_id: number;
    };
    const a = db
      .prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM protocol_anomalies")
      .get() as { max_id: number };
    return { callId: c.max_id, anomalyId: a.max_id };
  }

  function exportAll() {
    return {
      dbPath,
      exportedAt: new Date().toISOString(),
      summary: getSummary(),
      schemaOverhead: getSchemaOverhead(),
      retryLoops: detectRetryLoops(),
      anomalies: getAnomalies(100),
      topTokenBurners: getTopTokenBurners(50),
      failedCalls: getFailedCalls(50),
    };
  }

  function close(): void {
    db.close();
  }

  return {
    wrapTool,
    recordProxyCall,
    recordSchemaSnapshot,
    recordAnomaly,
    getSummary,
    getSchemaOverhead,
    getTopTokenBurners,
    getFailedCalls,
    detectRetryLoops,
    getAnomalies,
    getRecentCallsSince,
    getRecentAnomaliesSince,
    getLatestIds,
    exportAll,
    close,
    dbPath,
  };
}
