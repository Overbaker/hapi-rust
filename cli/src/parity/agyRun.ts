import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process'
import { watch, symlinkSync, readdirSync, mkdirSync, mkdtempSync, existsSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { reached, type Fence } from './fences'
import { readLaunches } from './launchLog'
import assert from 'node:assert/strict'
import { fakeHub, type ScriptStep } from './fakeHub'
import { normalize } from './normalize'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { AGY_SIGN_IN_REQUIRED_MESSAGE } from '../agy/agySignIn'
import pkg from '../../package.json'

const parity = dirname(fileURLToPath(import.meta.url))
const cli = resolve(parity, '../..')
export const repo = resolve(cli, '..')
export const testTimeout = 150_000
export const agyCorpus = join(parity, 'corpus/agy')
export const agyNames = existsSync(agyCorpus)
    ? readdirSync(agyCorpus, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
    : []
// agy round summaries carry wall-clock spans; their presence is compared, not their size.
function scrubDurations(value: unknown): void {
    if (Array.isArray(value)) { value.forEach(scrubDurations); return }
    if (!value || typeof value !== 'object') return
    for (const [key, entry] of Object.entries(value)) {
        if ((key === 'duration_ms' || key === 'generation_ms') && typeof entry === 'number') (value as Record<string, unknown>)[key] = '<ms>'
        else scrubDurations(entry)
    }
}
// Request ids (`<agent call>#<uuid>`) are object keys in agent state; the
// normalizer only rewrites values, so keys get their own ordinal tokens.
const uuidPattern = /[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/gi
function stableKeys<T>(value: T, ids = new Map<string, string>()): T {
    if (Array.isArray(value)) return value.map(entry => stableKeys(entry, ids)) as T
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key.replace(uuidPattern, id => {
        const lower = id.toLowerCase()
        if (!ids.has(lower)) ids.set(lower, '<key:' + (ids.size + 1) + '>')
        return ids.get(lower)!
    }), stableKeys(entry, ids)])) as T
}
// `$upload:<name>` stands for the path an earlier `capture: <name>` upload answered.
function withUploads<T>(value: T, uploads: Map<string, string>): T {
    return JSON.parse(JSON.stringify(value), (_, entry) => {
        if (typeof entry !== 'string' || !entry.startsWith('$upload:')) return entry
        const path = uploads.get(entry.slice('$upload:'.length))
        assert.ok(path, 'No upload captured as ' + entry)
        return path
    })
}
// Upload paths carry a clock, a random id and each runtime's own directory naming.
function tokenizeUploads<T>(value: T, uploads: Map<string, string>): T {
    if (!uploads.size) return value
    let text = JSON.stringify(value)
    for (const [name, path] of uploads) text = text.replaceAll(JSON.stringify(path).slice(1, -1), '<upload:' + name + '>')
    return JSON.parse(text)
}
function waitForClose(child: ChildProcess) {
    return new Promise<void>(resolve => child.once('close', () => resolve()))
}

export function assertAgyProcessRetired(marker: string) {
    const pid = readFileSync(marker, 'utf8').trim()
    assert.match(pid, /^[1-9]\d*$/)
    const status = spawnSync('ps', ['-p', pid, '-o', 'stat='], { encoding: 'utf8' })
    if (status.error) throw status.error
    if (status.status === 1 && !status.stdout.trim() && !status.stderr.trim()) return
    assert.equal(status.status, 0, status.stderr)
    assert.match(status.stdout.trim(), /^[ZX]/, 'The agy process is still running')
}

export async function monitorAgyProbes(out: string) {
    const path = join(out, 'probe-monitor.sock')
    const sockets = new Set<Socket>()
    const active = new Map<string, Promise<void>>()
    const server = createServer(socket => {
        sockets.add(socket)
        let pid: string | undefined
        const retired = new Promise<void>(resolve => socket.once('close', () => {
            sockets.delete(socket)
            if (pid) active.delete(pid)
            resolve()
        }))
        socket.on('error', () => socket.destroy())
        createInterface({ input: socket }).once('line', id => {
            pid = id
            active.set(id, retired)
            socket.write('observed\n')
        })
    })
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(path, resolve))
    return {
        path,
        async duringShutdown(marker: string, shutdown: () => Promise<void>) {
            const pid = readFileSync(marker, 'utf8').trim()
            const retirement = active.get(pid)
            assert.ok(retirement, 'Shutdown must start while the account probe is blocked')
            let timer: ReturnType<typeof setTimeout> | undefined
            const deadline = new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(Error('Account probe survived 2 s after shutdown request')), 2_000)
            })
            try {
                await Promise.all([Promise.race([retirement, deadline]), shutdown()])
            } finally {
                clearTimeout(timer)
            }
        },
        close() {
            server.close()
            for (const socket of sockets) socket.end()
        }
    }
}

export async function runAgy(name: string, binary?: string, options: { rust?: boolean; killRpc?: boolean } = {}) {
    const startedAt = Date.now()
    const directory = join(agyCorpus, name)
    const scenario: { argv: string[]; env: Record<string,string>; agentScript: string; timeoutMs: number
        hubScript: (ScriptStep & { until?: Fence | Fence[]; release?: { after: Fence; marker: string; beforeReady?: boolean }[]
            beforeMarker?: string; settledAlive?: Record<string, unknown>; expectAck?: unknown; capture?: string })[]
        projectFiles?: Record<string, string>
        skillLookup?: { name: string; text: string }
        preReady?: boolean
        expectStartup?: { attempts: number; probes: number; ready: number; retiredProbe?: string }
        expectOrder?: Fence[] } =
        JSON.parse(readFileSync(join(directory, 'scenario.json'), 'utf8'))
    const out = mkdtempSync(join(tmpdir(), 'hapi-parity-'))
    const home = join(out, 'hapi')
    mkdirSync(home)
    const cwd = join(out, 'project')
    mkdirSync(cwd)
    for (const [file, contents] of Object.entries(scenario.projectFiles ?? {})) {
        const path = join(cwd, file)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, contents)
    }
    const changes = new EventEmitter()
    const changed = () => { changes.emit('change') }
    const hub = await fakeHub(out, changed)
    const probes = await monitorAgyProbes(out)
    const watchedMarkers = new Set(scenario.hubScript.map(step => step.beforeMarker))
    const watcher = watch(out, (_, file) => { if (file === 'agent-error' || (file && watchedMarkers.has(file))) changed() })
    const apiUrl = 'http://127.0.0.1:' + hub.port
    const machineId = 'parity-machine'
    const token = 'parity-token'
    const bun = process.env.HAPI_BUN_EXEC || 'bun'
    const env = {
        ...scenario.env, PATH: process.env.PATH, HOME: out, TMPDIR: out, HAPI_API_URL: apiUrl, HAPI_HOME: home,
        HAPI_RUNNER_HTTP_TIMEOUT: String(scenario.timeoutMs),
        CLI_API_TOKEN: token, HAPI_HOSTNAME: 'parity', HAPI_CLAUDE_PATH: join(parity, 'fakes/fake-claude.ts'),
        PARITY_PROBE_SOCKET: probes.path, PARITY_AGENT_SCRIPT: join(directory, scenario.agentScript), PARITY_OUT: out, TZ: 'UTC', LC_ALL: 'C',
        HAPI_CLI_EXECUTABLE: join(cli, 'bin/hapi.cjs'),
        ...(options.rust ? { HAPI_WRAPPER_CLI_VERSION: pkg.version, HAPI_WRAPPER_RUNTIME_PATH: cli } : {})
    }
    const bin = join(out, 'bin')
    mkdirSync(bin)
    symlinkSync(join(parity, 'fakes/agy.ts'), join(bin, 'agy'))
    env.PATH = bin + ':' + process.env.PATH
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ machineId }))
    const runner = spawn(bun, [join(parity, 'fakes/runner.ts'), 'runner', 'start-sync'], { env, cwd, stdio: ['pipe', 'pipe', 'inherit'] })
    const runnerClosed = waitForClose(runner)
    let port = 0
    createInterface({ input: runner.stdout }).on('line', line => {
        const data = JSON.parse(line)
        if (data.port) { port = data.port; changed() }
        else hub.record('POST /session-started', [data.webhook], false, 0)
    })
    let child: ReturnType<typeof spawn> | undefined
    let childClosed: Promise<void> | undefined
    function killChildren() {
        if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
        runner.kill('SIGKILL')
        probes.close()
    }
    function removeOutput() {
        if (!process.env.PARITY_KEEP_OUTPUT) rmSync(out, { recursive: true, force: true })
    }
    function cleanupOnExit() {
        killChildren()
        removeOutput()
    }
    process.once('exit', cleanupOnExit)
    let output = ''
    let runnerFailure: string | undefined
    runner.on('error', error => { runnerFailure = error.message; changed() })
    runner.on('exit', (code, signal) => { runnerFailure = 'runner exited ' + (signal ?? code); changed() })
    let exited = false
    const deadline = Date.now() + scenario.timeoutMs
    function wait(label: string, predicate: () => boolean) {
        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                changes.off('change', check)
                reject(Error('Timed out waiting for ' + label + ' in ' + out + '\n' + output))
            }, Math.max(0, deadline - Date.now()))
            changes.on('change', check)
            check()
            function check() {
                try {
                    if (existsSync(join(out, 'agent-error'))) throw Error(readFileSync(join(out, 'agent-error'), 'utf8'))
                    if (runnerFailure) throw Error(runnerFailure)
                    if (!predicate()) {
                        if (!exited) return
                        throw Error('Wrapper exited ' + (child?.signalCode ?? child?.exitCode) + ' waiting for ' + label + ' in ' + out + '\n' + output)
                    }
                    resolve()
                } catch (error) {
                    reject(error)
                }
                clearTimeout(timer)
                changes.off('change', check)
            }
        })
    }
    try {
        await wait('runner', () => port > 0)
        writeFileSync(join(home, 'runner.state.json'), JSON.stringify({
            pid: runner.pid, httpPort: port, startedWithCliVersion: pkg.version, startedWithApiUrl: apiUrl,
            startedWithMachineId: machineId, startedWithCliApiTokenHash: createHash('sha256').update(token).digest('hex')
        }))
        child = spawn(binary ?? bun, [...(binary ? [] : [join(cli, 'src/bootstrap.ts')]), ...scenario.argv],
            { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
        childClosed = waitForClose(child)
        child.stdout!.on('data', part => output += part)
        child.stderr!.on('data', part => output += part)
        child.on('error', error => { output += error.message; exited = true; changed() })
        child.on('exit', () => { exited = true; changed() })
        if (!child.pid) throw Error('Could not spawn ' + (binary ?? bun))
        const pid = child.pid
        const marker = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { env, encoding: 'utf8' }).trim()
        await wait('socket heartbeat and runner webhook', () => hub.rows.some(r => r.event === 'session-alive') &&
            hub.rows.some(r => r.event === 'POST /session-started'))
        runner.stdin.end('connected\n')
        const registration: Fence[] = [
            { event: 'rpc-register', contains: ':steer-queued-message' },
            { event: 'update-state', contains: '"steeringActive":false', result: 'success' },
        ]
        if (scenario.preReady) {
            await wait('startup registration and sign-in guidance', () => {
                assert.ok(!reached(hub.rows, { event: 'session-ready' }), 'Session ready before sign-in')
                const guidance = hub.rows.filter(row => {
                    if (row.event !== 'message') return false
                    const payload = row.args[0] as { message?: { content?: { data?: { type?: string; message?: string } } } }
                    const data = payload.message?.content?.data
                    return data?.type === 'error' && data.message === AGY_SIGN_IN_REQUIRED_MESSAGE
                })
                assert.ok(guidance.length <= 1, 'Repeated sign-in guidance before any arrival')
                return reached(hub.rows, [...registration,
                    { event: 'rpc-register', contains: ':abort"' },
                    { event: 'update-metadata', contains: '"hapiMcpUrl"', result: 'success' },
                ]) && guidance.length === 1
            })
        } else {
            await wait('startup registration and native session acknowledgement', () => reached(hub.rows, [...registration,
                // A resume writes the native id early and again once agy resumed.
                { event: 'update-metadata', contains: '"agySessionId"', result: 'success', count: scenario.argv.includes('--resume') ? 3 : 1 },
                { event: 'session-ready' }
            ]))
        }
        if (scenario.skillLookup) {
            const url = (hub.session.metadata as { hapiMcpUrl: string } | null)?.hapiMcpUrl
            assert.ok(url, 'Missing HAPI MCP URL')
            const client = new Client({ name: 'parity', version: '1' }, { capabilities: {} })
            try {
                await client.connect(new StreamableHTTPClientTransport(new URL(url)))
                const result = await client.callTool({ name: 'skill_lookup', arguments: { name: scenario.skillLookup.name } })
                assert.equal(result.isError, false)
                assert.deepEqual(result.content, [{ type: 'text', text: scenario.skillLookup.text }])
                hub.record('skill_lookup', [scenario.skillLookup.name, result.content])
            } finally {
                await client.close()
            }
        }
        const uploads = new Map<string, string>()
        let killRpcSent = false
        for (const scripted of scenario.hubScript) {
            let action = withUploads(scripted, uploads)
            if (options.killRpc && 'sendUpdate' in action && action.sendUpdate.metadata?.archivedBy === 'hub') {
                const { sendUpdate, ...gates } = action
                assert.equal(sendUpdate.metadata.lifecycleState, 'archived')
                action = { ...gates, rpc: 'killSession', params: { expectedPid: '$pid', expectedProcessStartMarker: '$marker' },
                    expectAck: { success: true } }
                killRpcSent = true
            }
            if (action.settledAlive) {
                const expected = Object.entries(action.settledAlive)
                await wait('settled heartbeat ' + JSON.stringify(action.settledAlive),
                    () => expected.every(([key, value]) => hub.latestAlive?.[key] === value))
            }
            if (action.beforeMarker) {
                const path = join(out, action.beforeMarker)
                await wait(action.beforeMarker, () => existsSync(path))
            }
            const start = hub.rows.length
            const execute = () => hub.execute(action, () => child!.kill('SIGTERM'), { pid, marker })
            if (action.beforeMarker && action.beforeMarker === scenario.expectStartup?.retiredProbe) {
                await probes.duringShutdown(join(out, action.beforeMarker), execute)
            } else {
                await execute()
            }
            for (const gate of action.release ?? []) {
                await wait(JSON.stringify(gate.after), () => reached(hub.rows.slice(start), gate.after))
                if (gate.beforeReady) assert.ok(!reached(hub.rows, { event: 'session-ready' }), 'Ready before the session/new reply')
                writeFileSync(join(out, gate.marker), '')
            }
            const fences = action.until
            if (fences) await wait(JSON.stringify(fences), () => reached(hub.rows.slice(start), fences))
            if (action.expectAck !== undefined) {
                const row = hub.rows.slice(start).find(r => ['rpc-ack','update-ack'].includes(r.event))
                assert.ok(row, 'Missing acknowledgement')
                const response = row.event === 'rpc-ack' ? JSON.parse(String(row.args[0])) : row.args[0]
                for (const [key, value] of Object.entries(action.expectAck as object)) {
                    assert.deepEqual(response[key], value)
                }
            }
            if (action.capture) {
                const row = hub.rows.slice(start).find(r => r.event === 'rpc-ack')
                assert.ok(row, 'Missing upload acknowledgement')
                const { path } = JSON.parse(String(row.args[0]))
                assert.equal(typeof path, 'string', 'Upload acknowledgement without a path')
                uploads.set(action.capture, path)
            }
        }
        if (options.killRpc) assert.ok(killRpcSent, 'Missing killSession action')
        await wait('clean exit', () => exited)
        assert.equal(child.exitCode, 0, output)
        const launches: { argv: string[]; stdin: { method?: string }[] }[] = readLaunches(out)
        if (scenario.expectStartup) {
            const { attempts, probes, ready, retiredProbe } = scenario.expectStartup
            const agents = launches.filter(log => log.argv[0] === 'acp')
            const count = (event: string) => hub.rows.filter(row => row.event === event).length
            assert.equal(agents.length, attempts, 'ACP attempts')
            assert.equal(launches.filter(log => log.argv.includes('models')).length, probes, 'Account probes')
            assert.equal(count('session-ready'), ready, 'Ready events')
            assert.equal(count('POST /cli/sessions'), 1, 'Hub session adoptions')
            assert.equal(count('POST /session-started'), 1, 'Runner webhooks')
            if (ready === 0) {
                assert.ok(!hub.rows.some(row => row.event === 'update-metadata' && JSON.stringify(row.args).includes('"agySessionId"')),
                    'Native session ID published before sign-in')
                assert.equal(count('messages-consumed'), 0, 'Queued messages consumed before sign-in')
                assert.ok(!agents.some(log => log.stdin.some(frame => frame.method === 'session/prompt')), 'Prompt before sign-in')
            }
            if (retiredProbe) assertAgyProcessRetired(join(out, retiredProbe))
        }
        // Each `expectOrder` row first appears after the previous one first appeared.
        let previous = -1
        for (const fence of scenario.expectOrder ?? []) {
            const index = hub.rows.findIndex(row => reached([row], fence))
            assert.ok(index > previous, 'Expected ' + JSON.stringify(fence) + ' after hub row ' + previous)
            previous = index
        }
        scrubDurations(hub.rows)
        for (const row of hub.rows) {
            const ready = row.event === 'session-ready' ? row.args[0] as { time?: unknown } | undefined : undefined
            if (typeof ready?.time === 'number') ready.time = '<ts>'
        }
        const rows = tokenizeUploads(hub.rows, uploads)
        const decoded = JSON.parse(execFileSync(bun, [join(parity, 'decode.ts')], {
            input: JSON.stringify(rows), encoding: 'utf8', cwd
        }))
        const logs = tokenizeUploads(launches, uploads)
        const compiledRuntime = join(home, 'runtime', pkg.version)
        const runtimeDir = binary && (hub.session.metadata as { happyLibDir?: string } | null)?.happyLibDir === compiledRuntime
            ? compiledRuntime : cli
        // The ACP launcher advertises its HAPI MCP bridge in metadata (and clears it on shutdown).
        const mcpUrl = /"hapiMcpUrl":"http:\/\/127\.0\.0\.1:(\d+)\/"/.exec(JSON.stringify(rows))
        const mcpPort = mcpUrl ? Number(mcpUrl[1]) : 0
        return stableKeys(normalize(rows, { pid, marker, cli, runtimeDir, out, apiUrl, startedAt, mcpPort, endedAt: Date.now(), leaseExpiry: hub.leaseExpiry }, logs, decoded))
    } finally {
        watcher.close()
        try {
            killChildren()
            await Promise.all([childClosed, runnerClosed])
            await hub.close()
        } finally {
            process.off('exit', cleanupOnExit)
            removeOutput()
        }
    }
}
