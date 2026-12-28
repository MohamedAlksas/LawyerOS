import { test, expect } from '../helpers/t04-fixtures';
import { T04_MANIFEST, T04_ROUTES } from '../helpers/t04-constants';
import { inspectSvg, pngDimensions } from '../helpers/t04-assets';

/**
 * T04-06 — manifest and icon contract.
 *
 * The manifest is fetched as a document asset and parsed; icons are fetched as
 * bytes so dimensions come from the PNG IHDR, not from the JSON's own claim.
 */

interface ManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose?: string;
}

test('manifest is served with the contract fields and icons @once', async ({ request }) => {
  const response = await request.get(T04_MANIFEST.path);
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type'] ?? '').toMatch(/^application\/manifest\+json/);

  const manifest = (await response.json()) as Record<string, unknown>;
  expect(manifest).toMatchObject({
    name: T04_MANIFEST.name,
    short_name: T04_MANIFEST.shortName,
    description: T04_MANIFEST.description,
    start_url: T04_MANIFEST.startUrl,
    display: T04_MANIFEST.display,
    orientation: T04_MANIFEST.orientation,
    dir: T04_MANIFEST.dir,
    lang: T04_MANIFEST.lang,
    background_color: T04_MANIFEST.backgroundColor,
    theme_color: T04_MANIFEST.themeColor,
  });

  expect(Array.isArray(manifest.icons), 'Manifest icons must be an array').toBe(true);
  const icons = manifest.icons as ManifestIcon[];
  expect(icons).toHaveLength(T04_MANIFEST.icons.length);
  for (const expectedIcon of T04_MANIFEST.icons) {
    // Match the contract fields without rejecting harmless extra manifest keys.
    const actual = icons.find((icon) => icon.src === expectedIcon.src);
    expect(actual, `Manifest is missing icon ${expectedIcon.src}`).toBeDefined();
    expect(actual, `Icon ${expectedIcon.src} does not match the contract`).toMatchObject(
      expectedIcon
    );
  }
});

test('every manifest icon is reachable and matches its declared format @once', async ({
  request,
}) => {
  for (const icon of T04_MANIFEST.icons) {
    const iconType: string = icon.type;
    const response = await request.get(icon.src);
    expect(response.status(), `Icon ${icon.src} is not reachable`).toBe(200);
    expect(
      response.headers()['content-type'] ?? '',
      `Icon ${icon.src} has the wrong content type`
    ).toContain(iconType);

    const body = await response.body();
    if (iconType === 'image/png') {
      const dimensions = pngDimensions(body);
      expect(
        `${dimensions.width}x${dimensions.height}`,
        `Icon ${icon.src} declares ${icon.sizes}`
      ).toBe(icon.sizes);
    } else if (iconType === 'image/svg+xml') {
      const svg = inspectSvg(body.toString('utf8'));
      expect(svg.hasSvgRoot, `Icon ${icon.src} is not an SVG document`).toBe(true);
      expect(svg.viewBox, `Icon ${icon.src} needs a viewBox to scale to sizes="any"`).not.toBeNull();
    } else {
      throw new Error(`Unexpected manifest icon type: ${iconType}`);
    }
  }

  const maskable = T04_MANIFEST.icons.find((icon) => icon.purpose === 'maskable');
  expect(maskable, 'The contract requires a maskable icon').toBeDefined();
  expect(maskable!.sizes).toBe('512x512');

  // Verify Apple touch icon and optical small favicons against real PNG IHDR dimensions
  const extraPngIcons: ReadonlyArray<{ src: string; sizes: string }> = [
    { src: '/icons/apple-touch-icon.png', sizes: '180x180' },
    { src: '/icons/favicon-32.png', sizes: '32x32' },
    { src: '/icons/favicon-16.png', sizes: '16x16' },
  ];
  for (const extra of extraPngIcons) {
    const res = await request.get(extra.src);
    expect(res.status(), `Icon ${extra.src} is not reachable`).toBe(200);
    expect(res.headers()['content-type'] ?? '', `Icon ${extra.src} content type`).toContain('image/png');
    const dims = pngDimensions(await res.body());
    expect(`${dims.width}x${dims.height}`, `Icon ${extra.src} IHDR size`).toBe(extra.sizes);
  }

  // Verify multi-size ICO at both /icons/favicon.ico and /favicon.ico
  for (const icoPath of ['/icons/favicon.ico', '/favicon.ico']) {
    const icoRes = await request.get(icoPath);
    expect(icoRes.status(), `ICO ${icoPath} is not reachable`).toBe(200);
    const icoBuf = await icoRes.body();
    expect(icoBuf.length, `ICO ${icoPath} is truncated`).toBeGreaterThan(22);
    expect(icoBuf.readUInt16LE(0), `ICO ${icoPath} reserved field`).toBe(0);
    expect(icoBuf.readUInt16LE(2), `ICO ${icoPath} type field`).toBe(1);
    expect(icoBuf.readUInt16LE(4), `ICO ${icoPath} image count`).toBeGreaterThanOrEqual(3);
  }
});

test('the document links the manifest, icons, and theme colour @once', async ({ t04Page: page }) => {
  await page.goto(T04_ROUTES.home);

  await expect(page).toHaveTitle('ديوان');
  await expect(page.locator('meta[name="application-name"]')).toHaveAttribute('content', 'ديوان');
  await expect(page.locator('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute(
    'content',
    'ديوان'
  );
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
    'href',
    T04_MANIFEST.path
  );
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute(
    'content',
    /^#102F2B$/i
  );
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute(
    'href',
    '/icons/apple-touch-icon.png'
  );
  expect(await page.locator('link[rel="icon"]').count()).toBeGreaterThanOrEqual(1);
});

test('browser observes local PWA installability prerequisites and manifest validity @once', async ({
  t04Page: page,
}) => {
  // Listen for beforeinstallprompt event hook attachment
  await page.addInitScript(() => {
    const win = window as unknown as { __pwaInstallPromptFired?: boolean };
    win.__pwaInstallPromptFired = false;
    window.addEventListener('beforeinstallprompt', () => {
      win.__pwaInstallPromptFired = true;
    });
  });

  await page.goto(T04_ROUTES.home);

  // 1. Verify viewport meta tag satisfies PWA full-width criteria
  const viewportMeta = page.locator('meta[name="viewport"]');
  await expect(viewportMeta).toHaveAttribute('content', /width=device-width/);

  // 2. Verify display-mode media query support in browser environment
  const supportsDisplayMode = await page.evaluate(() => {
    return (
      window.matchMedia('(display-mode: standalone)').media === '(display-mode: standalone)' ||
      window.matchMedia('(display-mode: browser)').matches
    );
  });
  expect(supportsDisplayMode).toBe(true);

  // 3. If running in Chromium, use Chrome DevTools Protocol to observe engine manifest evaluation
  if (page.context().browser()?.browserType().name() === 'chromium') {
    const cdp = await page.context().newCDPSession(page);
    const manifestResult = await cdp.send('Page.getAppManifest');
    expect(manifestResult.errors, 'Browser reported manifest parsing errors').toEqual([]);
    expect(manifestResult.url).toContain(T04_MANIFEST.path);
    expect(manifestResult.data).toBeTruthy();
  }
});
