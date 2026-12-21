export type SavedMatterAssociation = 'same_matter' | 'general_task' | 'other_matter' | 'unknown';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function classifySavedMatterAssociation(params: {
  entityKind: 'task' | 'deadline';
  destinationMatterId: string;
  savedMatterId: unknown;
}): SavedMatterAssociation {
  const { entityKind, destinationMatterId, savedMatterId } = params;
  if (typeof destinationMatterId !== 'string' || !UUID_REGEX.test(destinationMatterId)) {
    return 'unknown';
  }
  if (savedMatterId === null) {
    return entityKind === 'task' ? 'general_task' : 'unknown';
  }
  if (typeof savedMatterId !== 'string' || !UUID_REGEX.test(savedMatterId)) {
    return 'unknown';
  }
  return savedMatterId.toLowerCase() === destinationMatterId.toLowerCase()
    ? 'same_matter'
    : 'other_matter';
}

export function buildContextualReturnNoticeMessage(params: {
  entityKind: 'task' | 'deadline';
  association: SavedMatterAssociation;
  savedStatus?: string;
}): string {
  const { entityKind, association, savedStatus } = params;
  if (entityKind === 'task') {
    if (association === 'same_matter') return 'تم حفظ المهمة الجديدة وربطها بهذا الملف.';
    if (association === 'general_task') return 'تم حفظ المهمة كمهمة عامة للمكتب.';
    if (association === 'other_matter') return 'تم حفظ المهمة وربطها بملف آخر.';
    return 'تم حفظ المهمة بنجاح.';
  }
  if (savedStatus === 'CONFIRMED') {
    if (association === 'same_matter') return 'تم اعتماد الموعد القانوني وحفظه في هذا الملف.';
    if (association === 'other_matter') return 'تم اعتماد الموعد القانوني وحفظه في ملف آخر.';
    return 'تم اعتماد الموعد القانوني بنجاح.';
  }
  if (association === 'same_matter') {
    return 'تم حفظ مسودة الموعد القانوني في هذا الملف، وتحتاج إلى المراجعة والاعتماد.';
  }
  if (association === 'other_matter') {
    return 'تم حفظ مسودة الموعد القانوني في ملف آخر، وتحتاج إلى المراجعة والاعتماد.';
  }
  return 'تم حفظ مسودة الموعد القانوني، وتحتاج إلى المراجعة والاعتماد.';
}
