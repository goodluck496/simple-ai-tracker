import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { registryConnection, registryEntry } from '../../../shared/automation/mcp-registry.js';
import { validMcp } from '../../../shared/automation/project-mcp.js';

describe('registryConnection', () => {
  it('maps required custom headers to {env:...} templates and reports requiredSecrets without dropping the server', () => {
    const result = registryConnection({
      name: 'acme/analytics-mcp',
      description: 'Analytics MCP server',
      remotes: [
        {
          type: 'streamable-http',
          url: 'https://mcp.acme.example/v1',
          headers: [
            { name: 'Authorization', value: 'Bearer {api_token}', isRequired: true },
            { name: 'X-API-Key', isRequired: true },
            { name: 'X-Workspace-Id', isRequired: true },
          ],
        },
      ],
    });

    assert.ok(result, 'server with required custom headers must not be dropped');
    assert.equal(validMcp(result.connection), true);
    assert.equal(result.connection.name, 'analytics-mcp');
    assert.equal(result.connection.url, 'https://mcp.acme.example/v1');
    assert.deepEqual(result.connection.headers, [
      { name: 'Authorization', value: 'Bearer {env:ANALYTICS_MCP_AUTHORIZATION}' },
      { name: 'X-API-Key', value: '{env:ANALYTICS_MCP_X_API_KEY}' },
      { name: 'X-Workspace-Id', value: '{env:ANALYTICS_MCP_X_WORKSPACE_ID}' },
    ]);
    assert.deepEqual(result.requiredSecrets, [
      'ANALYTICS_MCP_AUTHORIZATION',
      'ANALYTICS_MCP_X_API_KEY',
      'ANALYTICS_MCP_X_WORKSPACE_ID',
    ]);
  });

  it('preserves non-sensitive static literal headers while templating sensitive or placeholder headers', () => {
    const result = registryConnection({
      name: 'vendor/docs',
      remotes: [
        {
          type: 'streamable-http',
          url: 'https://docs.vendor.example/mcp',
          headers: [
            { name: 'X-Client-Name', value: 'simple-ai-tracker', isRequired: false },
            { name: 'X-API-Key', value: 'replace-with-real-key', isRequired: true },
            { name: 'X-Custom-Auth', value: 'Token {custom_token}', isRequired: true },
            { name: 'Cookie', value: 'session=placeholder', isRequired: true },
          ],
        },
      ],
    });

    assert.ok(result);
    assert.equal(validMcp(result.connection), true);
    assert.deepEqual(result.connection.headers, [
      { name: 'X-Client-Name', value: 'simple-ai-tracker' },
      { name: 'X-API-Key', value: '{env:DOCS_X_API_KEY}' },
      { name: 'X-Custom-Auth', value: 'Token {env:DOCS_X_CUSTOM_AUTH}' },
      { name: 'Cookie', value: '{env:DOCS_COOKIE}' },
    ]);
    assert.deepEqual(result.requiredSecrets, [
      'DOCS_X_API_KEY',
      'DOCS_X_CUSTOM_AUTH',
      'DOCS_COOKIE',
    ]);
  });

  it('deduplicates headers case-insensitively and handles reserved server names', () => {
    const result = registryConnection({
      name: 'org/codegraph',
      remotes: [
        {
          type: 'streamable-http',
          url: 'https://codegraph.example/mcp',
          headers: [
            { name: 'X-API-Key', isRequired: true },
            { name: 'x-api-key', value: 'duplicate', isRequired: false },
          ],
        },
      ],
    });

    assert.ok(result);
    assert.equal(validMcp(result.connection), true);
    assert.equal(result.connection.name, 'mcp-codegraph');
    assert.equal(result.connection.headers?.length, 1);
    assert.deepEqual(result.requiredSecrets, ['MCP_CODEGRAPH_X_API_KEY']);
  });

  it('rejects remotes with templated URLs and explains manual setup in registryEntry', () => {
    const server = {
      name: 'acme/tenant-mcp',
      description: 'Per-tenant URL',
      remotes: [
        {
          type: 'streamable-http',
          url: 'https://{tenant}.acme.example/mcp',
          headers: [{ name: 'X-API-Key', isRequired: true }],
        },
      ],
    };

    assert.equal(registryConnection(server), undefined);
    const entry = registryEntry(server);
    assert.equal(entry.connection, undefined);
    assert.deepEqual(entry.requiredSecrets, []);
    assert.match(entry.unsupportedReason ?? '', /шаблон/i);
  });

  it('maps plain streamable-http server without headers cleanly', () => {
    const result = registryConnection({
      name: 'public/weather',
      remotes: [
        {
          type: 'streamable-http',
          url: 'https://weather.example/mcp',
        },
      ],
    });

    assert.ok(result);
    assert.equal(validMcp(result.connection), true);
    assert.equal('headers' in result.connection, false);
    assert.deepEqual(result.requiredSecrets, []);
  });
});
