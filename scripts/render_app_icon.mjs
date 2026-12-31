// Writes an image as the 1024 x 1024 PNG an iOS / Android app icon needs, to stdout.
//
//   node scripts/render_app_icon.mjs public/icon.svg > icon.png
//
// Used by generate-code when NEXT_PUBLIC_APP_ICON is not a PNG (code_generator/mobile_release.py, Issue #1600).
// The image keeps its proportions and is centered; transparent areas become white, because iOS allows no
// transparency in an app icon.
import sharp from 'sharp';

const SIZE = 1024;
const SVG_UNITS_DENSITY = 72;

const source = process.argv[2];
if (!source) {
  console.error('usage: node scripts/render_app_icon.mjs <image>');
  process.exit(2);
}

try {
  // An SVG is drawn at its own size and then scaled, so a 32 px icon would be blurred: raise its density first.
  const { format, width, height } = await sharp(source).metadata();
  const density = format === 'svg'
    ? Math.min(100000, Math.max(SVG_UNITS_DENSITY, (SVG_UNITS_DENSITY * SIZE) / Math.max(width, height)))
    : undefined;
  const png = await sharp(source, density ? { density } : {})
    .resize(SIZE, SIZE, { fit: 'contain', background: '#ffffff' })
    .flatten({ background: '#ffffff' })
    .png()
    .toBuffer();
  await new Promise((resolve, reject) => process.stdout.write(png, (error) => (error ? reject(error) : resolve())));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
