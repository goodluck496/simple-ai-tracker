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
  const fresh = !fs.existsSync(path.join(root,'data','workspaces.json')) && !fs.existsSync(path.join(root,'data','tracker.db'));
  const postgres = fresh || fs.existsSync(path.join(root,'data','.postgres'));
  const compose = postgres ? ['compose'] : ['compose','-f','docker-compose.yml'];
  const provision = fresh ? [
    [process.execPath,['scripts/postgres/prepare.mjs']],
    ['docker',['compose','up','-d','--wait','postgres']],
    ['docker',['compose','run','--build','--rm','-T','pg-import','node','scripts/postgres/provision.mjs','sat_live','--init']],
  ] : [];
  for (const [command, args] of [
    ...provision,
    ['docker', [...compose, 'up', '-d', '--build', '--wait', '--wait-timeout', '90']],
    ['docker',['exec','simple-ai-tracker','node','scripts/audit-workspaces.mjs','--skip-host-executables']],
    [process.execPath, ['scripts/check-docker-app.mjs']],
    [process.execPath, ['scripts/worker-service.mjs', 'start', '--docker']],
  ]) {
    const result = spawnSync(command, args, { cwd: root, stdio:'inherit', windowsHide: true });
    if (result.status === 0) {
      if (fresh && args.includes('--init')) {
        fs.mkdirSync(path.join(root,'data'),{recursive:true});
        fs.writeFileSync(path.join(root,'data','.postgres'),'sat_live');
      }
      continue;
    }
    console.error(result.error?.message ?? `Не удалось выполнить ${args.join(' ')}.`);
    process.exitCode = result.status ?? 1;
    break;
  }
} finally {
  fs.rmSync(marker, { force: true });
}
