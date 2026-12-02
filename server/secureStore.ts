import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve(process.cwd(), '.data');
const MASTER_KEY_FILE = path.resolve(DATA_DIR, '.master.key');

let cachedKey: Buffer | null = null;

function ensureDataDir(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
}

function getStableMasterKey(): Buffer {
  if (cachedKey) return cachedKey;

  const envSecret = (process.env.SESSION_SECRET || '').trim();
  if (envSecret.length >= 16) {
    cachedKey = Buffer.from(
      crypto.hkdfSync('sha256', envSecret, 'rc-secure-store-v1', 'aes-256-gcm-key', 32),
    );
    return cachedKey;
  }

  try {
    ensureDataDir();
    if (fs.existsSync(MASTER_KEY_FILE)) {
      const existing = fs.readFileSync(MASTER_KEY_FILE, 'utf8').trim();
      if (/^[a-f0-9]{64}$/i.test(existing)) {
        cachedKey = Buffer.from(existing, 'hex');
        return cachedKey;
      }
    }
    const generated = crypto.randomBytes(32);
    const tmp = path.resolve(DATA_DIR, `.master.${process.pid}.tmp`);
    fs.writeFileSync(tmp, generated.toString('hex'), { mode: 0o600 });
    fs.renameSync(tmp, MASTER_KEY_FILE);
    cachedKey = generated;
    return cachedKey;
  } catch {
    // Fallback if filesystem is read-only: deterministic per-cwd key (does not depend on volatile hostname)
    cachedKey = Buffer.from(
      crypto.hkdfSync('sha256', `${process.cwd()}:rc-fallback-key`, 'rc-secure-store-v1', 'aes-256-gcm-key', 32),
    );
    return cachedKey;
  }
}

function safeDataPath(filename: string): string | null {
  if (!/^[a-zA-Z0-9._-]+$/.test(filename)) return null;
  const full = path.resolve(DATA_DIR, filename);
  if (!full.startsWith(DATA_DIR + path.sep)) return null;
  return full;
}

export function saveEncryptedJson(filename: string, payloadObj: unknown): boolean {
  const target = safeDataPath(filename);
  if (!target) return false;
  try {
    ensureDataDir();
    const key = getStableMasterKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(payloadObj), 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    const envelope = JSON.stringify({
      v: 2,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64'),
    });
    const tmpFile = path.resolve(DATA_DIR, `.${filename}.${process.pid}.tmp`);
    fs.writeFileSync(tmpFile, envelope, { mode: 0o600 });
    fs.renameSync(tmpFile, target);
    return true;
  } catch {
    return false;
  }
}

export function loadEncryptedJson<T>(filename: string, legacyKey?: Buffer): T | null {
  const target = safeDataPath(filename);
  if (!target) return null;
  try {
    if (!fs.existsSync(target)) return null;
    const raw = fs.readFileSync(target, 'utf8');
    const env = JSON.parse(raw) as { v?: number; iv?: string; tag?: string; data?: string };
    if (!env || !env.iv || !env.tag || !env.data) return null;

    const tryKeys: Buffer[] = [getStableMasterKey()];
    if (legacyKey) tryKeys.push(legacyKey);

    for (const key of tryKeys) {
      try {
        const decipher = crypto.createDecipheriv(
          'aes-256-gcm',
          key,
          Buffer.from(env.iv, 'base64'),
        );
        decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
        const plain = Buffer.concat([
          decipher.update(Buffer.from(env.data, 'base64')),
          decipher.final(),
        ]).toString('utf8');
        return JSON.parse(plain) as T;
      } catch {
        // Try next candidate key
      }
    }
    return null;
  } catch {
    return null;
  }
}
