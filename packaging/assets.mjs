import { Resvg } from '@resvg/resvg-js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Same face as DesktopTitlebar, with the gold accent from the rig studio.
const mask = `<g fill="none" stroke="#ffdb87" stroke-linejoin="round" stroke-linecap="round" stroke-width="1.65">
  <path d="M4 10V5l4-2h8l4 2v5l-3 2v6l-5 3-5-3v-6z"/>
  <path d="M7 12h10M9 7h6M12 13v4M4 15H2m18 0h2"/>
</g>`;
const background = `<defs>
  <linearGradient id="ink" x2=".25" y2="1"><stop stop-color="#393842"/><stop offset="1" stop-color="#101016"/></linearGradient>
</defs>`;
const render = (width, height, viewBox, body) => new Resvg(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${viewBox}">${background}${body}</svg>`
).render();
const icon = size => render(size, size, '0 0 36 36', `
  <rect x="1" y="1" width="34" height="34" rx="8" fill="url(#ink)"/>
  <rect x="1.4" y="1.4" width="33.2" height="33.2" rx="7.6" stroke="#ffffff" stroke-opacity=".18" stroke-width=".5" fill="none"/>
  <g transform="translate(6 6)">${mask}</g>`).asPng();

export function makeAssets(dir) {
  const iconset = path.join(dir, 'app.iconset');
  fs.mkdirSync(iconset, { recursive: true });
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const name = `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`;
      fs.writeFileSync(path.join(iconset, name), icon(size * scale));
    }
  }
  execFileSync('iconutil', ['-c', 'icns', iconset]);

  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  const images = sizes.map((size, index) => {
    const data = icon(size);
    const pos = 6 + index * 16;
    header[pos] = header[pos+1] = size % 256;
    header.writeUInt16LE(1, pos+4);
    header.writeUInt16LE(32, pos+6);
    header.writeUInt32LE(data.length, pos+8);
    header.writeUInt32LE(offset, pos+12);
    offset += data.length;
    return data;
  });
  fs.writeFileSync(path.join(dir, 'app.ico'), Buffer.concat([header, ...images]));

  const ticks = Array.from({length: 60}, (_, i) =>
    `<path transform="rotate(${6*i})" d="M0 -67v${i%5 ? 3 : 7}" />`).join('');
  const panel = render(164, 314, '0 0 164 314', `
    <rect width="164" height="314" fill="url(#ink)"/>
    <g transform="translate(82 152)" fill="none" stroke="#ffdb87">
      <g opacity=".22" stroke-width=".7">
        <circle r="108"/><circle r="89"/><circle r="72"/><circle r="53"/>
        <path d="M0 -124v74M0 50v74M-82 0h32M50 0h32"/>
      </g>
      <g opacity=".65">${ticks}</g>
      <path d="M0 -93l4 4 -4 4 -4 -4zM0 85l4 4 -4 4 -4 -4z" fill="#ffdb87"/>
      <g transform="scale(3.4) translate(-12 -12)">${mask}</g>
    </g>
  `);
  const png = path.join(dir, 'panel.png');
  fs.writeFileSync(png, panel.asPng());
  // NSIS requires a classic Windows BMP, bottom-up 24-bit BGR with padded rows.
  const { width, height, pixels } = panel;
  const stride = (width * 3 + 3) & ~3;
  const bmp = Buffer.alloc(54 + stride * height);
  bmp.write('BM');
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeUInt32LE(width, 18);
  bmp.writeUInt32LE(height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * 4;
      const dst = 54 + (height - 1 - y) * stride + x * 3;
      bmp[dst] = pixels[src+2];
      bmp[dst+1] = pixels[src+1];
      bmp[dst+2] = pixels[src];
    }
  }
  fs.writeFileSync(path.join(dir, 'panel.bmp'), bmp);
}
