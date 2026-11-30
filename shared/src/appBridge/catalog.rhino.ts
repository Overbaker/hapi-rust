import type { AppBridgeToolDefinition } from './catalog'
import { idList, objectSchema, paging, point3 } from './schemaFragments'

const color = {
    type: 'array',
    items: { type: 'integer', minimum: 0, maximum: 255 },
    minItems: 3,
    maxItems: 3,
    description: '[r, g, b]'
} as const

const attributes = {
    name: { type: 'string', description: 'Object name.' },
    layer: { type: 'string', description: 'Full layer path; created when missing.' },
    color
} as const

/** Lengths and coordinates are in the document's model units (see get_document_info). */
export const RHINO_TOOLS: readonly AppBridgeToolDefinition[] = [
    {
        name: 'get_document_info',
        title: 'Document info',
        description: 'File name and path, model units, tolerance, object and layer counts, bounding box, current layer and active view.',
        tier: 'read',
        inputSchema: objectSchema({})
    },
    {
        name: 'list_layers',
        title: 'List layers',
        description: 'All layers with full path, color, visibility, lock state and object count.',
        tier: 'read',
        inputSchema: objectSchema({})
    },
    {
        name: 'list_objects',
        title: 'List objects',
        description: 'Objects with id, type, name, layer and bounding box. Filter by layer, type, name or current selection; paged.',
        tier: 'read',
        inputSchema: objectSchema({
            layer: { type: 'string', description: 'Full layer path.' },
            type: {
                type: 'string',
                enum: ['point', 'curve', 'surface', 'brep', 'extrusion', 'mesh', 'subd', 'annotation', 'block', 'other']
            },
            name: { type: 'string', description: 'Exact name, or a pattern with * wildcards.' },
            selectedOnly: { type: 'boolean' },
            ...paging
        })
    },
    {
        name: 'get_object',
        title: 'Object details',
        description: 'Attributes and geometry summary of one object: type, layer, name, color, bounding box, and for simple geometry its defining points, length, area or volume.',
        tier: 'read',
        inputSchema: objectSchema({ id: { type: 'string' } }, ['id'])
    },
    {
        name: 'get_selection',
        title: 'Current selection',
        description: 'Ids, types, names and layers of the objects currently selected in Rhino.',
        tier: 'read',
        inputSchema: objectSchema({})
    },
    {
        name: 'select_objects',
        title: 'Select objects',
        description: 'Replace the selection with the given objects (empty list clears it) and optionally zoom to them.',
        tier: 'read',
        inputSchema: objectSchema({
            ids: { type: 'array', items: { type: 'string' }, maxItems: 500 },
            zoom: { type: 'boolean' }
        }, ['ids'])
    },
    {
        name: 'capture_viewport',
        title: 'Viewport screenshot',
        description: 'Capture a viewport as an image. Use it to check the result of modelling steps.',
        tier: 'read',
        inputSchema: objectSchema({
            view: { type: 'string', description: 'View name such as Perspective, Top, Front, Right. Defaults to the active view.' },
            width: { type: 'integer', minimum: 200, maximum: 1600 },
            height: { type: 'integer', minimum: 200, maximum: 1600 },
            displayMode: { type: 'string', description: 'Display mode name such as Shaded, Wireframe, Rendered, Ghosted.' },
            zoomExtents: { type: 'boolean' }
        })
    },
    {
        name: 'create_objects',
        title: 'Create objects',
        description: [
            'Create one or more objects in a single undo step. Each item has a type plus the parameters for that type:',
            'point {location}; line {from, to}; polyline {points, closed?}; curve {points, degree?} (interpolated through points);',
            'circle {center, radius, normal?}; rectangle {corner, width, height} (in the XY plane at corner z);',
            'box {min, max} (axis aligned corners); sphere {center, radius};',
            'cylinder {base, radius, height, axis?}; cone {base, radius, height, axis?};',
            'extrusion {points, height, cap?} (closed planar profile extruded along +Z).',
            'Every item also accepts name, layer and color. Returns the new object ids in input order.'
        ].join(' '),
        tier: 'write',
        inputSchema: objectSchema({
            objects: {
                type: 'array',
                minItems: 1,
                maxItems: 200,
                items: {
                    type: 'object',
                    properties: {
                        type: {
                            type: 'string',
                            enum: ['point', 'line', 'polyline', 'curve', 'circle', 'rectangle', 'box', 'sphere', 'cylinder', 'cone', 'extrusion']
                        },
                        location: point3,
                        from: point3,
                        to: point3,
                        points: { type: 'array', items: point3, minItems: 2, maxItems: 2000 },
                        closed: { type: 'boolean' },
                        degree: { type: 'integer', minimum: 1, maximum: 11 },
                        center: point3,
                        radius: { type: 'number', exclusiveMinimum: 0 },
                        normal: point3,
                        corner: point3,
                        width: { type: 'number', exclusiveMinimum: 0 },
                        height: { type: 'number' },
                        min: point3,
                        max: point3,
                        base: point3,
                        axis: point3,
                        cap: { type: 'boolean' },
                        ...attributes
                    },
                    required: ['type']
                }
            }
        }, ['objects'])
    },
    {
        name: 'transform_objects',
        title: 'Transform objects',
        description: 'Move, rotate, scale or mirror objects, optionally on copies. move {translation}; rotate {center, axis?, angleDegrees}; scale {center, factor | factors}; mirror {planeOrigin, planeNormal}. Returns the resulting object ids.',
        tier: 'write',
        inputSchema: objectSchema({
            ids: idList('Objects to transform.'),
            operation: { type: 'string', enum: ['move', 'rotate', 'scale', 'mirror'] },
            translation: point3,
            center: point3,
            axis: point3,
            angleDegrees: { type: 'number' },
            factor: { type: 'number' },
            factors: point3,
            planeOrigin: point3,
            planeNormal: point3,
            copy: { type: 'boolean', description: 'Transform copies and keep the originals.' }
        }, ['ids', 'operation'])
    },
    {
        name: 'modify_objects',
        title: 'Modify attributes',
        description: 'Change name, layer or color of objects.',
        tier: 'write',
        inputSchema: objectSchema({ ids: idList('Objects to modify.'), ...attributes }, ['ids'])
    },
    {
        name: 'boolean_operation',
        title: 'Boolean operation',
        description: 'Boolean union, difference or intersection of closed solids. For difference and intersection, ids are the base set and cutterIds the second set. Returns the resulting object ids.',
        tier: 'write',
        inputSchema: objectSchema({
            operation: { type: 'string', enum: ['union', 'difference', 'intersection'] },
            ids: idList('Solids (base set).'),
            cutterIds: { type: 'array', items: { type: 'string' }, maxItems: 500 },
            deleteInputs: { type: 'boolean', description: 'Delete the input objects (default true).' }
        }, ['operation', 'ids'])
    },
    {
        name: 'manage_layer',
        title: 'Manage layer',
        description: 'Create, update, delete a layer, or make it current. Deleting a layer that still holds objects fails.',
        tier: 'write',
        inputSchema: objectSchema({
            action: { type: 'string', enum: ['create', 'update', 'delete', 'set_current'] },
            name: { type: 'string', description: 'Full layer path, e.g. Structure::Columns.' },
            newName: { type: 'string', description: 'New leaf name (update).' },
            color,
            visible: { type: 'boolean' },
            locked: { type: 'boolean' }
        }, ['action', 'name'])
    },
    {
        name: 'delete_objects',
        title: 'Delete objects',
        description: 'Delete objects. The user can undo it in Rhino.',
        tier: 'write',
        inputSchema: objectSchema({ ids: idList('Objects to delete.') }, ['ids'])
    },
    {
        name: 'undo',
        title: 'Undo',
        description: 'Undo the most recent steps in this document, including steps made by the user.',
        tier: 'write',
        inputSchema: objectSchema({ steps: { type: 'integer', minimum: 1, maximum: 20 } })
    }
]
