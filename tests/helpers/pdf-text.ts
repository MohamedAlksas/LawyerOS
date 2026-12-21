import { inflateSync } from 'node:zlib';

interface PdfObject {
  id: number;
  gen: number;
  dict: string;
  stream: Buffer | null;
}

interface CMapData {
  map: Map<string, string>;
  keyLengths: number[];
}

function findMatchingDictEnd(text: string, startIndex: number): number {
  let depth = 0;
  let i = startIndex;
  while (i < text.length) {
    if (text[i] === '(') {
      i += 1;
      let parenDepth = 1;
      while (i < text.length && parenDepth > 0) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '(') parenDepth += 1;
        else if (text[i] === ')') parenDepth -= 1;
        i += 1;
      }
      continue;
    }
    if (text[i] === '<' && text[i + 1] === '<') {
      depth += 1;
      i += 2;
      continue;
    }
    if (text[i] === '>' && text[i + 1] === '>') {
      depth -= 1;
      i += 2;
      if (depth === 0) return i;
      continue;
    }
    i += 1;
  }
  return -1;
}

function parsePdfObjects(pdfBytes: Buffer): Map<string, PdfObject> {
  const objects = new Map<string, PdfObject>();
  const raw = pdfBytes.toString('latin1');
  const headerRe = /(\d+)\s+(\d+)\s+obj\b/g;

  const matches: Array<{ id: number; gen: number; start: number; bodyStart: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = headerRe.exec(raw)) !== null) {
    matches.push({
      id: Number(match[1]),
      gen: Number(match[2]),
      start: match.index,
      bodyStart: match.index + match[0].length,
    });
  }

  for (let idx = 0; idx < matches.length; idx += 1) {
    const entry = matches[idx];
    const nextStart = idx + 1 < matches.length ? matches[idx + 1].start : raw.length;
    const regionEnd = nextStart;

    let pos = entry.bodyStart;
    while (pos < regionEnd && /\s/.test(raw[pos])) pos += 1;

    let dict = '';
    let afterDict = pos;
    if (raw[pos] === '<' && raw[pos + 1] === '<') {
      const dictEnd = findMatchingDictEnd(raw, pos);
      if (dictEnd > pos) {
        dict = raw.slice(pos, dictEnd);
        afterDict = dictEnd;
      }
    }

    let stream: Buffer | null = null;
    const streamKeyword = /^\s*stream(?:\r\n|\n|\r)/.exec(raw.slice(afterDict, Math.min(regionEnd, afterDict + 32)));
    if (streamKeyword) {
      const streamDataStart = afterDict + streamKeyword[0].length;
      const directLenMatch = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
      let streamDataEnd = -1;
      if (directLenMatch) {
        const expectedLen = Number(directLenMatch[1]);
        const candidate = streamDataStart + expectedLen;
        if (candidate <= pdfBytes.length) {
          const trailing = raw.slice(candidate, Math.min(pdfBytes.length, candidate + 16));
          if (/^\s*endstream\b/.test(trailing)) {
            streamDataEnd = candidate;
          }
        }
      }
      if (streamDataEnd < 0) {
        streamDataEnd = raw.indexOf('endstream', streamDataStart);
        while (streamDataEnd > streamDataStart && (raw[streamDataEnd - 1] === '\n' || raw[streamDataEnd - 1] === '\r')) {
          streamDataEnd -= 1;
        }
      }
      if (streamDataEnd >= streamDataStart) {
        stream = pdfBytes.subarray(streamDataStart, streamDataEnd);
      }
    } else if (!dict) {
      const endObjIdx = raw.indexOf('endobj', afterDict);
      if (endObjIdx > afterDict) {
        dict = raw.slice(afterDict, endObjIdx).trim();
      }
    }

    objects.set(`${entry.id} ${entry.gen}`, { id: entry.id, gen: entry.gen, dict, stream });
  }

  return objects;
}

function resolveRefValue(objects: Map<string, PdfObject>, refToken: string | null | undefined): PdfObject | null {
  if (!refToken) return null;
  const m = /(\d+)\s+(\d+)\s+R/.exec(refToken);
  if (!m) return null;
  return objects.get(`${m[1]} ${m[2]}`) ?? null;
}

function extractEntryRaw(dict: string, key: string): string | null {
  const keyRe = new RegExp(`/${key}(?=[\\s\\/<\\[\\(]|$)`);
  const m = keyRe.exec(dict);
  if (!m) return null;
  let pos = m.index + m[0].length;
  while (pos < dict.length && /\s/.test(dict[pos])) pos += 1;
  if (pos >= dict.length) return null;

  if (dict[pos] === '<' && dict[pos + 1] === '<') {
    const end = findMatchingDictEnd(dict, pos);
    return end > pos ? dict.slice(pos, end) : null;
  }
  if (dict[pos] === '[') {
    let depth = 0;
    let i = pos;
    while (i < dict.length) {
      if (dict[i] === '[') depth += 1;
      else if (dict[i] === ']') {
        depth -= 1;
        if (depth === 0) return dict.slice(pos, i + 1);
      }
      i += 1;
    }
    return null;
  }
  const refMatch = /^(\d+\s+\d+\s+R)\b/.exec(dict.slice(pos));
  if (refMatch) return refMatch[1];

  const nameMatch = /^(\/[^\s/<>[\]()]+)/.exec(dict.slice(pos));
  if (nameMatch) return nameMatch[1];

  const scalarMatch = /^([^\s/<>[\]()]+)/.exec(dict.slice(pos));
  return scalarMatch ? scalarMatch[1] : null;
}

function resolveDictString(objects: Map<string, PdfObject>, rawValue: string | null): string | null {
  if (!rawValue) return null;
  const trimmed = rawValue.trim();
  if (trimmed.startsWith('<<')) return trimmed;
  const resolved = resolveRefValue(objects, trimmed);
  return resolved?.dict ?? null;
}

function decompressStream(obj: PdfObject): Buffer {
  if (!obj.stream) return Buffer.alloc(0);
  const filterRaw = extractEntryRaw(obj.dict, 'Filter') ?? '';
  if (filterRaw.includes('FlateDecode')) {
    return inflateSync(obj.stream);
  }
  return obj.stream;
}

function decodeUtf16BeHex(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 0 ? clean : `0${clean}`;
  const buf = Buffer.from(padded, 'hex');
  if (buf.length === 1) {
    return String.fromCharCode(buf[0]);
  }
  if (buf.length % 2 === 1) {
    return buf.toString('latin1');
  }
  let out = '';
  for (let i = 0; i < buf.length; i += 2) {
    out += String.fromCharCode(buf.readUInt16BE(i));
  }
  return out;
}

function parseToUnicodeCMap(cmapText: string): CMapData {
  const map = new Map<string, string>();
  const keyLenSet = new Set<number>();

  const bfCharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let block: RegExpExecArray | null;
  while ((block = bfCharRe.exec(cmapText)) !== null) {
    const pairRe = /<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>/g;
    let p: RegExpExecArray | null;
    while ((p = pairRe.exec(block[1])) !== null) {
      const src = p[1].replace(/\s+/g, '').toUpperCase();
      const dst = decodeUtf16BeHex(p[2]);
      if (src) {
        map.set(src, dst);
        keyLenSet.add(src.length);
      }
    }
  }

  const bfRangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((block = bfRangeRe.exec(cmapText)) !== null) {
    const body = block[1];
    const lineRe = /<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>\s*(\[[\s\S]*?\]|<[0-9a-fA-F\s]+>)/g;
    let entry: RegExpExecArray | null;
    while ((entry = lineRe.exec(body)) !== null) {
      const startHex = entry[1].replace(/\s+/g, '');
      const endHex = entry[2].replace(/\s+/g, '');
      const srcWidth = startHex.length;
      const start = parseInt(startHex, 16);
      const end = parseInt(endHex, 16);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > 65536) {
        continue;
      }
      keyLenSet.add(srcWidth);
      const target = entry[3].trim();
      if (target.startsWith('[')) {
        const items = Array.from(target.matchAll(/<([0-9a-fA-F\s]+)>/g)).map((m) => m[1]);
        for (let i = 0; i < items.length && start + i <= end; i += 1) {
          const srcKey = (start + i).toString(16).toUpperCase().padStart(srcWidth, '0');
          map.set(srcKey, decodeUtf16BeHex(items[i]));
        }
      } else {
        const dstHex = target.slice(1, -1).replace(/\s+/g, '');
        const dstBuf = Buffer.from(dstHex.length % 2 === 0 ? dstHex : `0${dstHex}`, 'hex');
        const dstWidth = dstBuf.length * 2;
        if (dstBuf.length >= 2 && dstBuf.length % 2 === 0) {
          const basePrefix = dstBuf.subarray(0, dstBuf.length - 2);
          const baseLast = dstBuf.readUInt16BE(dstBuf.length - 2);
          for (let code = start; code <= end; code += 1) {
            const offset = code - start;
            const outBuf = Buffer.alloc(dstBuf.length);
            basePrefix.copy(outBuf);
            outBuf.writeUInt16BE((baseLast + offset) & 0xffff, dstBuf.length - 2);
            const srcKey = code.toString(16).toUpperCase().padStart(srcWidth, '0');
            map.set(srcKey, decodeUtf16BeHex(outBuf.toString('hex').padStart(dstWidth, '0')));
          }
        } else if (dstBuf.length === 1) {
          const baseVal = dstBuf[0];
          for (let code = start; code <= end; code += 1) {
            const offset = code - start;
            const srcKey = code.toString(16).toUpperCase().padStart(srcWidth, '0');
            map.set(srcKey, String.fromCharCode((baseVal + offset) & 0xff));
          }
        }
      }
    }
  }

  const keyLengths = Array.from(keyLenSet).sort((a, b) => b - a);
  return { map, keyLengths };
}

function buildFontCMaps(objects: Map<string, PdfObject>, pageDict: string): Map<string, CMapData> {
  const fontCMaps = new Map<string, CMapData>();
  const resourcesDict = resolveDictString(objects, extractEntryRaw(pageDict, 'Resources'));
  if (!resourcesDict) return fontCMaps;

  const fontDict = resolveDictString(objects, extractEntryRaw(resourcesDict, 'Font'));
  if (!fontDict) return fontCMaps;

  const fontEntryRe = /\/([^\s/<>[\]()]+)\s+(\d+\s+\d+\s+R)/g;
  let m: RegExpExecArray | null;
  while ((m = fontEntryRe.exec(fontDict)) !== null) {
    const alias = m[1];
    const fontObj = resolveRefValue(objects, m[2]);
    if (!fontObj?.dict) continue;
    const toUnicodeRef = extractEntryRaw(fontObj.dict, 'ToUnicode');
    const toUnicodeObj = resolveRefValue(objects, toUnicodeRef);
    if (!toUnicodeObj?.stream) continue;
    const cmapText = decompressStream(toUnicodeObj).toString('latin1');
    fontCMaps.set(alias, parseToUnicodeCMap(cmapText));
  }

  return fontCMaps;
}

function decodeHexText(hexRaw: string, cmap: CMapData | undefined): string {
  const clean = hexRaw.replace(/\s+/g, '').toUpperCase();
  if (!clean) return '';
  if (cmap && cmap.map.size > 0) {
    let out = '';
    let i = 0;
    while (i < clean.length) {
      let matched = false;
      for (const len of cmap.keyLengths) {
        if (i + len <= clean.length) {
          const slice = clean.slice(i, i + len);
          const mapped = cmap.map.get(slice);
          if (mapped !== undefined) {
            out += mapped;
            i += len;
            matched = true;
            break;
          }
        }
      }
      if (!matched) {
        const step = cmap.keyLengths[cmap.keyLengths.length - 1] ?? 2;
        i += Math.min(step, clean.length - i);
      }
    }
    return out;
  }
  const padded = clean.length % 2 === 0 ? clean : `${clean}0`;
  return Buffer.from(padded, 'hex').toString('latin1');
}

function decodeLiteralBytes(raw: string): Buffer {
  const bytes: number[] = [];
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '\\') {
      i += 1;
      if (i >= raw.length) break;
      const esc = raw[i];
      if (esc === 'n') bytes.push(0x0a);
      else if (esc === 'r') bytes.push(0x0d);
      else if (esc === 't') bytes.push(0x09);
      else if (esc === 'b') bytes.push(0x08);
      else if (esc === 'f') bytes.push(0x0c);
      else if (esc === '\r') {
        if (raw[i + 1] === '\n') i += 1;
      } else if (esc === '\n') {
        // Line continuation
      } else if (esc >= '0' && esc <= '7') {
        let oct = esc;
        if (i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7') {
          oct += raw[i + 1];
          i += 1;
          if (i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7') {
            oct += raw[i + 1];
            i += 1;
          }
        }
        bytes.push(parseInt(oct, 8) & 0xff);
      } else {
        bytes.push(esc.charCodeAt(0) & 0xff);
      }
      i += 1;
    } else {
      bytes.push(ch.charCodeAt(0) & 0xff);
      i += 1;
    }
  }
  return Buffer.from(bytes);
}

function decodeLiteralText(raw: string, cmap: CMapData | undefined): string {
  const bytes = decodeLiteralBytes(raw);
  if (cmap && cmap.map.size > 0) {
    const mapped = decodeHexText(bytes.toString('hex'), cmap);
    if (mapped) return mapped;
  }
  return bytes.toString('latin1');
}

function extractTextFromContentStream(content: string, fontCMaps: Map<string, CMapData>): string {
  const out: string[] = [];
  let inText = false;
  let currentFont: string | null = null;
  let lastName: string | null = null;
  const numStack: number[] = [];
  let pendingStr: string | null = null;
  let pendingArray: Array<{ type: 'str'; value: string } | { type: 'num'; value: number }> | null = null;
  let lastY: number | null = null;

  const currentCMap = () => (currentFont ? fontCMaps.get(currentFont) : undefined);

  const flushLineBreak = (nextY?: number) => {
    if (out.length === 0) {
      if (nextY !== undefined) lastY = nextY;
      return;
    }
    const prev = out[out.length - 1];
    if (prev !== '\n' && prev !== ' ') {
      out.push(nextY !== undefined && lastY !== null && Math.abs(nextY - lastY) > 1 ? '\n' : ' ');
    }
    if (nextY !== undefined) lastY = nextY;
  };

  let i = 0;
  const len = content.length;
  while (i < len) {
    const ch = content[i];

    // Whitespace
    if (ch <= ' ') {
      i += 1;
      continue;
    }
    // Comment
    if (ch === '%') {
      while (i < len && content[i] !== '\n' && content[i] !== '\r') i += 1;
      continue;
    }
    // Dictionary delimiter (skip inline dict blocks in marked content)
    if (ch === '<' && content[i + 1] === '<') {
      const end = findMatchingDictEnd(content, i);
      i = end > i ? end : i + 2;
      continue;
    }
    // Hex string
    if (ch === '<') {
      const end = content.indexOf('>', i + 1);
      if (end < 0) break;
      const hex = content.slice(i + 1, end);
      i = end + 1;
      if (inText) {
        const decoded = decodeHexText(hex, currentCMap());
        if (pendingArray) pendingArray.push({ type: 'str', value: decoded });
        else pendingStr = decoded;
      }
      continue;
    }
    // Literal string
    if (ch === '(') {
      i += 1;
      const start = i;
      let depth = 1;
      while (i < len && depth > 0) {
        if (content[i] === '\\') {
          i += 2;
          continue;
        }
        if (content[i] === '(') depth += 1;
        else if (content[i] === ')') depth -= 1;
        if (depth > 0) i += 1;
      }
      const lit = content.slice(start, i);
      if (i < len) i += 1;
      if (inText) {
        const decoded = decodeLiteralText(lit, currentCMap());
        if (pendingArray) pendingArray.push({ type: 'str', value: decoded });
        else pendingStr = decoded;
      }
      continue;
    }
    // Array
    if (ch === '[') {
      if (inText) pendingArray = [];
      i += 1;
      continue;
    }
    if (ch === ']') {
      i += 1;
      continue;
    }
    // Name
    if (ch === '/') {
      let end = i + 1;
      while (end < len && !/[\s/<>[\]()%]/.test(content[end])) end += 1;
      const name = content.slice(i + 1, end);
      i = end;
      if (inText) {
        lastName = name;
      }
      continue;
    }
    // Number
    if (ch === '-' || ch === '+' || ch === '.' || (ch >= '0' && ch <= '9')) {
      let end = i + 1;
      while (end < len && ((content[end] >= '0' && content[end] <= '9') || content[end] === '.')) end += 1;
      const num = Number(content.slice(i, end));
      i = end;
      if (Number.isFinite(num)) {
        if (pendingArray) pendingArray.push({ type: 'num', value: num });
        else numStack.push(num);
      }
      continue;
    }
    // Operator / keyword
    let end = i;
    while (end < len && !/[\s/<>[\]()%]/.test(content[end])) end += 1;
    const op = content.slice(i, end);
    i = end;

    if (op === 'BT') {
      inText = true;
      lastY = null;
      numStack.length = 0;
      pendingStr = null;
      pendingArray = null;
    } else if (op === 'ET') {
      if (inText && out.length > 0 && out[out.length - 1] !== '\n') {
        out.push('\n');
      }
      inText = false;
      numStack.length = 0;
      pendingStr = null;
      pendingArray = null;
    } else if (inText) {
      if (op === 'Tf') {
        if (lastName) currentFont = lastName;
        numStack.length = 0;
      } else if (op === 'Td' || op === 'TD') {
        const ty = numStack.length >= 2 ? numStack[numStack.length - 1] : 0;
        if (Math.abs(ty) > 0.1) flushLineBreak((lastY ?? 0) + ty);
        numStack.length = 0;
      } else if (op === 'Tm') {
        const ty = numStack.length >= 6 ? numStack[numStack.length - 1] : undefined;
        flushLineBreak(ty);
        numStack.length = 0;
      } else if (op === 'T*') {
        flushLineBreak((lastY ?? 0) - 10);
        numStack.length = 0;
      } else if (op === 'Tj' || op === "'" || op === '"') {
        if (op === "'" || op === '"') flushLineBreak((lastY ?? 0) - 10);
        if (pendingStr !== null) {
          out.push(pendingStr);
          pendingStr = null;
        }
        numStack.length = 0;
      } else if (op === 'TJ') {
        if (pendingArray) {
          for (const item of pendingArray) {
            if (item.type === 'str') {
              out.push(item.value);
            } else if (item.value <= -200) {
              out.push(' ');
            }
          }
          pendingArray = null;
        }
        numStack.length = 0;
      } else {
        numStack.length = 0;
      }
    }
  }

  return out.join('');
}

function collectOrderedPageObjects(objects: Map<string, PdfObject>): PdfObject[] {
  const pages: PdfObject[] = [];
  const visited = new Set<string>();

  const walk = (obj: PdfObject | null) => {
    if (!obj?.dict) return;
    const key = `${obj.id} ${obj.gen}`;
    if (visited.has(key)) return;
    visited.add(key);

    if (/\/Type\s*\/Page\b(?!s)/.test(obj.dict)) {
      pages.push(obj);
      return;
    }

    const kidsRaw = extractEntryRaw(obj.dict, 'Kids');
    if (kidsRaw) {
      const refs = kidsRaw.matchAll(/(\d+\s+\d+\s+R)/g);
      for (const ref of refs) {
        walk(resolveRefValue(objects, ref[1]));
      }
    }
  };

  for (const obj of objects.values()) {
    if (/\/Type\s*\/Catalog\b/.test(obj.dict)) {
      walk(resolveRefValue(objects, extractEntryRaw(obj.dict, 'Pages')));
      break;
    }
  }

  if (pages.length > 0) return pages;

  for (const obj of objects.values()) {
    if (/\/Type\s*\/Page\b(?!s)/.test(obj.dict)) {
      pages.push(obj);
    }
  }
  return pages;
}

/**
 * Extracts decoded Unicode text from a Chromium-generated PDF without external dependencies.
 * Pages are joined with form-feed (`\f`).
 */
export function extractPdfText(pdfBytes: Buffer | Uint8Array): string {
  const buf = Buffer.isBuffer(pdfBytes) ? pdfBytes : Buffer.from(pdfBytes);
  const objects = parsePdfObjects(buf);
  const pages = collectOrderedPageObjects(objects);

  const pageTexts: string[] = [];
  for (const page of pages) {
    const fontCMaps = buildFontCMaps(objects, page.dict);
    const contentsRaw = extractEntryRaw(page.dict, 'Contents');
    if (!contentsRaw) {
      pageTexts.push('');
      continue;
    }
    const contentRefs = contentsRaw.startsWith('[')
      ? Array.from(contentsRaw.matchAll(/(\d+\s+\d+\s+R)/g)).map((m) => m[1])
      : [contentsRaw];

    const streamChunks: string[] = [];
    for (const ref of contentRefs) {
      const streamObj = resolveRefValue(objects, ref);
      if (!streamObj?.stream) continue;
      streamChunks.push(decompressStream(streamObj).toString('latin1'));
    }

    pageTexts.push(extractTextFromContentStream(streamChunks.join('\n'), fontCMaps));
  }

  return pageTexts.join('\f');
}

/**
 * Normalizes extracted PDF text by stripping bidi/zero-width controls, collapsing whitespace,
 * and stabilizing ratios like `1\n / \n2` into `1 / 2` for deterministic assertions.
 */
export function normalizePdfText(raw: string): string {
  return raw
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/(\d)\s*\/\s*(\d)/g, '$1 / $2')
    .trim();
}