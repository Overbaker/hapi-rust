import { describe, expect, it } from 'vitest'
import { DroppedFolderTooLargeError, readDroppedFolder } from './droppedFolder'

type Node = { name: string; children?: Node[]; content?: string }

/** Minimal FileSystemEntry fakes; listings come back in batches like Chrome's. */
export function fakeEntry(node: Node, batchSize = 2): FileSystemEntry {
    if (node.children) {
        const children = node.children
        return {
            name: node.name, isDirectory: true, isFile: false,
            createReader: () => {
                let offset = 0
                return {
                    readEntries: (ok: (batch: FileSystemEntry[]) => void) => {
                        const batch = children.slice(offset, offset + batchSize).map((child) => fakeEntry(child, batchSize))
                        offset += batchSize
                        queueMicrotask(() => ok(batch))
                    },
                }
            },
        } as unknown as FileSystemEntry
    }
    return {
        name: node.name, isDirectory: false, isFile: true,
        file: (ok: (file: File) => void) => queueMicrotask(() => ok(new File([node.content ?? ''], node.name))),
    } as unknown as FileSystemEntry
}

const project: Node = {
    name: 'project',
    children: [
        { name: 'README.md', content: 'hi' },
        { name: '.env', content: 'SECRET=1' },
        { name: 'src', children: [
            { name: 'a.ts', content: 'a' },
            { name: 'lib', children: [{ name: 'b.ts', content: 'bb' }] },
        ] },
        { name: 'empty', children: [] },
        { name: 'z.txt', content: 'zzz' },
    ],
}

describe('readDroppedFolder', () => {
    it('lists every sub-folder (parents first, empty ones too) and every file, hidden files included', async () => {
        const folder = await readDroppedFolder(fakeEntry(project) as FileSystemDirectoryEntry)
        expect(folder.name).toBe('project')
        expect(folder.dirs).toEqual(['empty', 'src', 'src/lib'])
        expect(folder.files.map(({ dir, file }) => `${dir}|${file.name}`)).toEqual([
            '|.env', '|README.md', 'src|a.ts', 'src/lib|b.ts', '|z.txt',
        ])
        expect(folder.totalBytes).toBe(2 + 8 + 1 + 2 + 3)
    })

    it('reads listings that arrive in many batches', async () => {
        const many: Node = { name: 'many', children: Array.from({ length: 250 }, (_, i) => ({ name: `f${String(i).padStart(3, '0')}.txt`, content: 'x' })) }
        const folder = await readDroppedFolder(fakeEntry(many, 100) as FileSystemDirectoryEntry)
        expect(folder.files).toHaveLength(250)
    })

    it('refuses folders over the file or size limit', async () => {
        await expect(readDroppedFolder(fakeEntry(project) as FileSystemDirectoryEntry, { maxFiles: 3, maxBytes: 1e9 }))
            .rejects.toBeInstanceOf(DroppedFolderTooLargeError)
        await expect(readDroppedFolder(fakeEntry(project) as FileSystemDirectoryEntry, { maxFiles: 100, maxBytes: 5 }))
            .rejects.toBeInstanceOf(DroppedFolderTooLargeError)
    })
})
