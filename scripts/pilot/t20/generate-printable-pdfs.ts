import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { renderHtmlToPdfBuffer } from '@/modules/operations/pdf-renderer';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Lightweight markdown-to-HTML converter tailored for the clean Arabic pilot docs
 * (headings, bullet/numbered lists, pipe tables, blockquotes, horizontal rules, inline code/bold).
 */
function simpleMarkdownToHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inList: 'ul' | 'ol' | null = null;
  let inTable = false;
  let tableHeaderDone = false;
  let inBlockquote = false;
  let inCode = false;

  const closeList = () => {
    if (inList) {
      out.push(`</${inList}>`);
      inList = null;
    }
  };
  const closeTable = () => {
    if (inTable) {
      out.push('</tbody></table></div>');
      inTable = false;
      tableHeaderDone = false;
    }
  };
  const closeQuote = () => {
    if (inBlockquote) {
      out.push('</blockquote>');
      inBlockquote = false;
    }
  };

  const inlineFormat = (raw: string): string => {
    let s = escapeHtml(raw);
    s = s.replace(/`([^`]+)`/g, (_m, code: string) => {
      const hasArabic = /[\u0600-\u06FF]/.test(code);
      return hasArabic
        ? `<span class="code">${code}</span>`
        : `<bdi dir="ltr" class="code">${code}</bdi>`;
    });
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');
    return s;
  };

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      closeList();
      closeTable();
      closeQuote();
      if (inCode) {
        out.push('</pre>');
        inCode = false;
      } else {
        out.push('<pre dir="ltr">');
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      out.push(escapeHtml(line));
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      closeTable();
      closeQuote();
      continue;
    }

    if (trimmed === '---') {
      closeList();
      closeTable();
      closeQuote();
      out.push('<hr />');
      continue;
    }

    if (trimmed.startsWith('>')) {
      closeList();
      closeTable();
      if (!inBlockquote) {
        out.push('<blockquote>');
        inBlockquote = true;
      }
      out.push(`<p>${inlineFormat(trimmed.replace(/^>\s?/, ''))}</p>`);
      continue;
    }
    closeQuote();

    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      closeList();
      const cells = trimmed
        .slice(1, -1)
        .split('|')
        .map((c) => c.trim());
      if (cells.every((c) => /^:?-+:?$/.test(c))) {
        continue;
      }
      if (!inTable) {
        out.push('<div class="table-wrap"><table><thead><tr>');
        for (const c of cells) {
          out.push(`<th>${inlineFormat(c)}</th>`);
        }
        out.push('</tr></thead><tbody>');
        inTable = true;
        tableHeaderDone = true;
      } else if (tableHeaderDone) {
        out.push('<tr>');
        for (const c of cells) {
          out.push(`<td>${inlineFormat(c)}</td>`);
        }
        out.push('</tr>');
      }
      continue;
    }
    closeTable();

    const hMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      closeList();
      const level = hMatch[1].length;
      out.push(`<h${level}>${inlineFormat(hMatch[2])}</h${level}>`);
      continue;
    }

    if (/^[-*]\s+\[\s\]\s+/.test(trimmed)) {
      if (inList !== 'ul') {
        closeList();
        out.push('<ul class="checklist">');
        inList = 'ul';
      }
      out.push(`<li>☐ ${inlineFormat(trimmed.replace(/^[-*]\s+\[\s\]\s+/, ''))}</li>`);
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      if (inList !== 'ul') {
        closeList();
        out.push('<ul>');
        inList = 'ul';
      }
      out.push(`<li>${inlineFormat(trimmed.replace(/^[-*]\s+/, ''))}</li>`);
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      if (inList !== 'ol') {
        closeList();
        out.push('<ol>');
        inList = 'ol';
      }
      out.push(`<li>${inlineFormat(trimmed.replace(/^\d+\.\s+/, ''))}</li>`);
      continue;
    }

    closeList();
    out.push(`<p>${inlineFormat(trimmed)}</p>`);
  }

  closeList();
  closeTable();
  closeQuote();
  if (inCode) out.push('</pre>');
  return out.join('\n');
}

function wrapPrintableDocument(
  title: string,
  subtitle: string,
  bodyHtml: string,
  landscape: boolean,
  bodyDir: 'rtl' | 'ltr' = 'rtl'
): string {
  const align = bodyDir === 'rtl' ? 'right' : 'left';
  const borderSide = bodyDir === 'rtl' ? 'border-right' : 'border-left';
  const padSide = bodyDir === 'rtl' ? 'padding-right' : 'padding-left';
  return `<!doctype html>
<html lang="${bodyDir === 'rtl' ? 'ar-EG' : 'en'}" dir="${bodyDir}">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    @page {
      size: A4 ${landscape ? 'landscape' : 'portrait'};
      margin: 13mm 12mm 14mm 12mm;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: "Noto Sans Arabic", Tahoma, Arial, sans-serif;
      color: #162e2a;
      background: #ffffff;
      direction: ${bodyDir};
      font-size: ${landscape ? '9.5px' : '11px'};
      line-height: 1.65;
    }
    .doc-header {
      direction: rtl;
      background: #102f2b;
      color: #f2f8f4;
      padding: 14px 18px;
      border-radius: 8px;
      margin-bottom: 14px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 3px solid #efce89;
    }
    .doc-header h1 {
      margin: 0;
      font-size: 16px;
      color: #ffffff;
      border: none;
      padding: 0;
    }
    .doc-header .sub {
      color: #dce9e4;
      font-size: 10.5px;
      margin-top: 2px;
    }
    .doc-badge {
      background: #f7dda4;
      color: #183d34;
      font-weight: 700;
      padding: 4px 10px;
      border-radius: 6px;
      font-size: 10px;
      white-space: nowrap;
    }
    h1 {
      font-size: 15px;
      color: #102f2b;
      border-bottom: 2px solid #15594b;
      padding-bottom: 4px;
      margin: 16px 0 8px;
      page-break-after: avoid;
      break-after: avoid;
    }
    h2 {
      font-size: 13px;
      color: #15594b;
      margin: 14px 0 6px;
      padding: 4px 8px;
      background: #e9f3ed;
      ${borderSide}: 4px solid #15594b;
      border-radius: 3px;
      page-break-after: avoid;
      break-after: avoid;
    }
    h3 {
      font-size: 11.5px;
      color: #162e2a;
      margin: 10px 0 4px;
      page-break-after: avoid;
      break-after: avoid;
    }
    h4 {
      font-size: 10.8px;
      color: #586e68;
      margin: 8px 0 3px;
    }
    p { margin: 4px 0 6px; }
    ul, ol { margin: 4px 0 8px; ${padSide}: 18px; }
    ul.checklist { list-style: none; ${padSide}: 4px; }
    li { margin-bottom: 3px; }
    blockquote {
      margin: 8px 0;
      padding: 8px 12px;
      background: #fff0e8;
      ${borderSide}: 4px solid #944224;
      color: #5a2713;
      border-radius: 4px;
      page-break-inside: avoid;
    }
    hr {
      border: none;
      border-top: 1px dashed #c8d4cd;
      margin: 14px 0;
    }
    .table-wrap { margin: 8px 0 12px; }
    table {
      width: 100%;
      border-collapse: collapse;
      table-layout: auto;
      font-size: ${landscape ? '7.5px' : '9.5px'};
    }
    th, td {
      border: 1px solid #cfd9d3;
      padding: ${landscape ? '3.5px 3px' : '5px 6px'};
      text-align: ${align};
      vertical-align: top;
      word-wrap: break-word;
    }
    th {
      background: #154d43;
      color: #ffffff;
      font-weight: 600;
    }
    tr:nth-child(even) td { background: #f8faf8; }
    .code {
      font-family: Consolas, "Courier New", monospace;
      background: #eef2ef;
      padding: 1px 4px;
      border-radius: 3px;
      font-size: 0.92em;
    }
    pre {
      background: #f5f6f2;
      border: 1px solid #dfe6df;
      padding: 8px;
      border-radius: 4px;
      font-size: 9px;
      overflow-wrap: break-word;
      white-space: pre-wrap;
    }
    .doc-footer {
      margin-top: 18px;
      padding-top: 6px;
      border-top: 1px solid #dfe6df;
      font-size: 9px;
      color: #586e68;
      display: flex;
      justify-content: space-between;
    }
  </style>
</head>
<body>
  <div class="doc-header">
    <div>
      <h1>${escapeHtml(title)}</h1>
      <div class="sub">${escapeHtml(subtitle)}</div>
    </div>
    <div class="doc-badge">بيانات تجريبية — T20 Phase A</div>
  </div>
  ${bodyHtml}
  <div class="doc-footer">
    <span>مادة تدريبية/تنظيمية تجريبية — لا تحتوي على بيانات موكلين حقيقية</span>
    <span>ديوان لإدارة مكتب المحاماة — T20</span>
  </div>
</body>
</html>`;
}

async function renderHtmlPreviewPng(html: string, pngPath: string, landscape: boolean): Promise<void> {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({
      viewport: landscape ? { width: 1440, height: 1000 } : { width: 920, height: 1280 },
      locale: 'ar-EG',
    });
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: pngPath, fullPage: false });
  } finally {
    await browser.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out-dir');
  const outDir = outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : 'D:\\LawOffice-T20-R1-Evidence\\pdfs';
  const previewDir = path.join(outDir, 'previews');
  fs.mkdirSync(previewDir, { recursive: true });

  const docs = [
    {
      src: 'docs/pilot/T20/TRAINING-AR.md',
      pdf: 'T20-Training-Sessions-AR.pdf',
      png: 'T20-Training-Sessions-AR-p1.png',
      title: 'ديوان — دليل الجلسات التدريبية الخمس (تجربة T20)',
      subtitle: 'مادة تدريب عملية مبسطة للمحامي باستخدام بيانات تجريبية فقط',
      landscape: false,
    },
    {
      src: 'docs/pilot/T20/OBSERVATION-LOG.md',
      pdf: 'T20-Observation-Log-AR.pdf',
      png: 'T20-Observation-Log-AR-p1.png',
      title: 'ديوان — نموذج سجل الملاحظة الميدانية (7–14 يوماً)',
      subtitle: 'إطار فارغ للتوثيق الفعلي أثناء التجربة المستقبلية — لم تبدأ الملاحظة بعد',
      landscape: true,
      bodyDir: 'ltr' as const,
    },
    {
      src: 'docs/pilot/T20/DAILY-RECONCILIATION-AR.md',
      pdf: 'T20-Daily-Reconciliation-AR.pdf',
      png: 'T20-Daily-Reconciliation-AR-p1.png',
      title: 'ديوان — قوائم المطابقة اليومية وخطة بديل الورق (T20)',
      subtitle: 'مقارنة الأجندة الورقية بالرقمية والتحقق من المواعيد القريبة خلال فترة التجربة',
      landscape: false,
    },
  ];

  const results: Array<{ pdf: string; bytes: number; previewPng: string }> = [];
  for (const item of docs) {
    const md = fs.readFileSync(path.resolve(process.cwd(), item.src), 'utf8');
    const html = wrapPrintableDocument(
      item.title,
      item.subtitle,
      simpleMarkdownToHtml(md),
      item.landscape,
      'bodyDir' in item ? item.bodyDir : 'rtl'
    );
    const pdfBuf = await renderHtmlToPdfBuffer(html, {
      footerTitle: item.title,
    });
    const pdfPath = path.join(outDir, item.pdf);
    fs.writeFileSync(pdfPath, pdfBuf);
    const pngPath = path.join(previewDir, item.png);
    await renderHtmlPreviewPng(html, pngPath, item.landscape);
    results.push({ pdf: pdfPath, bytes: pdfBuf.byteLength, previewPng: pngPath });
  }

  console.log(JSON.stringify({ ok: true, generated: results }, null, 2));
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[T20-PDF-ERROR]', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
