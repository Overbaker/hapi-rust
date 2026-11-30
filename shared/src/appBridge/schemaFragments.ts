/** JSON-schema fragments shared by the per-app tool catalogs. */

export const point3 = {
    type: 'array',
    items: { type: 'number' },
    minItems: 3,
    maxItems: 3,
    description: '[x, y, z]'
} as const

export const idList = (what: string) => ({
    type: 'array',
    items: { type: 'string' },
    minItems: 1,
    maxItems: 500,
    description: what
}) as const

export const paging = {
    limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Page size (default 100).' },
    offset: { type: 'integer', minimum: 0, description: 'Items to skip (default 0).' }
} as const

export function objectSchema(
    properties: Record<string, unknown>,
    required: string[] = []
): Record<string, unknown> {
    return { type: 'object', properties, required, additionalProperties: false }
}
