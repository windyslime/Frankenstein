import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const KEYCHAIN_ACCOUNT = 'frankenstein-desktop';

export function normalizeSecretKey(apiKeyRef: string): string {
  const cleaned = apiKeyRef
    .replace(/^KEYCHAIN:\/\//i, '')
    .replace(/^LOCAL_ENV:\/\//i, '')
    .replace(/^ENV:\/\//i, '')
    .trim();
  return cleaned || 'CUSTOM_API_KEY';
}

export class SecretVault {
  private readonly fallbackFile: string;
  private readonly knownSecrets = new Set<string>();

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.fallbackFile = path.join(dataDir, 'secrets.json');
  }

  private readFallbackMap(): Record<string, string> {
    try {
      if (!fs.existsSync(this.fallbackFile)) return {};
      const raw = fs.readFileSync(this.fallbackFile, 'utf8');
      return JSON.parse(raw) as Record<string, string>;
    } catch {
      return {};
    }
  }

  private writeFallbackMap(map: Record<string, string>): void {
    fs.writeFileSync(this.fallbackFile, JSON.stringify(map, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  setSecret(apiKeyRef: string, secret: string): { storedInKeychain: boolean } {
    const keyName = normalizeSecretKey(apiKeyRef);
    const trimmed = secret.trim();
    if (!trimmed) {
      this.deleteSecret(apiKeyRef);
      return { storedInKeychain: false };
    }

    this.knownSecrets.add(trimmed);
    let storedInKeychain = false;

    if (process.platform === 'darwin' && !process.env.FRANKENSTEIN_DISABLE_KEYCHAIN) {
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

    // Always keep protected 0600 fallback in dataDir for headless / non-macOS continuity
    const map = this.readFallbackMap();
    map[keyName] = trimmed;
    this.writeFallbackMap(map);

    return { storedInKeychain };
  }

  deleteSecret(apiKeyRef: string): void {
    const keyName = normalizeSecretKey(apiKeyRef);
    if (process.platform === 'darwin' && !process.env.FRANKENSTEIN_DISABLE_KEYCHAIN) {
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
    delete map[keyName];
    this.writeFallbackMap(map);
  }

  getSecret(apiKeyRef: string): string | null {
    const keyName = normalizeSecretKey(apiKeyRef);
    const envVal = process.env[keyName]?.trim();
    if (envVal) {
      this.knownSecrets.add(envVal);
      return envVal;
    }

    if (process.platform === 'darwin' && !process.env.FRANKENSTEIN_DISABLE_KEYCHAIN) {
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
