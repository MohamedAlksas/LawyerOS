import { describe, expect, it } from 'vitest';
import postcss from 'postcss';
import appearanceColors from '../../src/app/appearance-colors.mjs';

async function transform(css: string) {
  const result = await postcss([appearanceColors()]).process(css, { from: undefined });
  return result.css;
}

describe('Diwan screen palette', () => {
  it('maps the same pine color to distinct ink and button roles, preserving light defaults', async () => {
    const result = await transform(`@layer utilities {
      .link:hover { color: #15594B; }
      .primary { background-color: #15594b; color: var(--color-white); }
      .error { color: var(--color-red-800); background-color: var(--color-red-50); }
    }`);
    expect(result).toContain('color: var(--night-green, #15594B)');
    expect(result).toContain('background-color: var(--night-action, #15594b)');
    expect(result).toContain('color: var(--color-white)');
    expect(result).toContain('color: var(--night-red, var(--color-red-800))');
    expect(result).toContain('background-color: var(--night-danger, var(--color-red-50))');
  });

  it('keeps print templates, SVG colors, unrelated rules and custom properties intact', async () => {
    const css = `.roll { background-color: #ffffff; color: #102f2b; }
      @media print { .report { color: #15594b; } }
      @layer utilities { .logo { fill: #15594b; --border: #e1e5df; color: currentColor; } }`;
    expect(await transform(css)).toBe(css);
  });

  it('handles tints nested in states without turning the hero glass into an opaque card', async () => {
    const result = await transform(String.raw`@layer utilities {
      .bg-white\/10 { background-color: color-mix(in oklab, var(--color-white) 10%, transparent); }
      .row { &:hover { background-color: color-mix(in oklab, #FFF1DA 70%, transparent); } }
    }`);
    expect(result).toContain('var(--color-white) 10%, transparent');
    expect(result).not.toContain('--night-paper');
    expect(result).toContain('var(--night-warning, #FFF1DA) 70%, transparent');
  });
});
