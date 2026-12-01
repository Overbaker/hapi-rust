import { createHmac, randomBytes } from 'node:crypto'
import type { AppBridgeStore } from './store'

/** Wire contract shared with AIRPortal (`POST /api/hub-sync/app-bridge-reviewers`). */
export const PORTAL_SYNC_SIGNATURE_PREFIX = 'air-portal-hub-sync/1'

export function portalSyncSignature(token: string, hubUrl: string, timestamp: number, nonce: string): string {
    return createHmac('sha256', Buffer.from(token, 'utf8'))
        .update(`${PORTAL_SYNC_SIGNATURE_PREFIX}\n${hubUrl}\n${timestamp}\n${nonce}`, 'utf8')
        .digest('hex')
}

export type PortalReviewerSyncOptions = {
    /** Portal endpoint, e.g. https://air-api.aedas.com/api/hub-sync/app-bridge-reviewers */
    url: string
    /** This hub's URL exactly as registered in the Portal. */
    hubUrl: string
    /** The hub's base CLI token: the Portal holds the same value and verifies the HMAC with it. */
    token: string
    store: AppBridgeStore
    fetch?: typeof fetch
    now?: () => number
    intervalMs?: number
    /** Minimum gap between on-demand refreshes (e.g. when the review page is opened). */
    minRefreshGapMs?: number
}

export type PortalReviewerStatus = {
    configured: true
    reviewers: string[]
    lastSyncAt: number | null
    lastError: string | null
}

const CACHE_KEY = 'portal_reviewers'
const REQUEST_TIMEOUT_MS = 10_000

/**
 * Pulls the list of MCP tool reviewers for this hub from AIRPortal. The Portal cannot reach
 * hubs (they are intranet-only), so the hub asks. The last good list is kept in the bridge
 * database: if the Portal is unreachable the hub keeps the previous reviewers instead of
 * locking everyone out.
 */
export class PortalReviewerSync {
    private reviewers: Set<string>
    private lastSyncAt: number | null
    private lastError: string | null = null
    private lastAttemptAt = 0
    private inFlight: Promise<void> | null = null
    private timer: ReturnType<typeof setInterval> | null = null
    private readonly now: () => number
    private readonly fetchImpl: typeof fetch

    constructor(private readonly options: PortalReviewerSyncOptions) {
        this.now = options.now ?? Date.now
        this.fetchImpl = options.fetch ?? fetch
        const cached = options.store.getKv(CACHE_KEY)
        let reviewers: string[] = []
        let syncedAt: number | null = null
        if (cached) {
            try {
                const parsed = JSON.parse(cached) as { reviewers?: unknown; syncedAt?: unknown }
                if (Array.isArray(parsed.reviewers)) reviewers = parsed.reviewers.filter((r): r is string => typeof r === 'string')
                if (typeof parsed.syncedAt === 'number') syncedAt = parsed.syncedAt
            } catch {
                // corrupt cache: start empty and refresh
            }
        }
        this.reviewers = new Set(reviewers)
        this.lastSyncAt = syncedAt
    }

    start(): void {
        void this.refresh()
        this.timer = setInterval(() => void this.refresh(), this.options.intervalMs ?? 5 * 60_000)
        this.timer.unref?.()
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer)
        this.timer = null
    }

    has(namespace: string): boolean {
        return this.reviewers.has(namespace)
    }

    status(): PortalReviewerStatus {
        return { configured: true, reviewers: [...this.reviewers].sort(), lastSyncAt: this.lastSyncAt, lastError: this.lastError }
    }

    /** On-demand refresh, at most once per minRefreshGapMs. */
    refreshIfStale(): Promise<void> {
        if (this.now() - this.lastAttemptAt < (this.options.minRefreshGapMs ?? 60_000)) {
            return this.inFlight ?? Promise.resolve()
        }
        return this.refresh()
    }

    refresh(): Promise<void> {
        if (this.inFlight) return this.inFlight
        this.lastAttemptAt = this.now()
        this.inFlight = this.fetchOnce().finally(() => {
            this.inFlight = null
        })
        return this.inFlight
    }

    private async fetchOnce(): Promise<void> {
        const timestamp = this.now()
        const nonce = randomBytes(16).toString('hex')
        const { hubUrl, token, url } = this.options
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
        try {
            const response = await this.fetchImpl(url, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-hub-signature': `v1=${portalSyncSignature(token, hubUrl, timestamp, nonce)}`
                },
                body: JSON.stringify({ hubUrl, timestamp, nonce }),
                signal: controller.signal
            })
            if (!response.ok) {
                this.lastError = response.status === 401
                    ? 'Portal refused this hub (is the hub URL registered with the same token?)'
                    : `Portal answered HTTP ${response.status}`
                return
            }
            const body = await response.json().catch(() => null) as { reviewers?: unknown } | null
            if (!body || !Array.isArray(body.reviewers) || !body.reviewers.every((r) => typeof r === 'string')) {
                this.lastError = 'Portal answer has an unexpected shape'
                return
            }
            this.reviewers = new Set(body.reviewers as string[])
            this.lastSyncAt = this.now()
            this.lastError = null
            this.options.store.setKv(CACHE_KEY, JSON.stringify({ reviewers: [...this.reviewers], syncedAt: this.lastSyncAt }))
        } catch (error) {
            this.lastError = error instanceof Error && error.name === 'AbortError'
                ? 'Portal did not answer in time'
                : `Portal unreachable: ${error instanceof Error ? error.message : String(error)}`
        } finally {
            clearTimeout(timeout)
        }
    }
}
