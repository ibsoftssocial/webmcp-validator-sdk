import { z } from 'zod';
import { FindingCategory, FindingCategorySchema, FindingSeverity, RuleFindingSchema } from './finding.js';
import { DiscoveredToolSchema } from './scanner.js';

export const GradeRatingSchema = z.enum(['A', 'B', 'C', 'D', 'F']);
export type GradeRating = z.infer<typeof GradeRatingSchema>;

export const ChecklistItemSchema = z.object({
  name: z.string(),
  passed: z.boolean(),
  points: z.number(),
  maxPoints: z.number(),
  details: z.string().optional(),
});

export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;

export const CategoryScoreSchema = z.object({
  category: FindingCategorySchema,
  title: z.string().optional(),
  score: z.number().min(0).max(100),
  weight: z.number().min(0).max(100),
  weightedScore: z.number().min(0).max(100),
  checklist: z.array(ChecklistItemSchema).optional(),
  findingsCount: z.object({
    errors: z.number(),
    warnings: z.number(),
    info: z.number(),
  }),
});

export type CategoryScore = z.infer<typeof CategoryScoreSchema>;

export const WebMCPReadinessReportSchema = z.object({
  /** Target URL audited */
  url: z.string(),
  /** Timestamp when audit completed */
  timestamp: z.number(),
  /** Overall readiness score from 0 to 100 */
  overallScore: z.number().min(0).max(100),
  /** Letter grade rating (A, B, C, D, F) */
  grade: GradeRatingSchema,
  /** Whether the audit passed the threshold (default: >= 80) */
  passed: z.boolean(),
  /** Score required to pass */
  passingScore: z.number().optional(),
  /** True when the page could not be loaded. The score is 0 because nothing was measured. */
  scanFailed: z.boolean().optional(),
  /** Errors and warnings from the scan */
  scanErrors: z.array(z.string()).optional(),
  /** Breakdown by category */
  categories: z.partialRecord(FindingCategorySchema, CategoryScoreSchema),
  /** List of all discovered tools */
  tools: z.array(DiscoveredToolSchema),
  /** Total count of tools discovered */
  toolCount: z.number(),
  /** All linter findings and rule violations */
  findings: z.array(RuleFindingSchema),
  /** Summary metadata */
  summary: z.object({
    totalFindings: z.number(),
    errorCount: z.number(),
    warningCount: z.number(),
    infoCount: z.number(),
    hasNavigatorModelContext: z.boolean(),
    hasLlmsTxt: z.boolean(),
    /** True when linter rules were not run, so zero findings does not mean the page is clean */
    lintSkipped: z.boolean().optional(),
  }),
});

export type WebMCPReadinessReport = z.infer<typeof WebMCPReadinessReportSchema>;

export interface ScorerOptions {
  /** Passing score threshold (default: 80) */
  passingScore?: number;
  /** Custom category weights (default: CATEGORY_WEIGHTS) */
  categoryWeights?: Partial<Record<FindingCategory, number>>;
  /** Custom severity penalties (default: SEVERITY_PENALTIES) */
  severityPenalties?: Partial<Record<FindingSeverity, number>>;
  /** Optional RuleRegistry to look up rule.penaltyPoints */
  ruleRegistry?: any;
  /** Penalty calculation strategy: 'rule' (default) or 'severity' */
  penaltyStrategy?: 'rule' | 'severity';
}

