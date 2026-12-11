import { describe, it, expect, mock, afterAll } from 'bun:test'
import { mkdtempSync, readFileSync, readSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AgentStateSchema } from '../../../../../cli/src/api/types'
import { codexPlanProposalId } from '../../../../../cli/src/codex/shared/plan'
import { SharedCodexProjection as TypeScriptProjection } from '../../../../../cli/src/codex/shared/projection'
import * as generatedImages from '../../../../../cli/src/modules/common/generatedImages'
import { extractNotifySummary } from '../../../../../shared/src/messages'

if (process.env.HAPI_RUST_CODEX_MODELS === '1') {
    let next = 0
    function call(id, op, ...args) {
        writeSync(1, JSON.stringify([id, op, args]) + '\n')
        const chunks = []
        const buf = Buffer.alloc(8192)
        do {
            const n = readSync(0, buf)
            if (!n) throw Error('Rust model driver closed')
            chunks.push(Buffer.from(buf.subarray(0, n)))
        } while (chunks.at(-1).at(-1) !== 10)
        return JSON.parse(Buffer.concat(chunks).toString())
    }
    const lost = Symbol()
    class Model {
        id = ++next
        waits = new Map()
        constructor(
            public session,
            thread = '',
            parent?,
            generation = ''
        ) {
            this.run(
                'new',
                thread,
                parent,
                session.getMetadata?.(),
                session.getMetadata?.()?.codexSessionId,
                generation
            )
        }
        run(op, ...args) {
            const { result, effects, error } = call(this.id, op, ...args)
            for (const [type, ...params] of effects) {
                if (type.startsWith('update')) this.session[type]((v) => this.run('apply', params[0], v))
                else if (type === 'waitStart') this.waits.set(params[1], this.wait?.(params[0]))
                else if (type === 'waitEnd') {
                    this.waits.get(params[1])?.(Date.now())
                    this.waits.delete(params[1])
                } else if (type === 'observe') this.observe?.(...params)
                else if (type === 'sendUserMessage')
                    this.session.sendUserMessage(params[0], undefined, params[2])
                else this.session[type]?.(...params)
            }
            if (error) throw Error(error)
            return result
        }
    }
    class Projection extends Model {
        constructor(
            session,
            public thread,
            public committed,
            public parent,
            public readSummary,
            public observe
        ) {
            super(session, thread, parent)
        }
        turnFor(id) {
            return this.run('turnFor', id) ?? undefined
        }
        reset() {
            this.run('reset')
        }
        resetAfterHubReconnect() {
            this.run('hubReset')
        }
        seedFreshUsage() {
            this.run('seed')
        }
        beginUserWait(at) {
            const n = this.run('beginWait', at)
            return (end) => this.run('endWait', n, end)
        }
        aliasId(item) {
            if (!this.parent && item?.type === 'userMessage')
                return (
                    item.clientId ??
                    item.clientUserMessageId ??
                    (item.id ? `codex:${this.thread}:user:${item.id}` : null)
                )
        }
        async notification(method, p, model, at = Date.now()) {
            const id = ['item/started', 'item/completed'].includes(method) && this.aliasId(p.item)
            const aliases = id ? [await this.committed(id, p.item.content)] : []
            const args = [method, p, model, at, aliases, this.session.getMetadata?.()]
            if (method === 'item/completed' && p.item?.type === 'contextCompaction' && this.readSummary)
                args.push(await this.readSummary())
            this.run('notify', ...args)
        }
        async history(thread, replayChildLifecycle = true) {
            const rev = this.run('titleRevision')
            let step = this.run('historyBegin', thread, rev, replayChildLifecycle, this.session.getMetadata?.())
            while (step) {
                let alias = null
                let error
                // TypeScript makes a step's sends without awaiting between them.
                if (!step.sent) {
                    if (step.alias) {
                        try {
                            alias = (await this.committed(...step.alias)) ?? null
                        } catch (e) {
                            error = String(e?.message ?? e)
                        }
                    } else await undefined
                    this.yielded?.()
                }
                step = this.run('historyResume', step.token, alias, this.session.getMetadata?.(), error)
            }
        }
    }
    class Permissions extends Model {
        constructor(
            session,
            public client,
            gen,
            asyncAnswer,
            public wait
        ) {
            super(session, '', undefined, gen)
            session.rpcHandlerManager.registerHandler('permission', async (reply) => {
                if (await asyncAnswer?.(reply)) return
                const r = this.run('permReply', reply)
                if (r.interrupt) await client.request('turn/interrupt', r.interrupt)
                else client.respond(r.id, r.response)
            })
        }
        receive(request) {
            const r = this.run('receive', request)
            if (r) this.client.respond(r.id, r.response)
        }
        resolved(...args) {
            this.run('resolved', ...args)
        }
        close() {
            this.run('permClose')
        }
    }
    class Questions extends Model {
        constructor(
            session,
            public submit,
            completed
        ) {
            super(session)
            this.run('restoreQuestions', completed ?? {})
        }
        history(...args) {
            this.run('qHistory', ...args)
        }
        observeItem(...args) {
            this.run('observe', ...args)
        }
        async answer(reply) {
            const r = this.run('qAnswer', reply)
            if (Array.isArray(r)) {
                try {
                    await this.submit(...r)
                } catch (e) {
                    this.run('submitFailed', reply.id, !!e[lost])
                    throw e
                }
                return true
            }
            return r
        }
        close() {
            this.run('qClose')
        }
    }
    const env = {
        describe,
        it,
        expect,
        vi: {
            fn: mock,
            waitFor: async (f) => {
                for (let i = 0; i < 100; i++) {
                    try {
                        return f()
                    } catch (e) {
                        if (i === 99) throw e
                        await Bun.sleep(5)
                    }
                }
            }
        },
        mkdtemp,
        writeFile,
        rm,
        join,
        tmpdir,
        SharedCodexProjection: Projection,
        SharedCodexPermissions: Permissions,
        SharedCodexAsyncQuestions: Questions,
        AgentStateSchema,
        codexPlanProposalId,
        extractNotifySummary,
        inputText: (i) => call(0, 'inputText', i).result,
        asyncQuestionsForItem: (...args) => call(0, 'questions', ...args).result,
        INDETERMINATE_SYMBOL: lost
    }
    for (const name of ['projection', 'projection.title', 'projection.child-history', 'permissions', 'asyncQuestions']) {
        const suite = readFileSync('../../cli/src/codex/shared/' + name + '.test.ts', 'utf8').replace(
            /^import .*$/gm,
            ''
        )
        const body = new Bun.Transpiler({ loader: 'ts' }).transformSync(suite)
        new Function(...Object.keys(env), body)(...Object.values(env))
    }

    const media = mkdtempSync(join(tmpdir(), 'hapi-codex-replay-'))
    afterAll(() => rmSync(media, { recursive: true, force: true }))
    const picture = join(media, 'picture.png')
    writeFileSync(picture, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))
    const pictures = [picture, join(media, 'missing.png')]
    let imageAwait = () => {}
    const registerImage = generatedImages.registerGeneratedImageFromPath
    mock.module('../../../../../cli/src/modules/common/generatedImages', () => ({
        ...generatedImages,
        registerGeneratedImageFromPath: async (args) => {
            const image = await registerImage(args)
            imageAwait()
            return image
        }
    }))
    const random = (seed) => () => {
        seed = (seed + 0x6d2b79f5) | 0
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    function scenario(seed) {
        const rand = random(seed)
        const pick = (xs) => xs[Math.floor(rand() * xs.length)]
        const root = rand() < 0.4
        const thread = root ? 'root' : 'child'
        const kinds = [
            'agentMessage',
            'commandExecution',
            'plan',
            'questions',
            'imageGeneration',
            'imageView',
            'contextCompaction',
            ...(root ? ['userMessage', 'title', 'title'] : [])
        ]
        const settled = () => (rand() < 0.5 ? { status: 'completed' } : {})
        const item = (type, id) =>
            type === 'agentMessage'
                ? { id, type, text: `answer ${id}`, ...settled() }
                : type === 'questions'
                  ? { id, type: 'agentMessage', delivery: 'async', questions: [{ title: `one ${id}` }, { title: `two ${id}` }] }
                  : type === 'imageGeneration'
                    ? { id, type, savedPath: pick(pictures), ...settled() }
                    : type === 'imageView'
                      ? { id, type, path: pick(pictures), ...settled() }
                      : type === 'contextCompaction'
                        ? { id, type, ...settled() }
                        : type === 'commandExecution'
                  ? { id, type, command: 'ls', exitCode: rand() < 0.8 ? 0 : 1 }
                  : type === 'plan'
                    ? { id, type, text: `plan ${id}` }
                    : type === 'userMessage'
                      ? {
                            id,
                            type,
                            ...(rand() < 0.3 ? { clientId: 'batch' } : {}),
                            content: [{ type: 'text', text: `ask ${id}` }]
                        }
                      : {
                            id,
                            type: 'mcpToolCall',
                            server: 'hapi',
                            tool: 'change_title',
                            arguments: { title: `Title ${id}` },
                            result: { Ok: {} },
                            status: 'completed'
                        }
        const turns = Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, t) => {
            const status = pick(['completed', 'failed', 'interrupted', 'inProgress'])
            return {
                id: `t${t + 1}`,
                status,
                ...(rand() < 0.3 ? { startedAt: 100 + t } : {}),
                ...(status !== 'inProgress' && rand() < 0.4 ? { completedAt: 110 + t } : {}),
                items: Array.from({ length: Math.floor(rand() * 4) }, (_, i) => item(pick(kinds), `t${t + 1}-${i}`))
            }
        })
        const items = turns.flatMap((t) => t.items.map((i) => i.id))
        const asks = turns.flatMap((t) => t.items.filter((i) => i.delivery === 'async').map((i) => i.id))
        // Same, older and newer turns than the snapshot's latest.
        const turn = () => pick([turns.at(-1).id, turns[0].id, 't9'])
        const live = () => {
            const kind = pick(
                root ? ['item', 'title', 'started', 'error', 'questions'] : ['item', 'started', 'completed', 'error', 'questions']
            )
            if (kind === 'item')
                return [
                    'item/completed',
                    {
                        threadId: thread,
                        turnId: turn(),
                        item: { id: pick([...items, 'live']), type: 'agentMessage', text: 'live answer' }
                    }
                ]
            if (kind === 'title')
                return ['item/completed', { threadId: thread, turnId: turn(), item: item('title', `rename-${seed}`) }]
            if (kind === 'questions')
                return [
                    'item/completed',
                    {
                        threadId: thread,
                        turnId: turn(),
                        item: {
                            id: pick(asks.length ? asks : [...items, 'live']),
                            type: 'agentMessage',
                            delivery: 'async',
                            questions: [{ title: 'revised one' }, { title: 'revised two' }]
                        }
                    }
                ]
            if (kind === 'started')
                return [
                    'turn/started',
                    {
                        threadId: thread,
                        turn: { id: turn(), status: 'inProgress', ...(rand() < 0.5 ? { startedAt: 101 } : {}) }
                    }
                ]
            if (kind === 'completed')
                return [
                    'turn/completed',
                    {
                        threadId: thread,
                        turn: {
                            id: turn(),
                            status: pick(['completed', 'failed', 'interrupted']),
                            ...(rand() < 0.5 ? { completedAt: 102 } : {})
                        }
                    }
                ]
            return ['error', { threadId: thread, turnId: turn(), error: { message: 'boom' }, willRetry: false }]
        }
        const metadata = {
            ...(rand() < 0.2 ? { name: 'Named' } : {}),
            ...(rand() < 0.1 ? { codexLegacyTurns: { root: ['t1'], [thread]: ['t1'] } } : {})
        }
        const prior = Array.from({ length: Math.floor(rand() * 3) }, live)
        return {
            thread,
            parent: root ? undefined : 'root',
            snapshot: { id: thread, turns },
            metadata,
            prior,
            inject: live()
        }
    }
    const members = (id) =>
        id === 'batch'
            ? [
                  { id: 'orig', input: [{ type: 'text', text: 'accepted' }] },
                  { id: 'batch', input: [{ type: 'text', text: 'batch' }] }
              ]
            : undefined
    function host(log, metadata, hook = () => {}) {
        return {
            getMetadata: () => metadata,
            updateMetadata: (f) => {
                metadata = f(metadata)
                log.push(['metadata', metadata])
            },
            sendAgentMessage: (body, id) => {
                log.push(['agent', id, body])
                hook('send')
            },
            sendUserMessage: (text, _, id) => {
                log.push(['user', id, text])
                hook('send')
            },
            sendSessionEvent: (event) => {
                log.push(['event', event])
                hook('send')
            }
        }
    }
    // Both projections report each await of history() through `hook`: the
    // TypeScript one where an awaited alias, compaction summary, image or
    // project() call resolves, the Rust model where its replay token resumes.
    function attach(kind, s, session, hook = () => {}) {
        imageAwait = kind === 'ts' ? () => hook('await') : () => {}
        if (kind === 'rust') {
            const projection = new Projection(session, s.thread, async (id) => members(id), s.parent)
            projection.yielded = () => hook('await')
            return projection
        }
        const projection = new TypeScriptProjection(
            session,
            s.thread,
            async (id) => {
                await null
                hook('await')
                return members(id)
            },
            s.parent
        )
        const summaries = projection.compactionSummaries
        const find = summaries.find.bind(summaries)
        summaries.find = async (...args) => {
            const found = await find(...args)
            if (args[3]?.attempts === 1) hook('await')
            return found
        }
        const project = projection.project
        projection.project = async function (...args) {
            await project.apply(this, args)
            if (args[3]) hook('await')
        }
        return projection
    }
    async function schedule(kind, s, at = {}) {
        const log = []
        const counts = { await: 0, send: 0 }
        const boundaries = []
        let replaying = false
        let pending
        let projection
        const inject = () => {
            pending = projection.notification(...s.inject, undefined, 7)
        }
        const hook = (type) => {
            if (!replaying) return
            const n = counts[type]++
            if (type === 'await') boundaries.push(counts.send)
            if (type === at.type && n === at.n) inject()
        }
        const session = host(log, { ...s.metadata }, hook)
        projection = attach(kind, s, session, hook)
        for (const [method, params] of s.prior) await projection.notification(method, params, undefined, 5)
        if (at.type === 'before') inject()
        await pending
        replaying = true
        await projection.history(s.snapshot)
        replaying = false
        boundaries.push(counts.send)
        if (at.type === 'after') inject()
        await pending
        return {
            log: JSON.parse(JSON.stringify(log)),
            metadata: session.getMetadata(),
            awaits: counts.await,
            boundaries
        }
    }
    describe('resumable history replay', () => {
        it('matches TypeScript wherever live work lands in a suspended replay', async () => {
            for (let seed = 1; seed <= 60; seed++) {
                const s = scenario(seed)
                const ts = await schedule('ts', s)
                // Same rows, same await points, same sends between them.
                expect({ seed, ...(await schedule('rust', s)) }).toEqual({ seed, ...ts })
                // Live work can run at every await and in every send's callback.
                const points = [
                    { type: 'before' },
                    ...Array.from({ length: ts.awaits }, (_, n) => ({ type: 'await', n })),
                    ...Array.from({ length: ts.boundaries.at(-1) }, (_, n) => ({ type: 'send', n })),
                    { type: 'after' }
                ]
                for (const at of points) {
                    const expected = await schedule('ts', s, at)
                    expect({ seed, at, ...(await schedule('rust', s, at)) }).toEqual({ seed, at, ...expected })
                }
            }
        }, 120_000)
        it('applies live work from a send callback before the sends after it', async () => {
            const ask = (second) => ({
                id: 'ask',
                type: 'agentMessage',
                delivery: 'async',
                questions: [{ title: 'one' }, { title: second }]
            })
            const s = {
                thread: 'root',
                snapshot: { id: 'root', turns: [{ id: 't1', status: 'inProgress', items: [ask('partial')] }] },
                metadata: {},
                prior: [],
                inject: ['item/completed', { threadId: 'root', turnId: 't1', item: ask('final') }]
            }
            const titles = ({ log }) => log.map(([, , body]) => body.input.questions[0].question)
            const ts = await schedule('ts', s, { type: 'send', n: 0 })
            expect(titles(ts)).toEqual(['one', 'final'])
            expect(await schedule('rust', s, { type: 'send', n: 0 })).toEqual(ts)
        })
        it('replays an identical snapshot idempotently', async () => {
            async function sequence(kind, s) {
                const log = []
                const session = host(log, { ...s.metadata })
                let projection = attach(kind, s, session)
                const ids = () =>
                    new Set(log.filter(([type]) => type === 'agent' || type === 'user').map(([, id]) => id))
                const twice = async (snapshot) => {
                    await projection.history(snapshot)
                    const seen = ids()
                    const mark = log.length
                    await projection.history(snapshot)
                    expect(ids()).toEqual(seen)
                    expect(log.slice(mark).filter(([type]) => type === 'agent')).toEqual([])
                }
                const last = s.snapshot.turns.at(-1)
                await twice(s.snapshot)
                if (s.parent) {
                    const turn = { id: last.id, status: 'completed', completedAt: 120 }
                    await projection.notification('turn/completed', { threadId: s.thread, turn }, undefined, 9)
                    expect(ids()).toContain(`codex:${s.thread}:lifecycle:${last.id}:turn/completed`)
                    const timed = { ...last, status: 'completed', completedAt: 130 }
                    await twice({ ...s.snapshot, turns: [...s.snapshot.turns.slice(0, -1), timed] })
                    const timing = ['completed', last.startedAt ? last.startedAt * 1000 : null, 130_000]
                    if (!s.metadata.codexLegacyTurns)
                        expect(ids()).toContain(
                            `codex:${s.thread}:history:lifecycle:${last.id}:turn/completed:${JSON.stringify(timing)}`
                        )
                } else {
                    const rename = { id: 'live-title', type: 'mcpToolCall', server: 'hapi', tool: 'change_title' }
                    const item = {
                        ...rename,
                        arguments: { title: 'Live title' },
                        result: { Ok: {} },
                        status: 'completed'
                    }
                    await projection.notification(
                        'item/completed',
                        { threadId: s.thread, turnId: 'live', item },
                        undefined,
                        9
                    )
                    await twice(s.snapshot)
                    expect(session.getMetadata().name).toBe('Live title')
                }
                projection.reset()
                await twice(s.snapshot)
                projection.resetAfterHubReconnect()
                await twice(s.snapshot)
                projection = attach(kind, s, session)
                await twice(s.snapshot)
                return JSON.parse(JSON.stringify(log))
            }
            for (let seed = 1; seed <= 60; seed++) {
                const s = scenario(seed)
                expect({ seed, log: await sequence('rust', s) }).toEqual({ seed, log: await sequence('ts', s) })
            }
        }, 120_000)
    })
}
