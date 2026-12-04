import { Database } from 'bun:sqlite'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { APP_BRIDGE_TOKEN_PREFIX, type AppBridgeApp } from '@hapi/protocol/appBridge'

/**
 * Bridge data lives in its own SQLite file next to the main database, so
 * adding or removing this feature never moves the main schema version (a hub
 * rollback keeps working).
 */
const SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS app_bridge_tokens (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        label TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_app_bridge_tokens_namespace
        ON app_bridge_tokens(namespace, created_at);
    CREATE TABLE IF NOT EXISTS app_bridge_settings (
        namespace TEXT NOT NULL,
        app TEXT NOT NULL,
        write_enabled INTEGER NOT NULL,
        script_enabled INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (namespace, app)
    );
    CREATE TABLE IF NOT EXISTS app_bridge_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        namespace TEXT NOT NULL,
        session_id TEXT NOT NULL,
        token_id TEXT NOT NULL,
        app TEXT NOT NULL,
        tool TEXT NOT NULL,
        ok INTEGER NOT NULL,
        error_code TEXT,
        duration_ms INTEGER NOT NULL,
        created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_app_bridge_calls_created ON app_bridge_calls(created_at);
    CREATE TABLE IF NOT EXISTS app_bridge_mcp_tools (
        server_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        title TEXT,
        description TEXT NOT NULL,
        input_schema TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        PRIMARY KEY (server_id, tool_name, fingerprint)
    );
    CREATE TABLE IF NOT EXISTS app_bridge_mcp_tool_reports (
        server_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        namespace TEXT NOT NULL,
        server_name TEXT NOT NULL,
        server_version TEXT NOT NULL,
        last_seen_at INTEGER NOT NULL,
        PRIMARY KEY (server_id, tool_name, fingerprint, namespace, server_name, server_version)
    );
    CREATE TABLE IF NOT EXISTS app_bridge_mcp_servers (
        server_id TEXT PRIMARY KEY,
        carry_over INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_bridge_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_bridge_mcp_reviews (
        server_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        status TEXT NOT NULL,
        tier TEXT,
        confirm_in_app INTEGER NOT NULL DEFAULT 0,
        reviewed_at INTEGER NOT NULL,
        reviewed_by TEXT NOT NULL,
        auto INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (server_id, tool_name, fingerprint)
    );
`

/** Caps that keep one paired workstation from flooding the review tables. */
const MAX_MCP_SERVER_IDS = 100
const MAX_MCP_TOOL_VERSIONS_PER_SERVER = 2_000

export type McpToolReview = {
    status: 'approved' | 'rejected'
    tier: 'read' | 'write' | 'script' | null
    confirmInApp: boolean
    reviewedAt: number
    reviewedBy: string
    /** Set by the hub's default (no reviewer decided this tool); absent or false for reviewer decisions. */
    auto?: boolean
}

export type StoredMcpToolVersion = {
    serverId: string
    toolName: string
    fingerprint: string
    title: string | null
    description: string
    inputSchema: Record<string, unknown>
    firstSeenAt: number
    lastSeenAt: number
    review: McpToolReview | null
    reports: Array<{ namespace: string; serverName: string; serverVersion: string }>
}

const CALL_RETENTION_MS = 30 * 24 * 60 * 60_000

export type StoredBridgeToken = {
    id: string
    namespace: string
    label: string
    createdAt: number
    lastSeenAt: number | null
}

type TokenRow = {
    id: string
    namespace: string
    label: string
    created_at: number
    last_seen_at: number | null
}

export type BridgeCallAudit = {
    namespace: string
    sessionId: string
    tokenId: string
    app: AppBridgeApp
    tool: string
    ok: boolean
    errorCode?: string
    durationMs: number
}

function toStored(row: TokenRow): StoredBridgeToken {
    return {
        id: row.id,
        namespace: row.namespace,
        label: row.label,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at
    }
}

export function hashBridgeToken(raw: string): string {
    return createHash('sha256').update(raw).digest('hex')
}

export class AppBridgeStore {
    private readonly db: Database

    constructor(path: string) {
        this.db = new Database(path, { create: true })
        this.db.exec('PRAGMA journal_mode = WAL')
        this.db.exec(SCHEMA_SQL)
        // Databases created before scripts existed lack the column (and cannot rely on the default above).
        const settingsColumns = this.db.prepare('PRAGMA table_info(app_bridge_settings)').all() as Array<{ name: string }>
        if (!settingsColumns.some((column) => column.name === 'script_enabled')) {
            this.db.exec('ALTER TABLE app_bridge_settings ADD COLUMN script_enabled INTEGER')
        }
        const reviewColumns = this.db.prepare('PRAGMA table_info(app_bridge_mcp_reviews)').all() as Array<{ name: string }>
        if (!reviewColumns.some((column) => column.name === 'auto')) {
            this.db.exec('ALTER TABLE app_bridge_mcp_reviews ADD COLUMN auto INTEGER NOT NULL DEFAULT 0')
        }
        this.db.prepare('DELETE FROM app_bridge_calls WHERE created_at < ?').run(Date.now() - CALL_RETENTION_MS)
    }

    close(): void {
        this.db.close()
    }

    /** Returns the raw token once; only its hash is stored. */
    createToken(namespace: string, label: string): { token: string; stored: StoredBridgeToken } {
        const token = APP_BRIDGE_TOKEN_PREFIX + randomBytes(32).toString('base64url')
        const stored: StoredBridgeToken = {
            id: randomUUID(),
            namespace,
            label,
            createdAt: Date.now(),
            lastSeenAt: null
        }
        this.db.prepare(
            'INSERT INTO app_bridge_tokens (id, namespace, label, token_hash, created_at) VALUES (?, ?, ?, ?, ?)'
        ).run(stored.id, namespace, label, hashBridgeToken(token), stored.createdAt)
        return { token, stored }
    }

    findActiveToken(raw: string): StoredBridgeToken | null {
        if (!raw.startsWith(APP_BRIDGE_TOKEN_PREFIX)) {
            return null
        }
        const row = this.db.prepare(
            'SELECT id, namespace, label, created_at, last_seen_at FROM app_bridge_tokens WHERE token_hash = ? AND revoked_at IS NULL'
        ).get(hashBridgeToken(raw)) as TokenRow | null
        return row ? toStored(row) : null
    }

    isTokenActive(id: string): boolean {
        return this.db.prepare('SELECT 1 FROM app_bridge_tokens WHERE id = ? AND revoked_at IS NULL').get(id) !== null
    }

    touchToken(id: string): void {
        this.db.prepare('UPDATE app_bridge_tokens SET last_seen_at = ? WHERE id = ?').run(Date.now(), id)
    }

    listTokens(namespace: string): StoredBridgeToken[] {
        const rows = this.db.prepare(
            'SELECT id, namespace, label, created_at, last_seen_at FROM app_bridge_tokens WHERE namespace = ? AND revoked_at IS NULL ORDER BY created_at'
        ).all(namespace) as TokenRow[]
        return rows.map(toStored)
    }

    /** Scoped by namespace so one tenant can never revoke another tenant's token. */
    revokeToken(namespace: string, id: string): boolean {
        const result = this.db.prepare(
            'UPDATE app_bridge_tokens SET revoked_at = ? WHERE id = ? AND namespace = ? AND revoked_at IS NULL'
        ).run(Date.now(), id, namespace)
        return result.changes > 0
    }

    /** null fields: the namespace never changed that switch. */
    getSettings(namespace: string, app: AppBridgeApp): { writeEnabled: boolean | null; scriptEnabled: boolean | null } {
        const row = this.db.prepare(
            'SELECT write_enabled, script_enabled FROM app_bridge_settings WHERE namespace = ? AND app = ?'
        ).get(namespace, app) as { write_enabled: number | null; script_enabled: number | null } | null
        return {
            writeEnabled: row?.write_enabled == null ? null : row.write_enabled === 1,
            scriptEnabled: row?.script_enabled == null ? null : row.script_enabled === 1
        }
    }

    setSettings(namespace: string, app: AppBridgeApp, values: { writeEnabled: boolean; scriptEnabled: boolean }): void {
        this.db.prepare(`
            INSERT INTO app_bridge_settings (namespace, app, write_enabled, script_enabled) VALUES (?, ?, ?, ?)
            ON CONFLICT(namespace, app) DO UPDATE SET
                write_enabled = excluded.write_enabled, script_enabled = excluded.script_enabled
        `).run(namespace, app, values.writeEnabled ? 1 : 0, values.scriptEnabled ? 1 : 0)
    }

    recordCall(audit: BridgeCallAudit): void {
        this.db.prepare(`
            INSERT INTO app_bridge_calls
                (namespace, session_id, token_id, app, tool, ok, error_code, duration_ms, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            audit.namespace,
            audit.sessionId,
            audit.tokenId,
            audit.app,
            audit.tool,
            audit.ok ? 1 : 0,
            audit.errorCode ?? null,
            audit.durationMs,
            Date.now()
        )
    }

    /**
     * Remember a tool version a workstation reported, so an admin can review it.
     * Returns false when the caps are reached (the version is then not stored and stays unusable).
     */
    recordMcpTool(input: {
        serverId: string
        serverName: string
        serverVersion: string
        namespace: string
        toolName: string
        fingerprint: string
        title: string | null
        description: string
        inputSchema: string
    }): boolean {
        const now = Date.now()
        const known = this.db.prepare(
            'SELECT 1 FROM app_bridge_mcp_tools WHERE server_id = ? AND tool_name = ? AND fingerprint = ?'
        ).get(input.serverId, input.toolName, input.fingerprint) !== null
        if (!known) {
            const servers = this.db.prepare('SELECT COUNT(DISTINCT server_id) AS n FROM app_bridge_mcp_tools').get() as { n: number }
            const serverKnown = this.db.prepare('SELECT 1 FROM app_bridge_mcp_tools WHERE server_id = ? LIMIT 1').get(input.serverId) !== null
            if (!serverKnown && servers.n >= MAX_MCP_SERVER_IDS) return false
            const versions = this.db.prepare('SELECT COUNT(*) AS n FROM app_bridge_mcp_tools WHERE server_id = ?').get(input.serverId) as { n: number }
            if (versions.n >= MAX_MCP_TOOL_VERSIONS_PER_SERVER) return false
            this.db.prepare(`
                INSERT INTO app_bridge_mcp_tools
                    (server_id, tool_name, fingerprint, title, description, input_schema, first_seen_at, last_seen_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).run(input.serverId, input.toolName, input.fingerprint, input.title, input.description, input.inputSchema, now, now)
        } else {
            this.db.prepare(
                'UPDATE app_bridge_mcp_tools SET last_seen_at = ? WHERE server_id = ? AND tool_name = ? AND fingerprint = ?'
            ).run(now, input.serverId, input.toolName, input.fingerprint)
        }
        this.db.prepare(`
            INSERT INTO app_bridge_mcp_tool_reports
                (server_id, tool_name, fingerprint, namespace, server_name, server_version, last_seen_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT DO UPDATE SET last_seen_at = excluded.last_seen_at
        `).run(input.serverId, input.toolName, input.fingerprint, input.namespace, input.serverName, input.serverVersion, now)
        return true
    }

    getMcpReview(serverId: string, toolName: string, fingerprint: string): McpToolReview | null {
        const row = this.db.prepare(`
            SELECT status, tier, confirm_in_app, reviewed_at, reviewed_by, auto FROM app_bridge_mcp_reviews
            WHERE server_id = ? AND tool_name = ? AND fingerprint = ?
        `).get(serverId, toolName, fingerprint) as {
            status: 'approved' | 'rejected'; tier: 'read' | 'write' | 'script' | null; confirm_in_app: number; reviewed_at: number; reviewed_by: string; auto: number
        } | null
        return row
            ? { status: row.status, tier: row.tier, confirmInApp: row.confirm_in_app === 1, reviewedAt: row.reviewed_at, reviewedBy: row.reviewed_by, auto: row.auto === 1 }
            : null
    }

    /** Only versions a workstation actually reported can be reviewed. */
    hasMcpTool(serverId: string, toolName: string, fingerprint: string): boolean {
        return this.db.prepare(
            'SELECT 1 FROM app_bridge_mcp_tools WHERE server_id = ? AND tool_name = ? AND fingerprint = ?'
        ).get(serverId, toolName, fingerprint) !== null
    }

    setMcpReview(serverId: string, toolName: string, fingerprint: string, review: McpToolReview): void {
        this.db.prepare(`
            INSERT INTO app_bridge_mcp_reviews
                (server_id, tool_name, fingerprint, status, tier, confirm_in_app, reviewed_at, reviewed_by, auto)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(server_id, tool_name, fingerprint) DO UPDATE SET
                status = excluded.status, tier = excluded.tier, confirm_in_app = excluded.confirm_in_app,
                reviewed_at = excluded.reviewed_at, reviewed_by = excluded.reviewed_by, auto = excluded.auto
        `).run(serverId, toolName, fingerprint, review.status, review.tier, review.confirmInApp ? 1 : 0, review.reviewedAt, review.reviewedBy, review.auto ? 1 : 0)
    }

    /** The most recent reviewer approval (not a hub default) of any version of this tool. */
    latestApprovedReview(serverId: string, toolName: string): McpToolReview | null {
        const row = this.db.prepare(`
            SELECT status, tier, confirm_in_app, reviewed_at, reviewed_by FROM app_bridge_mcp_reviews
            WHERE server_id = ? AND tool_name = ? AND status = 'approved' AND auto = 0 ORDER BY reviewed_at DESC LIMIT 1
        `).get(serverId, toolName) as {
            status: 'approved'; tier: McpToolReview['tier']; confirm_in_app: number; reviewed_at: number; reviewed_by: string
        } | null
        return row ? { status: row.status, tier: row.tier, confirmInApp: row.confirm_in_app === 1, reviewedAt: row.reviewed_at, reviewedBy: row.reviewed_by } : null
    }

    /** Whether a reviewer approved or rejected any version of this tool (hub defaults do not count). */
    hasReviewerDecision(serverId: string, toolName: string): boolean {
        return this.db.prepare(
            'SELECT 1 FROM app_bridge_mcp_reviews WHERE server_id = ? AND tool_name = ? AND auto = 0 LIMIT 1'
        ).get(serverId, toolName) !== null
    }

    getCarryOver(serverId: string): boolean {
        const row = this.db.prepare('SELECT carry_over FROM app_bridge_mcp_servers WHERE server_id = ?').get(serverId) as { carry_over: number } | null
        return row?.carry_over === 1
    }

    setCarryOver(serverId: string, enabled: boolean, by: string): void {
        this.db.prepare(`
            INSERT INTO app_bridge_mcp_servers (server_id, carry_over, updated_at, updated_by) VALUES (?, ?, ?, ?)
            ON CONFLICT(server_id) DO UPDATE SET carry_over = excluded.carry_over, updated_at = excluded.updated_at, updated_by = excluded.updated_by
        `).run(serverId, enabled ? 1 : 0, Date.now(), by)
    }

    /** Runs `fn` in one SQLite transaction. */
    transaction<T>(fn: () => T): T {
        return this.db.transaction(fn)()
    }

    clearMcpReview(serverId: string, toolName: string, fingerprint: string): void {
        this.db.prepare(
            'DELETE FROM app_bridge_mcp_reviews WHERE server_id = ? AND tool_name = ? AND fingerprint = ?'
        ).run(serverId, toolName, fingerprint)
    }

    listMcpTools(): StoredMcpToolVersion[] {
        const rows = this.db.prepare(`
            SELECT server_id, tool_name, fingerprint, title, description, input_schema, first_seen_at, last_seen_at
            FROM app_bridge_mcp_tools ORDER BY server_id, tool_name, last_seen_at DESC
        `).all() as Array<{
            server_id: string; tool_name: string; fingerprint: string; title: string | null; description: string
            input_schema: string; first_seen_at: number; last_seen_at: number
        }>
        const reports = this.db.prepare(`
            SELECT server_id, tool_name, fingerprint, namespace, server_name, server_version FROM app_bridge_mcp_tool_reports
        `).all() as Array<{ server_id: string; tool_name: string; fingerprint: string; namespace: string; server_name: string; server_version: string }>
        const key = (a: string, b: string, c: string) => `${a}\u0000${b}\u0000${c}`
        const byKey = new Map<string, StoredMcpToolVersion['reports']>()
        for (const report of reports) {
            const k = key(report.server_id, report.tool_name, report.fingerprint)
            const list = byKey.get(k) ?? []
            list.push({ namespace: report.namespace, serverName: report.server_name, serverVersion: report.server_version })
            byKey.set(k, list)
        }
        return rows.map((row) => {
            let inputSchema: Record<string, unknown> = {}
            try { inputSchema = JSON.parse(row.input_schema) as Record<string, unknown> } catch { /* stored by us; keep empty */ }
            return {
                serverId: row.server_id,
                toolName: row.tool_name,
                fingerprint: row.fingerprint,
                title: row.title,
                description: row.description,
                inputSchema,
                firstSeenAt: row.first_seen_at,
                lastSeenAt: row.last_seen_at,
                review: this.getMcpReview(row.server_id, row.tool_name, row.fingerprint),
                reports: byKey.get(key(row.server_id, row.tool_name, row.fingerprint)) ?? []
            }
        })
    }

    getKv(key: string): string | null {
        const row = this.db.prepare('SELECT value FROM app_bridge_kv WHERE key = ?').get(key) as { value: string } | null
        return row?.value ?? null
    }

    setKv(key: string, value: string): void {
        this.db.prepare('INSERT INTO app_bridge_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
    }

    countCalls(namespace: string): number {
        const row = this.db.prepare('SELECT COUNT(*) AS n FROM app_bridge_calls WHERE namespace = ?').get(namespace) as { n: number }
        return row.n
    }
}
