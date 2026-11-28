import { z } from 'zod'

export interface JsonSchemaObject {
  type: 'object'
  properties?: Record<string, unknown>
  required?: string[]
  additionalProperties?: boolean
  [key: string]: unknown
}

export function zodToMcpInputSchema(schema: z.ZodType): JsonSchemaObject {
  const root = z.toJSONSchema(schema) as Record<string, any>
  const defs: Record<string, any> = root.$defs ?? root.definitions ?? {}

  function inline(node: any, seen = new Set<string>()): any {
    if (!node || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(item => inline(item, seen))

    if (typeof node.$ref === 'string') {
      const refName = node.$ref.replace(/^#\/(?:\$defs|definitions)\//, '')
      if (seen.has(node.$ref) || !defs[refName]) {
        const { $ref: _ignored, ...rest } = node
        return Object.keys(rest).length ? inline(rest, seen) : {}
      }
      const nextSeen = new Set(seen)
      nextSeen.add(node.$ref)
      const resolved = inline(defs[refName], nextSeen)
      const { $ref: _ignored, ...rest } = node
      return Object.keys(rest).length ? { ...resolved, ...inline(rest, nextSeen) } : resolved
    }

    const out: Record<string, any> = {}
    for (const [key, value] of Object.entries(node)) {
      if (key === '$schema' || key === '$defs' || key === 'definitions') continue
      out[key] = inline(value, seen)
    }
    return out
  }

  const converted = inline(root)
  if (!converted || typeof converted !== 'object' || converted.type !== 'object') {
    return { type: 'object', properties: {}, additionalProperties: false }
  }
  return converted as JsonSchemaObject
}
