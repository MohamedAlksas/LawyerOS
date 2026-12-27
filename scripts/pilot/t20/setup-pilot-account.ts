import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createOTP } from '@better-auth/utils/otp';
import { base32 } from '@better-auth/utils/base32';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import {
  provisionOwner,
  confirmOwnerProvisioning,
} from '@/modules/identity/provisioning';
import { assertSafeT20Target, loadEnvFile } from './env-guard';
import { T20_PILOT_OWNER_EMAIL, T20_PILOT_OWNER_NAME } from './dataset-spec';

function generateSyntheticPassword(): string {
  // High-entropy synthetic password meeting all Better Auth complexity rules.
  return `T20Pilot!${crypto.randomBytes(9).toString('base64url')}9a`;
}

async function main() {
  const args = process.argv.slice(2);
  const envFileIdx = args.indexOf('--env-file');
  const envFile = envFileIdx >= 0 ? args[envFileIdx + 1] : undefined;
  const outIdx = args.indexOf('--access-file');
  const accessFilePath =
    outIdx >= 0
      ? args[outIdx + 1]
      : 'D:\\LawOffice-T20-Runtime\\access\\PILOT-ACCESS-PRIVATE.md';

  if (envFile) {
    loadEnvFile(envFile, { override: true });
  }

  const target = assertSafeT20Target(process.env, {
    expectedMode: 'PILOT_PERSISTENT',
    allowDestructive: false,
    repoRoot: process.cwd(),
  });

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

  try {
    const existing = await prisma.user.findUnique({
      where: { email: T20_PILOT_OWNER_EMAIL },
      include: { twoFactors: true },
    });

    if (existing && existing.twoFactors.some((tf) => tf.verified)) {
      console.log(
        JSON.stringify({
          ok: true,
          status: 'ALREADY_PROVISIONED',
          email: T20_PILOT_OWNER_EMAIL,
          databaseName: target.databaseName,
          databasePort: target.databasePort,
          accessFilePath,
          note: 'Existing verified pilot owner preserved untouched; no credentials printed.',
        })
      );
      return;
    }

    const password = generateSyntheticPassword();
    const provisioned = await provisionOwner({
      name: T20_PILOT_OWNER_NAME,
      email: T20_PILOT_OWNER_EMAIL,
      password,
    });

    // Generate a real RFC 6238 TOTP code using the newly enrolled secret to verify enrollment cleanly.
    const cleanBase32 = provisioned.totpSecret.replace(/^base32:/i, '').toUpperCase();
    const decodedSecret = base32.decode(cleanBase32);
    const totpCode = await createOTP(decodedSecret, { digits: 6, period: 30 }).totp();
    await confirmOwnerProvisioning(provisioned.user.id, totpCode);

    const accessDoc = `# T20 Synthetic Pilot — PRIVATE ACCESS CARD

> **CONFIDENTIAL LOCAL FILE — NEVER COMMIT TO GIT, NEVER COPY INTO PRs OR SCREENSHOTS.**
> Synthetic pilot account only — zero real client data.

## Pilot Environment
- **URL (loopback only):** \`${target.appUrl ?? 'http://127.0.0.1:3200'}\`
- **Database:** \`${target.databaseName}\` on \`127.0.0.1:${target.databasePort}\`
- **Dedicated Browser Profile (prevents cookie collision with port 3001!):**
  \`D:\\LawOffice-T20-Runtime\\browser-profile\`

## Synthetic Owner Account
- **Display Name:** ${T20_PILOT_OWNER_NAME}
- **Email:** \`${T20_PILOT_OWNER_EMAIL}\`
- **Password:** \`${password}\`

## Real TOTP Authenticator Enrollment
- **Base32 Secret (manual entry):** \`${cleanBase32}\`
- **OTPAuth URI:** \`${provisioned.totpURI}\`
- Scan or enter the secret in any standard authenticator app (Google Authenticator / Authy / 1Password / Bitwarden).

## Single-Use Recovery Codes (store offline)
${provisioned.backupCodes.map((c, i) => `${i + 1}. \`${c}\``).join('\n')}

## Cookie-Isolated Browser Launch Command (PowerShell)
\`\`\`powershell
Start-Process "msedge.exe" "--user-data-dir=D:\\LawOffice-T20-Runtime\\browser-profile --new-window http://127.0.0.1:3200/login"
\`\`\`
*(Or substitute \`chrome.exe\` with the same \`--user-data-dir\` flag.)*

**Do NOT sign in to this pilot account in the same browser profile used for port 3001.**
`;

    fs.mkdirSync(path.dirname(accessFilePath), { recursive: true });
    fs.writeFileSync(accessFilePath, accessDoc, 'utf8');

    // Never log password, TOTP secret, URI, or recovery codes to stdout/stderr.
    console.log(
      JSON.stringify({
        ok: true,
        status: 'PROVISIONED_AND_VERIFIED',
        userId: provisioned.user.id,
        email: T20_PILOT_OWNER_EMAIL,
        databaseName: target.databaseName,
        databasePort: target.databasePort,
        mfaVerified: true,
        recoveryCodesCount: provisioned.backupCodes.length,
        accessFilePath,
      })
    );
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[T20-ACCOUNT-ERROR]', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
