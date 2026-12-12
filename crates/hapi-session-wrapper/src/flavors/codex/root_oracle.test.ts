import { it, mock } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { tmpdir } from 'node:os'
import * as generatedImages from '../../../../../cli/src/modules/common/generatedImages'

// Runs root-level scenarios from stdin through the TypeScript root and its
// notification chain. App-server notifications arrive one per macrotask, as
// socket messages do; replays stop where they await real I/O (an alias
// save, an image read, a rollout read), and each stop delivers its scenario
// actions before the I/O completes.
if (process.env.HAPI_RUST_CODEX_ROOT_ORACLE === '1') {
    const cli = '../../../../../cli/src'
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    const macrotask = () => new Promise((resolve) => setImmediate(resolve))
    let replaying = 0
    let ctx
    let client

    class FakeClient {
        initialized = false
        notify
        children = []
        loaded = []
        hold
        held = new Map()
        setNotificationHandler(handler) {
            this.notify = handler
        }
        setTransportAbandonedHandler() {}
        setServerRequestHandler() {}
        async connect() {}
        async initialize() {
            this.initialized = true
            return {}
        }
        isInitialized() {
            return this.initialized
        }
        async disconnect() {
            this.initialized = false
        }
        request(method, params = {}) {
            const result = structuredClone(this.reply(method, params))
            if (this.hold === method) {
                this.hold = undefined
                return new Promise((resolve) => this.held.set(method, () => resolve(result)))
            }
            return new Promise((resolve) => setImmediate(() => resolve(result)))
        }
        reply(method, p) {
            if (method === 'thread/read' || method === 'thread/resume') {
                const child = this.children.find((thread) => thread.id === p.threadId) ?? {}
                return {
                    model: 'mock',
                    collaborationMode: { mode: 'default' },
                    thread: { id: p.threadId, turns: [], ...child }
                }
            }
            if (method === 'thread/list') return { data: this.children }
            if (method === 'thread/loaded/list') return { data: this.loaded }
            if (method === 'thread/queue/list') return { data: [] }
            return {}
        }
    }
    mock.module(`${cli}/codex/codexAppServerClient`, () => ({
        CodexAppServerClient: class {
            constructor() {
                return client
            }
        },
        isIndeterminateError: () => false,
        readSelectedCodexVersion: async () => null
    }))
    mock.module(`${cli}/codex/utils/buildHapiMcpBridge`, () => ({
        buildHapiMcpBridge: async () => ({ mcpServers: {}, server: { stop() {} } })
    }))
    const registerImage = generatedImages.registerGeneratedImageFromPath
    mock.module(`${cli}/modules/common/generatedImages`, () => ({
        ...generatedImages,
        registerGeneratedImageFromPath: async (args) => {
            const replay = replaying > 0
            const image = await registerImage(args)
            if (replay) await stop()
            return image
        }
    }))
    const { SharedCodexRoot } = await import(`${cli}/codex/shared/root`)
    const { SharedCodexProjection } = await import(`${cli}/codex/shared/projection`)
    const { CodexCompactionSummaryLookup } = await import(`${cli}/codex/utils/codexCompactionSummary`)

    const project = SharedCodexProjection.prototype.project
    SharedCodexProjection.prototype.project = function (...args) {
        if (!args[3]) return project.apply(this, args)
        replaying++
        try {
            return project.apply(this, args)
        } finally {
            replaying--
        }
    }
    const find = CodexCompactionSummaryLookup.prototype.find
    CodexCompactionSummaryLookup.prototype.find = function (thread, turnId, itemId, options) {
        const path = thread?.path
        if (
            options?.attempts === 1 &&
            thread?.id === this.threadId &&
            typeof path === 'string' &&
            path &&
            isAbsolute(path) &&
            turnId &&
            itemId
        ) {
            return stop().then(() => find.call(this, thread, turnId, itemId, options))
        }
        return find.call(this, thread, turnId, itemId, options)
    }

    const at = (value) => JSON.parse(JSON.stringify(value).replaceAll('$DIR', ctx.dir))
    async function act([kind, ...args]) {
        if (kind === 'live') {
            await macrotask()
            ctx.delivered++
            client.notify(args[0], at(args[1]))
        } else if (kind === 'append') appendFileSync(join(ctx.dir, args[0]), args[1])
        else throw Error(`Unknown action ${kind}`)
    }
    /** Waits until every delivered notification finished, unless the chain
     * waits for a held reply or for the replay I/O this stop holds. */
    async function quiesce(stalled = false) {
        while (ctx.delivered > ctx.finished && !stalled && !ctx.behind && !client.held.size) {
            await macrotask()
        }
    }
    async function stop() {
        const actions = ctx.stops[ctx.reached++] ?? []
        const stalled = ctx.delivered > ctx.finished
        ctx.gate = true
        for (const action of actions) await act(action)
        await quiesce(stalled)
        ctx.gate = false
        ctx.behind = false
    }
    function instrument(root) {
        const queue = root.queue
        const save = queue.save.bind(queue)
        queue.save = () => {
            const replay = replaying > 0
            if (!replay && ctx.gate) ctx.behind = true
            const written = save()
            if (!replay) return written
            const gated = written.then(() => stop())
            queue.writes = gated
            return gated
        }
        const notification = root.notification.bind(root)
        root.notification = async (...args) => {
            try {
                return await notification(...args)
            } finally {
                ctx.finished++
            }
        }
    }
    function session(dir, rows) {
        let metadata = { path: dir, host: 'test', flavor: 'codex' }
        let state = {}
        const row = (value) => rows.push(JSON.parse(JSON.stringify(value)))
        return {
            sessionId: 's',
            hubArchived: false,
            getMetadata: () => metadata,
            updateMetadata: (update) => {
                metadata = update(metadata)
            },
            updateAgentState: (update) => {
                state = update(state)
            },
            keepAlive() {},
            onUserMessage() {},
            onCancelQueuedMessage() {},
            onRetryQueuedMessage() {},
            onReconnect() {},
            on() {},
            rpcHandlerManager: { registerHandler() {} },
            sendSessionEvent: (body) => row(['event', body]),
            sendAgentMessage: (body, id) => row(['agent', id, body]),
            sendUserMessage: (text, _meta, id) => {
                if (text) row(['user', id, text])
            },
            emitSessionReady() {},
            emitMessagesConsumed() {},
            emitSteerIndeterminate() {},
            syncNativeQueuedMessage() {},
            setSteerDeliveryState() {},
            sendSessionDeath() {},
            async flush() {},
            async flushMetadata() {
                return true
            },
            close() {}
        }
    }
    async function run(scenario) {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-root-oracle-'))
        ctx = { dir, stops: [], reached: 0, delivered: 0, finished: 0, gate: false, behind: false }
        try {
            for (const [name, content] of Object.entries(scenario.files ?? {})) {
                writeFileSync(join(dir, name), content === 'png' ? png : content)
            }
            if (scenario.ledger) writeFileSync(join(dir, 's.queue.json'), JSON.stringify(scenario.ledger))
            const rows = []
            const fake = session(dir, rows)
            client = new FakeClient()
            const attached = scenario.attached ?? false
            const root = new SharedCodexRoot(
                { session: fake, sessionInfo: { agentState: {} }, workingDirectory: dir },
                {
                    directory: dir,
                    generation: 'gen',
                    endpoint: 'mock',
                    settingsFor: () => undefined,
                    create: async () => {
                        throw Error('Unexpected root creation')
                    },
                    attached,
                    end: async () => {}
                }
            )
            await root.prepare()
            await root.bind(scenario.root, { model: 'mock', thread: { turns: [] } }, attached)
            instrument(root)
            const base = rows.length
            const stops = []
            const marks = []
            for (const step of scenario.steps) {
                ctx.stops = step.stops ?? []
                ctx.reached = 0
                if (step.set) Object.assign(client, at(step.set))
                if (step.hold) client.hold = step.hold
                if (step.release) {
                    for (const release of client.held.values()) release()
                    client.held.clear()
                }
                for (const live of step.lives ?? []) await act(['live', ...live])
                if (step.replay) {
                    const projection =
                        step.replay === root.threadId ? root.projection : root.children.get(step.replay)
                    if (!projection) throw Error(`No projection for ${step.replay}`)
                    await root.projectHistory(projection, at(step.snapshot), step.lifecycle ?? true)
                }
                if (step.children) await root.refreshChildren(true)
                await quiesce()
                stops.push(ctx.reached)
                marks.push(rows.length - base)
            }
            if (client.held.size) throw Error('A held reply was never released')
            await root.close(false)
            const metadata = fake.getMetadata()
            return {
                oracle: scenario.name,
                rows: rows.slice(base),
                stops,
                marks,
                metadata: {
                    name: metadata.name ?? null,
                    conversationHistoryPoints: metadata.conversationHistoryPoints ?? null,
                    conversationHistoryTurns: metadata.conversationHistoryTurns ?? null
                }
            }
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    }

    it('runs the root scenarios', async () => {
        for (const scenario of JSON.parse(readFileSync(0, 'utf8'))) {
            writeSync(1, JSON.stringify(await run(scenario)) + '\n')
        }
    })
}
