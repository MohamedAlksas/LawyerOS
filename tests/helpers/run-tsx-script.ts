import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export interface RunTsxScriptOptions {
  databaseUrl: string;
  args?: string[];
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export interface RunTsxScriptResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  error: Error | undefined;
  stdout: string;
  stderr: string;
  redactedDiagnostics: string;
}

export function redactDatabaseCredentials(text: string): string {
  return text.replace(
    /(postgres(?:ql)?:\/\/)([^:\s/@]+)(?::([^@\s/]*))?@/gi,
    (_match, scheme: string, user: string) => `${scheme}${user}:***@`
  );
}

export function runTsxScript(
  scriptRelativePath: string,
  options: RunTsxScriptOptions
): RunTsxScriptResult {
  const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
  if (!fs.existsSync(tsxCli)) {
    throw new Error(`tsx CLI entrypoint not found at ${tsxCli}. Run npm ci/install before running tests.`);
  }

  const scriptPath = path.resolve(process.cwd(), scriptRelativePath);
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Target TypeScript script not found at ${scriptPath}.`);
  }

  const args = [tsxCli, scriptPath, ...(options.args ?? [])];
  const res = spawnSync(process.execPath, args, {
    env: {
      ...process.env,
      ...options.env,
      DATABASE_URL: options.databaseUrl,
    },
    encoding: 'utf-8',
    shell: false,
    timeout: options.timeoutMs,
  });

  const stdout = res.stdout ?? '';
  const stderr = res.stderr ?? '';
  const redactedDb = redactDatabaseCredentials(options.databaseUrl);
  const redactedDiagnostics = redactDatabaseCredentials(
    [
      `script=${scriptRelativePath}`,
      `databaseUrl=${redactedDb}`,
      `status=${String(res.status)}`,
      `signal=${String(res.signal)}`,
      `error=${res.error ? res.error.message : 'none'}`,
      stdout ? `stdout:\n${stdout}` : 'stdout: <empty>',
      stderr ? `stderr:\n${stderr}` : 'stderr: <empty>',
    ].join('\n')
  );

  return {
    status: res.status,
    signal: res.signal,
    error: res.error,
    stdout,
    stderr,
    redactedDiagnostics,
  };
}