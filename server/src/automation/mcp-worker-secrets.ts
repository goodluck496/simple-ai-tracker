import { createDecipheriv, createHash, createPublicKey, generateKeyPairSync, privateDecrypt, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MCP_MAX_ENV_NAME_LENGTH,
  MCP_MAX_HEADER_VALUE_LENGTH,
  MCP_MAX_STORED_SECRETS,
  MCP_WORKER_TOKEN_ENV,
  mcpHeaderEnvNames,
  mcpSecretBinding,
  usesWorkerStoredSecrets,
  type ProjectMcp,
} from '../../../shared/automation/project-mcp.js';
import { TaskEnvironment } from './runners/task-environment.js';

export const MCP_SECRETS_BUNDLE_PREFIX = 'SATSECRETS1:';
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x08\x0A-\x1F\x7F]/;
const MAX_BUNDLE_PLAINTEXT_LENGTH = 160000;

function storeDirectory(): string {
  const home = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'SimpleAiTracker') : path.join(os.homedir(), '.local', 'share', 'simple-ai-tracker');
  return path.join(home, 'mcp-secrets');
}

function read(pathname: string): string | undefined {
  try { return readFileSync(pathname, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

let cachedPublicKey: { keyPath: string; value: string } | undefined;
export function mcpSecretPublicKey(): string {
  const dir = storeDirectory();
  const keyPath = path.join(dir, 'private.pem');
  if (cachedPublicKey?.keyPath === keyPath) return cachedPublicKey.value;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let key = read(keyPath);
  if (!key) {
    const generated = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const temp = keyPath + '.' + randomUUID();
    writeFileSync(temp, generated.privateKey, { mode: 0o600, flag: 'wx' });
    try { linkSync(temp, keyPath); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    finally { unlinkSync(temp); }
    key = readFileSync(keyPath, 'utf8');
  }
  const value = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');
  cachedPublicKey = { keyPath, value };
  return value;
}

export function usesStoredMcpToken(server: ProjectMcp): boolean {
  return server.url !== undefined && (server.queryToken?.envVar === MCP_WORKER_TOKEN_ENV || server.bearerTokenEnvVar === MCP_WORKER_TOKEN_ENV);
}

export function usesStoredMcpSecrets(server: ProjectMcp): boolean {
  return usesWorkerStoredSecrets(server);
}

function allowedSecretNames(server: ProjectMcp): Set<string> {
  const names = new Set<string>();
  if (server.url === undefined) return names;
  if (
    server.bearerTokenEnvVar === MCP_WORKER_TOKEN_ENV
    || server.queryToken?.envVar === MCP_WORKER_TOKEN_ENV
    || mcpHeaderEnvNames(server).includes(MCP_WORKER_TOKEN_ENV)
  ) {
    names.add(MCP_WORKER_TOKEN_ENV);
  }
  for (const name of server.storedSecrets ?? []) names.add(name);
  return names;
}

function tokenPath(server: ProjectMcp): string {
  if (server.url === undefined) throw new Error('Токены поддерживаются для HTTP MCP.');
  const scope = [process.env.SAT_WORKSPACE ?? 'default', server.name, server.url, server.queryToken?.parameter ?? ''];
  return path.join(storeDirectory(), createHash('sha256').update(JSON.stringify(scope)).digest('hex') + '.token');
}

function isValidSecretValue(value: unknown): value is string {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.length <= MCP_MAX_HEADER_VALUE_LENGTH
    && !CONTROL_CHAR_PATTERN.test(value);
}

function isValidSecretName(name: string): boolean {
  return name.length > 0
    && name.length <= MCP_MAX_ENV_NAME_LENGTH
    && ENV_NAME_PATTERN.test(name)
    && !TaskEnvironment.isHostReserved(name);
}

function decryptPayload(server: ProjectMcp, envelope: string): string {
  const [wrappedKey, nonce, data, extra] = envelope.split('.');
  if (!wrappedKey || !nonce || !data || extra !== undefined) throw new Error('Invalid envelope');
  const key = privateDecrypt({ key: readFileSync(path.join(storeDirectory(), 'private.pem')), oaepHash: 'sha256' }, Buffer.from(wrappedKey, 'base64'));
  const cipher = Buffer.from(data, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64'), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(mcpSecretBinding(server), 'utf8'));
  decipher.setAuthTag(cipher.subarray(-16));
  const result = Buffer.concat([decipher.update(cipher.subarray(0, -16)), decipher.final()]).toString('utf8');
  if (!result.length || result.length > MAX_BUNDLE_PLAINTEXT_LENGTH) throw new Error('Invalid secret payload');
  return result;
}

function parseSecrets(raw: string): Record<string, string> {
  if (raw.startsWith(MCP_SECRETS_BUNDLE_PREFIX)) {
    const parsed: unknown = JSON.parse(raw.slice(MCP_SECRETS_BUNDLE_PREFIX.length));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid secret bundle');
    const entries = Object.entries(parsed as Record<string, unknown>);
    if (!entries.length || entries.length > MCP_MAX_STORED_SECRETS) throw new Error('Invalid secret bundle size');
    const result: Record<string, string> = {};
    for (const [name, value] of entries) {
      if (!isValidSecretName(name) || !isValidSecretValue(value)) throw new Error('Invalid secret entry');
      result[name] = value;
    }
    return result;
  }
  if (!isValidSecretValue(raw)) throw new Error('Invalid token');
  return { [MCP_WORKER_TOKEN_ENV]: raw };
}

function decryptSecrets(server: ProjectMcp, envelope: string): Record<string, string> {
  return parseSecrets(decryptPayload(server, envelope));
}

export function readMcpSecrets(server: ProjectMcp): Record<string, string> {
  if (server.url === undefined) return {};
  const envelope = read(tokenPath(server));
  return envelope ? decryptSecrets(server, envelope) : {};
}

export function readMcpSecret(server: ProjectMcp, name: string): string | undefined {
  if (!name) return undefined;
  const secrets = readMcpSecrets(server);
  return Object.hasOwn(secrets, name) ? secrets[name] : undefined;
}

export function readMcpToken(server: ProjectMcp): string | undefined {
  return readMcpSecret(server, MCP_WORKER_TOKEN_ENV);
}

export async function verifyAndSaveMcpSecrets<T>(
  server: ProjectMcp,
  envelope: string,
  verify: (secrets: Record<string, string>) => Promise<T>,
): Promise<T> {
  if (!usesStoredMcpSecrets(server)) throw new Error('Выберите хранение секретов на воркере.');
  let secrets: Record<string, string>;
  try { secrets = decryptSecrets(server, envelope); }
  catch { throw new Error('Воркер не смог расшифровать секреты. Обновите страницу и повторите ввод.'); }
  const allowed = allowedSecretNames(server);
  for (const name of Object.keys(secrets)) {
    if (!allowed.has(name)) {
      throw new Error(`Секрет ${name} не объявлен в настройках MCP.`);
    }
  }
  const result = await verify(secrets);
  const target = tokenPath(server);
  const temp = target + '.' + randomUUID();
  writeFileSync(temp, envelope, { mode: 0o600, flag: 'wx' });
  try { renameSync(temp, target); }
  finally { if (read(temp) !== undefined) unlinkSync(temp); }
  return result;
}

export async function verifyAndSaveMcpToken<T>(server: ProjectMcp, envelope: string, verify: (token: string) => Promise<T>): Promise<T> {
  if (!usesStoredMcpToken(server)) throw new Error('Выберите хранение токена на воркере.');
  return verifyAndSaveMcpSecrets(server, envelope, async secrets => {
    const token = Object.hasOwn(secrets, MCP_WORKER_TOKEN_ENV) ? secrets[MCP_WORKER_TOKEN_ENV] : undefined;
    if (!token) throw new Error('Воркер не смог расшифровать токен. Обновите страницу и повторите ввод.');
    return verify(token);
  });
}
