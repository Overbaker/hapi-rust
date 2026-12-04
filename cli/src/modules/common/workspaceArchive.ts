import { constants, type Stats } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { lstat, mkdir, open, readdir, realpath, rm, stat, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeflateRaw, crc32 } from 'node:zlib'
import { MAX_WORKSPACE_DOWNLOAD_CHUNK_BYTES } from '@hapi/protocol/apiTypes'

/**
 * Folder downloads for the files panel. The runner zips a workspace folder in
 * the background into a temp file; the browser polls progress and then pulls
 * the zip in chunks, so neither the RPC nor the HTTP request has to stay open
 * for the whole compression.
 *
 * Small archives use classic ZIP. Larger archives use ZIP64 sizes, offsets,
 * and entry counts with the same sequential compression and download flow.
 */

const ARCHIVE_TTL_MS = 60 * 60 * 1000

type ArchiveEntry = { name: string; path: string; kind: 'file' | 'directory'; size: number; mtime: Date }

/** Walk canonical `root` without following symlinks; returns zip entries named relative to `prefix`. */
export async function collectArchiveEntries(root: string, prefix: string, signal?: AbortSignal): Promise<{ entries: ArchiveEntry[]; totalBytes: number }> {
    const entries: ArchiveEntry[] = []
    let totalBytes = 0
    const rootStats = await lstat(root)
    if (!rootStats.isDirectory()) throw new Error('Not a folder')
    entries.push({ name: `${prefix}/`, path: root, kind: 'directory', size: 0, mtime: rootStats.mtime })

    const walk = async (dir: string, zipDir: string): Promise<void> => {
        signal?.throwIfAborted()
        if (await realpath(dir) !== dir) throw new Error('Folder changed while preparing the ZIP archive')
        const children = await readdir(dir, { withFileTypes: true })
        children.sort((a, b) => a.name.localeCompare(b.name))
        for (const child of children) {
            signal?.throwIfAborted()
            const path = join(dir, child.name)
            const name = `${zipDir}/${child.name}`
            // Symlinks and special files are skipped: following them could
            // pull in content from outside the workspace.
            if (child.isDirectory()) {
                const stats = await lstat(path)
                if (!stats.isDirectory()) continue
                entries.push({ name: `${name}/`, path, kind: 'directory', size: 0, mtime: stats.mtime })
                await walk(path, name)
            } else if (child.isFile()) {
                const stats = await lstat(path)
                if (!stats.isFile()) continue
                totalBytes += stats.size
                entries.push({ name, path, kind: 'file', size: stats.size, mtime: stats.mtime })
            }
        }
    }
    await walk(root, prefix)
    return { entries, totalBytes }
}

function dosDateTime(date: Date): { time: number; date: number } {
    const year = Math.max(1980, date.getFullYear())
    return {
        time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
        date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    }
}

async function write(file: FileHandle, chunk: Buffer): Promise<void> {
    for (let offset = 0; offset < chunk.length;) {
        const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset)
        if (!bytesWritten) throw new Error('Could not write the ZIP archive')
        offset += bytesWritten
    }
}

const ZIP32_MAX = 0xffffffff
const ZIP32_MAX_ENTRIES = 0xffff

function zip64Extra(...values: number[]): Buffer {
    const extra = Buffer.alloc(4 + values.length * 8)
    extra.writeUInt16LE(1, 0)
    extra.writeUInt16LE(values.length * 8, 2)
    values.forEach((value, index) => extra.writeBigUInt64LE(BigInt(value), 4 + index * 8))
    return extra
}

/** ZIP64 writes its extended end record and locator before the classic footer. */
function zipEnd(zip64: boolean, entries: number, directorySize: number, directoryOffset: number): Buffer {
    const end = Buffer.alloc(zip64 ? 98 : 22)
    const footer = zip64 ? 76 : 0
    if (zip64) {
        end.writeUInt32LE(0x06064b50, 0)
        end.writeBigUInt64LE(44n, 4)
        end.writeUInt16LE((3 << 8) | 45, 12)
        end.writeUInt16LE(45, 14)
        end.writeBigUInt64LE(BigInt(entries), 24)
        end.writeBigUInt64LE(BigInt(entries), 32)
        end.writeBigUInt64LE(BigInt(directorySize), 40)
        end.writeBigUInt64LE(BigInt(directoryOffset), 48)
        end.writeUInt32LE(0x07064b50, 56)
        end.writeBigUInt64LE(BigInt(directoryOffset + directorySize), 64)
        end.writeUInt32LE(1, 72)
    }
    end.writeUInt32LE(0x06054b50, footer)
    end.writeUInt16LE(zip64 ? ZIP32_MAX_ENTRIES : entries, footer + 8)
    end.writeUInt16LE(zip64 ? ZIP32_MAX_ENTRIES : entries, footer + 10)
    end.writeUInt32LE(zip64 ? ZIP32_MAX : directorySize, footer + 12)
    end.writeUInt32LE(zip64 ? ZIP32_MAX : directoryOffset, footer + 16)
    return end
}

/** Write `entries` as a zip to `outPath`; `onProgress` receives input bytes consumed so far. */
export async function writeZip(
    entries: readonly ArchiveEntry[],
    outPath: string,
    onProgress?: (bytes: number) => void,
    signal?: AbortSignal,
): Promise<number> {
    // Leave headroom for deflate expansion and include both copies of every name.
    const estimatedBytes = entries.reduce((total, entry) => total + entry.size + 2 * Buffer.byteLength(entry.name) + 96, 22)
    const zip64 = estimatedBytes >= 0x80000000 || entries.length >= ZIP32_MAX_ENTRIES
    const version = zip64 ? 45 : 20
    const out = await open(outPath, 'wx', 0o600)
    const central: Buffer[] = []
    const localRecords: Buffer[] = []
    const flushLocalRecords = async () => {
        await write(out, Buffer.concat(localRecords))
        localRecords.length = 0
    }
    let offset = 0
    let consumed = 0
    try {
        for (const entry of entries) {
            signal?.throwIfAborted()
            const name = Buffer.from(entry.name, 'utf8')
            const { time, date } = dosDateTime(entry.mtime)
            const isDir = entry.kind === 'directory'
            const flags = isDir ? 0x0800 : 0x0808 // UTF-8 names (+ data descriptor for files)
            const method = isDir ? 0 : 8
            const localOffset = offset

            if (name.length > 0xffff) throw new Error('File path is too long for a ZIP entry')
            const localExtra = zip64 ? zip64Extra(0, 0) : Buffer.alloc(0)
            const local = Buffer.alloc(30)
            local.writeUInt32LE(0x04034b50, 0)
            local.writeUInt16LE(version, 4)
            local.writeUInt16LE(flags, 6)
            local.writeUInt16LE(method, 8)
            local.writeUInt16LE(time, 10)
            local.writeUInt16LE(date, 12)
            if (zip64) {
                local.writeUInt32LE(ZIP32_MAX, 18)
                local.writeUInt32LE(ZIP32_MAX, 22)
            }
            // File CRC and sizes follow compressed data in the descriptor.
            local.writeUInt16LE(name.length, 26)
            local.writeUInt16LE(localExtra.length, 28)
            const localRecord = Buffer.concat([local, name, localExtra])
            localRecords.push(localRecord)
            offset += localRecord.length
            if (!isDir || localRecords.length === 256) await flushLocalRecords()

            let crc = 0
            let compressed = 0
            let size = 0
            if (!isDir) {
                const file = await open(entry.path, READ_FILE_FLAGS)
                try {
                    const original = await file.stat()
                    if (!original.isFile() || original.size !== entry.size || await realpath(entry.path) !== entry.path) {
                        throw new Error('File changed while preparing the ZIP archive')
                    }
                    const deflate = createDeflateRaw({ level: 6 })
                    const source = file.createReadStream({
                        autoClose: false,
                        end: Math.max(0, original.size - 1),
                        signal,
                    })
                    source.on('data', (buffer: Buffer) => {
                        crc = crc32(buffer, crc)
                        size += buffer.length
                        consumed += buffer.length
                        onProgress?.(consumed)
                    })
                    source.on('error', (error) => deflate.destroy(error))
                    try {
                        for await (const chunk of source.pipe(deflate)) {
                            compressed += (chunk as Buffer).length
                            await write(out, chunk as Buffer)
                        }
                        if (size !== original.size || !matchesSource(original, await file.stat())) {
                            throw new Error('File changed while preparing the ZIP archive')
                        }
                    } finally {
                        source.destroy()
                        deflate.destroy()
                    }
                } finally {
                    await file.close()
                }
                offset += compressed

                const descriptor = Buffer.alloc(zip64 ? 24 : 16)
                descriptor.writeUInt32LE(0x08074b50, 0)
                descriptor.writeUInt32LE(crc >>> 0, 4)
                if (zip64) {
                    descriptor.writeBigUInt64LE(BigInt(compressed), 8)
                    descriptor.writeBigUInt64LE(BigInt(size), 16)
                } else {
                    descriptor.writeUInt32LE(compressed, 8)
                    descriptor.writeUInt32LE(size, 12)
                }
                await write(out, descriptor)
                offset += descriptor.length
            }

            const header = Buffer.alloc(46)
            header.writeUInt32LE(0x02014b50, 0)
            header.writeUInt16LE((3 << 8) | version, 4) // made by Unix
            header.writeUInt16LE(version, 6)
            header.writeUInt16LE(flags, 8)
            header.writeUInt16LE(method, 10)
            header.writeUInt16LE(time, 12)
            header.writeUInt16LE(date, 14)
            header.writeUInt32LE(crc >>> 0, 16)
            header.writeUInt32LE(zip64 ? ZIP32_MAX : compressed, 20)
            header.writeUInt32LE(zip64 ? ZIP32_MAX : size, 24)
            header.writeUInt16LE(name.length, 28)
            const centralExtra = zip64 ? zip64Extra(size, compressed, localOffset) : Buffer.alloc(0)
            header.writeUInt16LE(centralExtra.length, 30)
            const mode = isDir ? 0o40755 : 0o100644
            header.writeUInt32LE(((mode << 16) | (isDir ? 0x10 : 0)) >>> 0, 38)
            header.writeUInt32LE(zip64 ? ZIP32_MAX : localOffset, 42)
            central.push(Buffer.concat([header, name, centralExtra]))
        }

        if (localRecords.length) await flushLocalRecords()
        const directoryOffset = offset
        for (let index = 0; index < central.length; index += 256) {
            signal?.throwIfAborted()
            const batch = Buffer.concat(central.slice(index, index + 256))
            await write(out, batch)
            offset += batch.length
        }
        const end = zipEnd(zip64, entries.length, offset - directoryOffset, directoryOffset)
        await write(out, end)
        offset += end.length
    } finally {
        await out.close()
    }
    return offset
}

type ArchiveJob = {
    id: string
    cwd: string
    file: string
    state: 'building' | 'ready' | 'error'
    error?: string
    totalBytes: number
    doneBytes: number
    size: number
    lastUsedAt: number
    packController?: AbortController
    /** Snapshot of the original file. Archives without a source own a temporary ZIP. */
    source?: Stats
}

export type ArchiveStatus = {
    success: boolean
    error?: string
    code?: string
    archiveId?: string
    state?: ArchiveJob['state']
    totalBytes?: number
    doneBytes?: number
    size?: number
}

const ARCHIVE_ID_PATTERN = /^[a-f0-9]{32}$/
const READ_FILE_FLAGS = process.platform === 'win32'
    ? 'r'
    : constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)

function matchesSource(expected: Stats, actual: Stats): boolean {
    return actual.isFile() && actual.dev === expected.dev && actual.ino === expected.ino
        && actual.size === expected.size && actual.mtimeMs === expected.mtimeMs && actual.ctimeMs === expected.ctimeMs
}

/** In-memory registry of archive jobs for this runner process. */
export class WorkspaceArchiveManager {
    private readonly jobs = new Map<string, ArchiveJob>()
    private readonly dir = join(tmpdir(), 'hapi-workspace-archives')

    /** Start zipping `folder` (already resolved inside `cwd`) as `<name>/...`. */
    async start(cwd: string, folder: string, name: string): Promise<ArchiveStatus> {
        await this.sweep()
        await mkdir(this.dir, { recursive: true, mode: 0o700 })
        const id = randomBytes(16).toString('hex')
        const packController = new AbortController()
        const job: ArchiveJob = {
            id,
            cwd,
            file: join(this.dir, `${id}.zip`),
            state: 'building',
            totalBytes: 0,
            doneBytes: 0,
            size: 0,
            lastUsedAt: Date.now(),
            packController,
        }
        this.jobs.set(id, job)
        void (async () => {
            const { signal } = packController
            try {
                const { entries, totalBytes } = await collectArchiveEntries(folder, name, signal)
                signal.throwIfAborted()
                job.totalBytes = totalBytes
                job.size = await writeZip(entries, job.file, (bytes) => { job.doneBytes = bytes }, signal)
                signal.throwIfAborted()
                job.doneBytes = totalBytes
                job.state = 'ready'
            } catch (error) {
                job.state = 'error'
                job.error = error instanceof Error ? error.message : String(error)
                await rm(job.file, { force: true }).catch(() => {})
            } finally {
                job.packController = undefined
                job.lastUsedAt = Date.now()
            }
        })()
        return this.status(cwd, id)
    }

    /** Register an original workspace file without copying or compressing it. */
    async startFile(cwd: string, file: string): Promise<ArchiveStatus> {
        await this.sweep()
        const source = await lstat(file)
        if (!source.isFile() || await realpath(file) !== file) {
            return { success: false, error: 'Path is not a regular workspace file' }
        }
        const id = randomBytes(16).toString('hex')
        this.jobs.set(id, {
            id, cwd, file, source,
            state: 'ready',
            size: source.size,
            totalBytes: source.size,
            doneBytes: source.size,
            lastUsedAt: Date.now(),
        })
        return this.status(cwd, id)
    }

    status(cwd: string, id: unknown): ArchiveStatus {
        const job = this.find(cwd, id)
        if (!job) return { success: false, code: 'not_found', error: 'Download expired or not found' }
        return {
            success: job.state !== 'error',
            ...(job.error ? { error: job.error } : {}),
            archiveId: job.id,
            state: job.state,
            totalBytes: job.totalBytes,
            doneBytes: job.doneBytes,
            ...(job.state === 'ready' ? { size: job.size } : {}),
        }
    }

    async read(cwd: string, id: unknown, offset: unknown, length: unknown): Promise<{ success: boolean; error?: string; content?: string }> {
        const job = this.find(cwd, id)
        if (!job || job.state !== 'ready') return { success: false, error: 'Download is not ready' }
        const start = typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 ? offset : -1
        const want = typeof length === 'number' && Number.isSafeInteger(length) && length > 0
            ? Math.min(length, MAX_WORKSPACE_DOWNLOAD_CHUNK_BYTES)
            : MAX_WORKSPACE_DOWNLOAD_CHUNK_BYTES
        if (start < 0 || start > job.size) return { success: false, error: 'Invalid offset' }
        const handle = await open(job.file, job.source ? READ_FILE_FLAGS : 'r')
        try {
            if (job.source && (!matchesSource(job.source, await handle.stat()) || await realpath(job.file) !== job.file)) {
                return { success: false, error: 'File changed while downloading' }
            }
            const buffer = Buffer.alloc(Math.min(want, job.size - start))
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, start)
            if (job.source && (!matchesSource(job.source, await handle.stat()) || (bytesRead === 0 && buffer.length > 0))) {
                return { success: false, error: 'File changed while downloading' }
            }
            job.lastUsedAt = Date.now()
            return { success: true, content: buffer.subarray(0, bytesRead).toString('base64') }
        } finally {
            await handle.close()
        }
    }

    async release(cwd: string, id: unknown): Promise<{ success: boolean }> {
        const job = this.find(cwd, id)
        if (job) {
            this.jobs.delete(job.id)
            // The packer stops and deletes its temporary ZIP after closing the writer.
            if (job.packController) job.packController.abort()
            else if (!job.source) await rm(job.file, { force: true }).catch(() => {})
        }
        return { success: true }
    }

    private find(cwd: string, id: unknown): ArchiveJob | undefined {
        if (typeof id !== 'string' || !ARCHIVE_ID_PATTERN.test(id)) return undefined
        const job = this.jobs.get(id)
        // An archive is only readable through the session workspace it came from.
        return job && job.cwd === cwd ? job : undefined
    }

    /** Drop archives nobody fetched within the TTL, including leftovers from a previous runner. */
    private async sweep(): Promise<void> {
        const now = Date.now()
        for (const job of [...this.jobs.values()]) {
            if (now - job.lastUsedAt > ARCHIVE_TTL_MS && job.state !== 'building') {
                await this.release(job.cwd, job.id)
            }
        }
        const files = await readdir(this.dir).catch(() => [] as string[])
        for (const file of files) {
            if (this.jobs.has(file.replace(/\.zip$/, ''))) continue
            const path = join(this.dir, file)
            const stats = await stat(path).catch(() => null)
            if (stats && now - stats.mtimeMs > ARCHIVE_TTL_MS) {
                await rm(path, { force: true }).catch(() => {})
            }
        }
    }
}
