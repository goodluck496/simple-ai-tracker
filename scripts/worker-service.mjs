import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const ROOT = path.resolve(import.meta.dirname, '..');

function getHomeDir() {
  return process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'SimpleAiTracker')
    : path.join(os.homedir(), '.cache', 'simple-ai-tracker');
}

function getHostsDir() {
  return path.join(getHomeDir(), 'hosts');
}

function getHostDir(workspace, mcpCommand, mcpArgs) {
  const key = createHash('sha256').update(JSON.stringify([workspace, mcpCommand, mcpArgs])).digest('hex');
  return path.join(getHostsDir(), key);
}

function isAlive(pid) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === 'win32') {
    try {
      const res = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, encoding: 'utf8' });
      if (res.status === 0 && !res.stdout.toLowerCase().includes('node.exe')) {
        return false;
      }
    } catch {}
  }
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z')) return false;
    } catch {}
  }
  return true;
}

function killProcessTree(pid) {
  if (!pid || !isAlive(pid)) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' });
    } catch {}
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
}

function readCoordinationOwners(coordPath) {
  if (!fs.existsSync(coordPath)) return [];
  try {
    const raw = fs.readFileSync(coordPath, 'utf8').trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function removeCoordinationOwner(coordPath, key) {
  if (!coordPath || !fs.existsSync(coordPath)) return;
  try {
    const owners = readCoordinationOwners(coordPath);
    const next = owners.filter((row) => row.key !== key);
    if (next.length === owners.length) return;
    const tmp = `${coordPath}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next), 'utf8');
    fs.renameSync(tmp, coordPath);
  } catch {}
}

function findActiveHosts() {
  const hostsDir = getHostsDir();
  if (!fs.existsSync(hostsDir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(hostsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const hostDir = path.join(hostsDir, entry.name);
    const dbPath = path.join(hostDir, 'coordination.json');
    const serviceMetaPath = path.join(hostDir, 'worker-service.json');
    let serviceMeta = null;
    if (fs.existsSync(serviceMetaPath)) {
      try {
        serviceMeta = JSON.parse(fs.readFileSync(serviceMetaPath, 'utf8'));
      } catch {}
    }
    if (fs.existsSync(dbPath)) {
      const rows = readCoordinationOwners(dbPath).filter((row) => row.key === 'host');
      for (const row of rows) {
        if (row.host === os.hostname() && isAlive(row.pid)) {
          const children = JSON.parse(row.children || '[]');
          results.push({
            key: entry.name,
            hostDir,
            dbPath,
            pid: row.pid,
            children,
            serviceMeta,
          });
        }
      }
    } else if (serviceMeta && isAlive(serviceMeta.pid)) {
      results.push({
        key: entry.name,
        hostDir,
        dbPath,
        pid: serviceMeta.pid,
        children: [],
        serviceMeta,
      });
    }
  }
  return results;
}

function formatUptime(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours} ч. ${minutes} мин.`;
  if (minutes > 0) return `${minutes} мин. ${seconds} сек.`;
  return `${seconds} сек.`;
}

function dockerContainerState(container) {
  try {
    const res = spawnSync('docker', ['inspect', '-f', '{{.State.Status}}', container], { windowsHide: true, encoding: 'utf8' });
    return res.status === 0 ? res.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

function workspaceRegistry(isLocal = false) {
  const appRoot = isLocal && process.env.SAT_HOME ? path.resolve(ROOT, process.env.SAT_HOME) : ROOT;
  return path.join(appRoot, 'data', 'workspaces.json');
}

function getRegisteredWorkspaces(wsFile = workspaceRegistry()) {
  if (fs.existsSync(wsFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(wsFile, 'utf8'));
      if (Array.isArray(data.workspaces) && data.workspaces.length > 0) {
        return data.workspaces;
      }
    } catch {}
  }
  return [{ name: 'default', label: 'default' }];
}

function resolveWorkspace(specified, registry) {
  if (!specified) return undefined;
  const list = getRegisteredWorkspaces(registry);
  const lower = specified.toLowerCase().trim();
  const match = list.find(w => w.name.toLowerCase() === lower || (w.label && w.label.toLowerCase() === lower));
  return match ? match.name : specified;
}

function parseCliArgs() {
  const rawArgs = process.argv.slice(2);
  const command = rawArgs.find(a => ['start', 'stop', 'restart', 'status', 'logs', 'service'].includes(a)) ?? 'status';
  const flags = rawArgs.filter(a => a !== command);

  const getArgValue = (name) => {
    const idx = flags.indexOf(name);
    return idx >= 0 && flags[idx + 1] ? flags[idx + 1] : undefined;
  };

  const container = getArgValue('--container') ?? process.env.SAT_CONTAINER ?? 'simple-ai-tracker';
  const rawWorkspace = getArgValue('--workspace') || process.env.SAT_WORKSPACE;
  const discovered = command === 'start' && Boolean(rawWorkspace) && flags.includes('--discovered-workspace');
  const containerState = dockerContainerState(container);
  const explicitLocal = flags.includes('--local');
  const isDocker = flags.includes('--docker') || (!explicitLocal && !!containerState);
  const isLocal = !isDocker;
  const workspace = discovered ? rawWorkspace : resolveWorkspace(rawWorkspace, workspaceRegistry(isLocal));
  const lines = parseInt(getArgValue('--lines') ?? '40', 10);
  const follow = flags.includes('-f') || flags.includes('--follow');
  const all = flags.includes('--all');
  const autoRestart = flags.includes('--auto-restart') || flags.includes('--restart');

  return {
    command: command === 'service' ? 'start' : command,
    workspace,
    isLocal,
    isDocker,
    explicitLocal,
    container,
    lines,
    follow,
    all,
    autoRestart,
    discovered,
    proxy: flags.includes('--proxy'),
  };
}

async function buildServerIfNeeded() {
  const workerBundle = path.join(ROOT, 'dist', 'server', 'worker.mjs');
  return new Promise((resolve, reject) => {
    const build = spawn(process.execPath, ['scripts/build-server.mjs'], {
      cwd: ROOT,
      stdio: ['ignore', 'inherit', 'inherit'],
      windowsHide: true,
    });
    build.on('error', reject);
    build.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`Сборка сервера завершилась с кодом ${code}`)));
  });
}

async function startOneService(workspace, opts, discovery) {
  const { isLocal, container } = opts;
  const isDocker = !isLocal;
  const mcpCommand = isDocker ? 'docker' : undefined;
  const mcpArgs = isDocker
    ? JSON.stringify(['exec', '-i', '-e', `SAT_WORKSPACE=${workspace}`, container, 'node', '/app/dist/server/mcp.mjs'])
    : undefined;

  const hostDir = getHostDir(workspace, mcpCommand, mcpArgs);
  fs.mkdirSync(hostDir, { recursive: true });

  // Проверяем, запущен ли уже воркер в этом окружении
  const dbPath = path.join(hostDir, 'coordination.json');
  if (fs.existsSync(dbPath)) {
    const row = readCoordinationOwners(dbPath).find((entry) => entry.key === 'host');
    if (row && row.host === os.hostname() && isAlive(row.pid)) {
      if (opts.autoRestart) {
        console.log(`[simple-ai-tracker] Перезапуск службы воркера для '${workspace}' (PID: ${row.pid})...`);
        await stopOneHost({ pid: row.pid, children: JSON.parse(row.children || '[]'), dbPath, hostDir });
        await delay(600);
      } else {
        console.log(`  ● ${workspace}: уже активна (PID: ${row.pid})`);
        return;
      }
    }
  }

  const logFile = path.join(hostDir, 'worker-service.log');
  const logFd = fs.openSync(logFile, 'a');
  const banner = `\n=======================================================\n[simple-ai-tracker] Запуск службы воркера [${workspace}]: ${new Date().toISOString()}\n=======================================================\n`;
  fs.writeSync(logFd, banner);

  const env = {
    ...process.env,
    SAT_WORKSPACE: workspace,
    SAT_WORKSPACE_DISCOVERY: workspace === 'default' ? JSON.stringify(discovery) : undefined,
    SAT_KEEP_EXISTING_HOST: opts.discovered ? '1' : undefined,
    ...(isDocker ? { SAT_MCP_COMMAND: mcpCommand, SAT_MCP_ARGS: mcpArgs } : {}),
  };
  if (opts.proxy) {
    // Codex запускается без shell, поэтому алиасы оболочки (например subcodex) не действуют:
    // прокси задаётся окружению воркера и передаётся только в Codex CLI.
    const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.RAIP_PROXY;
    if (!proxy) {
      throw new Error('Запуск с --proxy: в окружении нет HTTPS_PROXY (или RAIP_PROXY). Определите прокси в профиле оболочки, из которой стартует воркер.');
    }
    env.HTTPS_PROXY = proxy;
  }

  const child = spawn(process.execPath, [path.join(ROOT, 'dist', 'server', 'worker.mjs')], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
    env,
  });

  const pid = child.pid;
  child.unref();
  try { fs.closeSync(logFd); } catch {}

  const metaPath = path.join(hostDir, 'worker-service.json');
  fs.writeFileSync(metaPath, JSON.stringify({
    pid,
    workspace,
    mode: isDocker ? 'docker' : 'local',
    container: isDocker ? container : undefined,
    logFile,
    proxy: Boolean(env.HTTPS_PROXY),
    startedAt: new Date().toISOString(),
  }, null, 2));

  // Ожидаем 800мс и проверяем, не упал ли процесс при старте
  await delay(800);
  if (!isAlive(pid)) {
    console.error(`  ✕ ${workspace}: ошибка запуска (процесс PID ${pid} завершился).`);
    if (fs.existsSync(logFile)) {
      const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
      console.error('Последние записи в логе:');
      console.error(lines.slice(-15).join('\n'));
    }
    process.exitCode = 1;
    return;
  }

  const reg = getRegisteredWorkspaces(discovery.registry).find(w => w.name === workspace);
  const label = reg?.label && reg.label !== workspace ? ` (${reg.label})` : '';
  console.log(`  ● ${workspace}${label}: служба активна (PID: ${pid})`);
}

async function startService(opts) {
  const state = dockerContainerState(opts.container);
  if (opts.isDocker ? state !== 'running' : fs.existsSync(path.join(ROOT, '.docker-starting'))
    || (!!state && (!opts.explicitLocal || ['running', 'restarting', 'paused', 'removing'].includes(state)))) {
    throw new Error('Нельзя запустить воркер в выбранном режиме. Для Docker дождитесь готовности контейнера, для локального режима сначала остановите контейнер.');
  }
  const registry = workspaceRegistry(opts.isLocal);
  const knownWorkspaces = getRegisteredWorkspaces(registry).map(w => w.name);
  const discovery = { knownWorkspaces, registry, container: opts.isDocker ? opts.container : undefined };
  if (opts.discovered) {
    if (!knownWorkspaces.includes(opts.workspace)) throw new Error(`Рабочее пространство '${opts.workspace}' отсутствует в реестре.`);
    await startOneService(opts.workspace, { ...opts, autoRestart: false }, discovery);
    return;
  }
  // Сборка сервера перед запуском всех служб
  await buildServerIfNeeded();

  const targetWorkspaces = opts.workspace
    ? [opts.workspace]
    : knownWorkspaces;

  console.log(`
=======================================================
 Simple AI Tracker — Запуск служб воркеров
=======================================================
  Режим:            ${opts.isDocker ? `Docker (${opts.container})` : 'Локальный'}
  Рабочие области:  ${targetWorkspaces.join(', ')}
=======================================================`);

  for (const ws of targetWorkspaces) {
    await startOneService(ws, opts, discovery);
  }

  console.log(`
  Службы запущены в фоне и ожидают команд.
  Управлять выполнением (Запустить/Остановить) можно из веб-интерфейса каждой доски.

  Команды управления:
    npm run worker:status   — проверить статус всех служб
    npm run worker:logs     — посмотреть логи
    npm run worker:stop     — остановить службы
    npm run worker:restart  — перезапустить службы
=======================================================
`);
}

async function stopOneHost(host) {
  // Мягкая остановка SIGTERM
  try {
    process.kill(host.pid, 'SIGTERM');
  } catch {}

  const deadline = Date.now() + 2500;
  while (Date.now() < deadline && isAlive(host.pid)) {
    await delay(150);
  }

  // Принудительное завершение, если не остановился
  if (isAlive(host.pid)) {
    killProcessTree(host.pid);
  }
  for (const childPid of host.children || []) {
    if (isAlive(childPid)) killProcessTree(childPid);
  }
  const pids = [host.pid, ...(host.children || [])];
  const killDeadline = Date.now() + 2500;
  while (Date.now() < killDeadline && pids.some(isAlive)) await delay(150);
  const remaining = pids.filter(isAlive);
  if (remaining.length) throw new Error(`Старый воркер не остановлен (PID: ${remaining.join(', ')}). Запуск прерван, чтобы избежать конфликта процессов воркера.`);

  // Очистка coordination.json
  removeCoordinationOwner(host.dbPath, 'host');

  // Обновление метафайла
  if (host.hostDir) {
    const metaPath = path.join(host.hostDir, 'worker-service.json');
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        meta.stoppedAt = new Date().toISOString();
        meta.active = false;
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
      } catch {}
    }
  }
}

async function stopService(opts) {
  const activeHosts = findActiveHosts();
  const hostsToStop = opts?.workspace
    ? activeHosts.filter(h => (h.serviceMeta?.workspace ?? 'default') === opts.workspace)
    : activeHosts;

  if (hostsToStop.length === 0) {
    console.log('[simple-ai-tracker] Службы воркеров не запущены.');
    return;
  }

  for (const host of hostsToStop) {
    const ws = host.serviceMeta?.workspace ?? 'default';
    console.log(`[simple-ai-tracker] Остановка службы воркера для '${ws}' (PID: ${host.pid})...`);
    await stopOneHost(host);
    console.log(`[simple-ai-tracker] ✓ Служба воркера для '${ws}' (PID: ${host.pid}) успешно остановлена.`);
  }
}

async function statusService(opts) {
  const activeHosts = findActiveHosts();
  const registered = getRegisteredWorkspaces(workspaceRegistry(opts.isLocal));

  console.log(`
=======================================================
 Simple AI Tracker — Статус служб воркеров
=======================================================`);

  if (activeHosts.length === 0) {
    console.log(`  Статус: ○ Все службы остановлены`);
    console.log(`  Рабочие области: ${registered.map(w => w.name + (w.label && w.label !== w.name ? ` (${w.label})` : '')).join(', ')}`);
    console.log(`  Для запуска выполните: npm run worker:service`);
    console.log(`=======================================================\n`);
    return;
  }

  for (const ws of registered) {
    const host = activeHosts.find(h => (h.serviceMeta?.workspace ?? 'default') === ws.name);
    const label = ws.label && ws.label !== ws.name ? ` (${ws.label})` : '';
    if (host) {
      const meta = host.serviceMeta;
      const uptimeStr = meta?.startedAt ? formatUptime(Date.now() - new Date(meta.startedAt).getTime()) : 'Неизвестно';
      const childStr = host.children && host.children.length > 0 ? ` [дети: ${host.children.join(', ')}]` : '';
      console.log(`  ● ${ws.name}${label}:`);
      console.log(`      PID:          ${host.pid}${childStr}`);
      console.log(`      Режим:        ${meta?.mode ?? 'auto'}`);
      if (meta?.proxy) console.log('      Прокси:       включён (HTTPS_PROXY → Codex CLI)');
      console.log(`      Время работы: ${uptimeStr}`);
      console.log(`      Лог:          ${path.join(host.hostDir, 'worker-service.log')}`);
    } else {
      console.log(`  ○ ${ws.name}${label}: не запущена`);
    }
  }

  // Также показываем любые активные хосты, не найденные в workspaces.json
  for (const host of activeHosts) {
    const wsName = host.serviceMeta?.workspace ?? 'default';
    if (!registered.some(w => w.name === wsName)) {
      console.log(`  ● ${wsName} (дополнительная): PID ${host.pid}`);
    }
  }

  console.log(`
  Команды управления:
    npm run worker:logs     — посмотреть последние логи
    npm run worker:stop     — остановить службы
    npm run worker:restart  — перезапустить службы
=======================================================
`);
}

async function logsService(opts) {
  const activeHosts = findActiveHosts();
  let host = null;
  if (opts.workspace) {
    host = activeHosts.find(h => (h.serviceMeta?.workspace ?? 'default') === opts.workspace);
  } else if (activeHosts.length > 0) {
    host = activeHosts[0];
  }

  let logFile = host ? path.join(host.hostDir, 'worker-service.log') : null;
  if (!logFile) {
    // Ищем последний лог-файл в папке hosts
    const hostsDir = getHostsDir();
    if (fs.existsSync(hostsDir)) {
      for (const entry of fs.readdirSync(hostsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = path.join(hostsDir, entry.name, 'worker-service.log');
        if (fs.existsSync(candidate)) {
          logFile = candidate;
          break;
        }
      }
    }
  }

  if (!logFile || !fs.existsSync(logFile)) {
    console.log('[simple-ai-tracker] Лог-файл службы воркера пока не создан.');
    return;
  }

  const wsName = host?.serviceMeta?.workspace ?? opts.workspace ?? 'default';
  console.log(`[simple-ai-tracker] Журнал работы воркера [${wsName}] (${logFile}):\n`);
  const content = fs.readFileSync(logFile, 'utf8');
  const lines = content.trimEnd().split('\n');
  const count = opts.lines || 40;
  console.log(lines.slice(-count).join('\n'));

  if (opts.follow) {
    console.log('\n[simple-ai-tracker] Отслеживание новых записей в логе (Ctrl+C для выхода)...');
    let currentSize = fs.statSync(logFile).size;
    while (true) {
      await delay(500);
      try {
        const newSize = fs.statSync(logFile).size;
        if (newSize > currentSize) {
          const stream = fs.createReadStream(logFile, { start: currentSize, end: newSize });
          stream.pipe(process.stdout);
          currentSize = newSize;
        }
      } catch {}
    }
  }
}

async function main() {
  const opts = parseCliArgs();
  switch (opts.command) {
    case 'start':
      await startService(opts);
      break;
    case 'stop':
      await stopService(opts);
      break;
    case 'restart':
      await stopService(opts);
      await delay(600);
      await startService(opts);
      break;
    case 'status':
      await statusService(opts);
      break;
    case 'logs':
      await logsService(opts);
      break;
    default:
      console.log(`Использование:
  node scripts/worker-service.mjs start [--workspace default] [--local] [--proxy]
  node scripts/worker-service.mjs stop [--workspace default]
  node scripts/worker-service.mjs restart [--workspace default] [--proxy]
  node scripts/worker-service.mjs status
  node scripts/worker-service.mjs logs [--workspace default] [--lines 50] [-f]
`);
  }
}

main().catch((err) => {
  console.error('[simple-ai-tracker] Ошибка службы воркера:', err.message);
  process.exitCode = 1;
});
