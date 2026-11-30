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
`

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

    getWriteEnabled(namespace: string, app: AppBridgeApp): boolean | null {
        const row = this.db.prepare(
            'SELECT write_enabled FROM app_bridge_settings WHERE namespace = ? AND app = ?'
        ).get(namespace, app) as { write_enabled: number } | null
        return row ? row.write_enabled === 1 : null
    }

    setWriteEnabled(namespace: string, app: AppBridgeApp, enabled: boolean): void {
        this.db.prepare(`
            INSERT INTO app_bridge_settings (namespace, app, write_enabled) VALUES (?, ?, ?)
            ON CONFLICT(namespace, app) DO UPDATE SET write_enabled = excluded.write_enabled
        `).run(namespace, app, enabled ? 1 : 0)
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

    countCalls(namespace: string): number {
        const row = this.db.prepare('SELECT COUNT(*) AS n FROM app_bridge_calls WHERE namespace = ?').get(namespace) as { n: number }
        return row.n
    }
}
