import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ headers: vi.fn() }));
vi.mock("next-intl/server", () => ({ getLocale: vi.fn() }));
vi.mock("@mui/material-nextjs/v15-appRouter", () => ({ AppRouterCacheProvider: () => null }));
vi.mock("./globals.css", () => ({}));

async function metadata(icon: string) {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_APP_ICON", icon);
  return (await import("./layout")).metadata;
}

describe("browser tab icon", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("is the configured icon", async () => {
    expect((await metadata("/icon.svg")).icons).toEqual({ icon: "/icon.svg" });
  });

  it("is left to the browser's own /favicon.ico request when none is configured", async () => {
    expect(await metadata("")).not.toHaveProperty("icons");
    expect(existsSync(path.resolve(__dirname, "../public/favicon.ico"))).toBe(true);
  });

  // Next.js lists app/favicon.ico before metadata.icons, so it would compete with the configured icon.
  it("has no app/favicon.ico beside it", () => {
    expect(existsSync(path.resolve(__dirname, "favicon.ico"))).toBe(false);
  });
});
