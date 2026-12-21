import { describe, expect, it } from 'vitest';
import {
  buildContextualReturnNoticeMessage,
  classifySavedMatterAssociation,
} from '@/lib/contextual-return-notice';
import { parseReturnMatterTarget } from '@/components/quick-add-context';

const MATTER_A = '11111111-1111-4111-8111-111111111111';
const MATTER_B = '22222222-2222-4222-8222-222222222222';

describe('contextual-return-notice (R03c)', () => {
  describe('classifySavedMatterAssociation', () => {
    it('classifies task saved on destination matter (case-insensitive) as same_matter', () => {
      expect(
        classifySavedMatterAssociation({
          entityKind: 'task',
          destinationMatterId: MATTER_A,
          savedMatterId: MATTER_A,
        }),
      ).toBe('same_matter');
      expect(
        classifySavedMatterAssociation({
          entityKind: 'task',
          destinationMatterId: MATTER_A.toLowerCase(),
          savedMatterId: MATTER_A.toUpperCase(),
        }),
      ).toBe('same_matter');
    });

    it('classifies task saved with explicit null matterId as general_task', () => {
      expect(
        classifySavedMatterAssociation({
          entityKind: 'task',
          destinationMatterId: MATTER_A,
          savedMatterId: null,
        }),
      ).toBe('general_task');
    });

    it('classifies task saved on a different valid UUID as other_matter', () => {
      expect(
        classifySavedMatterAssociation({
          entityKind: 'task',
          destinationMatterId: MATTER_A,
          savedMatterId: MATTER_B,
        }),
      ).toBe('other_matter');
    });

    it('classifies missing, empty, malformed, or non-string task savedMatterId as unknown', () => {
      for (const bad of [undefined, '', 'not-a-uuid', 123, { id: MATTER_A }]) {
        expect(
          classifySavedMatterAssociation({
            entityKind: 'task',
            destinationMatterId: MATTER_A,
            savedMatterId: bad,
          }),
        ).toBe('unknown');
      }
    });

    it('classifies deadline associations strictly and never maps null to general_task', () => {
      expect(
        classifySavedMatterAssociation({
          entityKind: 'deadline',
          destinationMatterId: MATTER_A,
          savedMatterId: MATTER_A,
        }),
      ).toBe('same_matter');
      expect(
        classifySavedMatterAssociation({
          entityKind: 'deadline',
          destinationMatterId: MATTER_A,
          savedMatterId: MATTER_B,
        }),
      ).toBe('other_matter');
      expect(
        classifySavedMatterAssociation({
          entityKind: 'deadline',
          destinationMatterId: MATTER_A,
          savedMatterId: null,
        }),
      ).toBe('unknown');
      for (const bad of [undefined, '', 'not-a-uuid', 42]) {
        expect(
          classifySavedMatterAssociation({
            entityKind: 'deadline',
            destinationMatterId: MATTER_A,
            savedMatterId: bad,
          }),
        ).toBe('unknown');
      }
    });

    it('returns unknown when destinationMatterId is empty or malformed even if savedMatterId is valid', () => {
      for (const badDest of ['', 'not-a-uuid']) {
        expect(
          classifySavedMatterAssociation({
            entityKind: 'task',
            destinationMatterId: badDest,
            savedMatterId: MATTER_A,
          }),
        ).toBe('unknown');
        expect(
          classifySavedMatterAssociation({
            entityKind: 'deadline',
            destinationMatterId: badDest,
            savedMatterId: MATTER_A,
          }),
        ).toBe('unknown');
      }
    });
  });

  describe('buildContextualReturnNoticeMessage', () => {
    it('returns exact truthful Arabic copy for every task association', () => {
      expect(
        buildContextualReturnNoticeMessage({ entityKind: 'task', association: 'same_matter' }),
      ).toBe('تم حفظ المهمة الجديدة وربطها بهذا الملف.');

      const general = buildContextualReturnNoticeMessage({
        entityKind: 'task',
        association: 'general_task',
      });
      expect(general).toBe('تم حفظ المهمة كمهمة عامة للمكتب.');
      expect(general).not.toContain('ربطها بهذا الملف');
      expect(general).not.toContain('هذا الملف');

      const other = buildContextualReturnNoticeMessage({
        entityKind: 'task',
        association: 'other_matter',
      });
      expect(other).toBe('تم حفظ المهمة وربطها بملف آخر.');
      expect(other).not.toContain('ربطها بهذا الملف');
      expect(other).not.toContain('هذا الملف');

      const unknown = buildContextualReturnNoticeMessage({
        entityKind: 'task',
        association: 'unknown',
      });
      expect(unknown).toBe('تم حفظ المهمة بنجاح.');
      expect(unknown).not.toContain('ربطها بهذا الملف');
      expect(unknown).not.toContain('هذا الملف');
    });

    it('returns exact truthful Arabic copy for DRAFT and CONFIRMED deadlines with review wording on non-confirmed states', () => {
      const sameDraft = buildContextualReturnNoticeMessage({
        entityKind: 'deadline',
        association: 'same_matter',
        savedStatus: 'DRAFT',
      });
      expect(sameDraft).toBe(
        'تم حفظ مسودة الموعد القانوني في هذا الملف، وتحتاج إلى المراجعة والاعتماد.',
      );
      expect(sameDraft).toContain('المراجعة والاعتماد');

      const otherDraft = buildContextualReturnNoticeMessage({
        entityKind: 'deadline',
        association: 'other_matter',
        savedStatus: 'DRAFT',
      });
      expect(otherDraft).toBe(
        'تم حفظ مسودة الموعد القانوني في ملف آخر، وتحتاج إلى المراجعة والاعتماد.',
      );
      expect(otherDraft).toContain('المراجعة والاعتماد');
      expect(otherDraft).not.toContain('ربطها بهذا الملف');
      expect(otherDraft).not.toContain('هذا الملف');
      expect(otherDraft).not.toContain('كمهمة عامة');

      for (const assoc of ['general_task', 'unknown'] as const) {
        const neutralDraft = buildContextualReturnNoticeMessage({
          entityKind: 'deadline',
          association: assoc,
          savedStatus: 'DRAFT',
        });
        expect(neutralDraft).toBe(
          'تم حفظ مسودة الموعد القانوني، وتحتاج إلى المراجعة والاعتماد.',
        );
        expect(neutralDraft).toContain('المراجعة والاعتماد');
        expect(neutralDraft).not.toContain('ربطها بهذا الملف');
        expect(neutralDraft).not.toContain('هذا الملف');
        expect(neutralDraft).not.toContain('كمهمة عامة');
      }

      const sameConfirmed = buildContextualReturnNoticeMessage({
        entityKind: 'deadline',
        association: 'same_matter',
        savedStatus: 'CONFIRMED',
      });
      expect(sameConfirmed).toBe('تم اعتماد الموعد القانوني وحفظه في هذا الملف.');

      const otherConfirmed = buildContextualReturnNoticeMessage({
        entityKind: 'deadline',
        association: 'other_matter',
        savedStatus: 'CONFIRMED',
      });
      expect(otherConfirmed).toBe('تم اعتماد الموعد القانوني وحفظه في ملف آخر.');
      expect(otherConfirmed).not.toContain('ربطها بهذا الملف');
      expect(otherConfirmed).not.toContain('هذا الملف');
      expect(otherConfirmed).not.toContain('كمهمة عامة');

      const unknownConfirmed = buildContextualReturnNoticeMessage({
        entityKind: 'deadline',
        association: 'unknown',
        savedStatus: 'CONFIRMED',
      });
      expect(unknownConfirmed).toBe('تم اعتماد الموعد القانوني بنجاح.');
      expect(unknownConfirmed).not.toContain('ربطها بهذا الملف');
      expect(unknownConfirmed).not.toContain('هذا الملف');
      expect(unknownConfirmed).not.toContain('كمهمة عامة');
    });
  });

  describe('parseReturnMatterTarget', () => {
    it('parses matter detail route with explicit tab and defaults missing tab to overview', () => {
      expect(parseReturnMatterTarget(`/matters/${MATTER_A}?tab=parties`)).toEqual({
        matterId: MATTER_A,
        tab: 'parties',
      });
      expect(parseReturnMatterTarget(`/matters/${MATTER_A}`)).toEqual({
        matterId: MATTER_A,
        tab: 'overview',
      });
      expect(parseReturnMatterTarget(`/matters/${MATTER_A}?tab=   `)).toEqual({
        matterId: MATTER_A,
        tab: 'overview',
      });
    });

    it('returns null for non-matter or malformed paths', () => {
      expect(parseReturnMatterTarget('/tasks')).toBeNull();
      expect(parseReturnMatterTarget('/matters')).toBeNull();
      expect(parseReturnMatterTarget(`/matters/${MATTER_A}/documents`)).toBeNull();
      expect(parseReturnMatterTarget('/matters/')).toBeNull();
    });
  });
});
