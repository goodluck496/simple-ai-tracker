import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Одноразовый перенос SQLite → PostgreSQL по шагам из docs/postgres.md, но одной командой.
// Порядок важен: снимок читается из SQLite, поэтому контейнер приложения на это время
// поднимается в SQLite-режиме (-f docker-compose.yml), а переключение на PostgreSQL
// делает маркер data/.postgres — он пишется только после проверенного импорта.

const root = path.resolve(import.meta.dirname, '..');
const dataDir = path.join(root, 'data');
const lock = path.join(root, '.docker-starting');
const postgresMarker = path.join(dataDir, '.postgres');
const snapshotManifest = path.join(dataDir, 'pg-snapshots', 'latest.json');

const FLAGS = ['--proxy'];
const args = process.argv.slice(2);
const unknown = args.filter(flag => !FLAGS.includes(flag));
if (unknown.length) {
  console.error(`Неизвестные параметры: ${unknown.join(' ')}. Доступно: ${FLAGS.join(', ')}`);
  process.exit(1);
}
const proxy = args.includes('--proxy');
if (proxy && !(process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.RAIP_PROXY)) {
  console.error('Запуск с --proxy: в окружении нет HTTPS_PROXY (или RAIP_PROXY). Определите прокси в профиле оболочки, из которой запускается трекер.');
  process.exit(1);
}
if (fs.existsSync(postgresMarker)) {
  console.error('Установка уже работает на PostgreSQL (есть data/.postgres). Повторный перенос не выполняется: '
    + 'импорт только сверяет данные и не доливает новые строки. Для обычного запуска — npm run docker:run:proxy.');
  process.exit(1);
}
if (!fs.existsSync(path.join(dataDir, 'workspaces.json'))) {
  console.error('Переносить нечего: нет data/workspaces.json. Пустую установку поднимает npm run docker:run (PostgreSQL создастся сразу).');
  process.exit(1);
}

try {
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.error('Запуск Docker уже выполняется. Если предыдущий запуск был прерван, проверьте PID в .docker-starting перед удалением файла.');
  process.exit(1);
}

const postgresCompose = ['compose', '--profile', 'postgres'];
const sqliteCompose = ['compose', '-f', 'docker-compose.yml'];

function run(title, command, commandArgs, options = {}) {
  const { optional = false, ...spawnOptions } = options;
  console.log(`\n=== ${title} ===`);
  const result = spawnSync(command, commandArgs, { cwd: root, windowsHide: true, ...spawnOptions });
  if (result.status !== 0) {
    if (optional) {
      console.log(`Шаг «${title}» пропущен: ${result.error?.message ?? `код ${result.status ?? 1}`}.`);
      return '';
    }
    console.error(result.error?.message ?? `Шаг «${title}» завершился с кодом ${result.status ?? 1}.`);
    throw new Error(`Шаг «${title}» не выполнен.`);
  }
  return typeof result.stdout === 'string' ? result.stdout : '';
}

try {
  console.log('[simple-ai-tracker] Перенос данных из SQLite в PostgreSQL (sat_live)');
  run('Остановка воркеров', process.execPath, ['scripts/worker-service.mjs', 'stop'], { stdio: 'inherit' });
  run('Секреты PostgreSQL', process.execPath, ['scripts/postgres/prepare.mjs'], { stdio: 'inherit' });
  run('Сборка образов', 'docker', [...postgresCompose, 'build', 'simple-ai-tracker', 'pg-import'], { stdio: 'inherit' });
  run('Запуск PostgreSQL', 'docker', ['compose', 'up', '-d', '--wait', 'postgres'], { stdio: 'inherit' });
  run('Подготовка целевой БД sat_live', 'docker', [...postgresCompose, 'run', '--rm', '-T', '--no-deps',
    'pg-import', 'node', 'scripts/postgres/provision.mjs', 'sat_live'], { stdio: 'inherit' });

  const inspection = run('Проверка целевой БД', 'docker', [...postgresCompose, 'run', '--rm', '-T', '--no-deps',
    'pg-import', 'node', 'scripts/postgres/target.mjs', 'sat_live', '--drop-empty'], { encoding: 'utf8' });
  const line = inspection.split(/\r?\n/).reverse().find(entry => entry.startsWith('TARGET '));
  if (!line) throw new Error('Не удалось разобрать отчёт о целевой БД.');
  const report = JSON.parse(line.slice('TARGET '.length));
  if (report.dropped.length) console.log(`Удалены пустые заглушки схем: ${report.dropped.join(', ')}.`);
  const occupied = report.schemas.filter(entry => !entry.placeholder && !entry.imported);
  if (occupied.length) {
    throw new Error('В sat_live есть схемы неизвестного происхождения: '
      + occupied.map(entry => `${entry.schema} (строк: ${entry.rows})`).join(', ')
      + '. Импорт в такую базу не выполняется — используйте отдельную БД через SAT_PG_DATABASE.');
  }

  // Контейнера приложения может ещё не быть (первый запуск) — это не ошибка переноса.
  run('Остановка приложения', 'docker', ['compose', 'stop', 'simple-ai-tracker'], { stdio: 'inherit', optional: true });
  run('Снимок SQLite', 'docker', [...sqliteCompose, 'run', '--no-deps', '--rm', '-T', 'simple-ai-tracker',
    'node', 'scripts/postgres/snapshot.mjs'], { stdio: 'inherit' });
  if (!fs.existsSync(snapshotManifest)) throw new Error('Снимок SQLite не создан: нет data/pg-snapshots/latest.json.');
  const manifest = JSON.parse(fs.readFileSync(snapshotManifest, 'utf8'));
  console.log(`Снимок ${manifest.id}: пространства ${manifest.names.join(', ')}.`);
  run('Импорт снимка в sat_live', 'docker', [...postgresCompose, 'run', '--no-deps', '--rm', '-T',
    '-e', 'PGDATABASE=sat_live', '-e', 'PGUSER=sat_app', '-e', 'PGPASSWORD_FILE=/run/secrets/pg_app_password',
    'pg-import'], { stdio: 'inherit' });

  // Маркер пишется только после «Committed and verified»: до этого установка остаётся на SQLite.
  fs.writeFileSync(postgresMarker, 'sat_live');
  console.log('\nИмпорт подтверждён, установка переключена на PostgreSQL (data/.postgres).');

  run('Запуск приложения', 'docker', ['compose', 'up', '-d', '--build', '--wait', '--wait-timeout', '90'], { stdio: 'inherit' });
  run('Аудит пространств', 'docker', ['exec', 'simple-ai-tracker', 'node', 'scripts/audit-workspaces.mjs', '--skip-host-executables'], { stdio: 'inherit' });
  run('Проверка готовности', process.execPath, ['scripts/check-docker-app.mjs'], { stdio: 'inherit' });
  run('Запуск воркера', process.execPath, ['scripts/worker-service.mjs', 'start', '--docker', ...(proxy ? ['--proxy'] : [])], { stdio: 'inherit' });
  console.log(`\nГотово: трекер на PostgreSQL${proxy ? ', Codex CLI работает через прокси воркера' : ''}.`
    + '\nПроверьте доски и npm run worker:status. Снимок SQLite остался в data/pg-snapshots — это ваша резервная копия.');
} catch (error) {
  console.error(`\nПеренос остановлен: ${error.message}`
    + '\nУстановка осталась в прежнем режиме — data/.postgres не создан. Исправьте причину и повторите npm run docker:migrate.');
  process.exitCode = 1;
} finally {
  fs.rmSync(lock, { force: true });
}
