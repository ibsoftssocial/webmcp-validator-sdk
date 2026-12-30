# CI/CD Integration & Continuous Compliance Guide

Integrate the **WebMCP Validator** into your CI/CD pipelines to guarantee that every release maintains compliant AI tool registrations, safe mutation annotations, and valid discovery manifests.

---

## 🚀 GitHub Actions Integration

### 1. Using the Official WebMCP Action (`action.yml`)

The repository ships with an official composite action supporting fail thresholds, multi-format exports, and mobile emulation:

```yaml
name: WebMCP AI Readiness Audit

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

jobs:
  audit:
    runs-on: ubuntu-latest

    steps:
      - name: Checkout Code
        uses: actions/checkout@v4

      - name: Start Local Development Server
        run: |
          npm ci
          npm run build
          npm run start &
          npx wait-on http://localhost:3000

      - name: Audit WebMCP Implementation
        uses: ibsoftssocial/webmcp-validator-sdk@main
        with:
          url: 'http://localhost:3000'
          allow-private-network: 'true' # Needed for localhost, which is blocked by default
          fail-under: '80'
          format: 'pretty'
```

---

### 2. Saving an HTML Report

Run the CLI directly and keep the HTML report as a workflow artifact. A Markdown report is added to the job summary automatically:

```yaml
name: WebMCP Quality Gate

on:
  pull_request:
    branches: [main]

jobs:
  audit:
    runs-on: ubuntu-latest

    steps:
      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: 20

      - name: Install Chromium
        run: npx --yes playwright install --with-deps chromium

      - name: Run WebMCP Audit
        run: |
          npx --yes webmcp-validator-cli scan https://staging.example.com \
            --fail-under 80 \
            -o webmcp-report.html

      - name: Save HTML Report
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: webmcp-report
          path: webmcp-report.html
```

> **SARIF and GitHub code scanning:** SARIF reports point to web page addresses, not files in your repository, so GitHub's Security tab doesn't accept them. Use `--format sarif` with other tools that read SARIF 2.1.0.

---

### 3. Native Test Tab Integration (JUnit XML)

Generate JUnit XML reports to display test runs in GitHub Actions UI summaries:

```yaml
- name: Install Chromium
  run: npx --yes playwright install --with-deps chromium

- name: Run WebMCP Audit (JUnit XML)
  run: |
    npx webmcp-validator-cli scan http://localhost:3000 \
      --allow-private-network \
      --format junit \
      -o reports/junit.xml \
      --fail-under 80

- name: Publish Test Report
  uses: mikepenz/action-junit-report@v4
  if: always()
  with:
    report_paths: 'reports/junit.xml'
```


---

## 🦊 GitLab CI Integration

Add WebMCP verification to `.gitlab-ci.yml`:

```yaml
stages:
  - test
  - audit

webmcp_readiness:
  stage: audit
  image: node:20
  before_script:
    - npx playwright install --with-deps chromium
  script:
    - npx webmcp-validator-cli scan https://staging.example.com --fail-under 80 --format junit -o junit.xml
  artifacts:
    when: always
    reports:
      junit: junit.xml
```

---

## 🪣 Bitbucket Pipelines

Add WebMCP verification to `bitbucket-pipelines.yml`:

```yaml
pipelines:
  branches:
    main:
      - step:
          name: Audit WebMCP Readiness
          image: node:20
          script:
            - npx playwright install --with-deps chromium
            - npx webmcp-validator-cli scan https://example.com --fail-under 80 -o report.html
          artifacts:
            - report.html
```

---

## 🛡️ Failure Gating (`--fail-under`)

The `--fail-under` flag controls the strictness of CI gating:

- Exit Code `0`: Audit score is equal to or greater than the threshold (or passed).
- Exit Code `1`: Audit score is strictly lower than the threshold, an option value is invalid, or a page could not be loaded, breaking the pipeline.

```bash
# Permissive warning mode (score >= 60 passes)
npx webmcp-validator-cli scan https://example.com --fail-under 60

# Production readiness gate (score >= 80 passes)
npx webmcp-validator-cli scan https://example.com --fail-under 80

# Strict enterprise gate (requires Grade A, score >= 90)
npx webmcp-validator-cli scan https://example.com --fail-under 90
```
