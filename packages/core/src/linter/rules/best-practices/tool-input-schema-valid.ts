import { LintRule, RuleContext, RuleFinding } from '../../../types/index.js';

/** Keywords that constrain a value without a "type" */
const TYPE_ALTERNATIVES = ['anyOf', 'oneOf', 'allOf', 'enum', 'const', '$ref', 'not', 'if'];

/** Keywords that can define properties outside the top-level "properties" object */
const PROPERTY_SOURCES = ['anyOf', 'oneOf', 'allOf', '$ref', 'patternProperties', 'if'];

function constrainsValue(propDef: unknown): boolean {
  if (typeof propDef === 'boolean') return true; // true and false are valid JSON Schemas
  if (!propDef || typeof propDef !== 'object') return false;
  return Boolean((propDef as any).type) || TYPE_ALTERNATIVES.some((keyword) => keyword in propDef);
}

export const toolInputSchemaValidRule: LintRule = {
  id: 'BP-001',
  title: 'Valid Input Schema',
  description: 'Input schema must be a valid JSON Schema object with type: "object", valid properties, and consistent required fields.',
  category: 'best-practices',
  defaultSeverity: 'error',
  penaltyPoints: 10,
  scope: 'tool',
  docsUrl: 'https://github.com/ibsoftssocial/webmcp-validator-sdk/blob/main/docs/rules/BP-001.md',

  validate(context: RuleContext): RuleFinding[] {
    const findings: RuleFinding[] = [];
    const tool = context.tool;
    if (!tool) return findings;

    const schema = tool.inputSchema;
    if (!schema) {
      findings.push({
        ruleId: this.id,
        title: this.title,
        message: `Tool "${tool.name}" is missing an inputSchema object.`,
        severity: this.defaultSeverity,
        category: this.category,
        toolName: tool.name,
        suggestion: `Define inputSchema with type: "object" and any expected properties.`,
        docsUrl: this.docsUrl,
      });
      return findings;
    }

    if (schema.type !== 'object') {
      findings.push({
        ruleId: this.id,
        title: this.title,
        message: `Tool "${tool.name}" inputSchema.type must be "object", received "${schema.type}".`,
        severity: this.defaultSeverity,
        category: this.category,
        toolName: tool.name,
        suggestion: `Change inputSchema.type to "object".`,
        docsUrl: this.docsUrl,
      });
    }

    // Check required array references existing properties
    const definesPropertiesElsewhere = PROPERTY_SOURCES.some((keyword) => keyword in schema);
    if (Array.isArray(schema.required) && !definesPropertiesElsewhere) {
      const definedProps = new Set(Object.keys(schema.properties || {}));
      for (const reqField of schema.required) {
        if (!definedProps.has(reqField)) {
          findings.push({
            ruleId: this.id,
            title: this.title,
            message: `Tool "${tool.name}" lists "${reqField}" in required array, but it is not defined in properties.`,
            severity: 'error',
            category: this.category,
            toolName: tool.name,
            suggestion: `Add "${reqField}" definition to inputSchema.properties, or remove it from the required array.`,
            docsUrl: this.docsUrl,
          });
        }
      }
    }

    // Check that defined properties declare a type, or another keyword that constrains the value
    if (schema.properties && typeof schema.properties === 'object') {
      for (const [propName, propDef] of Object.entries(schema.properties)) {
        if (!constrainsValue(propDef)) {
          findings.push({
            ruleId: this.id,
            title: this.title,
            message: `Property "${propName}" on tool "${tool.name}" is missing a valid data type.`,
            severity: 'error',
            category: this.category,
            toolName: tool.name,
            suggestion: `Add a "type" declaration (e.g. "string", "number", "boolean") to property "${propName}".`,
            docsUrl: this.docsUrl,
          });
        }
      }
    }

    return findings;
  },
};
