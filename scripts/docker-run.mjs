import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const marker = path.join(root, '.docker-starting');

try {
  fs.writeFileSync(marker, String(process.pid), { flag: 'wx' });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.error('Запуск Docker уже выполняется. Если предыдущий запуск был прерван, проверьте PID в .docker-starting перед удалением файла.');
  process.exit(1);
}

try {
  const stop = spawnSync(process.execPath, ['scripts/worker-service.mjs', 'stop'], { cwd: root, stdio: 'inherit', windowsHide: true });
  if (stop.status !== 0) throw new Error('Не удалось остановить прежних воркеров.', { cause: stop.error });
  const inspect = spawnSync('docker', ['inspect', '-f', '{{.State.Status}}', 'simple-ai-tracker'], { cwd: root, encoding: 'utf8', windowsHide: true });
  const state = inspect.status === 0 ? inspect.stdout.trim() : undefined;
  const audit = state === 'running'
    ? ['docker', ['exec', '-i', 'simple-ai-tracker', 'node', '--input-type=module', '-', '--dir', '/app/data', '--skip-host-executables'],
      fs.readFileSync(path.join(root, 'scripts', 'audit-workspaces.mjs'))]
    : !state || ['exited', 'created', 'dead'].includes(state)
      ? [process.execPath, ['scripts/audit-workspaces.mjs']]
      : undefined;
  for (const [command, args, input] of [
    ...(audit ? [audit] : []),
    ['docker', ['compose', 'up', '-d', '--build', '--wait', '--wait-timeout', '90']],
    [process.execPath, ['scripts/check-docker-app.mjs']],
    [process.execPath, ['scripts/worker-service.mjs', 'start', '--docker']],
  ]) {
    const result = spawnSync(command, args, { cwd: root, input,
      stdio: input ? ['pipe', 'inherit', 'inherit'] : 'inherit', windowsHide: true });
    if (result.status === 0) continue;
    console.error(result.error?.message ?? `Не удалось выполнить ${args.join(' ')}.`);
    process.exitCode = result.status ?? 1;
    break;
  }
} finally {
  fs.rmSync(marker, { force: true });
}
