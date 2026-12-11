import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, watch, writeFileSync } from 'node:fs'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pkg from '../../package.json'
import { body, fakeHub, listen, sid } from './fakeHub'
import { reached } from './fences'
import { AGY_SIGN_IN_REQUIRED_MESSAGE } from '../agy/agySignIn'
import { describe, expect, it } from 'vitest'
import { agyCorpus, agyNames, assertAgyProcessRetired, monitorAgyProbes, repo, runAgy, testTimeout } from './agyRun'
import { expectedAgyRustTranscript } from './rustKnownGaps'
import { parityRuntime } from './runtime'

const runtime = parityRuntime(process.env, repo)

describe.each(agyNames)('agy/%s', name => {
    const golden = JSON.parse(readFileSync(join(agyCorpus, name, 'golden.ts.json'), 'utf8'))
    if (runtime.ts) it('TS wire transcript and web decoding match the golden', async () => {
        const actual = await runAgy(name)
        if (process.env.PARITY_DUMP_DIR) writeFileSync(join(process.env.PARITY_DUMP_DIR, name + '.ts.json'), JSON.stringify(actual, null, 2) + '\n')
        expect(actual).toEqual(golden)
    }, testTimeout)
    if (runtime.rust) it('Rust wire transcript and web decoding match the named contract', async () => {
        const actual = await runAgy(name, runtime.rust!, { rust: true })
        if (process.env.PARITY_DUMP_DIR) writeFileSync(join(process.env.PARITY_DUMP_DIR, name + '.rust.json'), JSON.stringify(actual, null, 2) + '\n')
        expect(actual).toEqual(process.env.HAPI_PARITY_RAW === '1' ? golden : expectedAgyRustTranscript(name, golden, runtime.rust))
    }, testTimeout)
})

describe('agy/agy-signin-kill', () => {
    it('a detached gated probe exits when its parity harness dies', async () => {
        const out = mkdtempSync(join(tmpdir(), 'hapi-parity-'))
        const bun = process.env.HAPI_BUN_EXEC || 'bun'
        const script = join(out, 'agent.jsonl')
        let harness: ReturnType<typeof spawn> | undefined
        let probe: ReturnType<typeof spawn> | undefined
        try {
            writeFileSync(script, JSON.stringify({ config: { probes: [{ stdout: 'registered', entered: 'entered', awaitMarker: 'blocked' }] } }))
            harness = spawn(bun, ['-e', `import { monitorAgyProbes } from './src/parity/agyRun'
                const monitor = await monitorAgyProbes(process.env.PARITY_OUT)
                process.stdin.once('data', async () => {
                    try {
                        await monitor.duringShutdown(process.env.PARITY_OUT + '/entered', async () => {})
                        console.log('accepted a live probe')
                    } catch (error) { console.log(error.message) }
                })
                console.log(monitor.path)`], {
                cwd: join(repo, 'cli'), env: { ...process.env, PARITY_OUT: out }, stdio: ['pipe', 'pipe', 'inherit']
            })
            const [path] = await once(harness.stdout!, 'data', { signal: AbortSignal.timeout(5_000) })
            probe = spawn(bun, [join(repo, 'cli/src/parity/fakes/agy.ts'), '--output-format=json', 'models'], {
                cwd: out, detached: true, stdio: ['ignore', 'pipe', 'inherit'],
                env: { ...process.env, PARITY_OUT: out, PARITY_AGENT_SCRIPT: script, PARITY_PROBE_SOCKET: String(path).trim() }
            })
            const [ready] = await once(probe.stdout!, 'data', { signal: AbortSignal.timeout(5_000) })
            expect(String(ready)).toBe('registered')
            const watcher = watch(out)
            try {
                const signal = AbortSignal.timeout(5_000)
                while (!existsSync(join(out, 'entered'))) await once(watcher, 'change', { signal })
            } finally {
                watcher.close()
            }
            const deadline = once(harness.stdout!, 'data', { signal: AbortSignal.timeout(3_000) })
            harness.stdin!.write('check\n')
            expect(String((await deadline)[0]).trim()).toBe('Account probe survived 2 s after shutdown request')
            const retired = once(probe, 'exit', { signal: AbortSignal.timeout(2_000) })
            harness.kill('SIGKILL')
            expect(await retired).toEqual([1, null])
            expect(existsSync(join(out, 'blocked'))).toBe(false)
        } finally {
            await Promise.all([probe, harness].map(async child => {
                if (child?.pid && child.exitCode === null && child.signalCode === null) {
                    const exited = once(child, 'exit')
                    child.kill('SIGKILL')
                    await exited
                }
            }))
            rmSync(out, { recursive: true, force: true })
        }
    }, 15_000)
    if (runtime.ts) it('Kill RPC retires the pending TS account probe before ready', async () => {
        await runAgy('agy-signin-kill', undefined, { killRpc: true })
    }, testTimeout)
    if (runtime.rust) it('Kill RPC retires the pending Rust account probe before ready', async () => {
        await runAgy('agy-signin-kill', runtime.rust, { rust: true, killRpc: true })
    }, testTimeout)
})

describe.runIf(!!runtime.rust)('agy/startup-fallback', () => {
    const bun = execFileSync('sh', ['-c', 'command -v "${HAPI_BUN_EXEC:-bun}"'], { encoding: 'utf8' }).trim()
    const budgetMs = 4_500
    const budgetEnv = { HAPI_RUNNER_WEBHOOK_TIMEOUT_MS: String(budgetMs) }
    const slowProbe = (stderr: string) => [
        { config: { probes: [{ stderr, entered: 'slow-probe', awaitMarker: 'blocked' }] } },
        { await: 'initialize', reply: {} }
    ]
    const hungInitialize = [
        { config: { holdOnStdinClose: true } },
        { await: 'initialize', entered: 'stalled-agent' },
        { awaitMarker: 'blocked' }
    ]
    it.each([
        ['exits 86 before the webhook when agy is missing', false, {}, /No such file|not found|os error 2/, [], undefined],
        ['exits 86 before the webhook when agy predates agy acp', true, { PARITY_AGY_VERSION: '1.4.12' }, /agy 1\.4\.12 predates agy acp \(1\.5\.0\)/, [], undefined],
        ['exits 86 before the webhook when agy acp fails initialize', true, { PARITY_AGY_INITIALIZE_ERROR: 'login required' }, /Failed to start agy acp.*login required/, [], undefined],
        ['waits for sign-in when a stalled pre-webhook probe printed auth evidence', true, budgetEnv, null, slowProbe('Authentication required'), 'slow-probe'],
        ['exits 86 when the pre-webhook probe stalls without auth evidence', true, budgetEnv, /Failed to start agy acp.*Invalid initialize/, slowProbe(''), 'slow-probe'],
        ['exits 86 and retires agy when initialize stalls', true, budgetEnv, /pre-webhook budget/, hungInitialize, 'stalled-agent'],
    ] as const)('%s', async (_, installed, extra, expectedError, steps, pidMarker) => {
        const out = mkdtempSync(join(tmpdir(), 'hapi-parity-'))
        const changes = new EventEmitter()
        const hub = await fakeHub(out, () => changes.emit('change'))
        const runner = createServer(async (req, res) => {
            hub.record(req.method + ' ' + req.url, [await body(req)], false, 0)
            res.setHeader('content-type', 'application/json')
            res.end('{"status":"ok"}')
        })
        const probes = await monitorAgyProbes(out)
        let child: ReturnType<typeof spawn> | undefined
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
            const bin = join(out, 'bin')
            const home = join(out, 'hapi')
            mkdirSync(bin)
            mkdirSync(home)
            writeFileSync(join(home, 'settings.json'), JSON.stringify({ machineId: 'parity-machine' }))
            writeFileSync(join(home, 'runner.state.json'), JSON.stringify({ pid: process.pid, httpPort: await listen(runner) }))
            symlinkSync(bun, join(bin, 'bun'))
            if (installed) symlinkSync(join(repo, 'cli/src/parity/fakes/agy.ts'), join(bin, 'agy'))
            writeFileSync(join(out, 'agent.jsonl'), steps.map(step => JSON.stringify(step)).join('\n'))
            const start = performance.now()
            child = spawn(runtime.rust!, ['agy', '--started-by', 'runner', '--hapi-session-id', sid], {
                cwd: out,
                env: {
                    ...extra, PARITY_PROBE_SOCKET: probes.path, PATH: bin, HOME: out, TMPDIR: out, HAPI_HOME: home, HAPI_API_URL: 'http://127.0.0.1:' + hub.port,
                    CLI_API_TOKEN: 'parity-token', PARITY_OUT: out, PARITY_AGENT_SCRIPT: join(out, 'agent.jsonl'),
                    HAPI_WRAPPER_CLI_VERSION: pkg.version, HAPI_WRAPPER_RUNTIME_PATH: join(repo, 'cli'),
                },
                stdio: ['ignore', 'ignore', 'pipe'],
            })
            let output = ''
            child.stderr!.on('data', part => output += part)
            const closed = once(child, 'close').then(([code]) => code)
            const deadline = new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(Error('Exceeded runner webhook deadline')), pidMarker ? budgetMs : testTimeout)
            })
            if (expectedError === null) {
                const guidance = async () => {
                    while (!reached(hub.rows, { event: 'message', contains: AGY_SIGN_IN_REQUIRED_MESSAGE })) {
                        await once(changes, 'change')
                    }
                }
                await Promise.race([guidance(), deadline, closed.then(code => { throw Error('Exited ' + code + ' before sign-in guidance: ' + output) })])
                expect(hub.rows.filter(row => row.event === 'POST /session-started').map(row => row.args[0])).toMatchObject([{ sessionId: sid }])
                expect(hub.rows.some(row => row.event === 'session-ready')).toBe(false)
                assertAgyProcessRetired(join(out, pidMarker!))
                clearTimeout(timer)
                const stopped = once(child, 'close', { signal: AbortSignal.timeout(5_000) })
                child.kill('SIGTERM')
                expect((await stopped)[0], output).toBe(0)
            } else {
                expect(await Promise.race([closed, deadline]), output).toBe(86)
                expect(output).toMatch(expectedError)
                expect(output).not.toContain('HAPI_RUST_WRAPPER_SESSION_ID=')
                expect(hub.rows).toEqual([])
                if (pidMarker) {
                    expect(performance.now() - start).toBeLessThan(budgetMs)
                    assertAgyProcessRetired(join(out, pidMarker))
                }
            }
        } finally {
            clearTimeout(timer)
            if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
            probes.close()
            runner.closeAllConnections()
            runner.close()
            await hub.close()
            rmSync(out, { recursive: true, force: true })
        }
    }, testTimeout)
})
