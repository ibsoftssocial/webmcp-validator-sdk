import { LintRule, RuleContext, RuleFinding } from '../../../types/index.js';

export const toolDuplicateNamesRule: LintRule = {
  id: 'IMP-002',
  title: 'Unique Tool Identifiers',
  description: 'Each tool name must be registered only once per page, across scripts and annotated forms.',
  category: 'implementation',
  defaultSeverity: 'error',
  penaltyPoints: 10,
  scope: 'page',
  docsUrl: 'https://github.com/ibsoftssocial/webmcp-validator-sdk/blob/main/docs/rules/IMP-002.md',

  validate(context: RuleContext): RuleFinding[] {
    const findings: RuleFinding[] = [];
    const counts = new Map<string, number>();

    for (const tool of context.allTools) {
      counts.set(tool.name, (counts.get(tool.name) || 0) + 1);
    }

    // The scanner merges tools by name, so repeated registrations are reported separately
    for (const duplicate of context.detection.duplicateTools ?? []) {
      counts.set(duplicate.name, Math.max(duplicate.count, counts.get(duplicate.name) || 0));
    }

    for (const [name, count] of counts.entries()) {
      if (count > 1) {
        findings.push({
          ruleId: this.id,
          title: this.title,
          message: `Duplicate tool name "${name}" detected (${count} registrations).`,
          severity: this.defaultSeverity,
          category: this.category,
          toolName: name,
          suggestion: `Ensure each tool registered on this page has a distinct and unique name, and that a component does not register the same tool twice.`,
          docsUrl: this.docsUrl,
        });
      }
    }

    return findings;
  },
};
