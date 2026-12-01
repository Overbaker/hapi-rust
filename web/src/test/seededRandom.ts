export function mulberry32(seed: number): () => number {
    let state = seed
    return () => {
        state = (state + 0x6D2B79F5) | 0
        let value = Math.imul(state ^ (state >>> 15), 1 | state)
        value ^= value + Math.imul(value ^ (value >>> 7), 61 | value)
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296
    }
}

export function int(random: () => number, min: number, max: number): number {
    return min + Math.floor(random() * (max - min + 1))
}

export function pick<T>(random: () => number, values: readonly T[]): T {
    return values[int(random, 0, values.length - 1)]!
}

export function string(random: () => number, alphabet: string, length: number): string {
    const characters = Array.from(alphabet)
    return Array.from({ length }, () => pick(random, characters)).join('')
}
