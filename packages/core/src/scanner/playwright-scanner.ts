import { chromium, Browser, BrowserContext, Page } from 'playwright';
import { BlockedAddressError, createGuardedFetch, NetworkGuard, PRIVATE_ADDRESS_MESSAGE } from '../net/index.js';
import { GuardProxy, startGuardProxy } from '../net/guard-proxy.js';
import { ScanTargetOptions, WebMCPDetectionResult, DiscoveredTool } from '../types/index.js';
import { evaluatePageWebMCP, normalizeDiscoveredTools } from './page-evaluator.js';
import { runMultiSourceDiscovery } from '../discovery/index.js';
import {
  resolveDeviceConfig,
  getStealthHeaders,
  injectStealthScripts,
  normalizeCookies,
  setupResourceInterception,
  splitCookieHeader,
  sendHeadersToOriginOnly,
  isTrustedOrigin,
} from './hardening.js';

export interface ScannerConfig {
  /** Default timeout in milliseconds for page navigation and evaluation (default: 15000) */
  defaultTimeoutMs?: number;
  /** Whether to run Chromium in headless mode (default: true) */
  headless?: boolean;
  /** Path to a custom Chrome/Chromium binary */
  executablePath?: string;
  /** Whether to keep the browser instance alive between scans for performance */
  persistentBrowser?: boolean;
  /** Default wait time in milliseconds for SPA hydration (default: 1000) */
  defaultHydrationWaitMs?: number;
  /** Allow localhost and private address targets in every scan (default: false) */
  allowPrivateNetwork?: boolean;
}

export class PlaywrightScanner {
  private browser: Browser | null = null;
  private browserPromise: Promise<Browser> | null = null;
  private config: Required<ScannerConfig>;

  constructor(config: ScannerConfig = {}) {
    this.config = {
      defaultTimeoutMs: config.defaultTimeoutMs ?? 15000,
      headless: config.headless ?? true,
      executablePath: config.executablePath ?? '',
      persistentBrowser: config.persistentBrowser ?? true,
      defaultHydrationWaitMs: config.defaultHydrationWaitMs ?? 3000,
      allowPrivateNetwork: config.allowPrivateNetwork ?? false,
    };
  }

  /**
   * Lazily initialize or return existing Chromium browser instance
   */
  private async getBrowser(): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) {
      return this.browser;
    }

    if (this.browserPromise) {
      return this.browserPromise;
    }

    const launchOptions: any = {
      headless: this.config.headless,
      // WebRTC opens its own sockets, which would bypass the guard proxy and reach private addresses
      args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp'],
    };

    if (this.config.executablePath) {
      launchOptions.executablePath = this.config.executablePath;
    }

    this.browserPromise = chromium.launch(launchOptions).then((b) => {
      this.browser = b;
      this.browserPromise = null;
      return b;
    }).catch((err) => {
      this.browserPromise = null;
      throw err;
    });

    return this.browserPromise;
  }

  /**
   * Scan a website URL to discover and extract WebMCP implementation details
   */
  async scan(target: string | ScanTargetOptions): Promise<WebMCPDetectionResult> {
    const options: ScanTargetOptions = typeof target === 'string' ? { url: target } : target;
    const startTime = Date.now();
    const timeoutMs = options.timeoutMs ?? this.config.defaultTimeoutMs;
    const hydrationWaitMs = options.hydrationWaitMs ?? this.config.defaultHydrationWaitMs;
    const scanErrors: string[] = [];

    let hasNavigatorModelContext = false;
    let tools: DiscoveredTool[] = [];
    let context: BrowserContext | null = null;
    let page: Page | null = null;
    let httpStatus: number | undefined;
    let finalUrl = options.url;
    let redirectChain: string[] = [];
    let proxy: GuardProxy | null = null;
    let navigationUrl = options.url;

    try {
      const guard = await NetworkGuard.forTarget(options.url, {
        allowPrivateNetwork: options.allowPrivateNetwork ?? this.config.allowPrivateNetwork,
      });
      const browser = await this.getBrowser();
      proxy = await startGuardProxy(guard);

      // Resolve device configuration (viewport, touch, scale factor, user agent)
      const deviceConfig = resolveDeviceConfig({
        isMobile: options.isMobile,
        viewport: options.viewport,
        userAgent: options.userAgent,
      });

      // Prepare anti-bot stealth client hints unless stealth is explicitly disabled
      const stealthEnabled = options.stealth !== false;
      const stealthHeaders = stealthEnabled ? getStealthHeaders(deviceConfig.isMobile) : {};
      const { cookie, headers: customHeaders } = splitCookieHeader(options.headers);

      // Configure context with custom headers, device emulation, SSL bypass
      context = await browser.newContext({
        ignoreHTTPSErrors: options.ignoreHTTPSErrors ?? true,
        userAgent: deviceConfig.userAgent,
        viewport: deviceConfig.viewport,
        deviceScaleFactor: deviceConfig.deviceScaleFactor,
        hasTouch: deviceConfig.hasTouch,
        isMobile: deviceConfig.isMobile,
        extraHTTPHeaders: stealthHeaders,
        proxy: { server: proxy.server },
      });

      // Inject custom session cookies if provided
      for (const cookies of [cookie, options.cookies]) {
        if (!cookies) continue;
        const normalized = normalizeCookies(cookies, options.url);
        if (normalized.length > 0) {
          await context.addCookies(normalized as any);
        }
      }

      // Inject anti-bot stealth evasion before any page scripts execute
      if (stealthEnabled) {
        await context.addInitScript(injectStealthScripts);
      }

      // Inject WebMCP Agent Bridge so sites checking document.modelContext or navigator.modelContext can register tools
      await context.addInitScript(() => {
        const win = window as any;
        const globalTools = new Map();

        win.__webmcp_site_invoked_registration = false;
        win.__webmcp_bridge_injected = true;
        const repeated: Record<string, number> = Object.create(null);
        win.__webmcp_repeated_registrations = repeated;

        // Sites may register the same tool on both navigator and document for compatibility, so
        // repeats are counted per object while the tools themselves are shared.
        const createBridge = () => {
          const registeredHere = new Set();
          const bridge = {
            registerTool(tool: any, options?: any) {
              win.__webmcp_site_invoked_registration = true;
              if (!tool || !tool.name) return;
              if (registeredHere.has(tool.name)) {
                repeated[tool.name] = (repeated[tool.name] || 0) + 1;
              }
              registeredHere.add(tool.name);
              globalTools.set(tool.name, tool);
              options?.signal?.addEventListener?.('abort', () => bridge.unregisterTool(tool.name));
            },
            unregisterTool(name: string) {
              registeredHere.delete(name);
              globalTools.delete(name);
            },
            getRegisteredTools() {
              return Array.from(globalTools.values());
            },
          };
          return bridge;
        };

        try {
          const doc = typeof document !== 'undefined' ? (document as any) : null;
          if (doc && !doc.modelContext) {
            Object.defineProperty(doc, 'modelContext', {
              value: createBridge(),
              writable: true,
              configurable: true,
            });
          }
        } catch {}

        try {
          const nav = typeof navigator !== 'undefined' ? (navigator as any) : null;
          if (nav && !nav.modelContext) {
            Object.defineProperty(nav, 'modelContext', {
              value: createBridge(),
              writable: true,
              configurable: true,
            });
          }
        } catch {}
      });

      page = await context.newPage();
      page.setDefaultTimeout(timeoutMs);
      page.on('request', (request) => {
        if (request.isNavigationRequest() && request.frame() === page?.mainFrame()) {
          navigationUrl = request.url();
        }
      });

      // Custom headers often carry credentials, so they go to the target's own origin only
      await sendHeadersToOriginOnly(page, options.url, customHeaders);

      // Setup resource interception to abort heavy media / fonts if configured
      if (options.blockMedia || (options.blockedResourceTypes && options.blockedResourceTypes.length > 0)) {
        await setupResourceInterception(page, {
          blockMedia: options.blockMedia,
          blockedResourceTypes: options.blockedResourceTypes,
        });
      }

      // Navigate to the target page and track HTTP response & redirects
      let responseTimeMs: number | undefined;
      let xRobotsTagBlocking = false;
      const navStart = Date.now();
      const response = await page.goto(options.url, {
        waitUntil: 'domcontentloaded',
        timeout: timeoutMs,
      });

      if (response) {
        responseTimeMs = Date.now() - navStart;
        httpStatus = response.status();
        finalUrl = page.url();

        try {
          const headers = response.headers();
          const xRobots = (headers['x-robots-tag'] || '').toLowerCase();
          if (xRobots.includes('noindex') || xRobots.includes('noai') || xRobots.includes('none')) {
            xRobotsTagBlocking = true;
          }
        } catch {}

        let req: any = response.request();
        const chain: string[] = [];
        while (req) {
          const redirectedFrom = req.redirectedFrom();
          if (redirectedFrom) {
            chain.unshift(redirectedFrom.url());
            req = redirectedFrom;
          } else {
            break;
          }
        }
        redirectChain = chain;

        if (httpStatus >= 400) {
          scanErrors.push(`Received HTTP ${httpStatus} (${response.statusText() || 'Error'}) from ${options.url}`);
        }
      }

      // Wait for page load state (deferred scripts & stylesheets downloaded)
      try {
        await page.waitForLoadState('load', { timeout: Math.min(timeoutMs, 6000) });
      } catch {
        // Load timeout is non-fatal
      }

      // Optional network idle wait
      if (options.waitForNetworkIdle) {
        try {
          await page.waitForLoadState('networkidle', { timeout: Math.min(timeoutMs, 5000) });
        } catch {
          // Timeout waiting for network idle is non-fatal
        }
      }

      // Wait for SPA hydration: wait for registered tools in navigator or document modelContext, or known WebMCP bridges
      try {
        await page.waitForFunction(
          () => {
            const win = window as any;
            const navTools = win.navigator?.modelContext?.getRegisteredTools?.();
            const docTools = win.document?.modelContext?.getRegisteredTools?.();
            const total = (Array.isArray(navTools) ? navTools.length : 0) + (Array.isArray(docTools) ? docTools.length : 0);
            if (total > 0) return true;
            if (win.webmcpfyGravityFormsTools?.tools && Object.keys(win.webmcpfyGravityFormsTools.tools).length > 0) return true;
            if (win.webmcpTools && (Array.isArray(win.webmcpTools) ? win.webmcpTools.length > 0 : Object.keys(win.webmcpTools).length > 0)) return true;
            return false;
          },
          undefined,
          { timeout: hydrationWaitMs }
        );
      } catch {
        // Hydration timeout is normal for non-WebMCP or static pages; continue to evaluate
      }

      // Safely evaluate WebMCP inside the browser context
      const evalResult = await page.evaluate(evaluatePageWebMCP);

      hasNavigatorModelContext = evalResult.hasNavigatorModelContext;
      if (evalResult.rawTools.length > 0) {
        tools = normalizeDiscoveredTools(evalResult.rawTools, finalUrl || options.url, scanErrors);
      }

      // Execute Multi-Source Discovery: Declarative tags, MCP Manifests, and Agent Directives
      const multiSource = await runMultiSourceDiscovery({
        pageUrl: finalUrl || options.url,
        inPageDeclarative: evalResult?.declarative,
        imperativeTools: tools,
        repeatedRegistrations: evalResult.repeatedRegistrations,
        probeWellKnown: options.probeWellKnown,
        timeoutMs: Math.min(timeoutMs, 5000),
        fetchFn: createGuardedFetch(guard),
      });

      tools = multiSource.tools;
      if (multiSource.errors.length > 0) {
        scanErrors.push(...multiSource.errors);
      }
      if (Object.keys(customHeaders).length > 0 && !isTrustedOrigin(finalUrl, options.url)) {
        scanErrors.push(
          `Custom headers were not sent to ${new URL(finalUrl).origin} because the page redirected there from a different origin. Scan that URL directly to send them.`
        );
      }
      if (proxy.blockedHosts.size > 0) {
        scanErrors.push(
          `Blocked page requests to private or reserved addresses: ${[...proxy.blockedHosts].join(', ')}`
        );
      }

      return {
        url: options.url,
        scannedAt: startTime,
        durationMs: Date.now() - startTime,
        responseTimeMs,
        hasNavigatorModelContext,
        hasDocumentModelContext: evalResult?.hasDocumentModelContext,
        imperativeDetected: multiSource.imperativeDetected,
        declarativeDetected: multiSource.declarativeDetected,
        hasLlmsTxt: multiSource.hasLlmsTxt,
        llmsTxtContent: multiSource.llmsTxtContent,
        tools: multiSource.tools,
        duplicateTools: multiSource.duplicateTools,
        declarativeMetadata: multiSource.declarativeMetadata,
        manifestDetails: multiSource.manifestDetails,
        agentDirectives: multiSource.agentDirectives,
        httpStatus,
        finalUrl,
        redirectChain,
        hasHtmlForms: evalResult?.hasHtmlForms,
        hasToolNameAttribute: evalResult?.hasToolNameAttribute,
        hasToolDescriptionAttribute: evalResult?.hasToolDescriptionAttribute,
        hasToolActionAttribute: evalResult?.hasToolActionAttribute,
        hasChromeBuiltInAI: evalResult?.hasChromeBuiltInAI,
        hasAgentInvokedOrHumanInLoop: evalResult?.hasAgentInvokedOrHumanInLoop,
        metaRobotsBlocking: evalResult?.metaRobotsBlocking,
        xRobotsTagBlocking,
        scanErrors,
      };
    } catch (err: any) {
      const errorMessage = describeScanError(err, proxy, navigationUrl);
      if (err instanceof BlockedAddressError || errorMessage === PRIVATE_ADDRESS_MESSAGE) {
        scanErrors.push(`Scan failed: ${errorMessage}`);
        if (navigationUrl !== options.url && proxy?.blockedHosts.size) {
          scanErrors.push(`${options.url} redirected to ${navigationUrl}`);
        }
      } else {
        scanErrors.push(`Scanner error on ${options.url}: ${errorMessage}`);
      }

      return {
        url: options.url,
        scannedAt: startTime,
        durationMs: Date.now() - startTime,
        hasNavigatorModelContext: false,
        imperativeDetected: false,
        declarativeDetected: false,
        hasLlmsTxt: false,
        tools: [],
        scanFailed: true,
        httpStatus,
        finalUrl,
        redirectChain,
        scanErrors,
      };
    } finally {
      if (page) {
        await page.close().catch(() => {});
      }
      if (context) {
        await context.close().catch(() => {});
      }
      await proxy?.close();
      if (!this.config.persistentBrowser && this.browser) {
        await this.close();
      }
    }
  }

  /**
   * Close the underlying browser instance
   */
  async close(): Promise<void> {
    this.browserPromise = null;
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
  }
}

/** Explains a failed scan, preferring the real connection error over the browser's generic one */
function describeScanError(err: unknown, proxy: GuardProxy | null, navigationUrl: string): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/Executable doesn't exist|browserType\.launch/.test(message)) {
    return `Could not start Chromium. Install it with "npx playwright install --with-deps chromium". (${message.split('\n')[0]})`;
  }
  if (proxy && message.includes('net::ERR_')) {
    const { hostname, port, protocol } = new URL(navigationUrl);
    const reason = proxy.failures.get(`${hostname}:${port || (protocol === 'https:' ? 443 : 80)}`);
    if (reason) return reason;
  }
  return message;
}

/**
 * Convenience function to scan a single URL using a one-off scanner instance
 */
export async function scanUrl(target: string | ScanTargetOptions, config?: ScannerConfig): Promise<WebMCPDetectionResult> {
  const options: Partial<ScanTargetOptions> = typeof target === 'string' ? {} : target;
  const scanner = new PlaywrightScanner({
    headless: options.headless,
    executablePath: options.executablePath,
    ...config,
    persistentBrowser: false,
  });
  try {
    return await scanner.scan(target);
  } finally {
    await scanner.close();
  }
}
