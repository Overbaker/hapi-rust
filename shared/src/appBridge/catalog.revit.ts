import type { AppBridgeToolDefinition } from './catalog'
import { idList, objectSchema, paging, point3 } from './schemaFragments'

const elementId = { type: 'string', description: 'Element id.' } as const

/** All lengths and coordinates are millimetres; angles are degrees. */
export const REVIT_TOOLS: readonly AppBridgeToolDefinition[] = [
    {
        name: 'get_document_info',
        title: 'Document info',
        description: 'Title, path, Revit version, whether the model is workshared, project information, active view and length units. Lengths in all tools are millimetres.',
        tier: 'read',
        inputSchema: objectSchema({})
    },
    {
        name: 'list_views',
        title: 'List views',
        description: 'Views with id, name, type and associated level; templates excluded.',
        tier: 'read',
        inputSchema: objectSchema({
            type: { type: 'string', description: 'View type such as FloorPlan, CeilingPlan, Section, Elevation, ThreeD, Schedule, DrawingSheet.' },
            ...paging
        })
    },
    {
        name: 'list_levels',
        title: 'List levels',
        description: 'Levels with id, name and elevation, sorted by elevation.',
        tier: 'read',
        inputSchema: objectSchema({})
    },
    {
        name: 'list_grids',
        title: 'List grids',
        description: 'Grids with id, name and end points.',
        tier: 'read',
        inputSchema: objectSchema({})
    },
    {
        name: 'list_categories',
        title: 'List categories',
        description: 'Model categories that contain elements, with element counts.',
        tier: 'read',
        inputSchema: objectSchema({})
    },
    {
        name: 'query_elements',
        title: 'Query elements',
        description: 'Element instances with id, category, family and type name, level and bounding box. Filter by category, level, view or type; paged.',
        tier: 'read',
        inputSchema: objectSchema({
            category: { type: 'string', description: 'Category name such as Walls, Doors, Floors, Structural Columns.' },
            levelId: elementId,
            viewId: { type: 'string', description: 'Only elements visible in this view.' },
            typeId: elementId,
            ...paging
        })
    },
    {
        name: 'get_element',
        title: 'Element details',
        description: 'One element with category, type, level, location, bounding box and its instance and type parameters (name, value, storage type, read-only flag).',
        tier: 'read',
        inputSchema: objectSchema({
            id: elementId,
            includeTypeParameters: { type: 'boolean' }
        }, ['id'])
    },
    {
        name: 'get_selection',
        title: 'Current selection',
        description: 'Ids, categories and type names of the elements currently selected in Revit.',
        tier: 'read',
        inputSchema: objectSchema({})
    },
    {
        name: 'select_elements',
        title: 'Select elements',
        description: 'Replace the selection with the given elements (empty list clears it) and optionally zoom to them.',
        tier: 'read',
        inputSchema: objectSchema({
            ids: { type: 'array', items: { type: 'string' }, maxItems: 500 },
            zoom: { type: 'boolean' }
        }, ['ids'])
    },
    {
        name: 'list_types',
        title: 'List types',
        description: 'Element types (family symbols, wall types, floor types, ...) of a category with id, family name and type name.',
        tier: 'read',
        inputSchema: objectSchema({
            category: { type: 'string', description: 'Category name such as Walls, Doors, Furniture.' },
            ...paging
        }, ['category'])
    },
    {
        name: 'capture_view',
        title: 'View screenshot',
        description: 'Export a view as an image. Defaults to the active view.',
        tier: 'read',
        inputSchema: objectSchema({
            viewId: { type: 'string' },
            pixelSize: { type: 'integer', minimum: 400, maximum: 1600, description: 'Longest side in pixels (default 1200).' }
        })
    },
    {
        name: 'set_parameters',
        title: 'Set parameters',
        description: 'Set parameter values on elements in one transaction. Lengths are millimetres; element-id parameters take an id string. Fails as a whole when any change is rejected.',
        tier: 'write',
        inputSchema: objectSchema({
            changes: {
                type: 'array',
                minItems: 1,
                maxItems: 500,
                items: objectSchema({
                    elementId,
                    parameter: { type: 'string', description: 'Parameter name as shown in Revit.' },
                    value: { type: ['string', 'number', 'boolean'] }
                }, ['elementId', 'parameter', 'value'])
            }
        }, ['changes'])
    },
    {
        name: 'create_walls',
        title: 'Create walls',
        description: 'Create straight walls on a level. Returns the new element ids in input order.',
        tier: 'write',
        inputSchema: objectSchema({
            walls: {
                type: 'array',
                minItems: 1,
                maxItems: 200,
                items: objectSchema({
                    start: point3,
                    end: point3,
                    levelId: elementId,
                    height: { type: 'number', exclusiveMinimum: 0, description: 'Unconnected height in mm (default 3000).' },
                    typeId: { type: 'string', description: 'Wall type id; defaults to the document default.' },
                    structural: { type: 'boolean' }
                }, ['start', 'end', 'levelId'])
            }
        }, ['walls'])
    },
    {
        name: 'place_family_instances',
        title: 'Place family instances',
        description: 'Place instances of a family type at points, optionally on a level or host element. Returns the new element ids in input order.',
        tier: 'write',
        inputSchema: objectSchema({
            instances: {
                type: 'array',
                minItems: 1,
                maxItems: 200,
                items: objectSchema({
                    typeId: elementId,
                    location: point3,
                    levelId: { type: 'string' },
                    hostId: { type: 'string', description: 'Host element such as a wall for a door or window.' },
                    rotationDegrees: { type: 'number' }
                }, ['typeId', 'location'])
            }
        }, ['instances'])
    },
    {
        name: 'create_levels',
        title: 'Create levels',
        description: 'Create levels at the given elevations.',
        tier: 'write',
        inputSchema: objectSchema({
            levels: {
                type: 'array',
                minItems: 1,
                maxItems: 100,
                items: objectSchema({ name: { type: 'string' }, elevation: { type: 'number' } }, ['elevation'])
            }
        }, ['levels'])
    },
    {
        name: 'create_grids',
        title: 'Create grids',
        description: 'Create straight grid lines.',
        tier: 'write',
        inputSchema: objectSchema({
            grids: {
                type: 'array',
                minItems: 1,
                maxItems: 100,
                items: objectSchema({ name: { type: 'string' }, start: point3, end: point3 }, ['start', 'end'])
            }
        }, ['grids'])
    },
    {
        name: 'move_elements',
        title: 'Move elements',
        description: 'Move elements by a translation vector.',
        tier: 'write',
        inputSchema: objectSchema({ ids: idList('Elements to move.'), translation: point3 }, ['ids', 'translation'])
    },
    {
        name: 'rotate_elements',
        title: 'Rotate elements',
        description: 'Rotate elements around a vertical axis through a point.',
        tier: 'write',
        inputSchema: objectSchema({
            ids: idList('Elements to rotate.'),
            axisOrigin: point3,
            angleDegrees: { type: 'number' }
        }, ['ids', 'axisOrigin', 'angleDegrees'])
    },
    {
        name: 'isolate_elements',
        title: 'Isolate elements',
        description: 'Temporarily isolate elements in a view, or reset the temporary isolation when ids is empty.',
        tier: 'write',
        inputSchema: objectSchema({
            ids: { type: 'array', items: { type: 'string' }, maxItems: 500 },
            viewId: { type: 'string' }
        }, ['ids'])
    },
    {
        name: 'delete_elements',
        title: 'Delete elements',
        description: 'Delete elements. Revit asks the user to confirm every time, and dependent elements are deleted with them.',
        tier: 'write',
        confirmInApp: true,
        inputSchema: objectSchema({ ids: idList('Elements to delete.') }, ['ids'])
    }
]
