import { describe, expect, it } from 'vitest';
import {
  buildCommandPaletteOptions,
  COMMAND_PALETTE_SCREENS,
  filterCommandPaletteScreens,
  isCommandPaletteShortcut,
} from '@/lib/command-palette';
import type { UnifiedSearchResultItem } from '@/modules/matters/matter-types';

describe('command palette filtering and shortcut helpers', () => {
  it('returns all screens on an empty query and filters using Arabic normalization', () => {
    expect(filterCommandPaletteScreens('').length).toBe(COMMAND_PALETTE_SCREENS.length);

    const agendaMatches = filterCommandPaletteScreens('اجنده اليوم');
    expect(agendaMatches.some((item) => item.href === '/today')).toBe(true);

    const financeMatches = filterCommandPaletteScreens('اتعاب');
    expect(financeMatches.some((item) => item.href === '/finance')).toBe(true);

    const deadlineMatches = filterCommandPaletteScreens('استئناف');
    expect(deadlineMatches.some((item) => item.href === '/deadlines')).toBe(true);

    const securityMatches = filterCommandPaletteScreens('امان');
    expect(securityMatches[0]?.href).toBe('/settings/security');

    expect(filterCommandPaletteScreens('شاشة_غير_موجودة_xyz')).toEqual([]);
  });

  it('orders live entity results ahead of screen targets only when query length >= 2', () => {
    const sampleEntities: UnifiedSearchResultItem[] = [
      {
        entityType: 'MATTER',
        id: 'm-1',
        title: 'دعوى تعويض شركة النيل',
        subtitle: 'LO-2026-001 • نشط',
        code: 'LO-2026-001',
        href: '/matters/m-1',
        isArchived: false,
        updatedAt: '2026-12-06T08:00:00.000Z',
      },
    ];

    const singleCharOptions = buildCommandPaletteOptions('ن', sampleEntities);
    expect(singleCharOptions.every((item) => item.kind === 'screen')).toBe(true);

    const searchOptions = buildCommandPaletteOptions('شركة', sampleEntities);
    expect(searchOptions[0]).toMatchObject({
      kind: 'entity',
      entityType: 'MATTER',
      href: '/matters/m-1',
      badge: 'ملف قضية',
    });
  });

  it('recognizes Ctrl+K / Cmd+K across Latin and Arabic keyboard layouts without extra modifiers', () => {
    expect(
      isCommandPaletteShortcut({ key: 'k', code: 'KeyK', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }),
    ).toBe(true);
    expect(
      isCommandPaletteShortcut({ key: 'K', code: 'KeyK', ctrlKey: false, metaKey: true, altKey: false, shiftKey: false }),
    ).toBe(true);
    // Windows Arabic layout produces Arabic character "ن" while physical code remains KeyK
    expect(
      isCommandPaletteShortcut({ key: 'ن', code: 'KeyK', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }),
    ).toBe(true);

    expect(
      isCommandPaletteShortcut({ key: 'k', code: 'KeyK', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }),
    ).toBe(false);
    expect(
      isCommandPaletteShortcut({ key: 'k', code: 'KeyK', ctrlKey: true, metaKey: false, altKey: true, shiftKey: false }),
    ).toBe(false);
    expect(
      isCommandPaletteShortcut({ key: 'k', code: 'KeyK', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true }),
    ).toBe(false);
  });
});
