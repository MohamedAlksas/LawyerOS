import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = process.cwd();
const SCAN_ROOTS = [
  path.join(REPO_ROOT, 'src', 'app'),
  path.join(REPO_ROOT, 'src', 'components'),
];
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx']);

type MigratedCallerSite = {
  file: string;
  component: 'ArabicDateField' | 'ArabicDateRangeField';
  slot?: 'from' | 'to';
  identifier: string;
  description: string;
};

type PreservedException = {
  file: string;
  inputType: 'time' | 'datetime-local';
  identifier: string;
  reason: string;
};

/**
 * Complete inventory of all 35 migrated date input caller sites across 22 TSX files
 * (31 single-date ArabicDateField usages + 2 ArabicDateRangeField usages x 2 endpoints).
 */
const MIGRATED_CALLER_SITES: readonly MigratedCallerSite[] = [
  {
    file: 'src/app/(app)/hearings/[id]/result/hearing-result-client.tsx',
    component: 'ArabicDateField',
    identifier: 'next-hearing-date-input',
    description: 'Next hearing date on hearing result entry screen',
  },
  {
    file: 'src/app/(app)/hearings/[id]/result/hearing-result-client.tsx',
    component: 'ArabicDateField',
    identifier: 'task-due-${idx}',
    description: 'Optional follow-up task due date on hearing result entry screen',
  },
  {
    file: 'src/components/deadlines/deadlines-view.tsx',
    component: 'ArabicDateField',
    identifier: 'id="deadline-date-input"',
    description: 'Deadline draft/create due date',
  },
  {
    file: 'src/components/deadlines/deadlines-view.tsx',
    component: 'ArabicDateField',
    identifier: 'id="change-dl-date"',
    description: 'Change deadline due date modal',
  },
  {
    file: 'src/components/deadlines/deadlines-view.tsx',
    component: 'ArabicDateField',
    identifier: 'id="deadline-completion-date-input"',
    description: 'Deadline execution completion date modal',
  },
  {
    file: 'src/components/documents/document-detail-view.tsx',
    component: 'ArabicDateField',
    identifier: 'metadata-date-input',
    description: 'Document metadata edit date',
  },
  {
    file: 'src/components/documents/document-upload-form.tsx',
    component: 'ArabicDateField',
    identifier: 'upload-date-input',
    description: 'Document upload date',
  },
  {
    file: 'src/components/documents/scanner-capture-panel.tsx',
    component: 'ArabicDateField',
    identifier: 'scanner-doc-date-input',
    description: 'Scanner capture document date',
  },
  {
    file: 'src/components/finance/expenses-advances-section.tsx',
    component: 'ArabicDateField',
    identifier: 'id="exp-date"',
    description: 'Reimbursable/advance-spend expense date',
  },
  {
    file: 'src/components/finance/expenses-advances-section.tsx',
    component: 'ArabicDateField',
    identifier: 'id="adv-date"',
    description: 'Client advance receipt date',
  },
  {
    file: 'src/components/finance/expenses-advances-section.tsx',
    component: 'ArabicDateField',
    identifier: 'id="reimb-date"',
    description: 'Expense reimbursement date',
  },
  {
    file: 'src/components/finance/expenses-advances-section.tsx',
    component: 'ArabicDateField',
    identifier: 'id="atf-date"',
    description: 'Advance-to-fee transfer date',
  },
  {
    file: 'src/components/finance/fee-adjustment-section.tsx',
    component: 'ArabicDateField',
    identifier: 'adj-date-input',
    description: 'Fee adjustment transaction date',
  },
  {
    file: 'src/components/finance/finance-workspace.tsx',
    component: 'ArabicDateField',
    identifier: 'draft-date-input',
    description: 'Fee agreement draft date',
  },
  {
    file: 'src/components/finance/finance-workspace.tsx',
    component: 'ArabicDateField',
    identifier: 'inst-due-${row.key}',
    description: 'Installment due date during fee agreement approval',
  },
  {
    file: 'src/components/finance/finance-workspace.tsx',
    component: 'ArabicDateField',
    identifier: 'approve-tx-date',
    description: 'Fee agreement approval transaction date (non-form)',
  },
  {
    file: 'src/components/finance/finance-workspace.tsx',
    component: 'ArabicDateField',
    identifier: 'pay-date-input',
    description: 'Fee payment collection date',
  },
  {
    file: 'src/components/finance/mixed-receipt-section.tsx',
    component: 'ArabicDateField',
    identifier: 'mixed-date-input',
    description: 'Mixed receipt transaction date',
  },
  {
    file: 'src/components/finance/opening-balance-section.tsx',
    component: 'ArabicDateField',
    identifier: 'opening-cutover-input',
    description: 'Opening balance cutover date',
  },
  {
    file: 'src/components/finance/transaction-refund-dialog.tsx',
    component: 'ArabicDateField',
    identifier: 'refund-date-input',
    description: 'Actual refund transaction date',
  },
  {
    file: 'src/components/finance/transaction-reversal-dialog.tsx',
    component: 'ArabicDateField',
    identifier: 'reversal-date-input',
    description: 'Correction reversal transaction date',
  },
  {
    file: 'src/components/hearings/reschedule-hearing-modal.tsx',
    component: 'ArabicDateField',
    identifier: 'reschedule-new-date-input',
    description: 'Rescheduled hearing replacement date',
  },
  {
    file: 'src/components/hearings/reschedule-hearing-modal.tsx',
    component: 'ArabicDateField',
    identifier: 'الموعد الجديد لمهمة ${task.title}',
    description: 'Rescheduled linked task due date',
  },
  {
    file: 'src/components/hearings/schedule-hearing-modal.tsx',
    component: 'ArabicDateField',
    identifier: 'schedule-hearing-date-input',
    description: 'Schedule hearing date modal',
  },
  {
    file: 'src/components/matters/matter-form.tsx',
    component: 'ArabicDateField',
    identifier: 'matter-opening-date-input',
    description: 'Matter opening date',
  },
  {
    file: 'src/components/matters/matter-form.tsx',
    component: 'ArabicDateField',
    identifier: 'matter-closing-date-input',
    description: 'Matter closing date',
  },
  {
    file: 'src/components/parties/communication-notes-section.tsx',
    component: 'ArabicDateField',
    identifier: 'note-follow-up-date-input',
    description: 'Communication note follow-up date (date-only)',
  },
  {
    file: 'src/components/parties/poa-section.tsx',
    component: 'ArabicDateField',
    identifier: 'poa-date-input',
    description: 'Power of attorney issue date',
  },
  {
    file: 'src/components/proceedings/proceeding-form.tsx',
    component: 'ArabicDateField',
    identifier: 'proceeding-filing-date-input',
    description: 'Proceeding filing date',
  },
  {
    file: 'src/components/productivity/agenda-view.tsx',
    component: 'ArabicDateField',
    identifier: 'agenda-date-input',
    description: 'Agenda anchor date control',
  },
  {
    file: 'src/components/productivity/court-roll-workspace.tsx',
    component: 'ArabicDateRangeField',
    slot: 'from',
    identifier: 'court-roll-date-from',
    description: 'Court roll custom range start date',
  },
  {
    file: 'src/components/productivity/court-roll-workspace.tsx',
    component: 'ArabicDateRangeField',
    slot: 'to',
    identifier: 'court-roll-date-to',
    description: 'Court roll custom range end date',
  },
  {
    file: 'src/components/productivity/tasks-view.tsx',
    component: 'ArabicDateField',
    identifier: 'task-due-date-input',
    description: 'Task create modal due date',
  },
  {
    file: 'src/components/reports/reports-workspace.tsx',
    component: 'ArabicDateRangeField',
    slot: 'from',
    identifier: 'filter-date-from',
    description: 'Reports preview/export range start date',
  },
  {
    file: 'src/components/reports/reports-workspace.tsx',
    component: 'ArabicDateRangeField',
    slot: 'to',
    identifier: 'filter-date-to',
    description: 'Reports preview/export range end date',
  },
];

/**
 * Exact 8 preserved non-date native input exceptions (7 time inputs + 1 datetime-local input).
 */
const PRESERVED_EXCEPTIONS: readonly PreservedException[] = [
  {
    file: 'src/app/(app)/hearings/[id]/result/hearing-result-client.tsx',
    inputType: 'time',
    identifier: 'nextHearingTime',
    reason: 'Optional clock time paired with nextHearingDate (unknown time remains null).',
  },
  {
    file: 'src/components/deadlines/deadlines-view.tsx',
    inputType: 'time',
    identifier: 'deadline-time-input',
    reason: 'Optional clock time for deadline draft/create.',
  },
  {
    file: 'src/components/deadlines/deadlines-view.tsx',
    inputType: 'time',
    identifier: 'change-dl-time',
    reason: 'Optional clock time when changing deadline date.',
  },
  {
    file: 'src/components/hearings/reschedule-hearing-modal.tsx',
    inputType: 'time',
    identifier: 'reschedule-new-time',
    reason: 'Optional clock time when rescheduling a hearing.',
  },
  {
    file: 'src/components/hearings/schedule-hearing-modal.tsx',
    inputType: 'time',
    identifier: 'schedule-hearing-time',
    reason: 'Optional clock time when scheduling a hearing.',
  },
  {
    file: 'src/components/parties/communication-notes-section.tsx',
    inputType: 'datetime-local',
    identifier: 'communicationAt',
    reason: 'Combined event timestamp for communication log entry (not a date-only field).',
  },
  {
    file: 'src/components/productivity/tasks-view.tsx',
    inputType: 'time',
    identifier: 'task-due-time-input',
    reason: 'Optional clock time for a task due date.',
  },
  {
    file: 'src/components/reminders/inbox-view.tsx',
    inputType: 'time',
    identifier: 'reminderTime',
    reason: 'Wall-clock reminder time preference (time-only, no calendar date).',
  },
];

function collectSourceFiles(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, acc);
    } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      acc.push(full);
    }
  }
  return acc;
}

function relPosix(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join('/');
}

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function stripLineAndBlockComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

describe('T20 UX-C calendar migration mapping audit', () => {
  const allFiles = SCAN_ROOTS.flatMap((root) => collectSourceFiles(root)).sort();

  it('has zero remaining native type="date" or dynamic date input types under src/app and src/components', () => {
    const hits: string[] = [];
    const staticDateRe = /\btype\s*=\s*(?:["']date["']|\{\s*["'`]date["'`]\s*\})/i;
    const dynamicDateRe = /\btype\s*=\s*\{[^}]*\b(?:date)\b[^}]*\}/i;

    for (const file of allFiles) {
      const cleaned = stripLineAndBlockComments(fs.readFileSync(file, 'utf8'));
      const lines = cleaned.split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (staticDateRe.test(line)) {
          hits.push(`${relPosix(file)}:${idx + 1}: ${line.trim()}`);
          return;
        }
        if (
          dynamicDateRe.test(line) &&
          !line.includes('type="datetime-local"') &&
          !line.includes("type='datetime-local'") &&
          !line.includes("['date'") &&
          /<input\b|\btype\s*=\s*\{[^}]*\?[^}]*['"`]date['"`]/i.test(line)
        ) {
          hits.push(`${relPosix(file)}:${idx + 1}: ${line.trim()}`);
        }
      });
    }

    expect(hits).toEqual([]);
  });

  it('accounts for all 22 migrated TSX files and all 35 migrated caller sites with verified imports and identifiers', () => {
    const expectedFiles = [...new Set(MIGRATED_CALLER_SITES.map((s) => s.file))].sort();
    expect(expectedFiles).toHaveLength(22);
    expect(MIGRATED_CALLER_SITES).toHaveLength(35);

    const singleCount = MIGRATED_CALLER_SITES.filter((s) => s.component === 'ArabicDateField').length;
    const rangeSlots = MIGRATED_CALLER_SITES.filter((s) => s.component === 'ArabicDateRangeField').length;
    expect(singleCount).toBe(31);
    expect(rangeSlots).toBe(4);

    // Every file outside the shared picker primitives that uses ArabicDateField / ArabicDateRangeField must be in our map.
    const actualConsumerFiles = allFiles
      .map(relPosix)
      .filter(
        (rel) =>
          rel !== 'src/components/ui/arabic-date-picker.tsx' &&
          rel !== 'src/components/ui/arabic-date-range-picker.tsx'
      )
      .filter((rel) => /<ArabicDate(?:Range)?Field\b/.test(stripLineAndBlockComments(readSource(rel))))
      .sort();

    expect(actualConsumerFiles).toEqual(expectedFiles);

    for (const rel of expectedFiles) {
      const cleaned = stripLineAndBlockComments(readSource(rel));
      const mapped = MIGRATED_CALLER_SITES.filter((s) => s.file === rel);
      const usesRange = mapped.some((s) => s.component === 'ArabicDateRangeField');

      if (usesRange) {
        expect(cleaned, `${rel} should import ArabicDateRangeField`).toMatch(
          /import\s+\{[^}]*\bArabicDateRangeField\b[^}]*\}\s+from\s+['"]@\/components\/ui\/arabic-date-range-picker['"]/
        );
      } else {
        expect(cleaned, `${rel} should import ArabicDateField`).toMatch(
          /import\s+\{[^}]*\bArabicDateField\b[^}]*\}\s+from\s+['"]@\/components\/ui\/arabic-date-picker['"]/
        );
      }

      const expectedSingleTags = mapped.filter((s) => s.component === 'ArabicDateField').length;
      const expectedRangeTags = mapped.filter((s) => s.component === 'ArabicDateRangeField').length / 2;
      const actualSingleTags = (cleaned.match(/<ArabicDateField\b/g) ?? []).length;
      const actualRangeTags = (cleaned.match(/<ArabicDateRangeField\b/g) ?? []).length;

      expect(actualSingleTags, `${rel} ArabicDateField tag count`).toBe(expectedSingleTags);
      expect(actualRangeTags, `${rel} ArabicDateRangeField tag count`).toBe(expectedRangeTags);

      for (const site of mapped) {
        expect(
          cleaned.includes(site.identifier),
          `${rel} missing expected identifier "${site.identifier}" (${site.description})`
        ).toBe(true);
      }
    }
  });

  it('preserves exactly 8 native exceptions (7 type="time" + 1 type="datetime-local") with documented reasons', () => {
    expect(PRESERVED_EXCEPTIONS).toHaveLength(8);
    expect(PRESERVED_EXCEPTIONS.filter((e) => e.inputType === 'time')).toHaveLength(7);
    expect(PRESERVED_EXCEPTIONS.filter((e) => e.inputType === 'datetime-local')).toHaveLength(1);
    expect(
      PRESERVED_EXCEPTIONS.some(
        (e) =>
          e.inputType === 'datetime-local' &&
          e.file === 'src/components/parties/communication-notes-section.tsx'
      )
    ).toBe(true);

    const found: Array<{ file: string; inputType: 'time' | 'datetime-local' }> = [];
    const exceptionRe = /\btype\s*=\s*(?:["'](time|datetime-local)["']|\{\s*["'`](time|datetime-local)["'`]\s*\})/g;

    for (const file of allFiles) {
      const cleaned = stripLineAndBlockComments(fs.readFileSync(file, 'utf8'));
      const rel = relPosix(file);
      let match: RegExpExecArray | null;
      exceptionRe.lastIndex = 0;
      while ((match = exceptionRe.exec(cleaned)) !== null) {
        found.push({
          file: rel,
          inputType: (match[1] ?? match[2]) as 'time' | 'datetime-local',
        });
      }
    }

    const toKey = (e: { file: string; inputType: string }) => `${e.file}::${e.inputType}`;
    expect(found.map(toKey).sort()).toEqual(PRESERVED_EXCEPTIONS.map(toKey).sort());

    for (const exc of PRESERVED_EXCEPTIONS) {
      expect(exc.reason.trim().length).toBeGreaterThan(10);
      expect(stripLineAndBlockComments(readSource(exc.file))).toContain(exc.identifier);
    }
  });

  it('keeps the agenda month grid data-testid intact', () => {
    const agendaSource = readSource('src/components/productivity/agenda-view.tsx');
    expect(agendaSource).toContain('agenda-month-day-');
  });

  it('never puts name= on the visible text input in arabic-date-picker.tsx (prevents double form payloads)', () => {
    const pickerSource = stripLineAndBlockComments(
      readSource('src/components/ui/arabic-date-picker.tsx')
    );

    const inputTags = pickerSource.match(/<input\b[\s\S]*?\/>/g) ?? [];
    const textInputs = inputTags.filter((tag) => /type\s*=\s*["']text["']/.test(tag));
    const hiddenInputs = inputTags.filter((tag) => /type\s*=\s*["']hidden["']/.test(tag));

    expect(textInputs).toHaveLength(1);
    expect(hiddenInputs).toHaveLength(1);
    expect(textInputs[0]).not.toMatch(/\bname\s*=/);
    expect(hiddenInputs[0]).toMatch(/\bname\s*=\s*\{name\}/);
  });
});