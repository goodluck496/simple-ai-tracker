import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';

mkdirSync('.sat', { recursive: true });
try {
  writeFileSync('.sat/pg-password', randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
