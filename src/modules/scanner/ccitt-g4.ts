/**
 * Pure TypeScript ITU-T T.6 (CCITT Group 4 / MMR) 1-bpp lossless encoder and decoder.
 *
 * Bit convention matches 1-bpp PNG ColorType=0 and PDF:
 *   /CCITTFaxDecode /DecodeParms << /K -1 /Columns W /Rows H /BlackIs1 false >>
 * where MSB-first packed bits use 1 = white and 0 = black.
 */

const WHITE = 1;
const MIN_DIMENSION = 1;
const MAX_DIMENSION = 16_384;
const MAX_CCITT_OUTPUT_BYTES = 64 * 1024 * 1024;
const EOL_CODE = 0b000000000001; // 12 bits (EOFB is EOL twice = 24 bits)

interface HuffCode {
  readonly code: number;
  readonly len: number;
}

function parseCode(bits: string): HuffCode {
  return { code: Number.parseInt(bits, 2), len: bits.length };
}

function parseCodes(bitStrings: readonly string[]): readonly HuffCode[] {
  return bitStrings.map(parseCode);
}

// ITU-T T.4 Table 2 — White terminating run-length codes (0..63)
const WHITE_TERM_BITS: readonly string[] = [
  '00110101', // 0
  '000111', // 1
  '0111', // 2
  '1000', // 3
  '1011', // 4
  '1100', // 5
  '1110', // 6
  '1111', // 7
  '10011', // 8
  '10100', // 9
  '00111', // 10
  '01000', // 11
  '001000', // 12
  '000011', // 13
  '110100', // 14
  '110101', // 15
  '101010', // 16
  '101011', // 17
  '0100111', // 18
  '0001100', // 19
  '0001000', // 20
  '0010111', // 21
  '0000011', // 22
  '0000100', // 23
  '0101000', // 24
  '0101011', // 25
  '0010011', // 26
  '0100100', // 27
  '0011000', // 28
  '00000010', // 29
  '00000011', // 30
  '00011010', // 31
  '00011011', // 32
  '00010010', // 33
  '00010011', // 34
  '00010100', // 35
  '00010101', // 36
  '00010110', // 37
  '00010111', // 38
  '00101000', // 39
  '00101001', // 40
  '00101010', // 41
  '00101011', // 42
  '00101100', // 43
  '00101101', // 44
  '00000100', // 45
  '00000101', // 46
  '00001010', // 47
  '00001011', // 48
  '01010010', // 49
  '01010011', // 50
  '01010100', // 51
  '01010101', // 52
  '00100100', // 53
  '00100101', // 54
  '01011000', // 55
  '01011001', // 56
  '01011010', // 57
  '01011011', // 58
  '01001010', // 59
  '01001011', // 60
  '00110010', // 61
  '00110011', // 62
  '00110100', // 63
];

// ITU-T T.4 Table 3 — White make-up run-length codes (64..1728, index = run / 64 - 1)
const WHITE_MAKEUP_BITS: readonly string[] = [
  '11011', // 64
  '10010', // 128
  '010111', // 192
  '0110111', // 256
  '00110110', // 320
  '00110111', // 384
  '01100100', // 448
  '01100101', // 512
  '01101000', // 576
  '01100111', // 640
  '011001100', // 704
  '011001101', // 768
  '011010010', // 832
  '011010011', // 896
  '011010100', // 960
  '011010101', // 1024
  '011010110', // 1088
  '011010111', // 1152
  '011011000', // 1216
  '011011001', // 1280
  '011011010', // 1344
  '011011011', // 1408
  '010011000', // 1472
  '010011001', // 1536
  '010011010', // 1600
  '011000', // 1664
  '010011011', // 1728
];

// ITU-T T.4 Table 2 — Black terminating run-length codes (0..63)
const BLACK_TERM_BITS: readonly string[] = [
  '0000110111', // 0
  '010', // 1
  '11', // 2
  '10', // 3
  '011', // 4
  '0011', // 5
  '0010', // 6
  '00011', // 7
  '000101', // 8
  '000100', // 9
  '0000100', // 10
  '0000101', // 11
  '0000111', // 12
  '00000100', // 13
  '00000111', // 14
  '000011000', // 15
  '0000010111', // 16
  '0000011000', // 17
  '0000001000', // 18
  '00001100111', // 19
  '00001101000', // 20
  '00001101100', // 21
  '00000110111', // 22
  '00000101000', // 23
  '00000010111', // 24
  '00000011000', // 25
  '000011001010', // 26
  '000011001011', // 27
  '000011001100', // 28
  '000011001101', // 29
  '000001101000', // 30
  '000001101001', // 31
  '000001101010', // 32
  '000001101011', // 33
  '000011010010', // 34
  '000011010011', // 35
  '000011010100', // 36
  '000011010101', // 37
  '000011010110', // 38
  '000011010111', // 39
  '000001101100', // 40
  '000001101101', // 41
  '000011011010', // 42
  '000011011011', // 43
  '000001010100', // 44
  '000001010101', // 45
  '000001010110', // 46
  '000001010111', // 47
  '000001100100', // 48
  '000001100101', // 49
  '000001010010', // 50
  '000001010011', // 51
  '000000100100', // 52
  '000000110111', // 53
  '000000111000', // 54
  '000000100111', // 55
  '000000101000', // 56
  '000001011000', // 57
  '000001011001', // 58
  '000000101011', // 59
  '000000101100', // 60
  '000001011010', // 61
  '000001100110', // 62
  '000001100111', // 63
];

// ITU-T T.4 Table 3 — Black make-up run-length codes (64..1728, index = run / 64 - 1)
const BLACK_MAKEUP_BITS: readonly string[] = [
  '0000001111', // 64
  '000011001000', // 128
  '000011001001', // 192
  '000001011011', // 256
  '000000110011', // 320
  '000000110100', // 384
  '000000110101', // 448
  '0000001101100', // 512
  '0000001101101', // 576
  '0000001001010', // 640
  '0000001001011', // 704
  '0000001001100', // 768
  '0000001001101', // 832
  '0000001110010', // 896
  '0000001110011', // 960
  '0000001110100', // 1024
  '0000001110101', // 1088
  '0000001110110', // 1152
  '0000001110111', // 1216
  '0000001010010', // 1280
  '0000001010011', // 1344
  '0000001010100', // 1408
  '0000001010101', // 1472
  '0000001011010', // 1536
  '0000001011011', // 1600
  '0000001100100', // 1664
  '0000001100101', // 1728
];

// ITU-T T.4/T.6 extended make-up codes shared by white and black (1792..2560)
const EXT_MAKEUP_BITS: readonly string[] = [
  '00000001000', // 1792
  '00000001100', // 1856
  '00000001101', // 1920
  '000000010010', // 1984
  '000000010011', // 2048
  '000000010100', // 2112
  '000000010101', // 2176
  '000000010110', // 2240
  '000000010111', // 2304
  '000000011100', // 2368
  '000000011101', // 2432
  '000000011110', // 2496
  '000000011111', // 2560
];

const WHITE_TERM = parseCodes(WHITE_TERM_BITS);
const WHITE_MAKEUP = parseCodes([...WHITE_MAKEUP_BITS, ...EXT_MAKEUP_BITS]);
const BLACK_TERM = parseCodes(BLACK_TERM_BITS);
const BLACK_MAKEUP = parseCodes([...BLACK_MAKEUP_BITS, ...EXT_MAKEUP_BITS]);

const CODE_PASS = parseCode('0001');
const CODE_HORIZ = parseCode('001');
const VERTICAL_CODES: readonly HuffCode[] = [
  parseCode('0000010'), // VL(3) => diff = -3 (index 0)
  parseCode('000010'), // VL(2) => diff = -2 (index 1)
  parseCode('010'), // VL(1) => diff = -1 (index 2)
  parseCode('1'), // V(0)  => diff =  0 (index 3)
  parseCode('011'), // VR(1) => diff = +1 (index 4)
  parseCode('000011'), // VR(2) => diff = +2 (index 5)
  parseCode('0000011'), // VR(3) => diff = +3 (index 6)
];

const MODE_PASS = 10;
const MODE_HORIZ = 11;
const EMPTY_TRIE_VALUE = -2_147_483_648;

interface DecodeTrie {
  readonly zero: number[];
  readonly one: number[];
  readonly value: number[];
}

function createTrie(): DecodeTrie {
  return { zero: [-1], one: [-1], value: [EMPTY_TRIE_VALUE] };
}

function insertTrieCode(trie: DecodeTrie, bits: string, val: number): void {
  if (val === EMPTY_TRIE_VALUE) {
    throw new Error('Reserved sentinel value cannot be inserted into CCITT Huffman trie.');
  }
  let node = 0;
  for (let i = 0; i < bits.length; i++) {
    if (trie.value[node] !== EMPTY_TRIE_VALUE) {
      throw new Error(`Prefix collision in CCITT Huffman table at "${bits}".`);
    }
    const ch = bits[i];
    const branch = ch === '0' ? trie.zero : trie.one;
    let next = branch[node]!;
    if (next === -1) {
      next = trie.value.length;
      trie.zero.push(-1);
      trie.one.push(-1);
      trie.value.push(EMPTY_TRIE_VALUE);
      branch[node] = next;
    }
    node = next;
  }
  if (
    trie.value[node] !== EMPTY_TRIE_VALUE ||
    trie.zero[node] !== -1 ||
    trie.one[node] !== -1
  ) {
    throw new Error(`Duplicate or prefix collision in CCITT Huffman table at "${bits}".`);
  }
  trie.value[node] = val;
}

function buildRunLengthTrie(
  termBits: readonly string[],
  makeupBits: readonly string[]
): DecodeTrie {
  const trie = createTrie();
  for (let run = 0; run < termBits.length; run++) {
    insertTrieCode(trie, termBits[run]!, run);
  }
  for (let idx = 0; idx < makeupBits.length; idx++) {
    insertTrieCode(trie, makeupBits[idx]!, (idx + 1) * 64);
  }
  for (let idx = 0; idx < EXT_MAKEUP_BITS.length; idx++) {
    insertTrieCode(trie, EXT_MAKEUP_BITS[idx]!, 1792 + idx * 64);
  }
  return trie;
}

function buildModeTrie(): DecodeTrie {
  const trie = createTrie();
  insertTrieCode(trie, '0001', MODE_PASS);
  insertTrieCode(trie, '001', MODE_HORIZ);
  insertTrieCode(trie, '0000010', -3);
  insertTrieCode(trie, '000010', -2);
  insertTrieCode(trie, '010', -1);
  insertTrieCode(trie, '1', 0);
  insertTrieCode(trie, '011', 1);
  insertTrieCode(trie, '000011', 2);
  insertTrieCode(trie, '0000011', 3);
  return trie;
}

const WHITE_RUN_TRIE = buildRunLengthTrie(WHITE_TERM_BITS, WHITE_MAKEUP_BITS);
const BLACK_RUN_TRIE = buildRunLengthTrie(BLACK_TERM_BITS, BLACK_MAKEUP_BITS);
const MODE_TRIE = buildModeTrie();

function validateDimensions(widthPx: number, heightPx: number): number {
  if (
    !Number.isInteger(widthPx) ||
    widthPx < MIN_DIMENSION ||
    widthPx > MAX_DIMENSION ||
    !Number.isInteger(heightPx) ||
    heightPx < MIN_DIMENSION ||
    heightPx > MAX_DIMENSION
  ) {
    throw new Error(
      `Invalid CCITT Group 4 dimensions: ${widthPx}x${heightPx} (allowed 1..${MAX_DIMENSION}).`
    );
  }
  return Math.ceil(widthPx / 8);
}

class BitWriter {
  private buf: Uint8Array;
  private readonly maxBytes: number;
  private pos = 0;
  private bitAcc = 0;
  private bitCount = 0;

  constructor(initialBytes: number, maxBytes: number) {
    this.maxBytes = Math.max(0, maxBytes);
    this.buf = new Uint8Array(Math.min(this.maxBytes, Math.max(16, initialBytes)));
  }

  private grow(): boolean {
    if (this.buf.length >= this.maxBytes) {
      return false;
    }
    const nextSize = Math.min(this.maxBytes, Math.max(this.buf.length * 2, this.pos + 32));
    if (nextSize <= this.pos) {
      return false;
    }
    const next = new Uint8Array(nextSize);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    return true;
  }

  writeBits(code: number, length: number): boolean {
    this.bitAcc = (this.bitAcc << length) | code;
    this.bitCount += length;
    while (this.bitCount >= 8) {
      this.bitCount -= 8;
      if (this.pos >= this.maxBytes) {
        return false;
      }
      if (this.pos >= this.buf.length && !this.grow()) {
        return false;
      }
      this.buf[this.pos++] = (this.bitAcc >>> this.bitCount) & 0xff;
    }
    this.bitAcc &= (1 << this.bitCount) - 1;
    return true;
  }

  flush(): Buffer | null {
    if (this.bitCount > 0) {
      if (this.pos >= this.maxBytes) {
        return null;
      }
      if (this.pos >= this.buf.length && !this.grow()) {
        return null;
      }
      this.buf[this.pos++] = (this.bitAcc << (8 - this.bitCount)) & 0xff;
      this.bitAcc = 0;
      this.bitCount = 0;
    }
    return Buffer.from(this.buf.buffer, this.buf.byteOffset, this.pos);
  }
}

class BitReader {
  private readonly data: Buffer;
  private bytePos = 0;
  private bitPos = 0;

  constructor(data: Buffer) {
    this.data = data;
  }

  readBit(): number {
    if (this.bytePos >= this.data.byteLength) {
      throw new Error('Unexpected end of CCITT Group 4 stream.');
    }
    const bit = (this.data[this.bytePos]! >>> (7 - this.bitPos)) & 1;
    this.bitPos++;
    if (this.bitPos === 8) {
      this.bitPos = 0;
      this.bytePos++;
    }
    return bit;
  }

  readSymbol(trie: DecodeTrie): number {
    let node = 0;
    while (true) {
      const bit = this.readBit();
      const next = bit === 0 ? trie.zero[node]! : trie.one[node]!;
      if (next === -1) {
        throw new Error('Invalid CCITT Group 4 Huffman code.');
      }
      const val = trie.value[next]!;
      if (val !== EMPTY_TRIE_VALUE) {
        return val;
      }
      node = next;
    }
  }
}

function writeRunLength(writer: BitWriter, runLength: number, color: number): boolean {
  const makeupTable = color === WHITE ? WHITE_MAKEUP : BLACK_MAKEUP;
  const termTable = color === WHITE ? WHITE_TERM : BLACK_TERM;
  let remaining = runLength;

  while (remaining >= 2560) {
    const code = makeupTable[39]!; // index 39 => 2560
    if (!writer.writeBits(code.code, code.len)) {
      return false;
    }
    remaining -= 2560;
  }
  if (remaining >= 64) {
    const idx = Math.floor(remaining / 64) - 1;
    const code = makeupTable[idx]!;
    if (!writer.writeBits(code.code, code.len)) {
      return false;
    }
    remaining -= (idx + 1) * 64;
  }
  const term = termTable[remaining]!;
  return writer.writeBits(term.code, term.len);
}

function findNextColor(
  row: Uint8Array,
  startIdx: number,
  targetColor: number,
  widthPx: number
): number {
  for (let i = startIdx; i < widthPx; i++) {
    if (row[i] === targetColor) {
      return i;
    }
  }
  return widthPx;
}

function findB1(refRow: Uint8Array, a0: number, a0Color: number, widthPx: number): number {
  const refAtA0 = a0 < 0 ? WHITE : refRow[a0]!;
  const oppColor = 1 - a0Color;
  let pos = a0 + 1;
  if (refAtA0 !== a0Color) {
    // Skip any opposite-color run that began at or before a0 so b1 is a true changing element.
    pos = findNextColor(refRow, pos, a0Color, widthPx);
    if (pos >= widthPx) {
      return widthPx;
    }
  }
  return findNextColor(refRow, pos, oppColor, widthPx);
}

function unpackRow(
  packed: Buffer,
  rowOffset: number,
  widthPx: number,
  target: Uint8Array
): void {
  for (let x = 0; x < widthPx; x++) {
    target[x] = (packed[rowOffset + (x >> 3)]! >>> (7 - (x & 7))) & 1;
  }
}

/**
 * Encodes 1-bpp packed rows with an explicit output byte cap.
 * Returns null if the encoded stream would exceed `maxOutputBytes`.
 */
export function encodeCcittGroup4WithinLimit(
  packed1bppRows: Buffer,
  widthPx: number,
  heightPx: number,
  maxOutputBytes: number
): Buffer | null {
  const rowStride = validateDimensions(widthPx, heightPx);
  if (!Buffer.isBuffer(packed1bppRows) || packed1bppRows.byteLength < rowStride * heightPx) {
    throw new Error(
      `packed1bppRows buffer too small for ${widthPx}x${heightPx} 1-bpp image (need ${rowStride * heightPx} bytes).`
    );
  }
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 0) {
    throw new Error('maxOutputBytes must be a non-negative integer.');
  }

  const effectiveLimit = Math.min(maxOutputBytes, MAX_CCITT_OUTPUT_BYTES);
  const initialEstimate = Math.min(
    effectiveLimit,
    Math.max(64, Math.ceil((rowStride * heightPx) / 2))
  );
  const writer = new BitWriter(initialEstimate, effectiveLimit);

  let refRow = new Uint8Array(widthPx).fill(WHITE);
  let curRow = new Uint8Array(widthPx);

  for (let y = 0; y < heightPx; y++) {
    unpackRow(packed1bppRows, y * rowStride, widthPx, curRow);

    let a0 = -1;
    let a0Color = WHITE;

    while (a0 < widthPx) {
      const oppColor = 1 - a0Color;
      const a1 = findNextColor(curRow, a0 + 1, oppColor, widthPx);
      const b1 = findB1(refRow, a0, a0Color, widthPx);
      const b2 = b1 < widthPx ? findNextColor(refRow, b1 + 1, a0Color, widthPx) : widthPx;

      if (b2 < a1) {
        // Pass mode
        if (!writer.writeBits(CODE_PASS.code, CODE_PASS.len)) {
          return null;
        }
        a0 = b2;
      } else {
        const diff = a1 - b1;
        if (diff >= -3 && diff <= 3) {
          // Vertical mode
          const vCode = VERTICAL_CODES[diff + 3]!;
          if (!writer.writeBits(vCode.code, vCode.len)) {
            return null;
          }
          a0 = a1;
          a0Color = oppColor;
        } else {
          // Horizontal mode
          const a2 = a1 < widthPx ? findNextColor(curRow, a1 + 1, a0Color, widthPx) : widthPx;
          const run1 = a0 < 0 ? a1 : a1 - a0;
          const run2 = a2 - a1;
          if (
            !writer.writeBits(CODE_HORIZ.code, CODE_HORIZ.len) ||
            !writeRunLength(writer, run1, a0Color) ||
            !writeRunLength(writer, run2, oppColor)
          ) {
            return null;
          }
          a0 = a2;
        }
      }
    }

    const swap = refRow;
    refRow = curRow;
    curRow = swap;
  }

  // Append EOFB (two consecutive 12-bit EOL codes = 24 bits)
  if (!writer.writeBits(EOL_CODE, 12) || !writer.writeBits(EOL_CODE, 12)) {
    return null;
  }

  return writer.flush();
}

/**
 * Encodes MSB-first packed 1-bpp monochrome rows (1 = white, 0 = black)
 * into an ITU-T T.6 (CCITT Group 4) compressed stream terminated with EOFB.
 */
export function encodeCcittGroup4(
  packed1bppRows: Buffer,
  widthPx: number,
  heightPx: number
): Buffer {
  const rowStride = validateDimensions(widthPx, heightPx);
  if (!Buffer.isBuffer(packed1bppRows) || packed1bppRows.byteLength < rowStride * heightPx) {
    throw new Error(
      `packed1bppRows buffer too small for ${widthPx}x${heightPx} 1-bpp image (need ${rowStride * heightPx} bytes).`
    );
  }
  const encoded = encodeCcittGroup4WithinLimit(
    packed1bppRows,
    widthPx,
    heightPx,
    MAX_CCITT_OUTPUT_BYTES
  );
  if (!encoded) {
    throw new Error(
      `CCITT Group 4 output exceeded safety limit (${MAX_CCITT_OUTPUT_BYTES} bytes).`
    );
  }
  return encoded;
}

function readRunLength(reader: BitReader, color: number, maxRun: number): number {
  const trie = color === WHITE ? WHITE_RUN_TRIE : BLACK_RUN_TRIE;
  let total = 0;
  const maxSteps = Math.ceil(maxRun / 64) + 2;

  for (let step = 0; step < maxSteps; step++) {
    const val = reader.readSymbol(trie);
    total += val;
    if (total > maxRun) {
      throw new Error('CCITT Group 4 run length exceeds remaining row width.');
    }
    if (val < 64) {
      return total;
    }
  }
  throw new Error('CCITT Group 4 run length exceeded maximum makeup sequence.');
}

/**
 * Decodes an ITU-T T.6 (CCITT Group 4) compressed stream into MSB-first
 * packed 1-bpp rows (1 = white, 0 = black, trailing unused bits set to 0).
 */
export function decodeCcittGroup4(
  encoded: Buffer,
  widthPx: number,
  heightPx: number
): Buffer {
  const rowStride = validateDimensions(widthPx, heightPx);
  if (!Buffer.isBuffer(encoded) || encoded.byteLength === 0) {
    throw new Error('CCITT Group 4 input buffer is empty or invalid.');
  }

  const reader = new BitReader(encoded);
  const output = Buffer.alloc(rowStride * heightPx);
  let refRow = new Uint8Array(widthPx).fill(WHITE);
  let curRow = new Uint8Array(widthPx);

  for (let y = 0; y < heightPx; y++) {
    curRow.fill(WHITE);
    let a0 = -1;
    let a0Color = WHITE;

    while (a0 < widthPx) {
      const mode = reader.readSymbol(MODE_TRIE);
      const start = a0 < 0 ? 0 : a0;
      const b1 = findB1(refRow, a0, a0Color, widthPx);

      if (mode === MODE_PASS) {
        if (b1 >= widthPx) {
          throw new Error('Invalid CCITT Group 4 pass mode at end of line.');
        }
        const b2 = findNextColor(refRow, b1 + 1, a0Color, widthPx);
        if (b2 >= widthPx || b2 <= a0) {
          throw new Error('Invalid CCITT Group 4 pass mode target.');
        }
        curRow.fill(a0Color, start, b2);
        a0 = b2;
      } else if (mode === MODE_HORIZ) {
        const oppColor = 1 - a0Color;
        const run1 = readRunLength(reader, a0Color, widthPx - start);
        const mid = start + run1;
        const run2 = readRunLength(reader, oppColor, widthPx - mid);
        const end = mid + run2;
        if (end <= a0 || (run2 === 0 && mid !== widthPx)) {
          throw new Error('Invalid CCITT Group 4 horizontal mode run lengths.');
        }
        curRow.fill(a0Color, start, mid);
        curRow.fill(oppColor, mid, end);
        a0 = end;
      } else {
        // Vertical mode: mode is diff in -3..+3
        const nextA1 = b1 + mode;
        if (nextA1 <= a0 || nextA1 > widthPx) {
          throw new Error('Invalid CCITT Group 4 vertical mode target.');
        }
        curRow.fill(a0Color, start, nextA1);
        a0 = nextA1;
        a0Color = 1 - a0Color;
      }
    }

    const rowOffset = y * rowStride;
    for (let x = 0; x < widthPx; x++) {
      if (curRow[x] === WHITE) {
        output[rowOffset + (x >> 3)] |= 1 << (7 - (x & 7));
      }
    }

    const swap = refRow;
    refRow = curRow;
    curRow = swap;
  }

  // Expect EOFB (two consecutive 12-bit EOL codes)
  for (let half = 0; half < 2; half++) {
    let code = 0;
    for (let b = 0; b < 12; b++) {
      code = (code << 1) | reader.readBit();
    }
    if (code !== EOL_CODE) {
      throw new Error('Invalid CCITT Group 4 stream: missing or malformed EOFB.');
    }
  }

  return output;
}