# @webmcp-validator/core

The core engine powering the WebMCP Validator ecosystem. It provides headless browser scanning via Playwright, deterministic static and dynamic linting, multi-category readiness scoring, and versatile reporting formats (JSON, HTML, Markdown, SARIF, JUnit).

🌐 **Official Website:** [https://webmcpworld.com](https://webmcpworld.com/)

[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg)](https://www.typescriptlang.org/)
[![Website](https://img.shields.io/badge/Website-webmcpworld.com-007acc?style=flat)](https://webmcpworld.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](../../LICENSE)

---

## 📦 Features

- **Automated WebMCP Discovery & Scanning:** Deep runtime scanning of `navigator.modelContext`, HTML `<form>` declarations, `<link rel="model-context">` manifests, `/llms.txt`, and `/robots.txt`.
- **Deterministic Linter Engine:** Extensible rule registry with 11 built-in rules auditing tool quality, schema correctness, security annotations, and crawler accessibility.
- **AI Readiness Scoring Model:** Standardized 100-point scoring model across 6 categories (Declarative, Infrastructure, Agent Access, Imperative, Manifest, Chrome AI) mapped to letter grades (A–F).
- **Multi-Format Reporting:** Generates console tables, raw JSON, GitHub Flavored Markdown, interactive single-file HTML reports, OASIS SARIF 2.1.0, and JUnit XML.

---

## 🚀 Installation

You need Node.js 20 or later. The validator needs Chromium, which npm doesn't download for you. Install it once before your first scan:

```bash
npm install @webmcp-validator/core
npx playwright install chromium
```

On Linux servers, Docker and CI, use `npx playwright install --with-deps chromium` instead. If a scan reports `Could not start Chromium` after an upgrade, run the command again.

---

## 💻 Programmatic Usage

### 1. Scanning a Page

```typescript
import { PlaywrightScanner } from '@webmcp-validator/core';

const scanner = new PlaywrightScanner({
  headless: true,
  defaultTimeoutMs: 15000,
});

const detection = await scanner.scan('https://example.com');
console.log(`Discovered ${detection.tools.length} tool(s)`);

await scanner.close(); // Releases the browser
```

Localhost and private or reserved addresses are blocked by default. To test your own local site, pass `allowPrivateNetwork: true` to the scanner.

### 2. Linting & Readiness Scoring

```typescript
import { WebMCPLinter, calculateReadinessScore } from '@webmcp-validator/core';

// Run linter across detected tools and page context
const linter = new WebMCPLinter();
const lintResult = await linter.lint(detection);

// Calculate readiness score and assign grade
const report = calculateReadinessScore(detection, lintResult, {
  passingScore: 80,
});

console.log(`Overall Score: ${report.overallScore}/100 (Grade ${report.grade})`);
console.log(`Passed: ${report.passed}`);
```

### 3. Generating Reports & Saving to Disk

```typescript
import { generateReport, saveReportToFile } from '@webmcp-validator/core';

// Export report as interactive HTML string
const htmlReport = generateReport(report, 'html');

// Or save directly to file (.html, .json, .md, .sarif, .xml)
await saveReportToFile(report, './reports/audit.html');
```

---

## 🧩 Architectural Submodules

| Submodule | Path | Description |
|---|---|---|
| **Scanner** | `src/scanner/` | Headless Playwright scanner with anti-bot resilience, private network protection, and mobile emulation. |
| **Discovery** | `src/discovery/` | Sitemap parser, multi-source resolution, and `robots.txt` / `llms.txt` crawler checks. |
| **Linter** | `src/linter/` | Pluggable rule engine and registry with 11 built-in validation rules. |
| **Scorer** | `src/scorer/` | Weighted readiness calculation, category checklists, and grade resolution. |
| **Reporter** | `src/reporter/` | Pretty CLI tables, JSON, Markdown, standalone HTML, SARIF 2.1.0, and JUnit XML. |

---

## 📄 License

MIT © 2026
