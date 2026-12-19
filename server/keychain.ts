import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const KEYCHAIN_ACCOUNT = 'frankenstein-desktop';
const SAFE_SECRET_KEY_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const FORBIDDEN_SECRET_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_ENV_SECRET_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'ZHIPU_API_KEY',
  'DASHSCOPE_API_KEY',
  'MINIMAX_API_KEY',
  'GEMINI_API_KEY',
  'MOONSHOT_API_KEY',
  'GROK_API_KEY',
  'QWEN_API_KEY',
  'DOUBAO_API_KEY',
  'CODEX_SESSION',
]);

const FORBIDDEN_ENV_PREFIX_RE = /^(?:PATH|HOME|USER|LOGNAME|SHELL|TERM|PWD|TMPDIR|LANG|LC_|NODE_|NPM_|PNPM_|YARN_|LD_|DYLD_|AWS_|GCP_|GOOGLE_|AZURE_|GITHUB_|GH_|GITLAB_|SSH_|GPG_|DOCKER_|KUBE|DB_|DATABASE_|REDIS_|MONGO_|PG|MYSQL_|STRIPE_|TWILIO_|SENDGRID_)/i;

function isAllowedEnvSecretKey(apiKeyRef: string, keyName: string): boolean {
  if (ALLOWED_ENV_SECRET_KEYS.has(keyName)) return true;
  if (/^FRANKENSTEIN_[A-Z0-9_]+_(?:API_KEY|KEY|TOKEN|SESSION)$/.test(keyName)) return true;
  if (/^(?:LOCAL_ENV|ENV):\/\//i.test(apiKeyRef)) {
    return /^[A-Z][A-Z0-9_]{2,127}$/.test(keyName) && !FORBIDDEN_ENV_PREFIX_RE.test(keyName);
  }
  return false;
}

export function normalizeSecretKey(apiKeyRef: string): string {
  const cleaned = String(apiKeyRef ?? '')
    .replace(/^KEYCHAIN:\/\//i, '')
    .replace(/^LOCAL_ENV:\/\//i, '')
    .replace(/^ENV:\/\//i, '')
    .trim();
  const key = cleaned || 'CUSTOM_API_KEY';
  if (FORBIDDEN_SECRET_KEYS.has(key) || !SAFE_SECRET_KEY_RE.test(key)) {
    throw new Error('无效的密钥引用名');
  }
  return key;
}

export interface SecretStorage {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

export class SecretVault {
  private readonly fallbackFile: string;
  private readonly knownSecrets = new Set<string>();

  constructor(dataDir: string, private readonly storage?: SecretStorage) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.fallbackFile = path.join(dataDir, storage ? 'secrets.encrypted.json' : 'secrets.json');
  }

  private readFallbackMap(): Record<string, string> {
    try {
      if (!fs.existsSync(this.fallbackFile)) return {};
      const raw = fs.readFileSync(this.fallbackFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const map: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [k, v] of Object.entries(parsed)) {
        if (!FORBIDDEN_SECRET_KEYS.has(k) && SAFE_SECRET_KEY_RE.test(k) && typeof v === 'string') {
          map[k] = v;
        }
      }
      return map;
    } catch {
      return Object.create(null) as Record<string, string>;
    }
  }

  private writeFallbackMap(map: Record<string, string>): void {
    const temp = `${this.fallbackFile}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      fs.writeFileSync(temp, JSON.stringify(map, null, 2), { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(temp, 0o600); } catch { /* ignore on unsupported FS */ }
      fs.renameSync(temp, this.fallbackFile);
      try { fs.chmodSync(this.fallbackFile, 0o600); } catch { /* ignore on unsupported FS */ }
    } catch (error) {
      try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch { /* best effort */ }
      throw error;
    }
  }

  setSecret(apiKeyRef: string, secret: string): { storedInKeychain: boolean } {
    const keyName = normalizeSecretKey(apiKeyRef);
    const trimmed = secret.trim();
    if (!trimmed) {
      this.deleteSecret(apiKeyRef);
      return { storedInKeychain: false };
    }

    if (this.storage) {
      if (!this.storage.isEncryptionAvailable()) throw new Error('系统加密服务不可用，未保存密钥。');
      const map = this.readFallbackMap();
      map[keyName] = this.storage.encryptString(trimmed).toString('base64');
      this.writeFallbackMap(map);
      this.knownSecrets.add(trimmed);
      return { storedInKeychain: false };
    }
    this.knownSecrets.add(trimmed);
    let storedInKeychain = false;

    if (!this.storage && process.platform === 'darwin' && !process.env.FRANKENSTEIN_DISABLE_KEYCHAIN) {
      try {
        execFileSync(
          '/usr/bin/security',
          [
            'add-generic-password',
            '-U',
            '-a',
            KEYCHAIN_ACCOUNT,
            '-s',
            `frankenstein:${keyName}`,
            '-w',
            trimmed,
          ],
          { stdio: 'ignore', timeout: 3000 },
        );
        storedInKeychain = true;
      } catch {
        storedInKeychain = false;
      }
    }

    // Store in protected 0600 fallback file only when Keychain is disabled or fails.
    const map = this.readFallbackMap();
    if (storedInKeychain) {
      if (Object.prototype.hasOwnProperty.call(map, keyName)) {
        delete map[keyName];
        this.writeFallbackMap(map);
      }
    } else {
      map[keyName] = trimmed;
      this.writeFallbackMap(map);
    }

    return { storedInKeychain };
  }

  deleteSecret(apiKeyRef: string): void {
    const keyName = normalizeSecretKey(apiKeyRef);
    const existing = this.getSecret(apiKeyRef);
    if (existing) this.knownSecrets.delete(existing);
    if (!this.storage && process.platform === 'darwin' && !process.env.FRANKENSTEIN_DISABLE_KEYCHAIN) {
      try {
        execFileSync(
          '/usr/bin/security',
          [
            'delete-generic-password',
            '-a',
            KEYCHAIN_ACCOUNT,
            '-s',
            `frankenstein:${keyName}`,
          ],
          { stdio: 'ignore', timeout: 2500 },
        );
      } catch {
        // Ignore if not found in Keychain
      }
    }
    const map = this.readFallbackMap();
    if (Object.prototype.hasOwnProperty.call(map, keyName)) {
      const fallbackVal = map[keyName]?.trim();
      if (fallbackVal) this.knownSecrets.delete(fallbackVal);
      delete map[keyName];
      this.writeFallbackMap(map);
    }
  }

  getSecret(apiKeyRef: string): string | null {
    const keyName = normalizeSecretKey(apiKeyRef);
    // The installed app must never inherit development credentials.
    if (this.storage) {
      const value = this.readFallbackMap()[keyName];
      if (!value) return null;
      try {
        const secret = this.storage.decryptString(Buffer.from(value, 'base64'));
        if (secret) this.knownSecrets.add(secret);
        return secret || null;
      } catch {
        return null;
      }
    }
    if (isAllowedEnvSecretKey(apiKeyRef, keyName)) {
      const envVal = process.env[keyName]?.trim();
      if (envVal) {
        this.knownSecrets.add(envVal);
        return envVal;
      }
    }

    if (!this.storage && process.platform === 'darwin' && !process.env.FRANKENSTEIN_DISABLE_KEYCHAIN) {
      try {
        const out = execFileSync(
          '/usr/bin/security',
          [
            'find-generic-password',
            '-a',
            KEYCHAIN_ACCOUNT,
            '-s',
            `frankenstein:${keyName}`,
            '-w',
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500 },
        ).trim();
        if (out) {
          this.knownSecrets.add(out);
          return out;
        }
      } catch {
        // Fallback to protected local vault
      }
    }

    const map = this.readFallbackMap();
    const localVal = map[keyName]?.trim() || null;
    if (localVal) this.knownSecrets.add(localVal);
    return localVal;
  }

  getSecretStatus(apiKeyRef: string): { hasSecret: boolean; secretPreview: string } {
    const secret = this.getSecret(apiKeyRef);
    if (!secret) {
      return { hasSecret: false, secretPreview: '' };
    }
    if (secret.length <= 8) {
      return { hasSecret: true, secretPreview: '••••••' };
    }
    return {
      hasSecret: true,
      secretPreview: `${secret.slice(0, 4)}••••${secret.slice(-3)}`,
    };
  }

  redact(text: string): string {
    let result = text
      .replace(/\b(sk-[a-zA-Z0-9_-]{8,})\b/g, 'sk-••••REDACTED')
      .replace(/(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, '$1••••REDACTED');
    for (const secret of this.knownSecrets) {
      if (secret.length >= 6) {
        result = result.split(secret).join('••••REDACTED');
      }
    }
    return result;
  }
}
