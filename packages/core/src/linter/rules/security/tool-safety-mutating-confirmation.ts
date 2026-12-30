import { LintRule, RuleContext, RuleFinding } from '../../../types/index.js';

const MUTATING_VERBS = new Set([
  'delete', 'remove', 'cancel', 'drop', 'destroy', 'purge', 'checkout', 'pay', 'order', 'buy',
  'update', 'edit', 'modify', 'create', 'send', 'post', 'submit', 'insert', 'transfer',
]);

/** Verbs that are also nouns, as in "order_history", so an explicit readOnlyHint is believed */
const ALSO_NOUNS = new Set(['checkout', 'order', 'post', 'transfer']);

/** Finds the leading verb of a tool name in any case style, including after a "cart." namespace */
function findMutatingVerb(name: string): string | undefined {
  return name
    .split('.')
    .map((segment) => segment.replace(/([a-z0-9])([A-Z])/g, '$1_$2').split(/[^a-zA-Z0-9]+/).find(Boolean) ?? '')
    .map((word) => word.toLowerCase())
    .find((word) => MUTATING_VERBS.has(word));
}

export const toolSafetyMutatingConfirmationRule: LintRule = {
  id: 'SEC-001',
  title: 'Mutating Tool Confirmation Hint',
  description: 'Tools performing state mutation, checkout, or destructive operations should declare consequentialHint: true.',
  category: 'security',
  defaultSeverity: 'warning',
  penaltyPoints: 8,
  scope: 'tool',
  docsUrl: 'https://github.com/ibsoftssocial/webmcp-validator-sdk/blob/main/docs/rules/SEC-001.md',

  validate(context: RuleContext): RuleFinding[] {
    const findings: RuleFinding[] = [];
    const tool = context.tool;
    if (!tool) return findings;

    const ann = tool.annotations || {};
    const isDestructive = ann.destructiveHint === true;
    const verb = findMutatingVerb(tool.name);
    const hasMutatingName = verb !== undefined && !(ann.readOnlyHint === true && ALSO_NOUNS.has(verb));

    const requiresConfirmation = isDestructive || hasMutatingName;

    const hasConfirmationOrConsequential = ann.consequentialHint === true || ann.confirmationHint === true;

    if (requiresConfirmation && !hasConfirmationOrConsequential) {
      findings.push({
        ruleId: this.id,
        title: this.title,
        message: `Tool "${tool.name}" appears to perform mutating or state-changing actions, but does not specify "consequentialHint: true".`,
        severity: this.defaultSeverity,
        category: this.category,
        toolName: tool.name,
        suggestion: `Add "annotations: { consequentialHint: true }" so AI agents will request user confirmation before executing "${tool.name}".`,
        docsUrl: this.docsUrl,
      });
    }

    return findings;
  },
};
