import fs from 'node:fs';
import { ExportRenderError } from './export-types';
import { escapeHtml, getEmbeddedArabicFontFaceCss } from './print-templates';

type PlaywrightChromium = {
  launch: (options?: Record<string, unknown>) => Promise<{
    newContext: (options?: Record<string, unknown>) => Promise<{
      newPage: () => Promise<{
        route: (url: string, handler: (route: { abort: () => Promise<void> }) => Promise<void>) => Promise<void>;
        setContent: (html: string, options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle'; timeout?: number }) => Promise<void>;
        evaluate: <T>(fn: () => T | Promise<T>) => Promise<T>;
        pdf: (options?: Record<string, unknown>) => Promise<Buffer>;
        close: () => Promise<void>;
      }>;
      close: () => Promise<void>;
    }>;
    close: () => Promise<void>;
    process?: () => { kill: (signal?: NodeJS.Signals) => boolean } | null;
  }>;
};

async function loadChromium(): Promise<PlaywrightChromium> {
  try {
    const core = await import('playwright-core');
    if (core?.chromium) return core.chromium as unknown as PlaywrightChromium;
  } catch {
    // Fallback to @playwright/test
  }
  try {
    const pw = await import('@playwright/test');
    if (pw?.chromium) return pw.chromium as unknown as PlaywrightChromium;
  } catch {
    // Handled below
  }
  throw new ExportRenderError('محرك الطباعة Playwright Chromium غير متاح على الخادم.');
}

export interface RenderPdfMargin {
  top?: string;
  right?: string;
  bottom?: string;
  left?: string;
}

export interface RenderPdfOptions {
  footerTitle?: string;
  displayHeaderFooter?: boolean;
  margin?: RenderPdfMargin;
}

const PDF_RENDER_TIMEOUT_MS = 30_000;

async function withRenderTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new ExportRenderError(`انتهت مهلة توليد ملف PDF (${label}).`));
        }, PDF_RENDER_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Renders standalone Arabic RTL HTML into a deterministic A4 PDF buffer
 * inside an isolated offline Playwright browser context.
 */
export async function renderHtmlToPdfBuffer(
  html: string,
  options?: RenderPdfOptions
): Promise<Buffer> {
  const chromium = await loadChromium();
  const useNoSandbox =
    process.env.PLAYWRIGHT_NO_SANDBOX === 'true' ||
    (process.platform === 'linux' && fs.existsSync('/.dockerenv'));

  let browser: Awaited<ReturnType<PlaywrightChromium['launch']>> | undefined;
  let context:
    | Awaited<ReturnType<Awaited<ReturnType<PlaywrightChromium['launch']>>['newContext']>>
    | undefined;
  let page:
    | Awaited<
        ReturnType<
          Awaited<ReturnType<Awaited<ReturnType<PlaywrightChromium['launch']>>['newContext']>>['newPage']
        >
      >
    | undefined;

  try {
    browser = await chromium.launch({
      headless: true,
      timeout: PDF_RENDER_TIMEOUT_MS,
      args: [
        ...(useNoSandbox ? ['--no-sandbox'] : []),
        '--disable-dev-shm-usage',
      ],
    });
    context = await withRenderTimeout(
      browser.newContext({
        locale: 'ar-EG',
        timezoneId: 'Africa/Cairo',
        offline: true,
        javaScriptEnabled: false,
      }),
      'newContext'
    );
    page = await withRenderTimeout(context.newPage(), 'newPage');

    // Strict SSRF / external asset defense: abort every network request
    await withRenderTimeout(
      page.route('**/*', async (route: { abort: () => Promise<void> }) => {
        await route.abort();
      }),
      'page.route'
    );

    await page.setContent(html, { waitUntil: 'load', timeout: PDF_RENDER_TIMEOUT_MS });
    await withRenderTimeout(
      page.evaluate(async () => {
        if (document.fonts && document.fonts.ready) {
          await document.fonts.ready;
        }
      }),
      'fonts.ready'
    );

    const displayHeaderFooter = options?.displayHeaderFooter ?? true;
    const margin = {
      top: options?.margin?.top ?? '15mm',
      right: options?.margin?.right ?? '12mm',
      bottom: options?.margin?.bottom ?? '18mm',
      left: options?.margin?.left ?? '12mm',
    };

    const pdfOptions: Record<string, unknown> = {
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter,
      margin,
    };

    if (displayHeaderFooter) {
      const footerLabel = escapeHtml(options?.footerTitle ?? 'مستند مكتب المحاماة');
      const footerFontCss = getEmbeddedArabicFontFaceCss();
      pdfOptions.headerTemplate = '<span></span>';
      pdfOptions.footerTemplate =
        `<style>${footerFontCss} * { font-family: 'LawOfficeArabic', Tahoma, Arial, sans-serif; }</style>` +
        `<div style="width:100%;font-size:8px;color:#64748b;padding:0 12mm;display:flex;justify-content:space-between;direction:rtl;">` +
        `<span>${footerLabel}</span>` +
        `<span>صفحة <span class="pageNumber"></span> من <span class="totalPages"></span></span>` +
        `</div>`;
    }

    const pdfBytes = await withRenderTimeout(page.pdf(pdfOptions), 'page.pdf');

    const buf = Buffer.isBuffer(pdfBytes) ? pdfBytes : Buffer.from(pdfBytes);
    if (buf.length < 4 || buf.subarray(0, 4).toString('ascii') !== '%PDF') {
      throw new ExportRenderError('الناتج المولد ليس ملف PDF صالحاً.');
    }
    return buf;
  } catch (err) {
    if (err instanceof ExportRenderError) {
      throw err;
    }
    throw new ExportRenderError('تعذر توليد ملف PDF عبر المتصفح الخادمي.');
  } finally {
    const closeBounded = async () => {
      if (page) await page.close().catch(() => {});
      if (context) await context.close().catch(() => {});
      if (browser) await browser.close().catch(() => {});
    };
    let closeTimer: NodeJS.Timeout | undefined;
    const settled = await Promise.race([
      closeBounded().then(() => true),
      new Promise<boolean>((resolve) => {
        closeTimer = setTimeout(() => resolve(false), 4000);
        closeTimer.unref();
      }),
    ]);
    if (closeTimer) clearTimeout(closeTimer);
    if (!settled && browser) {
      try {
        browser.process?.()?.kill('SIGKILL');
      } catch {
        // Ignore if process already exited
      }
    }
  }
}