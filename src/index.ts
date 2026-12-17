import Database from "better-sqlite3";

export interface LocalTraceOptions {
  /** Path to local SQLite file. Defaults to "./mcp_trace.db" */
  dbPath?: string;
  /** Optional server identifier when tracing multiple MCP servers in one DB */
  serverName?: string;
}

export interface ToolCallSummary {
  tool: string;
  calls: number;
  errors: number;
  avg_ms: number;
  max_ms: number;
  total_est_tokens: number;
}

export function createLocalTracer(options: LocalTraceOptions = {}) {
  const dbPath = options.dbPath ?? process.env.MCP_TRACE_DB ?? "./mcp_trace.db";
  const serverName = options.serverName ?? "default";
  const db = new Database(dbPath);

  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      server TEXT NOT NULL,
      tool TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      est_tokens INTEGER NOT NULL,
      ok INTEGER NOT NULL,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_tool_calls_tool ON tool_calls(tool);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_ts ON tool_calls(ts);
  `);

  const insertStmt = db.prepare(`
    INSERT INTO tool_calls (ts, server, tool, duration_ms, est_tokens, ok, error)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  function estimateTokens(value: unknown): number {
    try {
      const raw = typeof value === "string" ? value : JSON.stringify(value ?? "");
      return Math.ceil(raw.length / 4);
    } catch {
      return 0;
    }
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
      try {
        const result = await handler(...args);
        const durationMs = Math.round(performance.now() - start);
        const estTokens = estimateTokens(result);
        insertStmt.run(
          new Date().toISOString(),
          serverName,
          toolName,
          durationMs,
          estTokens,
          1,
          null
        );
        return result;
      } catch (err: unknown) {
        const durationMs = Math.round(performance.now() - start);
        const message = err instanceof Error ? err.message : String(err);
        insertStmt.run(
          new Date().toISOString(),
          serverName,
          toolName,
          durationMs,
          0,
          0,
          message.slice(0, 1000)
        );
        throw err;
      }
    };
  }

  function getSummary(): ToolCallSummary[] {
    return db
      .prepare(
        `
        SELECT
          tool,
          COUNT(*) AS calls,
          SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS errors,
          CAST(ROUND(AVG(duration_ms)) AS INTEGER) AS avg_ms,
          MAX(duration_ms) AS max_ms,
          SUM(est_tokens) AS total_est_tokens
        FROM tool_calls
        GROUP BY tool
        ORDER BY total_est_tokens DESC
      `
      )
      .all() as ToolCallSummary[];
  }

  function close(): void {
    db.close();
  }

  return { wrapTool, getSummary, close, dbPath };
}
