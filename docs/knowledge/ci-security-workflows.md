# CI security workflows and the vulnerability reporting policy

## Reporting policy

`SECURITY.md` at the repository root is the policy GitHub shows on the
Security and quality tab. Reports go through GitHub private vulnerability reporting, which
is enabled on the repository. The stated response targets are an
acknowledgement within 5 business days and a first assessment within 10
business days. The same text is carried by `app-template`.

## Workflow hardening

Every file under `.github/workflows/`:

- pins each `uses:` reference to a full 40-character commit SHA with a
  trailing `# vX.Y.Z` comment, and
- declares `permissions: contents: read` at the top level. A job that needs
  more (the CodeQL analysis job needs `security-events: write`) declares that
  itself.

`code_generator/tests/test_own_workflows_hardened.py` fails when either
property is lost. The canonical consumer workflow is checked separately by
`test_consumer_ci_action_pins.py`.

To bump an action, resolve the new tag to its commit SHA, replace both the SHA
and the version comment, and keep them in step.

## CodeQL

`.github/workflows/codeql.yml` is the advanced setup. It analyses `actions`,
`javascript-typescript` and `python` with the `security-extended` query suite,
on pushes and pull requests to `develop` and `main`, and weekly.

`.github/codeql/codeql-config.yml` (passed as `config-file`) excludes
`code_generator/tests/**` from analysis. Those tests render Jinja2 templates
into TypeScript source with `autoescape=False` on purpose, and
`py/jinja2/autoescape-false` reported this again on each PR that added such a
test (#1384, #1392). Generator code and templates are still analysed. Add a
path to `paths-ignore` only for code that is neither shipped nor generated.

GitHub's CodeQL *default setup* and an advanced workflow conflict, so the
default setup must be switched off (`state: not-configured` on the
`code-scanning/default-setup` endpoint) when the workflow lands. Alerts are
reviewed by maintainers before anyone discusses their content publicly.

## OSV-Scanner

`.github/workflows/osv-scanner.yml` gives a second opinion next to `npm audit`
and `pip-audit`. It scans `package-lock.json` and `requirements.txt` only; the
generated mobile app's dependencies are covered by the mobile dependency audit
and are out of scope. `requirements.txt` must stay a full pip-compile lock:
given only lower bounds, OSV-Scanner resolves the transitive tree itself and
reports versions CI never installs (see "Python lock file" in
[dependency-and-resource-controls.md](dependency-and-resource-controls.md)).
Each finding is reported once per dependency path, so one vulnerable package
can raise two or more alerts.

| Trigger | Behaviour |
|---|---|
| weekly (Monday) and manual | full scan, SARIF uploaded to code scanning |
| pull request touching a scanned file | compares head with base and lists newly introduced vulnerabilities in the job log; no SARIF upload, because a fork or Dependabot token cannot write code-scanning results |

Both jobs run with `fail-on-vuln: false`, so they report and never block. They
are not a required check. Criteria for making the pull-request scan blocking
(flip `fail-on-vuln` to `true` and add it to the required checks): at least
four consecutive weekly runs with no finding that the existing gates
(`npm audit --audit-level=high`, `pip-audit`) did not also report, and a
written rule for advisories OSV reports but the other sources do not
(accept with a dated reason, or fix).

## OpenSSF Scorecard

`.github/workflows/scorecard.yml` runs the Scorecard action weekly (and on
branch-protection changes and manually) and uploads SARIF to code scanning
under the `scorecard` category; it also publishes the score to the public
Scorecard API. It is report-only. Its job holds `security-events: write` and
`id-token: write` (the latter for result publishing); the workflow default
stays `contents: read`. A check that scores below 5 is either opened as a
follow-up Issue or recorded as accepted, with a reason, on the tracking Issue.

### Accepted Scorecard findings

Recorded 2026-11-25 from the first run (alerts #161–#168). Review each entry
when its condition changes, or by 2027-05-31 at the latest.

| Check (alert) | Score | Status and reason |
|---|---|---|
| Code-Review (#166) | 0 | **Accepted for now.** The project has one active maintainer, so changes merge through the admin bypass of the `main` ruleset without a second approval. Compensating controls: required CI, CodeQL, Semgrep and workflow-lint checks, and the per-task gates in `CLAUDE.md`. Revisit when a second reviewer is available (CODEOWNERS for security-critical paths). |
| Branch-Protection (#161) | 5 | **Partly accepted.** Required status checks and stale-review dismissal are now in place (see "Branch rulesets"). The admin bypass of the review rule follows from Code-Review above. |
| Fuzzing (#165) | 0 | **Accepted.** No fuzzer integration. The candidate with real value is property-based testing (Hypothesis) of the YAML/schema parsers in `code_generator/`. |
| CII-Best-Practices (#167) | 0 | **Open.** The OpenSSF Best Practices "passing" badge is a self-assessment form; no code change. |
| SAST (#163) | 8 | **Open.** CodeQL runs on every push and PR to `main`/`develop`; Scorecard counts commits whose PR had no completed SAST run. |
| CI-Tests (#168) | 6 | **Addressed.** The CI checks are required by the *Required checks* ruleset, which has no bypass. The score rises as new PRs merge. |
| Security-Policy (#162) | 4 | Fixed: `SECURITY.md` now links the private reporting URL. |
| Vulnerabilities (#164) | 9 | Fixed: minimatch override raised to `^11.0.9` (GHSA-g3hv-75wg-m249). |

## Dependabot auto-merge

`.github/workflows/dependabot-auto-merge.yml` turns on auto-merge (squash) for
a Dependabot PR to `main` or `develop` when `dependabot/fetch-metadata`
reports a semver patch or minor update. A grouped PR is reported with its
highest update type. Major updates get no auto-merge. The PR then merges by
itself once a maintainer approves it and every required check passes, so
handling a routine update takes one click.

The workflow does not approve. The organization's Actions policy does not let
workflows approve pull requests, and GitHub rejects the built-in GitHub
Actions app as a ruleset bypass actor ("must be part of the ruleset source or
owner organization"). Making it fully automatic would need a dedicated GitHub
App as the bypass actor, with its key stored as a Dependabot secret.

The switch is `AUTOMERGE_ENABLED` in the job's `env`. It depends on:

1. **Settings → General → Pull Requests → Allow auto-merge** (enabled).
2. The required checks on `main` and `develop` (ruleset *Required checks*,
   below). Without them, auto-merge would merge as soon as the approval lands.

A merge made through auto-merge enabled with the `GITHUB_TOKEN` does not
trigger other workflows, so the `push` runs on the target branch (CI, CodeQL)
do not start for an auto-merged Dependabot PR. The same checks already ran on
the PR head.

## Branch rulesets

Two repository rulesets cover `main` and `develop`, kept apart so that the
status checks have no bypass at all:

| Ruleset | Rules | Bypass |
|---|---|---|
| *Required checks* | required status checks: `Lint`, `Unit Tests`, `Python Generator Tests`, `E2E Tests`, `Dependency Audit`, `Hand-written Route Guards`, `Semgrep`, `Dependency Review`, `Secret Scan (gitleaks)`, `Analyze (javascript-typescript)`, `Analyze (python)`, `Analyze (actions)` | none, admins included |
| *Master protection* | no deletion, no force push, pull request with 1 approval, stale approvals dismissed on push | admin role, through a pull request only |

A required check must come from a workflow with no trigger-level `paths:`
filter. Otherwise a PR that does not touch those paths waits forever for a
check that never starts. `Workflow Lint`, `OSV-Scanner` and the mobile package versions check are path-filtered
and must stay out of the list. Renaming a job in `ci.yml`,
`security-checks.yml` or `codeql.yml` changes its check name, so update the
ruleset in the same change. Read the current list with
`gh api repos/rhymion/app-generator/rulesets`.

## Mobile package versions workflow

`.github/workflows/mobile-dependencies.yml` runs weekly, on demand and on a pull request that touches the mobile package template. It
generates `mobile/` and asks Expo whether the pinned versions belong together, and compares every installed package, peers included, with
Expo's list (`npm run check:mobile-dependencies`). It is path-filtered,
so it must stay out of the required checks. See `mobile-app.md` ("Package versions").

## Dynamic Scans workflow

`.github/workflows/dynamic-scans.yml` runs weekly (Monday) and on demand. It builds
and starts a generated app on the disposable test database, as the end-to-end job
does, fetches `/api/openapi.json` with the seeded test admin API key (the fixed
default of `scripts/seed-baseline-credentials.ts`, valid only under `NODE_ENV=test`;
no repository secret is used), and runs four checks. Everything is uploaded as the
`dynamic-scan-results` artifact and summarized in the job summary
(`scripts/summarize_dynamic_scans.py`).

| Check | Blocks? | What it does |
|---|---|---|
| OWASP ZAP baseline | no | Passive scan of the running app (`zap-baseline.py`, image pinned by digest). |
| OWASP ZAP API scan | no | `zap-api-scan.py` driven by the generated OpenAPI document, sending the API key. |
| Schemathesis | no | Fuzzes the API against the same document; the summary counts "server error" and "schema violation" failures. |
| Nuclei | yes | Runs every template in `security/nuclei/templates`; any match fails the job. |

Triaged false positives are recorded with a reason in `.zap/rules.tsv` (ZAP) and
`schemathesis.toml` (Schemathesis).

`/api/openapi.json` returns only the entities the caller may read (`lib/openapi/filter.ts`).
The ZAP API scan and Schemathesis therefore see only what the seeded test admin API key
may read. `scripts/seed-baseline.ts` grants that role a fixed list of entities (the default
schema's `app_setting` is not on it, and neither is any entity a consumer adds), so the
scans do not cover the endpoints of an entity outside the list, and they do not fail for it.
To cover every entity, run them with a key whose owner can read all of them.

Criteria for making the ZAP scans fail on High findings: at least four consecutive
weekly runs whose High alerts are all either fixed or listed in `.zap/rules.tsv` with
a reason. Then change `-I` to a `FAIL` entry for each High rule id in `.zap/rules.tsv`
and drop `-I`. Schemathesis stays report-only until the same four runs show no
unexplained "server error" failure; then remove `continue-on-error`.

### Nuclei templates

`security/nuclei/README.md` explains how to add a template. Each template matches a
condition that must not occur (a missing default security header, an authenticated route
that answers anonymously, a reachable `.env` or source map). `security/nuclei/check_templates_fire.sh`
starts a deliberately broken stand-in server (`security/nuclei/broken_app.py`) and fails
unless every template reports a finding against it.

## Security Checks workflow

`.github/workflows/security-checks.yml` runs on pull requests and on pushes to
`main` and `develop`, weekly, and on demand. It uses no secret, and its checks
are not path-filtered, so each one reports on every pull request.

| Job | Blocks? | What it does |
|---|---|---|
| Secret Scan (gitleaks) | yes | Runs the `gitleaks` CLI (pinned version, SHA-256 checked; not the GitHub Action, which needs a license for organizations). A pull request is scanned over the commits it adds; pushes and the weekly run scan the full history of the checked-out branch only. |
| Dependency Review | yes | `actions/dependency-review-action` fails a pull request that adds or bumps a dependency to a version with a High or Critical advisory. |
| Semgrep | project rules: yes; registry packs: no | `scripts/semgrep_scan.sh` scans the repository sources and a freshly generated app. |

### gitleaks

Reviewed findings of the full-history scan are listed in `.gitleaksignore`,
each with the reason it is not a credential. An entry is an exact
`commit:file:rule:line` fingerprint, so a new secret of the same shape in the
same file is still reported. Do not add an entry to turn a run green: rotate
the credential, or record why the value is harmless.

The full-history scan passes `--log-opts="--full-history HEAD"`. Without it
gitleaks scans `git log --all`, every branch the `fetch-depth: 0` checkout
fetched, but reads only the checked-out branch's `.gitleaksignore`. A finding
allowlisted on develop then fails every push to main until develop is merged
into main. With the scan limited to `HEAD`, an entry and the commit it covers
always reach a branch together. The weekly run (on main) therefore does not
cover commits that exist only on develop or a feature branch; the develop
push and the pull request scans cover those.

Run it locally with `gitleaks detect --source . --redact --log-opts="--full-history HEAD"`.

GitHub secret scanning and push protection are repository settings, not files.
They are verified with
`gh api repos/rhymion/app-generator --jq .security_and_analysis`.

### Semgrep

- **Project rules** live in `.semgrep/rules.yml` and `.semgrep/use_server_rules.yml`
  (rules that need the `'use server'` directive at the top of the file) with test
  cases in the files of the same name (`.semgrep/rules.ts`, `.semgrep/rules.tsx`,
  `.semgrep/use_server_rules.ts`; run `cd .semgrep && semgrep test .`). Each rule
  has a fixture that triggers it and one that does not. They are blocking from the
  start because the tree has no findings: raw `$queryRawUnsafe` / `$executeRawUnsafe`,
  `dangerouslySetInnerHTML`, `eval()` / `new Function()`, an entity-only
  `requireEntityPermission` / `canAccessEntity` / `requireApiPermission` check for
  `update`, `delete` or `invalidate` (the generated invalidate action is gated by the
  `delete` permission; `Operation` has no separate invalidate or action value) in a
  function with no record-level resolution: `requireRecordPermission`,
  `requireApiRecordPermission`, `canAccessRecord`, `resolveRecordPermissions`, an inline
  `creator?.update` / `creator?.delete` flag check (generated bulk routes) or a
  `creator_id ===` ownership comparison (`x-self-only`) (test files are exempt), a `'use server'` function that writes through Prisma with no
  `getSessionUserIdOrThrow` / `requireEntityPermission` / `requireRecordPermission` /
  `requireDualAuth` / `auth` call, public object storage (`access: 'public'`, public
  ACLs, `allUsers`), a secret-named value compared with `==` / `===` / `!=` / `!==`,
  and logging a request body or headers. A deliberate exception takes an inline
  `// nosemgrep: <rule-id>` with the reason.
- **Registry packs** (`p/typescript`, `p/nextjs`, `p/owasp-top-ten`) are
  report-only. Their SARIF files are uploaded as the `semgrep-results` artifact
  and the counts are written to the job summary. They become blocking, for
  findings that are new relative to the baseline below, once the baseline is
  triaged.
- **Generated app**: `generate-code` runs in a scratch copy of the tree and the
  same scans run on the copy. The generator repository holds its generated
  output in place, so today the generated scan reports the same findings as
  the source scan.

Run both scans locally with `bash scripts/semgrep_scan.sh --registry`
(needs `semgrep` and the packages in `requirements.txt`; results go to
`semgrep-results/`). The script runs the fixture test first and exits 3 when
`semgrep` is not installed. It is step 16c of the update-generator Completion
gate, so the project rules run in the local gate as well as in CI.

Registry baseline, measured with Semgrep 1.183.0 when this was added (10
findings):

| Rule | Count | File |
|---|---|---|
| `dependabot-missing-cooldown` | 6 | `.github/dependabot.yml` |
| `missing-autoescape-disabled` | 2 | `code_generator/generate.py`, `code_generator/generate_types.py` |
| `gcm-no-tag-length` | 2 | `lib/compliance/attachment_name_crypto.ts`, `lib/mfa/crypto.ts` |

The Jinja2 findings are intended: the templates generate TypeScript, not HTML.
The two `gcm-no-tag-length` findings need a decision on whether to pass an
explicit authentication tag length to `createDecipheriv`.

## Workflow Lint

`.github/workflows/workflow-lint.yml` runs `actionlint` and `zizmor` on pull
requests and pushes that touch `.github/`. Both fail on any finding. It is
path-filtered, so do not make its checks required in branch protection.

`.github/zizmor.yml` requires every action to be pinned to a commit SHA and
suppresses `dependabot-cooldown`, with the reason in the file. `pull_request_target`
is reported by zizmor's `dangerous-triggers` audit and is not used. Every
`actions/checkout` step sets `persist-credentials: false`.

Run both locally with `zizmor --no-online-audits .github` and `actionlint`.

`actionlint` runs `shellcheck` on every `run:` script only when `shellcheck` is on
`PATH`, and it skips that check silently otherwise. A local `actionlint` that exits 0
on a machine without `shellcheck` is therefore not equivalent to the CI run, which has
it. Install `shellcheck` first (for example `pip install shellcheck-py` into a venv)
and confirm it is found with `which shellcheck` before trusting a clean result. A
`shellcheck` directive must be on its own comment line; text after the code on the
same line is a parse error.

## Static checks run by CI

Two checks that used to run only by hand are CI steps:

| Check | Where |
|---|---|
| `npm run check:generated` | `E2E Tests` job, right after the app is generated and built |
| `npm run check:handwritten-routes` | the `Hand-written Route Guards` job |

A new violation reported by either is a finding to fix, not something to add
to an allowlist to turn the run green.

See also [security-asvs-coverage.md](security-asvs-coverage.md), which maps each OWASP ASVS 5.0 requirement to the code, test or Issue that covers it.
