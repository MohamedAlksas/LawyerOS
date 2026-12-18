#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function validateNonNegativeFinite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return `${name} must be a non-negative finite number`;
  }
  return null;
}

/**
 * @param {{ bootGb?: number; dataGb?: number; existingUsageGb?: number; allowanceGb?: number }} [input]
 */
export function evaluateOciStorageBudget({
  bootGb,
  dataGb,
  existingUsageGb = 0,
  allowanceGb = 200,
} = {}) {
  const errors = [
    validateNonNegativeFinite(bootGb, 'bootGb'),
    validateNonNegativeFinite(dataGb, 'dataGb'),
    validateNonNegativeFinite(existingUsageGb, 'existingUsageGb'),
    validateNonNegativeFinite(allowanceGb, 'allowanceGb'),
  ].filter(Boolean);

  if (errors.length > 0 || allowanceGb <= 0) {
    return {
      ok: false,
      reason: 'INVALID_INPUT',
      message: errors[0] || 'allowanceGb must be greater than 0',
      totalGb: null,
      allowanceGb: typeof allowanceGb === 'number' && Number.isFinite(allowanceGb) ? allowanceGb : null,
      remainingGb: null,
    };
  }

  const totalGb = bootGb + dataGb + existingUsageGb;
  const remainingGb = allowanceGb - totalGb;
  const ok = totalGb <= allowanceGb;

  return {
    ok,
    reason: ok ? 'WITHIN_ALLOWANCE' : 'EXCEEDS_ALLOWANCE',
    message: ok
      ? `Total ${totalGb} GB is within ${allowanceGb} GB Always Free allowance (${remainingGb} GB remaining).`
      : `Total ${totalGb} GB exceeds ${allowanceGb} GB Always Free allowance by ${totalGb - allowanceGb} GB.`,
    bootGb,
    dataGb,
    existingUsageGb,
    totalGb,
    allowanceGb,
    remainingGb,
  };
}

function parseCliArgs(argv) {
  const opts = { existingUsageGb: 0, allowanceGb: 200 };
  for (const arg of argv) {
    if (arg.startsWith('--boot=')) opts.bootGb = Number(arg.slice('--boot='.length));
    else if (arg.startsWith('--data=')) opts.dataGb = Number(arg.slice('--data='.length));
    else if (arg.startsWith('--existing=')) opts.existingUsageGb = Number(arg.slice('--existing='.length));
    else if (arg.startsWith('--allowance=')) opts.allowanceGb = Number(arg.slice('--allowance='.length));
  }
  return opts;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const result = evaluateOciStorageBudget(parseCliArgs(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(result.ok ? 0 : 1);
}
