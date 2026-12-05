import { createDecipheriv, createHash, createPublicKey, generateKeyPairSync, privateDecrypt, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MCP_WORKER_TOKEN_ENV, mcpSecretBinding, type ProjectMcp } from '../../../shared/automation/project-mcp.js';

function storeDirectory(): string {
  const home = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'SimpleAiTracker') : path.join(os.homedir(), '.local', 'share', 'simple-ai-tracker');
  return path.join(home, 'mcp-secrets');
}

function read(pathname: string): string | undefined {
  try { return readFileSync(pathname, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

let publicKey: string | undefined;
export function mcpSecretPublicKey(): string {
  if (publicKey) return publicKey;
  const dir = storeDirectory();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(dir, 'private.pem');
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
  return publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');
}

export function usesStoredMcpToken(server: ProjectMcp): boolean {
  return server.url !== undefined && (server.queryToken?.envVar === MCP_WORKER_TOKEN_ENV || server.bearerTokenEnvVar === MCP_WORKER_TOKEN_ENV);
}

function tokenPath(server: ProjectMcp): string {
  if (server.url === undefined) throw new Error('Токены поддерживаются для HTTP MCP.');
  const scope = [process.env.SAT_WORKSPACE ?? 'default', server.name, server.url, server.queryToken?.parameter ?? ''];
  return path.join(storeDirectory(), createHash('sha256').update(JSON.stringify(scope)).digest('hex') + '.token');
}

function decrypt(server: ProjectMcp, envelope: string): string {
  const [wrappedKey, nonce, data, extra] = envelope.split('.');
  if (!wrappedKey || !nonce || !data || extra !== undefined) throw new Error('Invalid envelope');
  const key = privateDecrypt({ key: readFileSync(path.join(storeDirectory(), 'private.pem')), oaepHash: 'sha256' }, Buffer.from(wrappedKey, 'base64'));
  const cipher = Buffer.from(data, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64'), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(mcpSecretBinding(server), 'utf8'));
  decipher.setAuthTag(cipher.subarray(-16));
  const result = Buffer.concat([decipher.update(cipher.subarray(0, -16)), decipher.final()]).toString('utf8');
  if (!result.trim() || result.length > 4096 || /[\r\n]/.test(result)) throw new Error('Invalid token');
  return result;
}

export function readMcpToken(server: ProjectMcp): string | undefined {
  const envelope = read(tokenPath(server));
  return envelope ? decrypt(server, envelope) : undefined;
}

export async function verifyAndSaveMcpToken<T>(server: ProjectMcp, envelope: string, verify: (token: string) => Promise<T>): Promise<T> {
  if (!usesStoredMcpToken(server)) throw new Error('Выберите хранение токена на воркере.');
  let token: string;
  try { token = decrypt(server, envelope); }
  catch { throw new Error('Воркер не смог расшифровать токен. Обновите страницу и повторите ввод.'); }
  const result = await verify(token);
  const target = tokenPath(server);
  const temp = target + '.' + randomUUID();
  writeFileSync(temp, envelope, { mode: 0o600, flag: 'wx' });
  try { renameSync(temp, target); }
  finally { if (read(temp) !== undefined) unlinkSync(temp); }
  return result;
}
