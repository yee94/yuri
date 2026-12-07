/** Standard QR byte-mode, versions 1–40-L, mask 0.
 * This path keeps native QR generation independent of Canvas/DOM and Node.
 * Oversized input is rejected rather than displaying an unscannable code.
 */
export function assistantQRMatrix(value: string): boolean[][] {
  const bytes: number[] = [];
  for (const ch of value) {
    const n = ch.codePointAt(0)!;
    if (n < 0x80) bytes.push(n);
    else if (n < 0x800) bytes.push(0xc0 | n >> 6, 0x80 | n & 63);
    else if (n < 0x10000) bytes.push(0xe0 | n >> 12, 0x80 | n >> 6 & 63, 0x80 | n & 63);
    else bytes.push(0xf0 | n >> 18, 0x80 | n >> 12 & 63, 0x80 | n >> 6 & 63, 0x80 | n & 63);
  }
  const blockCounts = [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25];
  const parityLengths = [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30];
  const totalWords = (v: number) => {
    let m = (16 * v + 128) * v + 64;
    if (v >= 2) { const a = Math.floor(v / 7) + 2; m -= (25 * a - 10) * a - 55; }
    return Math.floor((v >= 7 ? m - 36 : m) / 8);
  };
  let ver = 1;
  const capacity = (v: number) => totalWords(v) - blockCounts[v - 1] * parityLengths[v - 1];
  while (ver <= 40 && 4 + (ver < 10 ? 8 : 16) + bytes.length * 8 > capacity(ver) * 8) ver++;
  if (!bytes.length || ver > 40) throw new Error('qr_capacity');
  const dataWords = capacity(ver), ecLength = parityLengths[ver - 1], blockCount = blockCounts[ver - 1], bits: number[] = [];
  const push = (n: number, w: number) => { for (let i = w - 1; i >= 0; i--) bits.push(n >> i & 1); };
  push(4, 4); push(bytes.length, ver < 10 ? 8 : 16); bytes.forEach(b => push(b, 8)); push(0, Math.min(4, dataWords * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((r, b) => r << 1 | b, 0));
  for (let i = 0; data.length < dataWords; i++) data.push(i % 2 ? 0x11 : 0xec);
  const exp: number[] = [], log: number[] = [];
  for (let i = 0, x = 1; i < 255; i++) { exp[i] = x; log[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
  const mul = (a: number, b: number) => a && b ? exp[(log[a] + log[b]) % 255] : 0;
  let gen = [1];
  for (let i = 0; i < ecLength; i++) {
    const next = new Array<number>(gen.length + 1).fill(0);
    gen.forEach((c, j) => { next[j] ^= c; next[j + 1] ^= mul(c, exp[i]); });
    gen = next;
  }
  const blocks: number[][] = [], parity: number[][] = [], shortSize = Math.floor(dataWords / blockCount), longBlocks = dataWords % blockCount;
  for (let b = 0, off = 0; b < blockCount; b++) {
    const sz = shortSize + (b >= blockCount - longBlocks ? 1 : 0), blk = data.slice(off, off += sz), rem = [...blk, ...new Array<number>(ecLength).fill(0)];
    blocks.push(blk);
    for (let i = 0; i < sz; i++) { const c = rem[i]; for (let j = 0; j < gen.length; j++) rem[i + j] ^= mul(gen[j], c); }
    parity.push(rem.slice(sz));
  }
  const wire: number[] = [], size = ver * 4 + 17;
  for (let i = 0; i <= shortSize; i++) for (const blk of blocks) if (i < blk.length) wire.push(blk[i]);
  for (let i = 0; i < ecLength; i++) for (const blk of parity) wire.push(blk[i]);
  const matrix = Array.from({ length: size }, () => new Array<boolean | null>(size).fill(null));
  for (const [r0, c0] of [[0, 0], [size - 7, 0], [0, size - 7]])
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++)
      if (r0 + r >= 0 && r0 + r < size && c0 + c >= 0 && c0 + c < size)
        matrix[r0 + r][c0 + c] = r >= 0 && r <= 6 && c >= 0 && c <= 6 && (r === 0 || r === 6 || c === 0 || c === 6 || r >= 2 && r <= 4 && c >= 2 && c <= 4);
  const pos: number[] = [];
  if (ver >= 2) {
    const cnt = Math.floor(ver / 7) + 2, step = ver === 32 ? 26 : Math.floor((ver * 4 + cnt * 2 + 1) / (cnt * 2 - 2)) * 2;
    pos.push(6); for (let p = size - 7; pos.length < cnt; p -= step) pos.splice(1, 0, p);
  }
  for (const r0 of pos) for (const c0 of pos) if (matrix[r0][c0] === null)
    for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) matrix[r0 + r][c0 + c] = Math.max(Math.abs(r), Math.abs(c)) !== 1;
  for (let i = 8; i < size - 8; i++) { if (matrix[6][i] === null) matrix[6][i] = i % 2 === 0; if (matrix[i][6] === null) matrix[i][6] = i % 2 === 0; }
  const deg = (n: number) => { let r = 0; while (n) { n >>>= 1; r++; } return r; };
  const bch = (n: number, poly: number) => { let r = n; while (deg(r) >= deg(poly)) r ^= poly << deg(r) - deg(poly); return r; };
  const fmt = (8 << 10 | bch(8 << 10, 0x537)) ^ 0x5412, vbits = ver << 12 | bch(ver << 12, 0x1f25);
  for (let i = 0; i < 15; i++) { const d = !!(fmt >> i & 1); matrix[i < 6 ? i : i < 8 ? i + 1 : size - 15 + i][8] = d; matrix[8][i < 8 ? size - i - 1 : i < 9 ? 15 - i : 15 - i - 1] = d; }
  matrix[size - 8][8] = true;
  for (let i = 0; ver >= 7 && i < 18; i++) matrix[Math.floor(i / 3)][i % 3 + size - 11] = matrix[i % 3 + size - 11][Math.floor(i / 3)] = !!(vbits >> i & 1);
  for (let col = size - 1, row = size - 1, dir = -1, bit = 0; col > 0; col -= 2) {
    if (col === 6) col--;
    while (true) {
      for (let c = 0; c < 2; c++) if (matrix[row][col - c] === null) {
        const d = bit < wire.length * 8 && !!(wire[Math.floor(bit / 8)] >> 7 - bit % 8 & 1);
        matrix[row][col - c] = (row + col - c) % 2 === 0 ? !d : d; bit++;
      }
      row += dir;
      if (row < 0 || row >= size) { row -= dir; dir = -dir; break; }
    }
  }
  return matrix.map(line => line.map(Boolean));
}

export function assistantQRSvg(value: string) {
  const matrix = assistantQRMatrix(value), size = matrix.length + 8, path: string[] = [];
  matrix.forEach((row, y) => row.forEach((dark, x) => { if (dark) path.push(`M${x + 4} ${y + 4}h1v1h-1z`); }));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size * 4}" height="${size * 4}" viewBox="0 0 ${size} ${size}"><path fill="white" d="M0 0h${size}v${size}H0z"/><path fill="black" d="${path.join('')}"/></svg>`;
}
