import zlib from 'node:zlib';

const BIDI_MARKS_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const DIACRITICS_TATWEEL_RE = /[\u0640\u064b-\u065f\u0670]/g;
export const MAX_SINGLE_STREAM_INFLATED_BYTES = 16 * 1024 * 1024;
export const MAX_TOTAL_INFLATED_BYTES = 64 * 1024 * 1024;

export function normalizePdfText(input) {
  if (typeof input !== 'string') return '';
  let out = input.normalize('NFKC');
  // Normalize Arabic-Indic (U+0660..U+0669) and Extended Arabic-Indic (U+06F0..U+06F9) digits to ASCII
  out = out.replace(/[\u0660-\u0669]/g, (ch) => String(ch.charCodeAt(0) - 0x0660));
  out = out.replace(/[\u06f0-\u06f9]/g, (ch) => String(ch.charCodeAt(0) - 0x06f0));
  out = out.replace(/\x00/g, '');
  out = out.replace(BIDI_MARKS_RE, '');
  out = out.replace(DIACRITICS_TATWEEL_RE, '');
  out = out.replace(/\s+/g, ' ').trim();
  return out;
}

function reverseGraphemes(str) {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const seg = new Intl.Segmenter('ar', { granularity: 'grapheme' });
    return [...seg.segment(str)].map((s) => s.segment).reverse().join('');
  }
  return [...str].reverse().join('');
}

function decodeUtf16BeHex(hex) {
  const clean = hex.replace(/\s+/g, '');
  if (clean.length === 0) return '';
  if (clean.length <= 2) {
    return String.fromCharCode(parseInt(clean, 16));
  }
  const units = [];
  for (let i = 0; i + 3 < clean.length; i += 4) {
    units.push(parseInt(clean.slice(i, i + 4), 16));
  }
  if (clean.length % 4 !== 0) {
    const rem = clean.slice(clean.length - (clean.length % 4));
    units.push(parseInt(rem, 16));
  }
  return String.fromCharCode(...units);
}

function incrementHexString(hex, offset) {
  const clean = hex.replace(/\s+/g, '');
  const bytes = Buffer.from(clean.padStart(Math.ceil(clean.length / 2) * 2, '0'), 'hex');
  let carry = offset;
  for (let i = bytes.length - 1; i >= 0 && carry > 0; i--) {
    const sum = bytes[i] + carry;
    bytes[i] = sum & 0xff;
    carry = sum >>> 8;
  }
  return decodeUtf16BeHex(bytes.toString('hex'));
}

function parseToUnicodeCMap(cmapText) {
  const map = new Map();
  let codeByteLen = 2;

  // Parse beginbfchar ... endbfchar
  const bfcharRegex = /beginbfchar\s*([\s\S]*?)endbfchar/g;
  let m;
  while ((m = bfcharRegex.exec(cmapText)) !== null) {
    const entryRegex = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let em;
    while ((em = entryRegex.exec(m[1])) !== null) {
      const srcHex = em[1];
      const dstHex = em[2];
      codeByteLen = Math.max(1, Math.ceil(srcHex.length / 2));
      const code = parseInt(srcHex, 16);
      map.set(code, decodeUtf16BeHex(dstHex));
    }
  }

  // Parse beginbfrange ... endbfrange
  const bfrangeRegex = /beginbfrange\s*([\s\S]*?)endbfrange/g;
  while ((m = bfrangeRegex.exec(cmapText)) !== null) {
    const block = m[1];
    // Form 1: <start> <end> <dstStart>
    // Form 2: <start> <end> [ <dst1> <dst2> ... ]
    const rangeRegex = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([\s\S]*?)\])/g;
    let rm;
    while ((rm = rangeRegex.exec(block)) !== null) {
      const startHex = rm[1];
      const endHex = rm[2];
      codeByteLen = Math.max(1, Math.ceil(startHex.length / 2));
      const start = parseInt(startHex, 16);
      const end = parseInt(endHex, 16);
      if (rm[3] !== undefined) {
        const dstStartHex = rm[3];
        const count = Math.min(end - start, 65535);
        for (let i = 0; i <= count; i++) {
          map.set(start + i, incrementHexString(dstStartHex, i));
        }
      } else if (rm[4] !== undefined) {
        const arrHexes = [...rm[4].matchAll(/<([0-9A-Fa-f]+)>/g)].map((x) => x[1]);
        for (let i = 0; i < arrHexes.length && start + i <= end; i++) {
          map.set(start + i, decodeUtf16BeHex(arrHexes[i]));
        }
      }
    }
  }

  return { map, codeByteLen };
}

function parseIndirectObjects(pdfBuf) {
  const raw = pdfBuf.toString('latin1');
  const objects = new Map();
  const objHeaderRe = /(?:^|[\r\n\s])(\d+)\s+(\d+)\s+obj\b/g;
  let totalInflatedBytes = 0;
  let match;

  while ((match = objHeaderRe.exec(raw)) !== null) {
    const objNum = Number(match[1]);
    const genNum = Number(match[2]);
    const bodyStart = match.index + match[0].length;

    // Find matching stream or endobj
    const nextEndObj = raw.indexOf('endobj', bodyStart);
    if (nextEndObj === -1) break;

    const streamKwIdx = raw.indexOf('stream', bodyStart);
    let dictStr = '';
    let streamBuf = null;
    let objEndPos = nextEndObj + 6;

    if (streamKwIdx !== -1 && streamKwIdx < nextEndObj) {
      dictStr = raw.slice(bodyStart, streamKwIdx);
      let dataStart = streamKwIdx + 6;
      if (raw[dataStart] === '\r' && raw[dataStart + 1] === '\n') dataStart += 2;
      else if (raw[dataStart] === '\n' || raw[dataStart] === '\r') dataStart += 1;

      const endStreamIdx = raw.indexOf('endstream', dataStart);
      if (endStreamIdx !== -1) {
        // A compressed payload may end in 0x0D just before Chromium's LF.
        // Use the direct byte length only when it agrees with the delimiter.
        const length = dictStr.match(/\/Length\s+(\d+)\b(?!\s+\d+\s+R\b)/);
        const declaredEnd = length ? dataStart + Number(length[1]) : -1;
        let dataEnd = endStreamIdx;
        if (declaredEnd >= dataStart && declaredEnd <= endStreamIdx &&
            endStreamIdx - declaredEnd <= 2 &&
            /^(?:\r\n?|\n)?$/.test(raw.slice(declaredEnd, endStreamIdx))) {
          dataEnd = declaredEnd;
        } else {
          if (raw[dataEnd - 1] === '\n') dataEnd--;
          if (raw[dataEnd - 1] === '\r') dataEnd--;
        }
        streamBuf = pdfBuf.subarray(dataStart, dataEnd);
        const afterEndStream = raw.indexOf('endobj', endStreamIdx + 9);
        if (afterEndStream !== -1) {
          objEndPos = afterEndStream + 6;
        }
      }
    } else {
      dictStr = raw.slice(bodyStart, nextEndObj);
    }

    let decodedStream = null;
    if (streamBuf) {
      const isFlate = /\/Filter\s*(?:\[\s*)?\/FlateDecode\b/.test(dictStr);
      if (isFlate) {
        const remainingBudget = MAX_TOTAL_INFLATED_BYTES - totalInflatedBytes;
        if (remainingBudget <= 0) {
          throw new Error(
            'PDF_DECOMPRESSION_LIMIT_EXCEEDED: cumulative FlateDecode output exceeds safety limit'
          );
        }
        const maxOutputLength = Math.min(MAX_SINGLE_STREAM_INFLATED_BYTES, remainingBudget);
        try {
          decodedStream = zlib.inflateSync(streamBuf, { maxOutputLength });
          totalInflatedBytes += decodedStream.length;
        } catch (inflateErr) {
          if (inflateErr && typeof inflateErr === 'object' && inflateErr.code === 'ERR_BUFFER_TOO_LARGE') {
            throw new Error(
              'PDF_DECOMPRESSION_LIMIT_EXCEEDED: FlateDecode stream exceeds safety limit'
            );
          }
          try {
            decodedStream = zlib.inflateRawSync(streamBuf, { maxOutputLength });
            totalInflatedBytes += decodedStream.length;
          } catch (rawErr) {
            if (rawErr && typeof rawErr === 'object' && rawErr.code === 'ERR_BUFFER_TOO_LARGE') {
              throw new Error(
                'PDF_DECOMPRESSION_LIMIT_EXCEEDED: FlateDecode stream exceeds safety limit'
              );
            }
            decodedStream = streamBuf;
          }
        }
        if (totalInflatedBytes > MAX_TOTAL_INFLATED_BYTES) {
          throw new Error(
            'PDF_DECOMPRESSION_LIMIT_EXCEEDED: cumulative FlateDecode output exceeds safety limit'
          );
        }
      } else {
        decodedStream = streamBuf;
      }
    }

    objects.set(`${objNum} ${genNum}`, {
      objNum,
      genNum,
      dictStr,
      streamBuf,
      decodedStream,
    });

    objHeaderRe.lastIndex = objEndPos;
  }

  return objects;
}

function getObj(objects, refOrNum) {
  if (!refOrNum) return null;
  if (typeof refOrNum === 'string') {
    const m = refOrNum.match(/(\d+)\s+(\d+)\s+R/);
    if (m) return objects.get(`${Number(m[1])} ${Number(m[2])}`) ?? null;
  }
  return objects.get(`${refOrNum} 0`) ?? null;
}

function extractSubDict(str, key) {
  const keyRe = new RegExp(`/${key}\\s*<<`);
  const m = keyRe.exec(str);
  if (!m) {
    const refRe = new RegExp(`/${key}\\s+(\\d+\\s+\\d+\\s+R)`);
    const rm = refRe.exec(str);
    return rm ? { ref: rm[1], inline: null } : null;
  }
  let depth = 0;
  const start = m.index + m[0].length - 2;
  for (let i = start; i < str.length - 1; i++) {
    if (str[i] === '<' && str[i + 1] === '<') {
      depth++;
      i++;
    } else if (str[i] === '>' && str[i + 1] === '>') {
      depth--;
      i++;
      if (depth === 0) {
        return { ref: null, inline: str.slice(start, i + 1) };
      }
    }
  }
  return null;
}

function resolveDictText(objects, entry) {
  if (!entry) return '';
  if (entry.inline) return entry.inline;
  if (entry.ref) return getObj(objects, entry.ref)?.dictStr ?? '';
  return '';
}

function parseRefMap(dictText) {
  const map = new Map();
  const re = /\/([A-Za-z0-9_.+-]+)\s+(\d+\s+\d+\s+R)/g;
  let m;
  while ((m = re.exec(dictText)) !== null) {
    map.set(m[1], m[2]);
  }
  return map;
}

function decodePdfLiteralString(rawLiteral) {
  const bytes = [];
  for (let i = 0; i < rawLiteral.length; i++) {
    const ch = rawLiteral[i];
    if (ch === '\\') {
      const next = rawLiteral[++i];
      if (next === undefined) break;
      if (next === 'n') bytes.push(10);
      else if (next === 'r') bytes.push(13);
      else if (next === 't') bytes.push(9);
      else if (next === 'b') bytes.push(8);
      else if (next === 'f') bytes.push(12);
      else if (next === '(' || next === ')' || next === '\\') bytes.push(next.charCodeAt(0));
      else if (next >= '0' && next <= '7') {
        let oct = next;
        if (rawLiteral[i + 1] >= '0' && rawLiteral[i + 1] <= '7') oct += rawLiteral[++i];
        if (rawLiteral[i + 1] >= '0' && rawLiteral[i + 1] <= '7') oct += rawLiteral[++i];
        bytes.push(parseInt(oct, 8) & 0xff);
      } else if (next === '\r' || next === '\n') {
        if (next === '\r' && rawLiteral[i + 1] === '\n') i++;
      } else {
        bytes.push(next.charCodeAt(0));
      }
    } else {
      bytes.push(ch.charCodeAt(0) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function decodeHexToken(hexStr, fontInfo) {
  const clean = hexStr.replace(/\s+/g, '');
  if (!clean) return '';
  if (!fontInfo || !fontInfo.cmap || fontInfo.cmap.size === 0) {
    // Fallback for simple ASCII hex without ToUnicode
    return Buffer.from(clean.length % 2 === 1 ? clean + '0' : clean, 'hex').toString('latin1');
  }
  const step = fontInfo.codeByteLen * 2;
  let out = '';
  for (let i = 0; i + step <= clean.length; i += step) {
    const code = parseInt(clean.slice(i, i + step), 16);
    const mapped = fontInfo.cmap.get(code);
    if (mapped !== undefined) out += mapped;
  }
  return out;
}

function decodeLiteralToken(rawLiteral, fontInfo) {
  const buf = decodePdfLiteralString(rawLiteral);
  if (!fontInfo || !fontInfo.cmap || fontInfo.cmap.size === 0) {
    return buf.toString('latin1');
  }
  const step = fontInfo.codeByteLen;
  let out = '';
  for (let i = 0; i + step <= buf.length; i += step) {
    let code = 0;
    for (let b = 0; b < step; b++) {
      code = (code << 8) | buf[i + b];
    }
    const mapped = fontInfo.cmap.get(code);
    if (mapped !== undefined) out += mapped;
  }
  return out;
}

function decodeActualTextValue(rawVal, isHex) {
  if (isHex) {
    const clean = rawVal.replace(/\s+/g, '');
    if (clean.toUpperCase().startsWith('FEFF')) {
      return decodeUtf16BeHex(clean.slice(4));
    }
    return Buffer.from(clean, 'hex').toString('utf8');
  }
  const buf = decodePdfLiteralString(rawVal);
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const hex = buf.subarray(2).toString('hex');
    return decodeUtf16BeHex(hex);
  }
  return buf.toString('utf8');
}

function extractTextFromContentStream(streamText, fontTable, xobjectTable, objects, visitedXObjects = new Set()) {
  const parts = [];
  let activeFont = null;
  let i = 0;
  const len = streamText.length;

  const readLiteral = () => {
    // streamText[i] === '('
    i++;
    let depth = 1;
    let content = '';
    while (i < len && depth > 0) {
      const ch = streamText[i];
      if (ch === '\\') {
        content += ch + (streamText[i + 1] ?? '');
        i += 2;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
      }
      content += ch;
      i++;
    }
    return content;
  };

  const readHex = () => {
    // streamText[i] === '<' and streamText[i+1] !== '<'
    i++;
    const start = i;
    while (i < len && streamText[i] !== '>') i++;
    const hex = streamText.slice(start, i);
    if (streamText[i] === '>') i++;
    return hex;
  };

  const tokens = [];
  const bdcStack = [];
  const inActualText = () => bdcStack.some(Boolean);

  while (i < len) {
    const ch = streamText[i];
    if (ch <= ' ') {
      i++;
      continue;
    }
    if (ch === '%') {
      while (i < len && streamText[i] !== '\n' && streamText[i] !== '\r') i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'literal', value: readLiteral() });
      continue;
    }
    if (ch === '<' && streamText[i + 1] === '<') {
      // Dictionary << ... >> (could contain /ActualText)
      let depth = 1;
      const start = i;
      i += 2;
      while (i < len && depth > 0) {
        if (streamText[i] === '(') {
          readLiteral();
          continue;
        }
        if (streamText[i] === '<' && streamText[i + 1] === '<') {
          depth++;
          i += 2;
          continue;
        }
        if (streamText[i] === '>' && streamText[i + 1] === '>') {
          depth--;
          i += 2;
          continue;
        }
        i++;
      }
      const dictStr = streamText.slice(start, i);
      let actualTextDecoded = null;
      const actualHex = dictStr.match(/\/ActualText\s*<([0-9A-Fa-f\s]+)>/);
      if (actualHex) {
        actualTextDecoded = decodeActualTextValue(actualHex[1], true);
      } else {
        const actualLit = dictStr.match(/\/ActualText\s*\(([^)]*)\)/);
        if (actualLit) {
          actualTextDecoded = decodeActualTextValue(actualLit[1], false);
        }
      }
      tokens.push({ type: 'dict', value: dictStr, actualText: actualTextDecoded });
      continue;
    }
    if (ch === '<') {
      tokens.push({ type: 'hex', value: readHex() });
      continue;
    }
    if (ch === '[') {
      i++;
      const items = [];
      while (i < len && streamText[i] !== ']') {
        if (streamText[i] <= ' ') {
          i++;
          continue;
        }
        if (streamText[i] === '(') {
          items.push({ type: 'literal', value: readLiteral() });
        } else if (streamText[i] === '<') {
          items.push({ type: 'hex', value: readHex() });
        } else {
          const s = i;
          while (i < len && streamText[i] > ' ' && streamText[i] !== ']' && streamText[i] !== '<' && streamText[i] !== '(') i++;
          items.push({ type: 'raw', value: streamText.slice(s, i) });
        }
      }
      if (streamText[i] === ']') i++;
      tokens.push({ type: 'array', value: items });
      continue;
    }
    if (ch === '/') {
      const s = i;
      i++;
      while (i < len && streamText[i] > ' ' && !'[]<>()/%'.includes(streamText[i])) i++;
      tokens.push({ type: 'name', value: streamText.slice(s + 1, i) });
      continue;
    }
    // Word / number / operator
    const s = i;
    while (i < len && streamText[i] > ' ' && !'[]<>()/%'.includes(streamText[i])) i++;
    if (i === s) {
      // Advance past unmatched closing delimiters (']', ')', '>') to prevent infinite loops
      i++;
      continue;
    }
    const word = streamText.slice(s, i);

    if (word === 'BDC') {
      const top = tokens[tokens.length - 1];
      const hasActual = Boolean(top?.type === 'dict' && top.actualText !== null);
      if (hasActual) {
        parts.push(top.actualText);
      }
      bdcStack.push(hasActual);
      tokens.length = 0;
    } else if (word === 'BMC') {
      bdcStack.push(false);
      tokens.length = 0;
    } else if (word === 'EMC') {
      bdcStack.pop();
      tokens.length = 0;
    } else if (word === 'Tf' && tokens.length >= 2) {
      const fontNameTok = tokens[tokens.length - 2];
      if (fontNameTok?.type === 'name') {
        activeFont = fontTable.get(fontNameTok.value) ?? null;
      }
      tokens.length = 0;
    } else if (word === 'Tj' && tokens.length >= 1) {
      if (!inActualText()) {
        const arg = tokens[tokens.length - 1];
        if (arg.type === 'hex') parts.push(decodeHexToken(arg.value, activeFont));
        else if (arg.type === 'literal') parts.push(decodeLiteralToken(arg.value, activeFont));
      }
      tokens.length = 0;
    } else if ((word === "'" || word === '"') && tokens.length >= 1) {
      parts.push(' ');
      if (!inActualText()) {
        const arg = tokens[tokens.length - 1];
        if (arg.type === 'hex') parts.push(decodeHexToken(arg.value, activeFont));
        else if (arg.type === 'literal') parts.push(decodeLiteralToken(arg.value, activeFont));
      }
      tokens.length = 0;
    } else if (word === 'TJ' && tokens.length >= 1) {
      if (!inActualText()) {
        const arg = tokens[tokens.length - 1];
        if (arg.type === 'array') {
          for (const item of arg.value) {
            if (item.type === 'hex') parts.push(decodeHexToken(item.value, activeFont));
            else if (item.type === 'literal') parts.push(decodeLiteralToken(item.value, activeFont));
          }
        }
      }
      tokens.length = 0;
    } else if (word === 'Td' || word === 'TD') {
      const dx = Number(tokens[tokens.length - 2]?.value ?? 0);
      const dy = Number(tokens[tokens.length - 1]?.value ?? 0);
      if (Math.abs(dy) > 0.5 || Math.abs(dx) > 35) {
        parts.push(' ');
      }
      tokens.length = 0;
    } else if (word === 'Tm' || word === 'T*' || word === 'ET') {
      parts.push(' ');
      tokens.length = 0;
    } else if (word === 'Do' && tokens.length >= 1) {
      const xobjTok = tokens[tokens.length - 1];
      if (xobjTok?.type === 'name') {
        const xobjRef = xobjectTable.get(xobjTok.value);
        if (xobjRef && !visitedXObjects.has(xobjRef)) {
          visitedXObjects.add(xobjRef);
          const xobj = getObj(objects, xobjRef);
          if (xobj?.decodedStream && /\/Subtype\s*\/Form\b/.test(xobj.dictStr)) {
            const subRes = buildResourceTables(objects, xobj.dictStr, fontTable, xobjectTable);
            parts.push(' ');
            parts.push(
              extractTextFromContentStream(
                xobj.decodedStream.toString('latin1'),
                subRes.fonts,
                subRes.xobjects,
                objects,
                visitedXObjects
              )
            );
          }
        }
      }
      tokens.length = 0;
    } else {
      tokens.push({ type: 'word', value: word });
    }
  }

  return parts.join('');
}

function buildFontInfo(objects, fontRef) {
  const fontObj = getObj(objects, fontRef);
  if (!fontObj) return null;

  const baseFontMatch = fontObj.dictStr.match(/\/BaseFont\s*\/([^\s/<>\[\]]+)/);
  const baseFont = baseFontMatch ? baseFontMatch[1] : '';

  let cmap = new Map();
  let codeByteLen = 2;
  const toUnicodeMatch = fontObj.dictStr.match(/\/ToUnicode\s+(\d+\s+\d+\s+R)/);
  if (toUnicodeMatch) {
    const tuObj = getObj(objects, toUnicodeMatch[1]);
    if (tuObj?.decodedStream) {
      const parsed = parseToUnicodeCMap(tuObj.decodedStream.toString('latin1'));
      cmap = parsed.map;
      codeByteLen = parsed.codeByteLen;
    }
  }

  return { baseFont, cmap, codeByteLen };
}

function buildResourceTables(objects, dictStr, parentFonts = new Map(), parentXObjects = new Map()) {
  const fonts = new Map(parentFonts);
  const xobjects = new Map(parentXObjects);

  const resEntry = extractSubDict(dictStr, 'Resources');
  const resText = resolveDictText(objects, resEntry);
  if (!resText) return { fonts, xobjects };

  const fontEntry = extractSubDict(resText, 'Font');
  const fontText = resolveDictText(objects, fontEntry);
  if (fontText) {
    for (const [name, ref] of parseRefMap(fontText).entries()) {
      const info = buildFontInfo(objects, ref);
      if (info) fonts.set(name, info);
    }
  }

  const xobjEntry = extractSubDict(resText, 'XObject');
  const xobjText = resolveDictText(objects, xobjEntry);
  if (xobjText) {
    for (const [name, ref] of parseRefMap(xobjText).entries()) {
      xobjects.set(name, ref);
    }
  }

  return { fonts, xobjects };
}

export function extractPdfText(pdfBuf) {
  if (!Buffer.isBuffer(pdfBuf)) {
    throw new Error('extractPdfText requires a Buffer');
  }
  const header = pdfBuf.subarray(0, 8).toString('latin1');
  if (!header.startsWith('%PDF-')) {
    throw new Error(`Invalid PDF header: ${header}`);
  }
  const tail = pdfBuf.subarray(Math.max(0, pdfBuf.length - 128)).toString('latin1');
  if (!tail.includes('%%EOF')) {
    throw new Error('PDF missing %%EOF trailer');
  }

  const objects = parseIndirectObjects(pdfBuf);
  const fontNames = new Set();
  let toUnicodeCount = 0;

  for (const obj of objects.values()) {
    for (const m of obj.dictStr.matchAll(/\/(?:BaseFont|FontName)\s*\/([^\s/<>\[\]]+)/g)) {
      fontNames.add(m[1]);
    }
    for (const m of obj.dictStr.matchAll(/\/FontFamily\s*\(([^)]+)\)/g)) {
      fontNames.add(m[1]);
    }
    if (/\/ToUnicode\s+\d+\s+\d+\s+R/.test(obj.dictStr)) {
      toUnicodeCount += 1;
    }
    if (obj.decodedStream) {
      const txt = obj.decodedStream.toString('latin1');
      if (txt.includes('beginbfchar') || txt.includes('beginbfrange')) {
        toUnicodeCount += 1;
      }
    }
  }

  const pages = [];
  for (const obj of objects.values()) {
    if (/\/Type\s*\/Page\b/.test(obj.dictStr) && !/\/Type\s*\/Pages\b/.test(obj.dictStr)) {
      pages.push(obj);
    }
  }

  const pageTexts = [];
  for (const page of pages) {
    const { fonts, xobjects } = buildResourceTables(objects, page.dictStr);
    const contentRefs = [];
    const arrMatch = page.dictStr.match(/\/Contents\s*\[([\s\S]*?)\]/);
    if (arrMatch) {
      for (const m of arrMatch[1].matchAll(/(\d+\s+\d+\s+R)/g)) {
        contentRefs.push(m[1]);
      }
    } else {
      const singleMatch = page.dictStr.match(/\/Contents\s+(\d+\s+\d+\s+R)/);
      if (singleMatch) contentRefs.push(singleMatch[1]);
    }

    for (const ref of contentRefs) {
      const contentObj = getObj(objects, ref);
      if (contentObj?.decodedStream) {
        pageTexts.push(
          extractTextFromContentStream(
            contentObj.decodedStream.toString('latin1'),
            fonts,
            xobjects,
            objects
          )
        );
      }
    }
  }

  const text = pageTexts.join('\n').trim();
  const normalizedText = normalizePdfText(text);

  return {
    text,
    normalizedText,
    fontNames: [...fontNames],
    toUnicodeCount,
    pageCount: pages.length,
  };
}

/**
 * @param {Buffer} pdfBuf
 * @param {{ expectedIdentifiers?: string[]; expectedArabicTokens?: string[] }} [options]
 */
export function verifyPdfContent(
  pdfBuf,
  { expectedIdentifiers = [], expectedArabicTokens = [] } = {}
) {
  const extracted = extractPdfText(pdfBuf);

  const hasNotoSansArabic = extracted.fontNames.some((name) =>
    name.replace(/[-_\s]/g, '').toLowerCase().includes('notosansarabic')
  );
  if (!hasNotoSansArabic) {
    throw new Error(
      `Generated PDF does not embed NotoSansArabic font (found fonts: ${extracted.fontNames.join(', ') || 'none'})`
    );
  }

  if (extracted.toUnicodeCount === 0) {
    throw new Error('Generated PDF missing ToUnicode glyph mapping');
  }

  if (!extracted.normalizedText) {
    throw new Error('Generated PDF extracted text is empty');
  }

  for (const rawId of expectedIdentifiers) {
    const idNorm = normalizePdfText(rawId);
    if (!idNorm || !extracted.normalizedText.includes(idNorm)) {
      throw new Error(
        `PDF content verification failed: missing expected LTR identifier "${rawId}". Extracted preview: "${extracted.normalizedText.slice(0, 240)}"`
      );
    }
  }

  const spacelessNormalized = extracted.normalizedText.replace(/\s+/g, '');
  for (const rawToken of expectedArabicTokens) {
    const tokenNorm = normalizePdfText(rawToken);
    const tokenReversed = reverseGraphemes(tokenNorm);
    const wordsReversed = tokenNorm
      .split(' ')
      .map((w) => reverseGraphemes(w))
      .join(' ');
    const tokenNoSpace = tokenNorm.replace(/\s+/g, '');
    const tokenRevNoSpace = tokenReversed.replace(/\s+/g, '');
    const matched =
      Boolean(tokenNorm) &&
      (extracted.normalizedText.includes(tokenNorm) ||
        extracted.normalizedText.includes(tokenReversed) ||
        extracted.normalizedText.includes(wordsReversed) ||
        spacelessNormalized.includes(tokenNoSpace) ||
        spacelessNormalized.includes(tokenRevNoSpace));
    if (!matched) {
      throw new Error(
        `PDF content verification failed: missing expected Arabic token "${rawToken}" (checked logical & visual order). Extracted preview: "${extracted.normalizedText.slice(0, 240)}"`
      );
    }
  }

  return extracted;
}
