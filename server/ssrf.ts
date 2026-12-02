import dns from 'node:dns/promises';
import net from 'node:net';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  'instance-data',
]);

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function isPrivateIPv6(ip: string): boolean {
  const normalized = ip.toLowerCase().trim();
  if (normalized === '::' || normalized === '::1') return true;
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) return isPrivateIPv4(mapped);
    return true;
  }
  const firstHextet = normalized.split(':')[0] || '';
  const val = Number.parseInt(firstHextet, 16);
  if (Number.isNaN(val)) return true;
  if ((val & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((val & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((val & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

function isPrivateIp(ip: string): boolean {
  const ipType = net.isIP(ip);
  if (ipType === 4) return isPrivateIPv4(ip);
  if (ipType === 6) return isPrivateIPv6(ip);
  return true;
}

export async function assertSafeUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('URL không hợp lệ.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Chỉ cho phép truy cập địa chỉ HTTPS công khai.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('URL không được chứa thông tin xác thực nhúng.');
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) {
    throw new Error('Tên miền không hợp lệ.');
  }

  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    throw new Error('Địa chỉ nội bộ không được phép truy cập.');
  }

  const ipType = net.isIP(host);
  if (ipType !== 0) {
    if (isPrivateIp(host)) {
      throw new Error('Địa chỉ IP nội bộ không được phép truy cập.');
    }
    return parsed;
  }

  let resolved: { address: string; family: number }[];
  try {
    resolved = await dns.lookup(host, { all: true });
  } catch {
    throw new Error(`Không phân giải được tên miền ${host}.`);
  }

  if (!resolved.length) {
    throw new Error(`Không tìm thấy bản ghi DNS cho ${host}.`);
  }

  for (const record of resolved) {
    if (isPrivateIp(record.address)) {
      throw new Error('Tên miền trỏ tới địa chỉ mạng nội bộ và đã bị chặn.');
    }
  }

  return parsed;
}

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

export interface SafeFetchResult {
  ok: boolean;
  status: number;
  statusText: string;
  finalUrl: string;
  contentType: string;
  text: string;
  truncated: boolean;
  durationMs: number;
  headers: Record<string, string>;
  setCookies: string[];
  error?: string;
}

async function readBodyWithLimit(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) {
    return { text: '', truncated: false };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.slice(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel();
        break;
      }

      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const decoder = new TextDecoder('utf-8', { fatal: false });
  return { text: decoder.decode(combined), truncated };
}

export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? 12000;
  const maxBytes = options.maxBytes ?? 256 * 1024;
  const maxRedirects = options.maxRedirects ?? 3;
  let currentUrl = rawUrl;
  let currentMethod = (options.method ?? 'GET').toUpperCase();
  let currentBody = options.body;
  let redirects = 0;
  const allSetCookies: string[] = [];
  const cookieJar = new Map<string, string>();

  // Seed cookie jar from caller's Cookie header if provided
  const initialHeaders = options.headers || {};
  const existingCookieKey = Object.keys(initialHeaders).find((k) => k.toLowerCase() === 'cookie');
  if (existingCookieKey && initialHeaders[existingCookieKey]) {
    for (const part of initialHeaders[existingCookieKey].split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        cookieJar.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
      }
    }
  }

  let initialOrigin = '';
  try {
    initialOrigin = new URL(rawUrl).origin;
  } catch {
    initialOrigin = '';
  }

  while (true) {
    let validatedUrl: URL;
    try {
      validatedUrl = await assertSafeUrl(currentUrl);
    } catch (err) {
      return {
        ok: false,
        status: 0,
        statusText: '',
        finalUrl: currentUrl,
        contentType: '',
        text: '',
        truncated: false,
        durationMs: Date.now() - startedAt,
        headers: {},
        setCookies: allSetCookies,
        error: err instanceof Error ? err.message : 'Địa chỉ bị chặn.',
      };
    }

    const reqHeaders: Record<string, string> = { ...initialHeaders };
    if (currentMethod === 'GET' || currentMethod === 'HEAD') {
      for (const k of Object.keys(reqHeaders)) {
        if (k.toLowerCase() === 'content-type' || k.toLowerCase() === 'content-length') {
          delete reqHeaders[k];
        }
      }
    }
    if (cookieJar.size > 0 && validatedUrl.origin === initialOrigin) {
      const cookieKey = existingCookieKey || 'Cookie';
      reqHeaders[cookieKey] = Array.from(cookieJar.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(validatedUrl.toString(), {
        method: currentMethod,
        headers: reqHeaders,
        body: currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : currentBody,
        redirect: 'manual',
        signal: controller.signal,
      });

      clearTimeout(timer);

      const hopCookies: string[] =
        typeof response.headers.getSetCookie === 'function'
          ? response.headers.getSetCookie()
          : response.headers.get('set-cookie')
            ? [response.headers.get('set-cookie')!]
            : [];

      for (const raw of hopCookies) {
        allSetCookies.push(raw);
        if (validatedUrl.origin === initialOrigin) {
          const pair = raw.split(';')[0]?.trim();
          const eq = pair ? pair.indexOf('=') : -1;
          if (pair && eq > 0) {
            cookieJar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
          }
        }
      }

      if (
        response.status >= 300 &&
        response.status < 400 &&
        response.headers.get('location')
      ) {
        if (redirects >= maxRedirects) {
          return {
            ok: false,
            status: response.status,
            statusText: 'Too Many Redirects',
            finalUrl: validatedUrl.toString(),
            contentType: '',
            text: '',
            truncated: false,
            durationMs: Date.now() - startedAt,
            headers: {},
            setCookies: allSetCookies,
            error: 'Quá nhiều lượt chuyển hướng (redirect).',
          };
        }
        const location = response.headers.get('location')!;
        currentUrl = new URL(location, validatedUrl).toString();
        // Browser semantics: 301/302/303 convert POST to GET and drop body
        if (
          (response.status === 301 || response.status === 302 || response.status === 303) &&
          currentMethod === 'POST'
        ) {
          currentMethod = 'GET';
          currentBody = undefined;
        }
        redirects += 1;
        continue;
      }

      const { text, truncated } = await readBodyWithLimit(response, maxBytes);
      const outHeaders: Record<string, string> = {};
      for (const key of ['content-type', 'cache-control', 'server', 'x-ratelimit-remaining']) {
        const val = response.headers.get(key);
        if (val) outHeaders[key] = val;
      }

      return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        finalUrl: validatedUrl.toString(),
        contentType: response.headers.get('content-type') || '',
        text,
        truncated,
        durationMs: Date.now() - startedAt,
        headers: outHeaders,
        setCookies: allSetCookies,
      };
    } catch (err) {
      clearTimeout(timer);
      const isAbort = err instanceof Error && err.name === 'AbortError';
      return {
        ok: false,
        status: 0,
        statusText: '',
        finalUrl: validatedUrl.toString(),
        contentType: '',
        text: '',
        truncated: false,
        durationMs: Date.now() - startedAt,
        headers: {},
        setCookies: [],
        error: isAbort
          ? `Hết thời gian chờ (${Math.round(timeoutMs / 1000)}s).`
          : err instanceof Error
            ? err.message
            : 'Lỗi kết nối tới máy chủ game.',
      };
    }
  }
}
