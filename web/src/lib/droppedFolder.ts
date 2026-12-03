/**
 * Read a folder dropped from the user's computer (drag and drop gives a
 * FileSystemDirectoryEntry) into a flat upload plan: every sub-folder, parents
 * before children, and every file with the folder it belongs in. Includes
 * hidden files and empty folders, i.e. everything inside the folder.
 */

export type DroppedFolder = {
    name: string
    /** Sub-folders relative to the dropped folder (e.g. `src`, `src/lib`), parents first. */
    dirs: string[]
    /** Files with their folder relative to the dropped folder ('' = the folder itself). */
    files: Array<{ dir: string; file: File }>
    totalBytes: number
}

export const MAX_DROPPED_FOLDER_FILES = 10_000
export const MAX_DROPPED_FOLDER_BYTES = 4 * 1024 * 1024 * 1024

export class DroppedFolderTooLargeError extends Error {}

/** Browsers hand out directory listings in batches (Chrome: 100); read until empty. */
function readAllEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
    const entries: FileSystemEntry[] = []
    return new Promise((resolve, reject) => {
        const next = () => reader.readEntries((batch) => {
            if (batch.length === 0) {
                resolve(entries)
                return
            }
            entries.push(...batch)
            next()
        }, reject)
        next()
    })
}

function entryFile(entry: FileSystemFileEntry): Promise<File> {
    return new Promise((resolve, reject) => entry.file(resolve, reject))
}

export async function readDroppedFolder(
    root: FileSystemDirectoryEntry,
    limits: { maxFiles: number; maxBytes: number } = {
        maxFiles: MAX_DROPPED_FOLDER_FILES,
        maxBytes: MAX_DROPPED_FOLDER_BYTES,
    },
): Promise<DroppedFolder> {
    const folder: DroppedFolder = { name: root.name, dirs: [], files: [], totalBytes: 0 }
    const walk = async (entry: FileSystemDirectoryEntry, relative: string): Promise<void> => {
        const children = await readAllEntries(entry.createReader())
        children.sort((a, b) => a.name.localeCompare(b.name))
        for (const child of children) {
            const childPath = relative ? `${relative}/${child.name}` : child.name
            if (child.isDirectory) {
                folder.dirs.push(childPath)
                await walk(child as FileSystemDirectoryEntry, childPath)
            } else if (child.isFile) {
                const file = await entryFile(child as FileSystemFileEntry)
                folder.files.push({ dir: relative, file })
                folder.totalBytes += file.size
                if (folder.files.length > limits.maxFiles || folder.totalBytes > limits.maxBytes) {
                    throw new DroppedFolderTooLargeError(root.name)
                }
            }
        }
    }
    await walk(root, '')
    return folder
}
