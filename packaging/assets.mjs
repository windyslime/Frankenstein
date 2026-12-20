import { Resvg } from '@resvg/resvg-js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// 4-module flat geometric "F" mark (light alabaster + obsidian + slate + amber gold).
const mark = `<g>
  <rect x="3.5" y="3" width="4.8" height="8.3" rx="0.8" fill="#18181b"/>
  <rect x="3.5" y="12.7" width="4.8" height="8.3" rx="0.8" fill="#8a8a93"/>
  <rect x="9.9" y="3" width="10.6" height="4.6" rx="0.8" fill="#18181b"/>
  <rect x="9.9" y="9.7" width="8.3" height="4.6" rx="0.8" fill="#e5a93c"/>
</g>`;

const background = `<defs>
  <linearGradient id="paper" x2=".25" y2="1">
    <stop stop-color="#f8f8f6"/>
    <stop offset="1" stop-color="#efefec"/>
  </linearGradient>
</defs>`;

const render = (width, height, viewBox, body) => new Resvg(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${viewBox}">${background}${body}</svg>`
).render();

const icon = size => render(size, size, '0 0 36 36', `
  <rect x="1" y="1" width="34" height="34" rx="8" fill="url(#paper)"/>
  <rect x="1.35" y="1.35" width="33.3" height="33.3" rx="7.65" stroke="#18181b" stroke-opacity=".10" stroke-width=".5" fill="none"/>
  <g transform="translate(6 6)">${mark}</g>`).asPng();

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
    header[pos] = header[pos + 1] = size % 256;
    header.writeUInt16LE(1, pos + 4);
    header.writeUInt16LE(32, pos + 6);
    header.writeUInt32LE(data.length, pos + 8);
    header.writeUInt32LE(offset, pos + 12);
    offset += data.length;
    return data;
  });
  fs.writeFileSync(path.join(dir, 'app.ico'), Buffer.concat([header, ...images]));

  const panel = render(164, 314, '0 0 164 314', `
    <rect width="164" height="314" fill="url(#paper)"/>
    <g stroke="#18181b" stroke-opacity=".06" stroke-width="1" fill="none">
      <path d="M24 0v314M82 0v314M140 0v314M0 78h164M0 157h164M0 236h164"/>
    </g>
    <g transform="translate(82 152) scale(3.6) translate(-12 -12)">${mark}</g>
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
