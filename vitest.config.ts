import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "path";
import fs from "fs";

// Some hand-written modules import generated, gitignored ones, so a checkout without
// generate-code (the CI Unit Tests job) cannot resolve them. Unit tests mock those modules, but
// Vite's import analysis still needs the specifier to resolve, so fall back to an empty stub
// only when the generated file is missing; a generated file always wins. The specifier is
// matched by the file it names, whatever its spelling: relative ('./catalog'), aliased
// ('@/lib/home/catalog') or already rewritten to an absolute path by the '@' alias. Every
// spelling resolves to the same stub, so a vi.mock of any of them replaces the one module all
// importers share.
const GENERATED_STUBS: Record<string, string> = {
  "lib/dashboard/catalog": "test/stubs/dashboard-catalog.ts",
  "lib/_access_scope": "test/stubs/access-scope.ts",
  "lib/home/catalog": "test/stubs/home-catalog.ts",
  "lib/approval_request/resolve_target": "test/stubs/resolve-target.ts",
  "lib/home/sources": "test/stubs/home-sources.ts",
  "components/home/lists": "test/stubs/home-lists.ts",
};
// A generated module is a .ts or a .tsx file.
function generatedExists(key: string): boolean {
  return fs.existsSync(path.resolve(__dirname, `${key}.ts`)) || fs.existsSync(path.resolve(__dirname, `${key}.tsx`));
}
function generatedModuleKey(source: string, importer: string): string | null {
  let absolute: string;
  if (source.startsWith("@/")) absolute = path.resolve(__dirname, source.slice(2));
  else if (source.startsWith("./") || source.startsWith("../")) absolute = path.resolve(path.dirname(importer), source);
  else if (path.isAbsolute(source)) absolute = source;
  else return null;
  const key = path.relative(__dirname, absolute).split(path.sep).join("/").replace(/\.tsx?$/, "");
  return key in GENERATED_STUBS ? key : null;
}
const generatedFallback = {
  name: "generated-module-fallback",
  enforce: "pre" as const,
  resolveId(source: string, importer?: string) {
    if (!importer) return null;
    const key = generatedModuleKey(source, importer);
    if (!key) return null;
    if (generatedExists(key)) return null;
    return path.resolve(__dirname, GENERATED_STUBS[key]);
  },
};

// The resolveId decision above depends on whether the generated files exist, but Vitest's
// on-disk transform cache is not keyed on it. A cache written while the files were absent
// (e.g. an earlier run before generate-code) keeps the stub-resolved import of ./catalog, so
// after generate-code vi.mock('./catalog') no longer matches and the dashboard tests fail with
// a TypeError (Issue #1185). Give each generated/stub state its own cache directory so a cache
// never outlives the state it was written under.
const generatedState = Object.keys(GENERATED_STUBS)
  .map((key) => (generatedExists(key) ? "1" : "0"))
  .join("");

// prj:sync lists generator tests whose script the consumer replaces (Issue #1070); a
// checkout that never ran prj:sync has no list, so every generator test runs.
function prjSyncExcludedTests(): string[] {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, ".prj-sync-excluded-tests.json"), "utf-8"),
    );
    return Array.isArray(parsed.tests) ? parsed.tests.filter((t: unknown) => typeof t === "string") : [];
  } catch {
    return [];
  }
}

export default defineConfig({
  plugins: [react(), generatedFallback],
  test: {
    typecheck: { tsconfig: "./tsconfig.test.json" },
    fsModuleCachePath: path.resolve(
      __dirname,
      "node_modules",
      ".vitest-cache",
      `generated-${generatedState}`,
    ),
    environment: "jsdom",
    globals: true,
    setupFiles: ["./vitest.setup.ts"],
    server: {
      deps: {
        inline: ["@mui/material", "@mui/x-data-grid"],
      },
    },
    exclude: [
      "**/node_modules/**",
      // Expo mobile app (generated) and its Playwright specs: separate project, own runner.
      "mobile/**",
      "**/dist/**",
      "**/utils/templates/**",
      // Claude Code git worktrees: other branches' checkouts with their own
      // tree state. Collecting their tests reports their failures as ours.
      ".claude/worktrees/**",
      // dev-full.test.ts: CI integration test requiring full docker stack + generate-code run.
      // cleanup.test.ts: excluded from normal suite because cleanup:all deletes
      //   lib/dashboard/catalog.ts, causing subsequent DashboardWidget.test imports to fail.
      //   Re-enable in isolated run (e.g. npm run test:flows) after ensuring catalog.ts exists.
      "**/test/flows/**",
      // x-payment gate fixture: run by scripts/check_payment_gate_fixture.sh
      // against generated code, with its own config (and the copy it stages
      // under .generated-payment-gate/).
      "code_generator/tests/fixtures/payment_gate/**",
      ".generated-payment-gate/**",
      // Mention gate fixture: its tests import the generated lib/mention/*.ts, so
      // scripts/check_mention_gate_fixture.sh runs them against generated code, with
      // its own config (and the copy it stages under .generated-mention-gate/).
      "code_generator/tests/fixtures/mention_gate/**",
      ".generated-mention-gate/**",
      // Attachment bridge ownership fixture: run by
      // code_generator/tests/test_attachment_actions.py against the rendered
      // template, with its own config (and the copy it stages under
      // .generated-attachment-bridge-test/).
      "code_generator/tests/fixtures/attachment_bridge_actions/**",
      ".generated-attachment-bridge-test/**",
      // Security-matrix gate fixture: its Server Action flows import generated fixture entities, so
      // scripts/check_security_matrix_e2e_gate_fixture.sh runs them inside the copy it stages under
      // .generated-security-matrix-e2e-gate/ (that copy is never part of this repository's own suite).
      "code_generator/tests/fixtures/security_matrix_e2e_gate/**",
      ".generated-security-matrix-e2e-gate/**",
      // Generator tests of a script the consumer's prj/ replaces (written by prj:sync).
      ...prjSyncExcludedTests(),
    ],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./"),
    },
  },
});
