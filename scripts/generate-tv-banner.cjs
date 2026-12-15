// Gera o banner de TV 320x180 (android:banner) no build Android.
// O PNG nao e versionado: o conector do GitHub so aceita texto, entao o
// binario nasce aqui, igual aos WebP da Garagem do Flow Finance.
// Desenho simples sem dependencias: fundo escuro, circulo laranja com
// triangulo de play branco e faixa inferior. PNG escrito a mao (zlib).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const W = 320;
const H = 180;
const out = path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'res', 'drawable-xhdpi', 'tv_banner.png');

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

const raw = Buffer.alloc(H * (1 + W * 3));
for (let y = 0; y < H; y++) {
  const row = y * (1 + W * 3);
  raw[row] = 0; // filtro none
  for (let x = 0; x < W; x++) {
    const i = row + 1 + x * 3;
    // fundo: gradiente escuro azulado
    let r = 10 + Math.round((y / H) * 8);
    let g = 10 + Math.round((y / H) * 6);
    let b = 24 + Math.round((y / H) * 22);
    // circulo laranja central
    const dx = x - W / 2;
    const dy = y - H / 2;
    if (dx * dx + dy * dy <= 42 * 42) { r = 249; g = 115; b = 22; }
    // triangulo de play branco
    const inTri = x >= W / 2 - 12 && x <= W / 2 + 18 &&
      Math.abs(dy) <= (W / 2 + 18 - x) * 0.62;
    if (inTri) { r = 255; g = 255; b = 255; }
    raw[i] = r; raw[i + 1] = g; raw[i + 2] = b;
  }
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 2; // color type RGB
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw)),
  chunk('IEND', Buffer.alloc(0)),
]);

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, png);
console.log('tv_banner.png 320x180 gerado');
