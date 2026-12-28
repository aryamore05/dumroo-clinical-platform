# AI Assistance Log

This log records AI assistance used during development of the Dumroo Mini Clinical Data Platform, including tasks, implementation decisions, verification results, and corrections.

AI-generated suggestions and code were reviewed before adoption. Test results refer to the specific runs recorded in each entry; they do not imply that every subsequent code change was tested.

Entries are chronological. Later entries supersede earlier implementation-status statements where subsequent work changed the project. Historical entries are retained to document the development process.

## Entries

### Initial setup

**Task:** Project scaffolding and dependency setup.

Created the Node.js project manifest, ignore rules, project overview, initial health endpoint, and this log. Configured ES modules with `@duckdb/node-api` and Express dependencies.

**Files:** Project manifest, ignore rules, project overview, health endpoint starter, and `AI_LOG.md`.

**Outcome:** Established the project structure. No clinical dataset or data pipeline was added at this stage.

### 2026-12-27 — Project documentation and API cleanup test

**Task:** Correct implementation-status documentation and test cleanup after API errors.

Codex reviewed the README, requirements checklist, package scripts, ingestion, pseudonymization, query and API code, and tests. The documentation still described the pipeline as unimplemented and incorrectly indicated that installation had failed and the API did not exist. Those descriptions were updated to distinguish implemented functionality from remaining work.

Added a synthetic-only test that makes result-reader cleanup throw after closing and verifies that connection and database cleanup are still attempted and that the API returns a generic error.

**Files:** Documentation, API cleanup test, and related test files.

**Verification:** Eight tests passed. The independent research validator confirmed 215 eligible patients, 66 qualifying patients, 66 distinct qualifying patients, and 149 nonqualifying patients.

**Decision:** No source CSVs, databases, pseudonymization logic, research criteria, or independent validation code were changed for this documentation and test update.

### 2026-12-27 — Adversarial regression coverage and documentation status

**Task:** Expand synthetic data-quality coverage and clarify project status.

The previously reported full test result was 21 passing tests. Expanded synthetic regression coverage included all seven configured date columns, empty date values, wrong HbA1c units, and orphan references in all three child tables.

Documentation was updated to explain that pseudonymization rejects orphan references before publication, distinguish automated tests from the separate demo deliverable, and disclose that native Windows hard-link publication remained unverified because selected tests substituted exclusive-copy publication.

**Files:** Test files and project documentation.

**Verification:** The 21-test result and the research counts of 215 eligible, 66 qualifying, 66 distinct qualifying, and 149 nonqualifying patients were previously reported results. They were not rerun specifically for this documentation update.

**Decision:** No application code, tests, package files, CSVs, or databases were changed for this documentation update.

### 2026-12-27 — Conservative normalization and audit accounting

**Task:** Establish conservative data-quality handling without guessing unsupported mappings.

Inspected the four CSV headers and project documentation. The medication schema contained `CODE` and `DESCRIPTION` but no separate code-system field, and no local documentation verified a medication code system at that point.

Added an exact-match mapping framework with no production mappings, marked unsupported names as unmapped, added non-converting unit-status fields, counted full-row duplicate excess, enforced missing and orphan patient-key checks, and created unique aggregate-only JSON audit sidecars.

Synthetic tests covered these rules and file-level parsing failures without claiming unknown rejected-row counts.

**Files:** Ingestion and normalization modules, audit-report logic, tests, and related documentation.

**Verification:** `npm test` passed 28 tests. `node src/validate-research-query.mjs` passed with 215 eligible, 66 qualifying, 66 distinct qualifying, and 149 nonqualifying patients. These commands were run for this implementation.

**Decisions and limitations:**
- No unsupported medication mappings were guessed.
- Generic-name normalization and broader unit normalization remained incomplete.
- Native Windows hard-link publication remained unverified.
- No real CSV rows were processed, and no existing database was changed.

### 2026-12-27 — One-command pipeline runner

**Task:** Build a reusable end-to-end pipeline.

Added `src/pipeline.mjs` and the `npm run pipeline` script. The runner accepts a compatible input directory, creates a unique output directory, runs ingestion and pseudonymization with explicit paths, executes the shared SQL read-only, and invokes independent validation using the generated sanitized database.

Explicit-path validation uses count-reconciliation invariants for arbitrary datasets; the validator's default invocation retains its known-project result check.

A synthetic all-numeric observation fixture exposed a DuckDB type-inference issue: `VALUE` could be inferred as numeric while the unchanged research SQL trimmed it as text. Ingestion was updated to retain `observations.VALUE` as text so the original measurement text remains unchanged.

**Files:** `src/pipeline.mjs`, package scripts, ingestion logic, and pipeline tests.

**Verification:** `node --test tests/pipeline.test.js` passed four tests, and `npm test` passed 32 tests.

**Decisions and limitations:**
- Synthetic runner tests used temporary CSVs.
- Tests substituted exclusive-copy publication because native Windows hard-link publication was unavailable in the test environment.
- No real CSVs or existing databases were used or modified.

### 2026-12-27 — Privacy lifecycle and identifier audit

**Task:** Improve run-owned cleanup and examine identifier handling.

Updated the end-to-end runner to remove only its own raw ingestion database after the research query and independent validation succeed. The runner preserves its aggregate audit report and sanitized database, reports cleanup failure without claiming removal, and leaves unexpected files untouched.

Raw error-message output in diagnostic scripts was replaced with safer reporting.

Synthetic tests used marker values representing names, addresses, national IDs, licenses, passports, encounter IDs, payer fields, and source patient keys. Tests checked omission, stable pseudonyms, consistent joins, logs, audit output, API error responses, cleanup, and preservation of unrelated files.

**Files:** Pipeline runner, pseudonymization-related code, diagnostic scripts, synthetic tests, and documentation.

**Verification:** `npm test` passed 35 tests. `node src/validate-research-query.mjs` passed with 215 eligible, 66 qualifying, 66 distinct qualifying, and 149 nonqualifying patients. These commands ran after the changes.

**Decision and subsequent status:** At this stage, the documentation described an omission-only approach for some direct identifiers. A later entry records replacing that approach with keyed, domain-separated HMAC surrogate values. The earlier entry is retained as development history.

No real CSV ingestion or changes to source CSVs or existing databases occurred. Native Windows hard-link publication remained unverified; selected synthetic tests used an exclusive-copy substitute.

### 2026-12-27 — Final submission-readiness pass

**Task:** Review mapping assumptions, audit-report requirements, and disclosure-risk documentation.

Corrected an earlier AI statement that the medication code system was unknown: the challenge PDF identifies RxNorm, although the CSV has no separate code-system column. The NLM RxNorm API and LOINC catalogue were documented as authoritative mapping references. No pinned local RxNorm crosswalk or verified code-to-ingredient entries were present, so medication mappings were not guessed or enabled.

The pipeline was updated to require exactly one valid, successful aggregate ingestion audit report before proceeding. Missing, malformed, unsafe, or failed reports stop the pipeline and trigger run-owned cleanup.

Added `DESIGN.md`, README repeated-query risk documentation, demo instructions, and synthetic tests for audit-report absence and unmapped observation-unit handling.

**Files:** Pipeline and audit validation, tests, `DESIGN.md`, `README.md`, and requirements documentation.

**Decisions:**
- Rejected suggestions to infer drug names from descriptions without verified mappings.
- Rejected unsupported relabelling or conversion of alternate units.
- Kept overlapping-query controls, complete medication and unit normalization, and stronger disclosure protections as documented gaps at this stage.

Authentication, rate limits, access auditing, direct-identifier surrogates, and other features were implemented or expanded in later entries. This entry records their earlier development status, not their final status.

### 2026-12-27 — Submission-readiness verification

**Task:** Add synthetic normalization-rule tests and clarify verification boundaries.

Added tests showing that the production medication mapping list was empty at that point, a test-only synthetic RxNorm mapping matched only its exact code, and unit projection distinguished canonical HbA1c `%`, incompatible HbA1c units, and unmapped test codes while preserving source units.

Updated setup, demo, and disclosure-risk documentation. Clarified pipeline failure behavior when the required aggregate audit report was absent or invalid and recorded that no current real-data affected-row audit was available at that stage.

**Files:** Normalization tests, pipeline tests, `README.md`, and related documentation.

**Verification:** `npm test` passed 39 tests. `node src/validate-research-query.mjs` passed with 215 eligible, 66 qualifying, 66 distinct qualifying, and 149 nonqualifying patients. These commands were run in this pass.

No challenge CSV ingestion or changes to source CSVs or existing databases occurred. Native Windows hard-link publication remained unverified because selected tests substituted exclusive-copy publication.

### 2026-12-27 — Direct-identifier surrogate update

**Task:** Replace omission-only handling for documented direct-identifier fields.

Replaced omission-only handling for the documented direct-identifier fields with keyed, domain-separated HMAC surrogate values. Kept the patient-key HMAC algorithm and namespace unchanged so existing patient joins remained consistent. Shared encounter fields use one domain across child tables.

Ingestion forces configured identifier columns to text to preserve leading zeros and applies overrides only to columns present in a source header. Unneeded demographic and financial fields remain omitted. `BIRTHDATE` remains a sensitive clinical field needed by the unchanged research query.

Synthetic tests checked deterministic output for a leading-zero test value, domain separation, cross-table consistency, blank preservation, and marker absence from sanitized data, audit output, logs, and API responses.

The first full-suite attempt exposed that minimal synthetic fixtures omit some optional columns. Pseudonymization was adjusted to apply configured rules only to fields present while preserving the test assertions.

**Files:** Pseudonymization and ingestion modules, synthetic tests, and documentation.

**Verification:** `npm test` passed 40 tests. `node src/validate-research-query.mjs` passed with 215 eligible, 66 qualifying, 66 distinct qualifying, and 149 nonqualifying patients.

Neither challenge CSVs nor existing databases were modified. Previously generated sanitized databases are not migrated in place. Generic medication normalization and comprehensive unit normalization remained incomplete. API authentication and query controls were subsequently implemented in the next recorded development stage. Native Windows hard-link publication remained unverified.

### 2026-12-27 — API Priority 2 access controls

**Task:** Add authentication, request limiting, and privacy-safe access auditing.

Added bearer authentication using `DUMROO_API_TOKEN`, fixed-length digest comparison with `timingSafeEqual`, a deterministic in-memory limit of 30 requests per 60 seconds per socket peer, and timestamp/outcome access auditing.

The public `/health` endpoint, fixed research SQL, count suppression, and generic database errors were retained.

Tests cover missing, invalid, and unconfigured credentials; authorized access; request limits; safe audit records; health checks; suppression; and database errors. Documentation describes restart, multi-process, reverse-proxy, and inference limitations.

**Files:** API authentication and middleware, access-audit logic, tests, and documentation.

**Verification:** `npm test` passed 43 tests with zero failures. `node src/validate-research-query.mjs` passed with 215 eligible, 66 qualifying, 66 distinct qualifying, and 149 nonqualifying patients. These commands were run after the implementation.

No CSVs, databases, pseudonymization keys, or research SQL were modified.

### 2026-12-27 — Row-level quality handling and code-specific unit rules

**Task:** Strengthen row-level accounting and add explicit laboratory-unit normalization rules.

Removed exact duplicate rows by comparing all parsed original columns before normalization. Added row-level rejection and aggregate reason counts for invalid dates, missing required keys, and unknown patient references. Enforced per-table source-row reconciliation:

`source rows = duplicate removals + rejected rows + accepted rows`

Added code-specific laboratory-unit projection while preserving original values and units. Retained the conservative medication-name allowlist.

Synthetic tests cover all seven configured date columns, duplicate distinctions, missing and orphan keys, audit reconciliation, conversion, and incompatible-unit cases.

**Files:** Ingestion and unit-normalization logic, tests, and documentation.

**Verification:** Focused tests passed 35 tests, and `npm test` passed 51 tests with zero failures after these implementation changes.

No full pipeline or independent validator was run for this change, and the real-data research counts were not reverified. No real CSVs or existing databases were processed or modified.

Selected tests use an exclusive-copy substitute for publication; native Windows hard-link behavior remains unverified. Documentation was reconciled with the current aggregate endpoints and normalization behavior.

### 2026-12-28 — Medication aggregate-name matching

**Task:** Prevent ambiguous medication-name matches in aggregate queries.

Updated the medication count endpoint to resolve exact allowlisted generic names to recognized salt-form aliases only when the unsalted name is also allowlisted. Ingredient queries match whole normalized components, while complete combination queries require an exact normalized combination. Arbitrary substring and free-form description matches are rejected.

Added synthetic tests for `metformin` and `metformin hydrochloride`, distinct-patient counting with duplicate medication rows, combinations, ambiguity rejection, and suppression below 10.

**Files:** `src/research-summary.mjs`, `tests/research-summary.test.js`, `tests/normalization-rules.test.js`, and related documentation.

**Verification:**
- `node --test tests/research-summary.test.js tests/normalization-rules.test.js` passed 23 tests.
- `npm test` passed 55 tests.
- A read-only authenticated API request to an existing current-schema sanitized verification database returned 215 for `name=metformin`.

The default `data/dumroo-sanitized.duckdb` was an older schema without generic-name columns and returned the existing generic 500 error. It was not modified.

No ingestion, source-data changes, or database writes were performed. Research SQL and its criteria were unchanged. The full-data pipeline result was not reproduced as part of this medication-matching change.

### 2026-12-28 — Proposal and documentation corrections

**Task:** Reconcile the proposal, README, design documentation, and AI-use attribution.

The project owner confirmed that a short demo video accompanies the submission. The previous proposal incorrectly suggested that no recorded demo was verified. The README and `DESIGN.md` were updated to reflect the owner's confirmation and clarify that the video is not stored in the repository.

Claude reviewed the proposal and identified issues involving the demo statement, incomplete AI-use attribution, and the lab API limitation.

The lab endpoint was checked in `src/research-summary.mjs`: it filters original `VALUE` and `UNITS`, not the derived canonical fields. The README, `DESIGN.md`, and requirements documentation now state this explicitly.

The owner confirmed that ChatGPT also assisted with project work. Codex's documented contributions and prior corrections remain recorded in the historical entries.

**Files:** Proposal and project documentation, including `README.md`, `DESIGN.md`, and requirements documentation.

**Verification and decisions:** No application code or tests changed for these documentation corrections. Previously recorded test results and dataset counts remain attributed to their actual runs; they are not presented as fresh verification of the latest code changes.

### 2026-12-27 and 28 — AI mistakes caught and Claude's role

Claude helped with problem selection, planning, setup commands, code review, debugging, and documentation.

- Claude's inspection script would have printed raw patient rows. ChatGPT flagged it, and the output was removed.
- AI-written ingestion code shifted UTC timestamps to local (IST) dates. Claude found this in review, and ingestion now keeps the written date.
- Codex specified a DuckDB package version that could not be installed. It was replaced with a published version.
- ChatGPT claimed `getRowObjectsJson()` does not exist. The claim was checked against the DuckDB documentation and rejected.

## Summary

AI assistance supported project setup, implementation planning, code changes, test development, debugging, review, and documentation.

Important decisions included preserving source calendar-date semantics, retaining original observation values and units, rejecting unsupported medication mappings and unit conversions, adding row-level data-quality accounting, implementing keyed pseudonymization and API access controls, and documenting the remaining risk of overlapping aggregate queries.

The project owner reviewed AI-generated suggestions and rejected unsupported assumptions rather than treating AI output as proof. Verification claims in this log refer to the commands and results recorded for each development stage.