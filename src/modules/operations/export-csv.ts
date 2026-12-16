export const UTF8_BOM = '\uFEFF';

const DANGEROUS_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const LEADING_CONTROL_OR_WS_RE =
  /^[\s\u0000-\u0020\u00A0\uFEFF\u200B-\u200F\u061C\u202A-\u202E\u2066-\u2069]+/;

/**
 * Neutralizes spreadsheet formula injection (OWASP CSV Injection defense).
 * Prefixes a single quote `'` when the raw cell or the leading-whitespace/control-stripped
 * cell begins with `=`, `+`, `-`, `@`, `\t`, or `\r`.
 */
export function sanitizeCsvCell(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  const str = String(value);
  if (str.length === 0) {
    return '';
  }

  const stripped = str.replace(LEADING_CONTROL_OR_WS_RE, '');
  if (
    DANGEROUS_FORMULA_PREFIX_RE.test(str) ||
    (stripped.length > 0 && DANGEROUS_FORMULA_PREFIX_RE.test(stripped))
  ) {
    return `'${str}`;
  }
  return str;
}

/**
 * Encodes a single CSV field according to RFC 4180 after formula neutralization.
 */
export function encodeCsvField(value: unknown): string {
  const safe = sanitizeCsvCell(value);
  const mustQuote = /[",\r\n]/.test(safe);
  if (!mustQuote) {
    return safe;
  }
  return `"${safe.replace(/"/g, '""')}"`;
}

/**
 * Builds a UTF-8 CSV document with BOM (`\uFEFF`) and CRLF (`\r\n`) line endings.
 */
export function buildCsvDocument(headers: string[], rows: Array<Array<unknown>>): Buffer {
  const lines: string[] = [];
  lines.push(headers.map((h) => encodeCsvField(h)).join(','));
  for (const row of rows) {
    lines.push(row.map((cell) => encodeCsvField(cell)).join(','));
  }
  const content = `${UTF8_BOM}${lines.join('\r\n')}\r\n`;
  return Buffer.from(content, 'utf8');
}

/**
 * RFC 4180 compliant CSV parser for verification and tests.
 * Strips optional UTF-8 BOM and parses quoted/multiline fields accurately.
 */
export function parseCsv(input: string | Buffer): string[][] {
  const rawText = Buffer.isBuffer(input) ? input.toString('utf8') : input;
  const text = rawText.startsWith(UTF8_BOM) ? rawText.slice(1) : rawText;

  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;

    if (inQuotes) {
      if (ch === '"') {
        const next = text[i + 1];
        if (next === '"') {
          currentField += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentField);
      currentField = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') {
        i++;
      }
      currentRow.push(currentField);
      rows.push(currentRow);
      currentRow = [];
      currentField = '';
    } else if (ch === '\n') {
      currentRow.push(currentField);
      rows.push(currentRow);
      currentRow = [];
      currentField = '';
    } else {
      currentField += ch;
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    rows.push(currentRow);
  }

  return rows;
}