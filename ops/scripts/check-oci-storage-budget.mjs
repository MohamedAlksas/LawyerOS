#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const STRICT_DECIMAL_RE = /^\d+(?:\.\d+)?$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateNonNegativeFinite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return `${name} must be a non-negative finite number`;
  }
  return null;
}

/**
 * @param {{ bootGb: number; dataGb: number; existingUsageGb: number; allowanceGb?: number }} input
 */
export function evaluateOciStorageBudget(input) {
  if (!isPlainObject(input)) {
    return {
      ok: false,
      reason: 'INVALID_INPUT',
      message: 'input must be a plain object',
      totalGb: null,
      allowanceGb: null,
      remainingGb: null,
    };
  }

  const { bootGb, dataGb, existingUsageGb } = input;
  const allowanceGb = input.allowanceGb === undefined ? 200 : input.allowanceGb;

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

export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new Error('argv must be an array');
  }

  const seen = new Set();
  const opts = {};

  for (const arg of argv) {
    if (typeof arg !== 'string' || !arg.startsWith('--')) {
      throw new Error(`Unexpected positional or invalid argument: ${String(arg)}`);
    }

    const eqIdx = arg.indexOf('=');
    if (eqIdx === -1) {
      throw new Error(`Flag must use --key=<value> syntax: ${arg}`);
    }

    const key = arg.slice(2, eqIdx);
    const rawValue = arg.slice(eqIdx + 1).trim();

    if (key !== 'boot' && key !== 'data' && key !== 'existing' && key !== 'allowance') {
      throw new Error(`Unknown flag: --${key}`);
    }

    if (seen.has(key)) {
      throw new Error(`Duplicate flag: --${key}`);
    }
    seen.add(key);

    if (!rawValue || !STRICT_DECIMAL_RE.test(rawValue)) {
      throw new Error(`Invalid decimal value for --${key}: ${arg.slice(eqIdx + 1)}`);
    }

    const num = Number(rawValue);
    if (!Number.isFinite(num)) {
      throw new Error(`Non-finite value for --${key}`);
    }

    if (key === 'boot') opts.bootGb = num;
    else if (key === 'data') opts.dataGb = num;
    else if (key === 'existing') opts.existingUsageGb = num;
    else if (key === 'allowance') opts.allowanceGb = num;
  }

  if (!seen.has('boot') || !seen.has('data') || !seen.has('existing')) {
    throw new Error('Missing required flags: --boot=<gb>, --data=<gb>, and --existing=<gb> are all required');
  }

  return opts;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  let result;
  try {
    result = evaluateOciStorageBudget(parseCliArgs(process.argv.slice(2)));
  } catch (err) {
    result = {
      ok: false,
      reason: 'INVALID_INPUT',
      message: err instanceof Error ? err.message : String(err),
      totalGb: null,
      allowanceGb: null,
      remainingGb: null,
    };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(result.ok ? 0 : 1);
}
