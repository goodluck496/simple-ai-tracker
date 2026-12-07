import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const files = process.argv.slice(2).map(f => f.replace(/\\/g, '/'));
const reportPath = process.env.SAT_SABOTEUR_REPORT_PATH;
const attemptId = process.env.SAT_SABOTEUR_ATTEMPT_ID ?? '';

const cmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const tests = [];
let overallExit = 0;

for (const file of files) {
  const res = spawnSync(cmd, ['tsx', '--test', '--test-reporter=tap', file], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if ((res.status ?? 1) !== 0) overallExit = res.status ?? 1;
  const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  for (const line of out.split(/\r?\n/)) {
    const okMatch = line.match(/^(ok|not ok)\s+\d+\s+-\s+(.+)$/);
    if (!okMatch) continue;
    const passed = okMatch[1] === 'ok';
    const rawName = okMatch[2].trim();
    const skipped = /#\s*SKIP/i.test(rawName);
    tests.push({
      file,
      name: rawName.replace(/\s+#\s*SKIP.*$/i, '').trim(),
      status: skipped ? 'skipped' : passed ? 'passed' : 'failed',
      ...(!passed && !skipped ? { kind: 'assertion', error: rawName } : {}),
    });
  }
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
}

if (reportPath) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify({
    attemptId,
    tests,
  }, null, 2));
}

process.exit(overallExit);
