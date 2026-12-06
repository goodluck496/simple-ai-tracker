const url = 'http://127.0.0.1:4317/healthz';

try {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const health = await response.json();
  if (health.status !== 'ok' || health.app !== 'simple-ai-tracker') {
    throw new Error('Неожиданный ответ проверки готовности');
  }
  console.log('Simple AI Tracker готов: http://127.0.0.1:4317/');
} catch (error) {
  console.error(`Simple AI Tracker не готов (${url}): ${error.message}`);
  console.error('Диагностика: docker compose ps -a; docker compose logs --tail 100 simple-ai-tracker');
  process.exitCode = 1;
}
