import {
  DiscoveredTool,
  DeclarativeMetadata,
  ManifestDiscoveryResult,
  AgentDirectivesResult,
  DiscoverySource,
  DuplicateTool,
} from '../types/index.js';
import { extractDeclarativeMetadata } from './declarative-discoverer.js';
import { discoverManifest } from './manifest-discoverer.js';
import { discoverAgentDirectives } from './agent-directives-discoverer.js';
import { guardedFetchFor } from '../net/index.js';

export interface MultiSourceDiscoveryOptions {
  /** Target page URL */
  pageUrl: string;
  /** In-page evaluation data extracted from browser */
  inPageDeclarative?: {
    webmcpVersion?: string;
    manifestLinks: string[];
    helpLinks: string[];
    originTrialTokens: string[];
    declarativeTools?: DiscoveredTool[];
  };
  /** Imperative tools already extracted from browser page */
  imperativeTools?: DiscoveredTool[];
  /** Extra registerTool() calls per tool name, beyond the first */
  repeatedRegistrations?: Record<string, number>;
  /** Optional static HTML source if browser was not used */
  htmlSource?: string;
  /** Whether to probe host-level fallback endpoints if not linked in HTML (default: true for root path, false for subpaths) */
  probeWellKnown?: boolean;
  /** Timeout for background HTTP probes in milliseconds (default: 5000) */
  timeoutMs?: number;
  /** Custom fetch function (defaults to one that keeps public pages out of private networks) */
  fetchFn?: typeof fetch;
  /** Allow a page URL that is localhost or a private address (default: false) */
  allowPrivateNetwork?: boolean;
}

export interface MultiSourceDiscoveryResult {
  /** Combined list of all unique discovered tools from all sources */
  tools: DiscoveredTool[];
  /** Tool names registered more than once */
  duplicateTools: DuplicateTool[];
  /** Whether imperative tools were registered in browser */
  imperativeDetected: boolean;
  /** Whether declarative WebMCP markup was detected (<meta>, <link>, or manifest) */
  declarativeDetected: boolean;
  /** Whether /llms.txt was detected */
  hasLlmsTxt: boolean;
  /** Content of /llms.txt if found */
  llmsTxtContent?: string;
  /** Extracted declarative HTML metadata */
  declarativeMetadata: DeclarativeMetadata;
  /** Manifest discovery details */
  manifestDetails: ManifestDiscoveryResult;
  /** Agent directives details */
  agentDirectives: AgentDirectivesResult;
  /** Aggregated discovery errors */
  errors: string[];
}

/**
 * Finds names registered more than once in the page's live tool registry, where scripts and
 * annotated forms share one namespace, or listed twice in a manifest. A manifest that describes
 * a tool the page also registers is normal, so that pairing is not a duplicate.
 */
function findDuplicateTools(
  imperative: DiscoveredTool[],
  repeatedRegistrations: Record<string, number>,
  declarative: DiscoveredTool[],
  manifest: DiscoveredTool[]
): DuplicateTool[] {
  const count = (names: Array<[string, DiscoverySource, number]>) => {
    const seen = new Map<string, DuplicateTool>();
    for (const [name, source, times] of names) {
      const entry = seen.get(name) ?? { name, count: 0, sources: [] };
      entry.count += times;
      if (!entry.sources.includes(source)) entry.sources.push(source);
      seen.set(name, entry);
    }
    return [...seen.values()].filter((entry) => entry.count > 1);
  };

  const inPage = count([
    ...imperative.map((t): [string, DiscoverySource, number] => [t.name, 'imperative', 1]),
    ...Object.entries(repeatedRegistrations).map(([name, times]): [string, DiscoverySource, number] => [name, 'imperative', times]),
    ...declarative.map((t): [string, DiscoverySource, number] => [t.name, 'declarative', 1]),
  ]);
  const inManifest = count(manifest.map((t) => [t.name, 'manifest', 1]));
  return [...inPage, ...inManifest.filter((m) => !inPage.some((p) => p.name === m.name))];
}

/**
 * Orchestrates multi-source WebMCP discovery:
 * 1. Declarative HTML markup (<meta name="webmcp-version">, <link rel="model-context">, <link rel="help">)
 * 2. Hosted MCP Manifests (explicitly linked or standard /.well-known/mcp.json)
 * 3. AI Agent Directives (/llms.txt, /llms-full.txt, /robots.txt)
 * 4. Deduplicates and unifies all discovered tools across imperative and declarative sources
 */
export async function runMultiSourceDiscovery(
  options: MultiSourceDiscoveryOptions
): Promise<MultiSourceDiscoveryResult> {
  const {
    pageUrl,
    inPageDeclarative,
    imperativeTools = [],
    htmlSource,
    probeWellKnown,
    timeoutMs = 5000,
  } = options;
  const fetchFn = options.fetchFn ?? (await guardedFetchFor(pageUrl, options));

  const errors: string[] = [];

  // 1. Extract Declarative Metadata
  const declarativeMetadata = extractDeclarativeMetadata({
    pageUrl,
    inPageData: inPageDeclarative,
    htmlSource,
  });

  // 2. Concurrently probe Manifests and Agent Directives
  const [manifestResult, directivesResult] = await Promise.all([
    discoverManifest({
      pageUrl,
      linkedManifestUrls: declarativeMetadata.manifestLinks,
      probeWellKnown,
      timeoutMs,
      fetchFn,
    }),
    discoverAgentDirectives({
      pageUrl,
      helpLinks: declarativeMetadata.helpLinks,
      probeWellKnown,
      timeoutMs,
      fetchFn,
    }),
  ]);

  if (manifestResult.errors.length > 0) {
    errors.push(...manifestResult.errors);
  }
  if (directivesResult.errors.length > 0) {
    errors.push(...directivesResult.errors);
  }

  // 3. Deduplicate and merge discovered tools across all sources
  // Imperative tools take priority for identical names, but all unique tools are preserved
  const mergedTools: DiscoveredTool[] = [...imperativeTools];
  const seenToolNames = new Set(imperativeTools.map((t) => t.name.toLowerCase()));

  // Merge HTML declarative form tools
  const htmlDeclarativeTools = declarativeMetadata.declarativeTools || [];
  for (const decTool of htmlDeclarativeTools) {
    if (!seenToolNames.has(decTool.name.toLowerCase())) {
      mergedTools.push(decTool);
      seenToolNames.add(decTool.name.toLowerCase());
    }
  }

  // Merge manifest tools
  for (const manifestTool of manifestResult.tools) {
    if (!seenToolNames.has(manifestTool.name.toLowerCase())) {
      mergedTools.push(manifestTool);
      seenToolNames.add(manifestTool.name.toLowerCase());
    }
  }

  const duplicateTools = findDuplicateTools(
    imperativeTools,
    options.repeatedRegistrations ?? {},
    htmlDeclarativeTools,
    manifestResult.tools
  );

  const imperativeDetected = imperativeTools.length > 0;
  const declarativeDetected =
    !!declarativeMetadata.webmcpVersion ||
    declarativeMetadata.manifestLinks.length > 0 ||
    manifestResult.hasManifest ||
    htmlDeclarativeTools.length > 0;

  return {
    tools: mergedTools,
    duplicateTools,
    imperativeDetected,
    declarativeDetected,
    hasLlmsTxt: directivesResult.hasLlmsTxt,
    llmsTxtContent: directivesResult.llmsTxtContent,
    declarativeMetadata,
    manifestDetails: manifestResult,
    agentDirectives: directivesResult,
    errors,
  };
}
