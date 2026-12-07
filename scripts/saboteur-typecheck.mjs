import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const files = process.argv.slice(2).map(f => f.replace(/\\/g, '/'));
const reportPath = process.env.SAT_SABOTEUR_REPORT_PATH;
const attemptId = process.env.SAT_SABOTEUR_ATTEMPT_ID ?? '';

const cmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const res = spawnSync(cmd, ['tsc', '-p', 'tsconfig.server.json', '--noEmit'], {
  encoding: 'utf8',
  shell: process.platform === 'win32',
});

const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
const diagnostics = [];
for (const line of output.split(/\r?\n/)) {
  const match = line.match(/^(.+?)\((\d+),\d+\):\s+error\s+(TS\d+:\s+.*)$/);
  if (match) {
    diagnostics.push({
      file: path.relative(process.cwd(), path.resolve(match[1])).replace(/\\/g, '/'),
      line: Number(match[2]),
      message: match[3],
    });
  }
}

if (reportPath) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify({
    attemptId,
    checkedFiles: files,
    diagnostics,
  }, null, 2));
}

if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
process.exit(res.status ?? 1);
