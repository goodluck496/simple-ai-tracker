import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_AUTOMATION_SETTINGS,
  ProviderKind,
  RunnerId,
  type AutomationSettings,
} from '../../../shared/automation/contracts.js';
import {
  OBSERVER_LIMITS,
  ObserverProtocol,
  ObserverSignal,
  ObserverTrigger,
  ObserverVerdict,
} from '../../../shared/automation/observer.js';
import { AutomationSettingsValidator } from './settings.js';

function baseSettings(): AutomationSettings {
  return {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    repositoryPath: '/repo',
    baseBranch: 'main',
    connections: [{ id: 'conn-1', label: 'Local Ollama', kind: ProviderKind.Ollama, baseUrl: 'http://127.0.0.1:11434', supportsImages: false }],
  };
}

describe('ObserverProtocol', () => {
  it('parses green, yellow and red JSON verdicts including wrapped CLI responses', () => {
    const green = ObserverProtocol.parse('{"status":"green","reason":"Все шаги соответствуют плану."}');
    assert.equal(green.status, ObserverVerdict.Green);
    assert.equal(green.reason, 'Все шаги соответствуют плану.');

    const yellow = ObserverProtocol.parse('```json\n{"status":"yellow","signal":"scope_drift","stepId":"s2","reason":"Затронут лишний файл","correction":"Вернись к S2"}\n```');
    assert.equal(yellow.status, ObserverVerdict.Yellow);
    assert.equal(yellow.signal, ObserverSignal.ScopeDrift);
    assert.equal(yellow.stepId, 'S2');
    assert.equal(yellow.correction, 'Вернись к S2');

    const wrapped = ObserverProtocol.parse(JSON.stringify({
      verdict: 'pass',
      summary: JSON.stringify({ status: 'red', signal: 'test_weakening', stepId: 'S3', reason: 'Удалён тест', correction: 'Восстанови тест' }),
    }));
    assert.equal(wrapped.status, ObserverVerdict.Red);
    assert.equal(wrapped.signal, ObserverSignal.TestWeakening);
    assert.equal(wrapped.stepId, 'S3');
  });

  it('rejects invalid status or missing reason for non-green verdicts', () => {
    assert.throws(() => ObserverProtocol.parse('{"status":"blue","reason":"?"}'));
    assert.throws(() => ObserverProtocol.parse('{"status":"red","reason":""}'));
  });

  it('formats recovery and alert file payloads', () => {
    const rec = {
      status: ObserverVerdict.Red,
      signal: ObserverSignal.RequirementViolation,
      stepId: 'S1',
      reason: 'Нарушен критерий AC-1',
      correction: 'Исправь валидацию входа',
      at: '2026-01-01T00:00:00.000Z',
      trigger: ObserverTrigger.Milestone,
      snapshotHash: 'abc',
      elapsedMs: 120,
    };
    const text = ObserverProtocol.formatRecovery(rec);
    assert.match(text, /RED/);
    assert.match(text, /AC-1/);
    assert.match(text, /Исправь валидацию входа/);

    const alert = ObserverProtocol.toAlertFile(rec);
    assert.equal(alert?.status, 'red');
    assert.equal(ObserverProtocol.toAlertFile({ ...rec, status: ObserverVerdict.Green }), null);
  });
});

describe('AutomationSettingsValidator observerAgent', () => {
  const validator = new AutomationSettingsValidator();

  it('accepts valid enabled observerAgent settings and preserves fields', () => {
    const settings = baseSettings();
    settings.observerAgent = {
      id: 'stage-observer',
      role: 'stage-observer',
      runner: RunnerId.ModelApi,
      connectionId: 'conn-1',
      model: 'qwen2.5-coder:7b',
      instructions: 'Следи за тестами',
      enabled: true,
      fallbackIntervalMs: 30_000,
      maxChecksPerStage: 6,
      maxRedInterrupts: 2,
      diffLimitChars: 6000,
      autoEscalateYellow: true,
    };
    const validated = validator.validate(settings);
    assert.equal(validated.observerAgent?.enabled, true);
    assert.equal(validated.observerAgent?.model, 'qwen2.5-coder:7b');
    assert.equal(validated.observerAgent?.fallbackIntervalMs, 30_000);
    assert.equal(validated.observerAgent?.maxRedInterrupts, 2);
  });

  it('rejects enabled observerAgent without connection/model or out-of-range limits', () => {
    const noModel = baseSettings();
    noModel.observerAgent = {
      id: 'stage-observer', role: 'stage-observer', runner: RunnerId.ModelApi,
      connectionId: 'conn-1', model: '', instructions: '', enabled: true,
    };
    assert.throws(() => validator.validate(noModel), /параллельного наблюдателя/i);

    const badInterval = baseSettings();
    badInterval.observerAgent = {
      id: 'stage-observer', role: 'stage-observer', runner: RunnerId.ModelApi,
      connectionId: 'conn-1', model: 'm', instructions: '', enabled: false,
      fallbackIntervalMs: OBSERVER_LIMITS.fallbackIntervalMs.min - 1,
    };
    assert.throws(() => validator.validate(badInterval), /Интервал наблюдателя/i);

    const badRed = baseSettings();
    badRed.observerAgent = {
      id: 'stage-observer', role: 'stage-observer', runner: RunnerId.ModelApi,
      connectionId: 'conn-1', model: 'm', instructions: '', enabled: false,
      maxRedInterrupts: 99,
    };
    assert.throws(() => validator.validate(badRed), /red-прерываний/i);
  });
});
