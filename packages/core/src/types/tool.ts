import { z } from 'zod';

/**
 * JSON Schema Property schema representation for WebMCP parameters
 */
export const JSONSchemaPropertySchema: z.ZodType<any> = z.lazy(() =>
  z.object({
    type: z.enum(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']).optional(),
    description: z.string().optional(),
    enum: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
    default: z.unknown().optional(),
    items: JSONSchemaPropertySchema.optional(),
    properties: z.record(z.string(), JSONSchemaPropertySchema).optional(),
    required: z.array(z.string()).optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    minLength: z.number().optional(),
    maxLength: z.number().optional(),
    pattern: z.string().optional(),
    format: z.string().optional(),
  })
);

export type JSONSchemaProperty = z.infer<typeof JSONSchemaPropertySchema>;

/**
 * JSON Schema object for tool inputSchema
 */
export const JSONSchemaObjectSchema = z.object({
  type: z.literal('object'),
  properties: z.record(z.string(), JSONSchemaPropertySchema).optional(),
  required: z.array(z.string()).optional(),
  description: z.string().optional(),
  additionalProperties: z.boolean().optional(),
});

export type JSONSchemaObject = z.infer<typeof JSONSchemaObjectSchema>;

/**
 * Behavioral annotation hints according to W3C WebMCP draft
 */
export const ToolAnnotationsSchema = z.object({
  /** Indicates tool only reads data and produces no side effects */
  readOnlyHint: z.boolean().optional(),
  /** Indicates tool can mutate, delete, or perform destructive operations */
  destructiveHint: z.boolean().optional(),
  /**
   * Official Chrome 154.0.8017.0+ WebMCP member:
   * Set consequentialHint to true when registering tools that perform high-stakes, irreversible, or real-world actions
   * (e.g. booking flights, transferring funds, submitting forms, or deleting data).
   */
  consequentialHint: z.boolean().optional(),
  /** Legacy alias for consequentialHint */
  confirmationHint: z.boolean().optional(),
  /** Indicates tool input or output may contain untrusted third-party content */
  untrustedContentHint: z.boolean().optional(),
  /** Indicates operation may take extended duration */
  longRunningHint: z.boolean().optional(),
  /** Human-readable title for permission/consent dialogues */
  title: z.string().optional(),
});

export type ToolAnnotations = z.infer<typeof ToolAnnotationsSchema>;

/**
 * Canonical WebMCP Tool Definition schema
 */
export const ToolDefinitionSchema = z.object({
  /** Unique tool identifier (lowercase, alphanumeric, hyphens, underscores, dots) */
  name: z.string(),
  /** Natural language description explaining what the tool does to an LLM */
  description: z.string().optional().default(''),
  /** Input parameters JSON Schema */
  inputSchema: z.record(z.string(), z.unknown()).optional().default({ type: 'object' }),
  /** Optional behavioral annotations */
  annotations: ToolAnnotationsSchema.optional(),
  /** Optional metadata about the tool source / location */
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>;

const BOOLEAN_HINTS = [
  'readOnlyHint',
  'destructiveHint',
  'consequentialHint',
  'confirmationHint',
  'untrustedContentHint',
  'longRunningHint',
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Coerces tool data found on a website into a valid ToolDefinition. Sites can register anything,
 * so wrongly typed fields are dropped and described in `problems` instead of failing the audit.
 */
export function sanitizeToolDefinition(raw: any): { tool: ToolDefinition; problems: string[] } {
  const problems: string[] = [];
  const name = typeof raw?.name === 'string' && raw.name ? raw.name : 'unnamed_tool';

  let annotations: ToolAnnotations | undefined;
  if (isPlainObject(raw?.annotations)) {
    const clean: Record<string, unknown> = { ...raw.annotations };
    for (const hint of BOOLEAN_HINTS) {
      if (clean[hint] !== undefined && typeof clean[hint] !== 'boolean') {
        problems.push(
          `Tool "${name}": annotation "${hint}" must be true or false, received ${JSON.stringify(clean[hint])}. It was ignored.`
        );
        delete clean[hint];
      }
    }
    if (clean.title !== undefined && typeof clean.title !== 'string') {
      problems.push(`Tool "${name}": annotation "title" must be a string. It was ignored.`);
      delete clean.title;
    }
    annotations = clean as ToolAnnotations;
  }

  return {
    tool: {
      name,
      description: typeof raw?.description === 'string' ? raw.description : '',
      inputSchema: isPlainObject(raw?.inputSchema) ? raw.inputSchema : { type: 'object' },
      annotations,
      metadata: isPlainObject(raw?.metadata) ? raw.metadata : undefined,
    },
    problems,
  };
}
