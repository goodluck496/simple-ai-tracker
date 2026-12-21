import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MCP_MAX_HEADER_NAME_LENGTH,
  MCP_MAX_HEADER_VALUE_LENGTH,
  MCP_MAX_HEADERS,
  MCP_MAX_STORED_SECRETS,
  MCP_WORKER_TOKEN_ENV,
  mcpHeaderEnvNames,
  mcpTemplateEnvNames,
  needsMcpBridge,
  resolveMcpHeaders,
  resolveMcpHeaderValue,
  usesWorkerStoredSecrets,
  validMcp,
  type ProjectMcp,
} from '../../../../shared/automation/project-mcp.js';

const baseHttp = {
  name: 'docs',
  tools: ['search'],
  url: 'https://mcp.example.com/sse',
};

test('validMcp preserves compatibility for existing HTTP and stdio configs', () => {
  assert.equal(validMcp(baseHttp), true);
  assert.equal(validMcp({ ...baseHttp, bearerTokenEnvVar: 'SERVICE_TOKEN' }), true);
  assert.equal(validMcp({ ...baseHttp, queryToken: { parameter: 'api_key', envVar: 'API_KEY' } }), true);
  assert.equal(validMcp({
    name: 'local-tool',
    tools: ['run'],
    command: 'node',
    args: ['server.js'],
    envVars: ['SERVICE_TOKEN'],
  }), true);
});

test('validMcp accepts valid HTTP headers and storedSecrets', () => {
  assert.equal(validMcp({
    ...baseHttp,
    headers: [
      { name: 'Authorization', value: 'Bearer {env:SERVICE_TOKEN}' },
      { name: 'X-API-Key', value: '{env:SERVICE_API_KEY}' },
      { name: 'X-Tenant', value: 'acme-prod' },
      { name: 'X-Composite', value: '{env:USER_ID}:{env:TENANT_KEY}' },
    ],
    storedSecrets: ['SERVICE_TOKEN', 'SERVICE_API_KEY'],
  }), true);
});

test('validMcp rejects headers and storedSecrets on stdio configs', () => {
  assert.equal(validMcp({
    name: 'local-tool',
    tools: ['run'],
    command: 'node',
    args: ['server.js'],
    envVars: [],
    headers: [{ name: 'X-Test', value: '1' }],
  }), false);
  assert.equal(validMcp({
    name: 'local-tool',
    tools: ['run'],
    command: 'node',
    args: ['server.js'],
    envVars: [],
    storedSecrets: ['SECRET_A'],
  }), false);
});

test('validMcp validates RFC 7230 header names, reserved headers, duplicates and Authorization conflict', () => {
  const invalidNames = ['', 'Bad Name', 'X:Key', 'X\r\nKey', 'X(Key)', 'Заголовок', 'a'.repeat(MCP_MAX_HEADER_NAME_LENGTH + 1)];
  for (const name of invalidNames) {
    assert.equal(validMcp({ ...baseHttp, headers: [{ name, value: 'ok' }] }), false, `expected invalid name: ${JSON.stringify(name)}`);
  }

  for (const reserved of ['Host', 'content-length', 'Transfer-Encoding', 'Connection', 'Content-Type', 'Mcp-Session-Id']) {
    assert.equal(validMcp({ ...baseHttp, headers: [{ name: reserved, value: 'ok' }] }), false, `expected reserved header rejected: ${reserved}`);
  }

  assert.equal(validMcp({
    ...baseHttp,
    headers: [
      { name: 'X-API-Key', value: 'one' },
      { name: 'x-api-key', value: 'two' },
    ],
  }), false);

  assert.equal(validMcp({
    ...baseHttp,
    bearerTokenEnvVar: 'TOKEN_A',
    headers: [{ name: 'authorization', value: 'Bearer {env:TOKEN_B}' }],
  }), false);
});

test('validMcp validates header values, control chars, strict {env:NAME} templates and limits', () => {
  const invalidValues = [
    '',
    '   ',
    'line1\r\nX-Injected: 1',
    'line1\nline2',
    'null\0byte',
    'del\x7fchar',
    'Bearer {env:TOKEN',
    'Bearer env:TOKEN}',
    'Bearer {TOKEN}',
    'Bearer {env:}',
    'Bearer {env:123_BAD}',
    'Bearer {env:BAD-NAME}',
    'Bearer {{env:TOKEN}}',
    'Bearer {secret:TOKEN}',
    'a'.repeat(MCP_MAX_HEADER_VALUE_LENGTH + 1),
  ];
  for (const value of invalidValues) {
    assert.equal(validMcp({ ...baseHttp, headers: [{ name: 'X-Test', value }] }), false, `expected invalid value: ${JSON.stringify(value)}`);
  }

  // Extra keys on header object and malformed container/items
  assert.equal(validMcp({ ...baseHttp, headers: [{ name: 'X-Test', value: 'ok', extra: true }] }), false);
  assert.equal(validMcp({ ...baseHttp, headers: 'not-an-array' }), false);
  assert.equal(validMcp({ ...baseHttp, headers: [null] }), false);
  // Exceeds max headers count
  const tooManyHeaders = Array.from({ length: MCP_MAX_HEADERS + 1 }, (_, i) => ({ name: `X-H-${i}`, value: '1' }));
  assert.equal(validMcp({ ...baseHttp, headers: tooManyHeaders }), false);
});

test('validMcp validates storedSecrets and top-level key whitelist', () => {
  assert.equal(validMcp({ ...baseHttp, storedSecrets: [] }), true);
  assert.equal(validMcp({ ...baseHttp, storedSecrets: ['A', 'A'] }), false);
  assert.equal(validMcp({ ...baseHttp, storedSecrets: ['123_BAD'] }), false);
  assert.equal(validMcp({ ...baseHttp, storedSecrets: 'NOT_ARRAY' }), false);
  const tooManySecrets = Array.from({ length: MCP_MAX_STORED_SECRETS + 1 }, (_, i) => `SECRET_${i}`);
  assert.equal(validMcp({ ...baseHttp, storedSecrets: tooManySecrets }), false);
  assert.equal(validMcp({ ...baseHttp, unknownKey: true }), false);
});

test('mcpTemplateEnvNames and mcpHeaderEnvNames extract unique variable names in order', () => {
  assert.deepEqual(mcpTemplateEnvNames('plain-literal'), []);
  assert.deepEqual(mcpTemplateEnvNames('Bearer {env:SERVICE_TOKEN}'), ['SERVICE_TOKEN']);
  assert.deepEqual(mcpTemplateEnvNames('{env:A}:{env:B}:{env:A}'), ['A', 'B']);

  const httpServer: ProjectMcp = {
    ...baseHttp,
    headers: [
      { name: 'Authorization', value: 'Bearer {env:SERVICE_TOKEN}' },
      { name: 'X-API-Key', value: '{env:SERVICE_API_KEY}' },
      { name: 'X-Repeat', value: '{env:SERVICE_TOKEN}-{env:EXTRA}' },
    ],
  };
  assert.deepEqual(mcpHeaderEnvNames(httpServer), ['SERVICE_TOKEN', 'SERVICE_API_KEY', 'EXTRA']);

  const stdioServer: ProjectMcp = { name: 'cli', tools: ['run'], command: 'node', args: [], envVars: ['FOO'] };
  assert.deepEqual(mcpHeaderEnvNames(stdioServer), []);
});

test('usesWorkerStoredSecrets and needsMcpBridge classify servers accurately', () => {
  const plain: ProjectMcp = { ...baseHttp };
  const withExternalBearer: ProjectMcp = { ...baseHttp, bearerTokenEnvVar: 'EXT_TOKEN' };
  const withLegacyStoredBearer: ProjectMcp = { ...baseHttp, bearerTokenEnvVar: MCP_WORKER_TOKEN_ENV };
  const withLegacyStoredQuery: ProjectMcp = { ...baseHttp, queryToken: { parameter: 'key', envVar: MCP_WORKER_TOKEN_ENV } };
  const withExternalQuery: ProjectMcp = { ...baseHttp, queryToken: { parameter: 'key', envVar: 'EXT_KEY' } };
  const withHeaders: ProjectMcp = { ...baseHttp, headers: [{ name: 'X-Key', value: '{env:SVC_KEY}' }] };
  const withLegacyStoredHeader: ProjectMcp = { ...baseHttp, headers: [{ name: 'X-Token', value: `{env:${MCP_WORKER_TOKEN_ENV}}` }] };
  const withStoredSecrets: ProjectMcp = { ...baseHttp, storedSecrets: ['SVC_KEY'] };
  const withEmptyArrays: ProjectMcp = { ...baseHttp, headers: [], storedSecrets: [] };
  const stdio: ProjectMcp = { name: 'cli', tools: ['run'], command: 'node', args: [], envVars: [] };

  assert.equal(usesWorkerStoredSecrets(plain), false);
  assert.equal(usesWorkerStoredSecrets(withExternalBearer), false);
  assert.equal(usesWorkerStoredSecrets(withExternalQuery), false);
  assert.equal(usesWorkerStoredSecrets(withHeaders), false);
  assert.equal(usesWorkerStoredSecrets(withEmptyArrays), false);
  assert.equal(usesWorkerStoredSecrets(stdio), false);
  assert.equal(usesWorkerStoredSecrets(withLegacyStoredBearer), true);
  assert.equal(usesWorkerStoredSecrets(withLegacyStoredQuery), true);
  assert.equal(usesWorkerStoredSecrets(withLegacyStoredHeader), true);
  assert.equal(usesWorkerStoredSecrets(withStoredSecrets), true);

  assert.equal(needsMcpBridge(plain), false);
  assert.equal(needsMcpBridge(withExternalBearer), false);
  assert.equal(needsMcpBridge(withEmptyArrays), false);
  assert.equal(needsMcpBridge(stdio), false);
  assert.equal(needsMcpBridge(withLegacyStoredBearer), true);
  assert.equal(needsMcpBridge(withLegacyStoredQuery), true);
  assert.equal(needsMcpBridge(withExternalQuery), true);
  assert.equal(needsMcpBridge(withHeaders), true);
  assert.equal(needsMcpBridge(withLegacyStoredHeader), true);
  assert.equal(needsMcpBridge(withStoredSecrets), true);
  assert.equal(needsMcpBridge({ ...baseHttp, bearerTokenEnvVar: 'EXT_TOKEN', headers: [{ name: 'X-Tenant', value: 'acme' }] }), true);
});

test('resolveMcpHeaderValue substitutes templates safely and never leaks secrets on errors', () => {
  const env: Record<string, string> = {
    SERVICE_TOKEN: 'super-secret-token-123',
    INJECTOR: '{env:SERVICE_TOKEN}',
    BAD_SECRET: 'secret-value\r\nX-Evil: 1',
  };
  const lookup = (name: string) => env[name];

  assert.equal(resolveMcpHeaderValue('literal', lookup), 'literal');
  assert.equal(resolveMcpHeaderValue('Bearer {env:SERVICE_TOKEN}', lookup), 'Bearer super-secret-token-123');
  // Single-pass substitution prevents recursive template expansion
  assert.equal(resolveMcpHeaderValue('{env:INJECTOR}', lookup), '{env:SERVICE_TOKEN}');

  // Missing variables error lists only variable names, never resolved secrets
  assert.throws(
    () => resolveMcpHeaderValue('{env:SERVICE_TOKEN}:{env:MISSING_A}:{env:MISSING_B}:{env:MISSING_A}', lookup),
    (err: unknown) => {
      assert(err instanceof Error);
      assert.match(err.message, /MISSING_A/);
      assert.match(err.message, /MISSING_B/);
      assert.doesNotMatch(err.message, /super-secret-token-123/);
      return true;
    },
  );

  // Control characters in resolved secret value fail without leaking the secret
  assert.throws(
    () => resolveMcpHeaderValue('Bearer {env:BAD_SECRET}', lookup),
    (err: unknown) => {
      assert(err instanceof Error);
      assert.match(err.message, /BAD_SECRET/);
      assert.doesNotMatch(err.message, /secret-value/);
      assert.doesNotMatch(err.message, /X-Evil/);
      return true;
    },
  );

  // Invalid template syntax throws
  assert.throws(() => resolveMcpHeaderValue('Bearer {env:BROKEN', lookup), /template/i);
});

test('resolveMcpHeaders resolves bearerTokenEnvVar and custom headers, aggregating missing names without leaking values', () => {
  const env: Record<string, string> = {
    LEGACY_TOKEN: 'legacy-secret-xyz',
    SERVICE_TOKEN: 'svc-secret-111',
    SERVICE_API_KEY: 'api-secret-222',
  };
  const lookup = (name: string) => env[name];

  assert.deepEqual(
    resolveMcpHeaders({ ...baseHttp, bearerTokenEnvVar: 'LEGACY_TOKEN' }, lookup),
    { Authorization: 'Bearer legacy-secret-xyz' },
  );

  assert.deepEqual(
    resolveMcpHeaders({
      ...baseHttp,
      headers: [
        { name: 'Authorization', value: 'Bearer {env:SERVICE_TOKEN}' },
        { name: 'X-API-Key', value: '{env:SERVICE_API_KEY}' },
        { name: 'X-Static', value: 'v1' },
      ],
    }, lookup),
    {
      Authorization: 'Bearer svc-secret-111',
      'X-API-Key': 'api-secret-222',
      'X-Static': 'v1',
    },
  );

  assert.throws(
    () => resolveMcpHeaders({
      ...baseHttp,
      headers: [
        { name: 'Authorization', value: 'Bearer {env:SERVICE_TOKEN}' },
        { name: 'X-API-Key', value: '{env:MISSING_KEY}' },
        { name: 'X-Other', value: '{env:MISSING_OTHER}' },
      ],
    }, lookup),
    (err: unknown) => {
      assert(err instanceof Error);
      assert.match(err.message, /MISSING_KEY/);
      assert.match(err.message, /MISSING_OTHER/);
      assert.doesNotMatch(err.message, /svc-secret-111/);
      return true;
    },
  );

  assert.throws(
    () => resolveMcpHeaders({
      ...baseHttp,
      headers: [
        { name: 'X-Key', value: 'one' },
        { name: 'x-key', value: 'two' },
      ],
    }, lookup),
    /Duplicate MCP HTTP header/i,
  );

  assert.throws(
    () => resolveMcpHeaders({
      ...baseHttp,
      bearerTokenEnvVar: 'LEGACY_TOKEN',
      headers: [{ name: 'authorization', value: 'Bearer {env:SERVICE_TOKEN}' }],
    }, lookup),
    /Duplicate MCP HTTP header/i,
  );

  const stdio: ProjectMcp = { name: 'cli', tools: ['run'], command: 'node', args: [], envVars: ['LEGACY_TOKEN'] };
  assert.deepEqual(resolveMcpHeaders(stdio, lookup), {});
});
