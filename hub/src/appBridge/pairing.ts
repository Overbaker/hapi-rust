import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import {
    APP_BRIDGE_PAIRING_TTL_MS,
    type AppBridgeApp,
    type AppBridgePairClaimResponse,
    type AppBridgePairStartResponse
} from '@hapi/protocol/appBridge'
import { constantTimeEquals } from '../utils/crypto'
import type { AppBridgeStore } from './store'

const MAX_PENDING_PAIRINGS = 500
const CONFIRM_ATTEMPTS_PER_WINDOW = 8
const CONFIRM_WINDOW_MS = 5 * 60_000

type Pairing = {
    id: string
    code: string
    claimSecretHash: string
    app: AppBridgeApp
    machineName: string
    expiresAt: number
    /** Set once a signed-in web user typed the code. */
    confirmed: { namespace: string; label: string } | null
}

export type PairConfirmResult =
    | { ok: true; app: AppBridgeApp; machineName: string }
    | { ok: false; reason: 'invalid_code' | 'rate_limited' }

export type PairClaimResult =
    | { ok: true; response: AppBridgePairClaimResponse }
    | { ok: false; reason: 'not_found' }

function hashSecret(secret: string): string {
    return createHash('sha256').update(secret).digest('hex')
}

/**
 * Pairing binds a workstation to a namespace without the user handling a
 * secret:
 *   1. plugin starts a pairing and shows a 6-digit code;
 *   2. the user types the code into the web app while signed in — that is
 *      what names the namespace;
 *   3. the plugin shows that account and the user confirms it there;
 *   4. only then is a token minted and handed to the plugin.
 * Step 3 keeps a guessed code from binding someone else's workstation to the
 * guesser's namespace.
 */
export class AppBridgePairings {
    private readonly byId = new Map<string, Pairing>()
    private readonly confirmAttempts = new Map<string, number[]>()

    constructor(
        private readonly store: AppBridgeStore,
        private readonly now: () => number = Date.now
    ) {}

    start(app: AppBridgeApp, machineName: string): AppBridgePairStartResponse | null {
        this.prune()
        if (this.byId.size >= MAX_PENDING_PAIRINGS) {
            return null
        }
        const claimSecret = randomBytes(32).toString('base64url')
        const pairing: Pairing = {
            id: randomUUID(),
            code: this.uniqueCode(),
            claimSecretHash: hashSecret(claimSecret),
            app,
            machineName,
            expiresAt: this.now() + APP_BRIDGE_PAIRING_TTL_MS,
            confirmed: null
        }
        this.byId.set(pairing.id, pairing)
        return { pairingId: pairing.id, code: pairing.code, claimSecret, expiresAt: pairing.expiresAt }
    }

    /** Web side: the signed-in user's namespace claims the code. */
    confirm(namespace: string, code: string, label: string): PairConfirmResult {
        this.prune()
        if (!this.allowConfirmAttempt(namespace)) {
            return { ok: false, reason: 'rate_limited' }
        }
        const pairing = [...this.byId.values()].find((entry) => entry.code === code && entry.confirmed === null)
        if (!pairing) {
            return { ok: false, reason: 'invalid_code' }
        }
        pairing.confirmed = { namespace, label }
        return { ok: true, app: pairing.app, machineName: pairing.machineName }
    }

    /** Plugin side: poll, then claim with `confirm` after the user accepted the account. */
    claim(pairingId: string, claimSecret: string, confirm: boolean): PairClaimResult {
        this.prune()
        const pairing = this.byId.get(pairingId)
        if (!pairing || !constantTimeEquals(hashSecret(claimSecret), pairing.claimSecretHash)) {
            return { ok: false, reason: 'not_found' }
        }
        if (!pairing.confirmed) {
            return { ok: true, response: { status: 'pending' } }
        }
        const { namespace, label } = pairing.confirmed
        if (!confirm) {
            return { ok: true, response: { status: 'awaiting_confirmation', account: namespace, label } }
        }
        this.byId.delete(pairingId)
        const { token } = this.store.createToken(namespace, label)
        return { ok: true, response: { status: 'paired', token, account: namespace, label } }
    }

    private uniqueCode(): string {
        for (;;) {
            const code = randomInt(0, 1_000_000).toString().padStart(6, '0')
            if (![...this.byId.values()].some((entry) => entry.code === code)) {
                return code
            }
        }
    }

    private allowConfirmAttempt(namespace: string): boolean {
        const now = this.now()
        const recent = (this.confirmAttempts.get(namespace) ?? []).filter((at) => now - at < CONFIRM_WINDOW_MS)
        if (recent.length >= CONFIRM_ATTEMPTS_PER_WINDOW) {
            this.confirmAttempts.set(namespace, recent)
            return false
        }
        recent.push(now)
        this.confirmAttempts.set(namespace, recent)
        return true
    }

    private prune(): void {
        const now = this.now()
        for (const [id, pairing] of this.byId) {
            if (pairing.expiresAt <= now) {
                this.byId.delete(id)
            }
        }
    }
}
