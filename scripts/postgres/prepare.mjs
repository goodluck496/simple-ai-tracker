import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';

mkdirSync('.sat', { recursive: true });
for (const file of ['.sat/pg-password','.sat/pg-app-password']) try {
  writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
