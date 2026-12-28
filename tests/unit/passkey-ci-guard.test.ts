import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

const EXISTING_E2E_CONFIG_SUFFIXES = [
  't04',
  't05',
  't06',
  't07',
  't08',
  't09',
  't10',
  't11',
  't12',
  't13',
  't14',
  't15a',
  't15b',
  't15c',
  't16',
  't17',
  't18',
] as const;

const EXISTING_CI_SHARDS = [
  't03-t05',
  't06-t08',
  't09-t11',
  't12-t14',
  't15a-t15c',
  't16',
  't17',
  't18',
] as const;

interface ParsedLine {
  indent: number;
  text: string;
}

function stripYamlComment(rawLine: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && rawLine[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(rawLine[i - 1])) {
        return rawLine.slice(0, i);
      }
    }
  }
  return rawLine;
}

function unquoteYamlScalar(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseFlowSequence(value: string): string[] | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(',').map((item) => unquoteYamlScalar(item));
}

function parseYamlLines(content: string): ParsedLine[] {
  const lines: ParsedLine[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const withoutComment = stripYamlComment(rawLine);
    if (!withoutComment.trim()) continue;
    const indent = withoutComment.length - withoutComment.trimStart().length;
    lines.push({ indent, text: withoutComment.trimStart().trimEnd() });
  }
  return lines;
}

function findBlockRange(
  lines: ParsedLine[],
  startIndex: number,
  endIndex: number,
  parentIndent: number,
  key: string
): { keyIndex: number; blockStart: number; blockEnd: number; inlineValue: string; keyIndent: number } | null {
  const keyPattern = new RegExp(`^${escapeRegExp(key)}\\s*:(.*)$`);
  for (let i = startIndex; i < endIndex; i += 1) {
    const line = lines[i];
    if (line.indent <= parentIndent && parentIndent >= 0) {
      continue;
    }
    const isDirectChild =
      parentIndent < 0
        ? line.indent === 0
        : line.indent > parentIndent &&
          !lines.slice(startIndex, i).some((prev) => prev.indent > parentIndent && prev.indent < line.indent);
    if (!isDirectChild) continue;
    const match = keyPattern.exec(line.text);
    if (!match) continue;
    let blockEnd = endIndex;
    for (let j = i + 1; j < endIndex; j += 1) {
      if (lines[j].indent <= line.indent) {
        blockEnd = j;
        break;
      }
    }
    return {
      keyIndex: i,
      blockStart: i + 1,
      blockEnd,
      inlineValue: match[1].trim(),
      keyIndent: line.indent,
    };
  }
  return null;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseSequenceItems(
  lines: ParsedLine[],
  startIndex: number,
  endIndex: number,
  parentIndent: number
): Array<Record<string, string> | string> {
  const items: Array<Record<string, string> | string> = [];
  let i = startIndex;
  while (i < endIndex) {
    const line = lines[i];
    if (line.indent <= parentIndent || !line.text.startsWith('-')) {
      i += 1;
      continue;
    }
    const itemIndent = line.indent;
    const rest = line.text.slice(1).trimStart();
    let itemEnd = endIndex;
    for (let j = i + 1; j < endIndex; j += 1) {
      if (lines[j].indent <= itemIndent) {
        itemEnd = j;
        break;
      }
    }

    const kvMatch = /^([^:]+):(.*)$/.exec(rest);
    if (kvMatch) {
      const record: Record<string, string> = {};
      record[kvMatch[1].trim()] = unquoteYamlScalar(kvMatch[2]);
      for (let j = i + 1; j < itemEnd; j += 1) {
        const subLine = lines[j];
        const subMatch = /^([^:]+):(.*)$/.exec(subLine.text);
        if (subMatch && subLine.indent > itemIndent) {
          const isTopLevelInItem = !lines
            .slice(i + 1, j)
            .some((prev) => prev.indent > itemIndent && prev.indent < subLine.indent);
          if (isTopLevelInItem) {
            record[subMatch[1].trim()] = unquoteYamlScalar(subMatch[2]);
          }
        }
      }
      items.push(record);
    } else {
      items.push(unquoteYamlScalar(rest));
    }
    i = itemEnd;
  }
  return items;
}

function parseNeeds(
  lines: ParsedLine[],
  jobBlock: { blockStart: number; blockEnd: number; keyIndent: number }
): string[] {
  const needsBlock = findBlockRange(
    lines,
    jobBlock.blockStart,
    jobBlock.blockEnd,
    jobBlock.keyIndent,
    'needs'
  );
  if (!needsBlock) return [];
  const flow = parseFlowSequence(needsBlock.inlineValue);
  if (flow) return flow;
  if (needsBlock.inlineValue) return [unquoteYamlScalar(needsBlock.inlineValue)];
  return parseSequenceItems(lines, needsBlock.blockStart, needsBlock.blockEnd, needsBlock.keyIndent).filter(
    (entry): entry is string => typeof entry === 'string'
  );
}

describe('Passkey CI & E2E wiring guard', () => {
  it('registers test:e2e:passkey and keeps all existing configs in package.json test:e2e', () => {
    const pkgPath = path.join(REPO_ROOT, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};

    expect(scripts['test:e2e:passkey']).toBeDefined();
    expect(scripts['test:e2e:passkey']).toContain('playwright.passkey.config.ts');

    const fullE2e = scripts['test:e2e'] ?? '';
    const segments = fullE2e.split('&&').map((s) => s.trim());

    expect(segments).toContain('playwright test');
    expect(segments.some((s) => s.includes('playwright.passkey.config.ts'))).toBe(true);
    for (const suffix of EXISTING_E2E_CONFIG_SUFFIXES) {
      expect(
        segments.some((s) => s.includes(`playwright.${suffix}.config.ts`)),
        `Expected test:e2e to keep playwright.${suffix}.config.ts`
      ).toBe(true);
    }
  });

  it('wires passkey E2E shard in ci.yml, keeps existing shards, gates test-and-build, and uploads failure artifacts only', () => {
    const ciPath = path.join(REPO_ROOT, '.github/workflows/ci.yml');
    const lines = parseYamlLines(fs.readFileSync(ciPath, 'utf8'));

    const onBlock = findBlockRange(lines, 0, lines.length, -1, 'on');
    expect(onBlock).not.toBeNull();
    const prBlock = findBlockRange(lines, onBlock!.blockStart, onBlock!.blockEnd, onBlock!.keyIndent, 'pull_request');
    const pushBlock = findBlockRange(lines, onBlock!.blockStart, onBlock!.blockEnd, onBlock!.keyIndent, 'push');
    expect(prBlock).not.toBeNull();
    expect(pushBlock).not.toBeNull();

    const pushBranchesBlock = findBlockRange(
      lines,
      pushBlock!.blockStart,
      pushBlock!.blockEnd,
      pushBlock!.keyIndent,
      'branches'
    );
    expect(pushBranchesBlock).not.toBeNull();
    const pushBranches = parseSequenceItems(
      lines,
      pushBranchesBlock!.blockStart,
      pushBranchesBlock!.blockEnd,
      pushBranchesBlock!.keyIndent
    );
    expect(pushBranches).toContain('main');

    const jobsBlock = findBlockRange(lines, 0, lines.length, -1, 'jobs');
    expect(jobsBlock).not.toBeNull();

    const e2eBlock = findBlockRange(lines, jobsBlock!.blockStart, jobsBlock!.blockEnd, jobsBlock!.keyIndent, 'e2e');
    expect(e2eBlock).not.toBeNull();
    expect(parseNeeds(lines, e2eBlock!)).toContain('quality-and-build');

    const strategyBlock = findBlockRange(
      lines,
      e2eBlock!.blockStart,
      e2eBlock!.blockEnd,
      e2eBlock!.keyIndent,
      'strategy'
    );
    expect(strategyBlock).not.toBeNull();

    const matrixBlock = findBlockRange(
      lines,
      strategyBlock!.blockStart,
      strategyBlock!.blockEnd,
      strategyBlock!.keyIndent,
      'matrix'
    );
    expect(matrixBlock).not.toBeNull();

    const includeBlock = findBlockRange(
      lines,
      matrixBlock!.blockStart,
      matrixBlock!.blockEnd,
      matrixBlock!.keyIndent,
      'include'
    );
    expect(includeBlock).not.toBeNull();

    const entries = parseSequenceItems(
      lines,
      includeBlock!.blockStart,
      includeBlock!.blockEnd,
      includeBlock!.keyIndent
    ).filter((item): item is Record<string, string> => typeof item === 'object' && item !== null);

    const shardNames = entries.map((entry) => entry.shard);
    for (const shard of EXISTING_CI_SHARDS) {
      expect(shardNames, `Expected existing E2E shard ${shard}`).toContain(shard);
    }

    const passkeyShard = entries.find((entry) => entry.shard === 'passkey');
    expect(passkeyShard, 'Expected dedicated passkey E2E shard').toBeDefined();
    const passkeySuites = (passkeyShard?.suites ?? '').split(/\s+/).filter(Boolean);
    expect(passkeySuites).toContain('passkey');

    const stepsBlock = findBlockRange(
      lines,
      e2eBlock!.blockStart,
      e2eBlock!.blockEnd,
      e2eBlock!.keyIndent,
      'steps'
    );
    expect(stepsBlock).not.toBeNull();
    const stepsText = lines
      .slice(stepsBlock!.blockStart, stepsBlock!.blockEnd)
      .map((l) => l.text)
      .join('\n');
    expect(stepsText).toContain('playwright-results-${{ matrix.shard }}');
    expect(stepsText).toContain('failure()');
    expect(stepsText).toContain('retention-days: 14');

    const gateBlock = findBlockRange(
      lines,
      jobsBlock!.blockStart,
      jobsBlock!.blockEnd,
      jobsBlock!.keyIndent,
      'test-and-build'
    );
    expect(gateBlock).not.toBeNull();
    expect(parseNeeds(lines, gateBlock!)).toContain('e2e');
  });

  it('has playwright.passkey.config.ts and passkey.spec.ts with at least one test case', () => {
    const configPath = path.join(REPO_ROOT, 'playwright.passkey.config.ts');
    const specPath = path.join(REPO_ROOT, 'tests/e2e/passkey.spec.ts');

    expect(fs.existsSync(configPath)).toBe(true);
    expect(fs.existsSync(specPath)).toBe(true);

    const specSource = fs.readFileSync(specPath, 'utf8');
    expect(/\btest\s*\(/.test(specSource)).toBe(true);
  });
});
