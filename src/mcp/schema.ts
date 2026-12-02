import type { z } from 'zod'
import { compileMcpInputSchema, type JsonSchemaObject } from '../server/tools/schemas.ts'

export type { JsonSchemaObject }

/**
 * Compile an MCP tool inputSchema directly from the canonical Zod schema
 * shared with DSH `registerTools`.
 */
export function zodToMcpInputSchema(schema: z.ZodType): JsonSchemaObject {
  return compileMcpInputSchema(schema)
}
