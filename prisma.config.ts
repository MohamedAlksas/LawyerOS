import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'prisma/config';

const envPath = path.resolve(import.meta.dirname, '.env');
if (!process.env.DATABASE_URL && fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envPath);
}

export default defineConfig({
  datasource: {
    url: process.env.DATABASE_URL,
  },
});
