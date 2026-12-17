import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const marker = path.join(root, '.docker-starting');
const dataDir = path.join(root, 'data');
const postgresMarker = path.join(dataDir, '.postgres');

const FLAGS = ['--proxy', '--postgres', '--sqlite'];
const args = process.argv.slice(2);
const unknown = args.filter(flag => !FLAGS.includes(flag));
if (unknown.length) {
  console.error(`Неизвестные параметры: ${unknown.join(' ')}. Доступно: ${FLAGS.join(', ')}`);
  process.exit(1);
}
const proxy = args.includes('--proxy');
const forcePostgres = args.includes('--postgres');
const forceSqlite = args.includes('--sqlite');
if (forcePostgres && forceSqlite) {
  console.error('Выберите один режим БД: --postgres или --sqlite.');
  process.exit(1);
}
// Прокси нужен только Codex CLI: URL содержит ключ, поэтому в вывод он не попадает.
if (proxy && !(process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.RAIP_PROXY)) {
  console.error('Запуск с --proxy: в окружении нет HTTPS_PROXY (или RAIP_PROXY). Определите прокси в профиле оболочки, из которой запускается трекер.');
  process.exit(1);
}

const fresh = !fs.existsSync(path.join(dataDir, 'workspaces.json')) && !fs.existsSync(path.join(dataDir, 'tracker.db'));
const migrated = fs.existsSync(postgresMarker);
const postgres = forceSqlite ? false : forcePostgres || fresh || migrated;

if (postgres && !fresh && !migrated) {
  // Перенос данных из SQLite нельзя делать молча: он одноразовый и требует сверки снимка.
  console.error([
    'PostgreSQL ещё не подключён: нет маркера data/.postgres, а установка не пустая (есть data/workspaces.json или data/tracker.db).',
    'Перенос из SQLite выполняется по шагам из docs/postgres.md, после сверки снимка повторите npm run docker:run:',
    '  npm run db:pg:prepare',
    '  docker compose --profile postgres build simple-ai-tracker pg-import',
    '  docker compose up -d --wait postgres',
    '  docker compose --profile postgres run --rm -T --no-deps pg-import node scripts/postgres/provision.mjs sat_live',
    '  node scripts/worker-service.mjs stop',
    '  docker compose stop simple-ai-tracker',
    '  docker compose -f docker-compose.yml run --no-deps --rm -T simple-ai-tracker node scripts/postgres/snapshot.mjs',
    '  docker compose --profile postgres run --no-deps --rm -T -e PGDATABASE=sat_live -e PGUSER=sat_app -e PGPASSWORD_FILE=/run/secrets/pg_app_password pg-import',
    '  printf sat_live > data/.postgres    (PowerShell: Set-Content -LiteralPath data/.postgres -Value sat_live -NoNewline -Encoding ascii)',
  ].join('\n'));
  process.exit(1);
}

try {
  fs.writeFileSync(marker, String(process.pid), { flag: 'wx' });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.error('Запуск Docker уже выполняется. Если предыдущий запуск был прерван, проверьте PID в .docker-starting перед удалением файла.');
  process.exit(1);
}

try {
  console.log(`[simple-ai-tracker] БД: ${postgres ? 'PostgreSQL (sat_live)' : 'SQLite (data/*.db)'}`
    + `${postgres && fresh ? ' · первичная установка' : ''}${proxy ? ' · прокси для Codex CLI: включён' : ''}`);
  if (!postgres && !forceSqlite) {
    console.log('  PostgreSQL не выбран: нет маркера data/.postgres, а установка не пустая. Перенос — docs/postgres.md, принудительно — npm run docker:run:postgres.');
  }
  const stop = spawnSync(process.execPath, ['scripts/worker-service.mjs', 'stop'], { cwd: root, stdio: 'inherit', windowsHide: true });
  if (stop.status !== 0) throw new Error('Не удалось остановить прежних воркеров.', { cause: stop.error });
  const compose = postgres ? ['compose'] : ['compose', '-f', 'docker-compose.yml'];
  const provision = postgres ? [
    [process.execPath, ['scripts/postgres/prepare.mjs']],
    ['docker', ['compose', 'up', '-d', '--wait', 'postgres']],
    // provision.mjs идемпотентен: роль sat_app, база sat_live и схема default досоздаются, если их нет.
    // Поэтому шаг выполняется при каждом запуске в режиме PostgreSQL, а не только на пустой установке:
    // иначе пустой том при готовом маркере data/.postgres оставлял бы приложение без схемы.
    ['docker', ['compose', '--profile', 'postgres', 'run', '--build', '--rm', '-T', '--no-deps',
      'pg-import', 'node', 'scripts/postgres/provision.mjs', 'sat_live', '--init']],
  ] : [];
  for (const [command, stepArgs] of [
    ...provision,
    ['docker', [...compose, 'up', '-d', '--build', '--wait', '--wait-timeout', '90']],
    ['docker', ['exec', 'simple-ai-tracker', 'node', 'scripts/audit-workspaces.mjs', '--skip-host-executables']],
    [process.execPath, ['scripts/check-docker-app.mjs']],
    [process.execPath, ['scripts/worker-service.mjs', 'start', '--docker', ...(proxy ? ['--proxy'] : [])]],
  ]) {
    const result = spawnSync(command, stepArgs, { cwd: root, stdio: 'inherit', windowsHide: true });
    if (result.status === 0) {
      if (postgres && stepArgs.includes('--init')) {
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(postgresMarker, 'sat_live');
      }
      continue;
    }
    console.error(result.error?.message ?? `Не удалось выполнить ${stepArgs.join(' ')}.`);
    process.exitCode = result.status ?? 1;
    break;
  }
  if (!process.exitCode) {
    console.log(`Готово${proxy ? ': Codex CLI работает через прокси воркера (npm run worker:status → «Прокси»)' : ''}.`);
  }
} finally {
  fs.rmSync(marker, { force: true });
}
