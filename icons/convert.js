/**
 * 图标转换脚本：SVG → 多分辨率 ICO
 */
const sharp = require('sharp');
const pngToIco = require('png-to-ico').default || require('png-to-ico');
const fs = require('fs');
const path = require('path');

const ICONS = ['icon1', 'icon2', 'icon3'];
const SIZES = [256, 128, 64, 48, 32, 24, 16];
const ICON_DIR = __dirname;

async function convertAll() {
  for (const name of ICONS) {
    const svgPath = path.join(ICON_DIR, `${name}.svg`);
    const icoPath = path.join(ICON_DIR, `${name}.ico`);
    const pngBuffers = [];

    for (const size of SIZES) {
      const png = await sharp(svgPath, { density: 384 })
        .resize(size, size)
        .png()
        .toBuffer();
      pngBuffers.push(png);
    }

    const ico = await pngToIco(pngBuffers);
    fs.writeFileSync(icoPath, ico);
    console.log(`[OK] ${name}.ico  (${SIZES.join(', ')} px)`);
  }
  console.log('\nAll icons converted.');
}

convertAll().catch(err => {
  console.error('[ERROR]', err);
  process.exit(1);
});
