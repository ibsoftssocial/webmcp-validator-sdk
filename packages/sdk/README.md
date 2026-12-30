# webmcp-validator-sdk

The official TypeScript and Node.js SDK for validating WebMCP implementations, calculating AI readiness scores, and generating continuous compliance reports.

🌐 **Official Website:** [https://webmcpworld.com](https://webmcpworld.com/)

[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg)](https://www.typescriptlang.org/)
[![Website](https://img.shields.io/badge/Website-webmcpworld.com-007acc?style=flat)](https://webmcpworld.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](../../LICENSE)

---

## 🚀 Installation

You need Node.js 20 or later. The validator needs Chromium, which npm doesn't download for you. Install it once before your first scan:

```bash
npm install webmcp-validator-sdk
npx playwright install chromium
```

On Linux servers, Docker and CI, use `npx playwright install --with-deps chromium` instead. If a scan reports `Could not start Chromium` after an upgrade, run the command again.

---

## 💡 Quick Start

```typescript
import { WebMCPValidator } from 'webmcp-validator-sdk';

// 1. Audit a single URL
const report = await WebMCPValidator.audit('https://example.com');

console.log(`URL: ${report.url}`);
console.log(`Score: ${report.overallScore}/100 (Grade ${report.grade})`);
console.log(`Passed: ${report.passed}`);
console.log(`Tools detected: ${report.toolCount}`);

// 2. Save interactive HTML report to disk
await WebMCPValidator.saveReport(report, './report.html', { format: 'html' });
```

---

## 🌐 Site-Wide Batch & Sitemap Auditing

Audit an array of URLs or crawl an entire XML sitemap concurrently:

```typescript
import { WebMCPValidator } from 'webmcp-validator-sdk';

// Audit a list of URLs with concurrency control
const batchResult = await WebMCPValidator.batchAudit({
  urls: ['https://example.com', 'https://example.com/docs', 'https://example.com/api'],
  concurrency: 3,
});

console.log(`Average Score: ${batchResult.averageScore} (Grade ${batchResult.overallGrade})`);
console.log(`Successful scans: ${batchResult.successfulAudits} / ${batchResult.totalUrls}`);

// Or audit via sitemap directly
const sitemapResult = await WebMCPValidator.batchAudit({
  sitemapUrl: 'https://example.com/sitemap.xml',
  concurrency: 5,
  limit: 50,
});

// Save batch report
await WebMCPValidator.saveBatchReport(sitemapResult, './site-report.html', { format: 'html' });
```

---

## ⚙️ Configuration Options

The `audit(url, options)` method accepts comprehensive options:

```typescript
const report = await WebMCPValidator.audit('https://example.com', {
  // Navigation & browser options
  scanner: {
    headless: true,
    timeoutMs: 20000,
    isMobile: false, // Emulate mobile viewport & user agent
    headers: { Authorization: 'Bearer <token>' }, // Sent to the target's own origin only
    allowPrivateNetwork: false, // Set to true to test your own localhost or private site
  },

  scorer: {
    passingScore: 85, // Default is 80

    // Category weight overrides (sums to 100)
    categoryWeights: {
      declarative: 30,
      infrastructure: 20,
      'agent-access': 20,
      imperative: 15,
      'discovery-manifest': 10,
      'chrome-ai': 5,
    },
  },

  // Rule execution filter
  linter: {
    includeRules: ['IMP-001', 'TQ-001', 'SEC-001'],
  },
});
```

If the page cannot be loaded, `audit()` does not throw. The report has `scanFailed: true`, a score of `0`, and the reason in `scanErrors`.

### Localhost and private addresses

Localhost, private network and other reserved addresses are blocked by default. The report has `scanFailed: true` and `scanErrors[0]` is `Scan failed: Private or reserved addresses are not allowed`.

To test your own local site, set `scanner.allowPrivateNetwork` to `true` (for batch audits, `scannerOptions.allowPrivateNetwork`; for `crawlSitemap()`, `allowPrivateNetwork`). Never turn it on for URLs that other people submit. On a server, block outbound access to internal addresses at the firewall as well.

---

## 📚 Complete Developer Documentation

For full programmatic API references, custom pipeline architectures, and production recipes, view the [**WebMCP Developer Guide**](../../docs/developer-guide.md).

---

## 📄 License

MIT © 2026

