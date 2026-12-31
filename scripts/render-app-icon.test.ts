import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** scripts/render_app_icon.mjs: the Web app's icon as the PNG iOS and Android need (Issue #1600). */
const SCRIPT = resolve(__dirname, 'render_app_icon.mjs');
const run = (...args: string[]) => spawnSync('node', [SCRIPT, ...args], { maxBuffer: 32 * 1024 * 1024 });

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'app-icon-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('render_app_icon.mjs', () => {
  it('draws a small, wide SVG as an opaque 1024 px square on white', async () => {
    const svg = join(dir, 'icon.svg');
    writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="12"><rect width="24" height="12" fill="#ff0000"/></svg>');
    const { status, stdout } = run(svg);
    expect(status).toBe(0);
    const { data, info } = await sharp(stdout).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 1024, height: 1024, channels: 3 });
    const pixel = (x: number, y: number) => [...data.subarray((y * 1024 + x) * 3, (y * 1024 + x) * 3 + 3)];
    expect(pixel(512, 512)).toEqual([255, 0, 0]);
    expect(pixel(512, 10)).toEqual([255, 255, 255]);
    // Drawn at full size, not scaled up from 24 px: the edge is sharp.
    expect(pixel(512, 250)).toEqual([255, 255, 255]);
    expect(pixel(512, 262)).toEqual([255, 0, 0]);
  });

  it('fails with a message for a file it cannot read and without an argument', () => {
    const broken = join(dir, 'broken.svg');
    writeFileSync(broken, 'not an image');
    const result = run(broken);
    expect(result.status).toBe(1);
    expect(result.stderr.toString()).not.toBe('');
    expect(run().status).toBe(2);
  });
});
