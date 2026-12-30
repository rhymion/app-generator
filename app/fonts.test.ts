import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const PUBLIC = path.resolve(__dirname, "../public");
const FONTS = path.join(PUBLIC, "fonts");
const SIGNATURES = ["\x00\x01\x00\x00", "OTTO", "wOFF", "wOF2"];

function isFont(file: string) {
  const start = Buffer.alloc(4);
  const fd = openSync(file, "r");
  try {
    readSync(fd, start, 0, 4, 0);
  } finally {
    closeSync(fd);
  }
  return SIGNATURES.includes(start.toString("latin1"));
}

// A failed download can save an error page under a font's name; the server still answers 200 (Issue #1588).
describe("bundled fonts", () => {
  it("are fonts, whatever is in public/fonts/", () => {
    const files = existsSync(FONTS) ? readdirSync(FONTS, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()) : [];
    // A license text or a note may lie beside a font.
    const fonts = files.filter((f) => !/\.(txt|md)$/i.test(f.name)).map((f) => path.join(f.parentPath, f.name));
    expect(fonts.filter((f) => !isFont(f))).toEqual([]);
  });

  it("does not take an error page for a font", () => {
    expect(isFont(path.join(PUBLIC, "file.svg"))).toBe(false);
  });

  it("exist when the stylesheet names them", () => {
    const css = readFileSync(path.resolve(__dirname, "globals.css"), "utf8");
    const urls = [...css.matchAll(/url\(['"]?(\/fonts\/[^'")]+)/g)].map((m) => m[1]);
    expect(urls.filter((u) => !existsSync(path.join(PUBLIC, u)))).toEqual([]);
  });
});
