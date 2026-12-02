import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ensureSessionEntry,
  hasPersistedOrActiveSession,
  joinTelegramChannel,
  logoutSession,
  pollQrLogin,
  requestGameSession,
  resendLoginCode,
  restoreSavedSession,
  sendLoginCode,
  startQrLogin,
  verifyLoginCode,
  verifyTwoFactorPassword,
} from './server/telegramService.ts';
import {
  executeGameRequest,
  refreshGameAuth,
  scanGameServerSide,
  type AuthModeId,
} from './server/gameScanner.ts';
import { runVideoTask, type VideoTaskDef } from './server/videoTasks.ts';
import { probeTaskLists } from './server/taskProbe.ts';
import { runAdsCycle, type AdsCycleGate } from './server/taskCycle.ts';
import type { TaskCandidate } from './server/taskHints.ts';
import {
  clearBackgroundLogs,
  generateWorkerKey,
  getBackgroundHealth,
  getWorkerSnapshot,
  runBackgroundAutomationOnce,
  startBackgroundAdsCycle,
  startBackgroundAutomation,
  stopBackgroundAdsCycle,
  stopBackgroundAutomation,
  wakeDueWorkers,
  type BgEndpointConfig,
} from './server/backgroundWorker.ts';
import {
  executeSingleTapBatch,
  probeWorkingTapEndpoint,
  scanTapGame,
  type TapEndpointCandidate,
  type TapTelemetry,
} from './server/tapEngine.ts';
import {
  clearTapWorkerLogs,
  getTapHealth,
  getTapWorkerSnapshot,
  startTapWorker,
  stopTapWorker,
} from './server/tapWorker.ts';
import { assertSafeUrl } from './server/ssrf.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number.parseInt(process.env.PORT || '3000', 10);

// Lightweight per-IP rate limiter for shared public hosting
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of rateBuckets.entries()) {
    if (now >= b.resetAt) rateBuckets.delete(k);
  }
}, 5 * 60 * 1000).unref();

function createRateLimiter(maxPerMinute: number): express.RequestHandler {
  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${req.path}:${ip}`;
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
      next();
      return;
    }
    bucket.count += 1;
    if (bucket.count > maxPerMinute) {
      res.status(429).json({
        ok: false,
        error: 'Quá nhiều yêu cầu trong 1 phút. Vui lòng đợi vài giây rồi thử lại.',
      });
      return;
    }
    next();
  };
}

function getBearerToken(req: express.Request): string | undefined {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return undefined;
  return auth.slice('Bearer '.length).trim() || undefined;
}

const BG_COOKIE_NAME = 'rc_bg_key';
const TG_COOKIE_NAME = 'rc_tg_sid';
const BG_KEY_REGEX = /^[a-f0-9]{64}$/;
const PERSIST_COOKIE_MAX_AGE = 30 * 24 * 60 * 60; // 30 days

function parseCookie(req: express.Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return undefined;
}

function isHttpsRequest(req: express.Request): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string') {
    return proto.split(',')[0].trim().toLowerCase() === 'https';
  }
  return false;
}

function appendSecureCookie(
  req: express.Request,
  res: express.Response,
  name: string,
  value: string,
  maxAge: number,
): void {
  const parts = [
    `${name}=${value}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAge}`,
  ];
  if (isHttpsRequest(req)) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.append('Set-Cookie', parts.join('; '));
}

function setBgWorkerCookie(req: express.Request, res: express.Response, key: string): void {
  appendSecureCookie(req, res, BG_COOKIE_NAME, key, PERSIST_COOKIE_MAX_AGE);
}

function setTgSessionCookie(req: express.Request, res: express.Response, token: string): void {
  if (!BG_KEY_REGEX.test(token)) return;
  appendSecureCookie(req, res, TG_COOKIE_NAME, token, PERSIST_COOKIE_MAX_AGE);
}

function clearTgSessionCookie(req: express.Request, res: express.Response): void {
  appendSecureCookie(req, res, TG_COOKIE_NAME, '', 0);
}

function resolveTgToken(req: express.Request): string | undefined {
  const bearer = getBearerToken(req);
  if (bearer) return bearer;
  const cookieToken = parseCookie(req, TG_COOKIE_NAME) || '';
  return BG_KEY_REGEX.test(cookieToken) ? cookieToken : undefined;
}

function resolveWorkerKey(
  req: express.Request,
  res: express.Response,
  createIfMissing: boolean,
): string | undefined {
  const headerRaw = req.headers['x-bg-token'];
  const headerKey = typeof headerRaw === 'string' ? headerRaw.trim() : '';
  if (BG_KEY_REGEX.test(headerKey)) {
    return headerKey;
  }
  const cookieKey = parseCookie(req, BG_COOKIE_NAME) || '';
  if (BG_KEY_REGEX.test(cookieKey)) {
    return cookieKey;
  }
  if (!createIfMissing) return undefined;
  const fresh = generateWorkerKey();
  setBgWorkerCookie(req, res, fresh);
  return fresh;
}

function verifyBgMutationCsrf(req: express.Request, res: express.Response): boolean {
  const xrw = req.headers['x-requested-with'];
  if (typeof xrw !== 'string' || xrw.toLowerCase() !== 'fetch') {
    res.status(403).json({ ok: false, error: 'Yêu cầu không hợp lệ (thiếu tiêu đề xác thực).' });
    return false;
  }
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.trim()) {
    const rawHost =
      (typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0].trim()
        : '') ||
      (typeof req.headers.host === 'string' ? req.headers.host.trim() : '');
    if (rawHost) {
      try {
        const parsedOrigin = new URL(origin);
        if (parsedOrigin.host !== rawHost) {
          res.status(403).json({ ok: false, error: 'Nguồn yêu cầu không khớp máy chủ.' });
          return false;
        }
      } catch {
        res.status(403).json({ ok: false, error: 'Nguồn yêu cầu không hợp lệ.' });
        return false;
      }
    }
  }
  return true;
}

function sanitizeVideoTasks(raw: unknown): VideoTaskDef[] {
  if (!Array.isArray(raw)) return [];
  return (raw as VideoTaskDef[])
    .filter(
      (task) =>
        task &&
        typeof task === 'object' &&
        task.taskId !== null &&
        task.taskId !== undefined &&
        String(task.taskId) !== '',
    )
    .slice(0, 60);
}

function sanitizeCandidates(raw: unknown): TaskCandidate[] {
  if (!Array.isArray(raw)) return [];
  return (raw as TaskCandidate[])
    .filter(
      (c) =>
        c &&
        typeof c === 'object' &&
        c.taskId !== null &&
        c.taskId !== undefined &&
        String(c.taskId) !== '',
    )
    .slice(0, 100);
}

function sanitizeStringList(raw: unknown, maxItems = 80, maxLen = 80): string[] {
  if (!Array.isArray(raw)) return [];
  return (raw as unknown[])
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim().slice(0, maxLen))
    .slice(0, maxItems);
}

function sanitizeGate(raw: unknown): AdsCycleGate | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const rawId = obj.taskId;
  const taskId =
    typeof rawId === 'number' || (typeof rawId === 'string' && rawId.trim().length <= 64)
      ? rawId
      : undefined;
  const rawLink = obj.link;
  const link =
    typeof rawLink === 'string' && rawLink.trim().length <= 512
      ? rawLink.trim()
      : undefined;
  if (taskId === undefined && !link) return undefined;
  return { taskId, link };
}

function sanitizeEndpoints(raw: unknown): BgEndpointConfig[] {
  if (!Array.isArray(raw)) return [];
  const allowedMethods = new Set(['GET', 'POST', 'PUT', 'PATCH']);
  const out: BgEndpointConfig[] = [];
  for (const item of raw.slice(0, 40)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const url = typeof obj.url === 'string' ? obj.url.trim() : '';
    const method = typeof obj.method === 'string' ? obj.method.toUpperCase() : 'GET';
    if (!/^https?:\/\//i.test(url) || !allowedMethods.has(method)) continue;
    out.push({
      id: typeof obj.id === 'string' ? obj.id.slice(0, 160) : url.slice(0, 160),
      label: typeof obj.label === 'string' ? obj.label.slice(0, 160) : undefined,
      url,
      path: typeof obj.path === 'string' ? obj.path.slice(0, 240) : '',
      method: method as BgEndpointConfig['method'],
      contentType: obj.contentType === 'form' || obj.contentType === 'json' ? obj.contentType : undefined,
      bodyTemplate: typeof obj.bodyTemplate === 'string' ? obj.bodyTemplate.slice(0, 4096) : undefined,
    });
  }
  return out;
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '512kb' }));

  const authRateLimit = createRateLimiter(30);
  const apiRateLimit = createRateLimiter(120);
  app.use('/api/tg/send-code', authRateLimit);
  app.use('/api/tg/qr/start', authRateLimit);
  app.use('/api/game', apiRateLimit);
  app.use('/api/bg', apiRateLimit);

  // Basic health & 24/7 Keep-Alive Cron endpoint (safe public response, no secrets)
  app.get('/api/health', (_req, res) => {
    const bg = getBackgroundHealth();
    const tap = getTapHealth();
    res.json({
      ok: true,
      uptimeSec: Math.floor(process.uptime()),
      activeWorkers: bg.activeWorkers,
      activeTapWorkers: tap.activeTapWorkers,
    });
  });

  app.get('/api/ping', (_req, res) => {
    const nudged = wakeDueWorkers();
    const bg = getBackgroundHealth();
    const tap = getTapHealth();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      status: 'alive',
      uptimeSec: Math.floor(process.uptime()),
      activeWorkers: bg.activeWorkers,
      runningCycles: bg.runningCycles,
      activeTapWorkers: tap.activeTapWorkers,
      nudged,
      serverTime: new Date().toISOString(),
    });
  });

  // --- Telegram MTProto Auth Routes ---
  app.post('/api/tg/send-code', async (req, res) => {
    try {
      const phone = typeof req.body?.phone === 'string' ? req.body.phone : '';
      const oldToken = getBearerToken(req);
      const result = await sendLoginCode(phone, oldToken);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Không thể gửi mã xác minh.',
      });
    }
  });

  app.post('/api/tg/resend-code', async (req, res) => {
    try {
      const token = getBearerToken(req);
      const result = await resendLoginCode(token || '');
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Không thể gửi lại mã xác minh.',
      });
    }
  });

  app.post('/api/tg/qr/start', async (req, res) => {
    try {
      const oldToken = getBearerToken(req);
      const result = await startQrLogin(oldToken);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Không tạo được mã QR Telegram.',
      });
    }
  });

  app.post('/api/tg/qr/poll', async (req, res) => {
    try {
      const token = getBearerToken(req);
      const result = await pollQrLogin(token || '');
      if (result.status === 'authorized' && token) {
        setTgSessionCookie(req, res, token);
      }
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Không kiểm tra được trạng thái mã QR.',
      });
    }
  });

  app.post('/api/tg/verify-code', async (req, res) => {
    try {
      const token = getBearerToken(req);
      const code = typeof req.body?.code === 'string' ? req.body.code : '';
      const result = await verifyLoginCode(token || '', code);
      if (!result.needPassword && result.user && token) {
        setTgSessionCookie(req, res, token);
      }
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Xác minh mã thất bại.',
      });
    }
  });

  app.post('/api/tg/verify-password', async (req, res) => {
    try {
      const token = getBearerToken(req);
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const result = await verifyTwoFactorPassword(token || '', password);
      if (result.user && token) {
        setTgSessionCookie(req, res, token);
      }
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Xác minh 2FA thất bại.',
      });
    }
  });

  app.post('/api/tg/restore', async (req, res) => {
    try {
      const sessionString =
        typeof req.body?.sessionString === 'string' ? req.body.sessionString : '';
      const result = await restoreSavedSession(sessionString);
      setTgSessionCookie(req, res, result.token);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Không thể khôi phục phiên Telegram.',
      });
    }
  });

  app.get('/api/tg/me', async (req, res) => {
    const token = resolveTgToken(req);
    if (!token) {
      res.status(401).json({ ok: false, error: 'Chưa đăng nhập Telegram.' });
      return;
    }
    const entry = await ensureSessionEntry(token);
    if (!entry || !entry.authorized || !entry.user) {
      clearTgSessionCookie(req, res);
      res.status(401).json({ ok: false, error: 'Chưa đăng nhập Telegram.' });
      return;
    }
    setTgSessionCookie(req, res, token);
    res.json({ ok: true, token, user: entry.user });
  });

  app.post('/api/tg/logout', async (req, res) => {
    if (!verifyBgMutationCsrf(req, res)) return;
    await logoutSession(resolveTgToken(req));
    clearTgSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.post('/api/tg/game-session', async (req, res) => {
    if (!getBearerToken(req) && !verifyBgMutationCsrf(req, res)) return;
    try {
      const token = resolveTgToken(req);
      const botUsername =
        typeof req.body?.botUsername === 'string' && req.body.botUsername.trim()
          ? req.body.botUsername.trim()
          : 'rancutekiemtien_bot';
      const appShortName =
        typeof req.body?.appShortName === 'string' ? req.body.appShortName.trim() : 'app';

      const result = await requestGameSession(token || '', botUsername, appShortName);
      res.json({ ok: true, data: result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Không lấy được phiên Mini App.',
      });
    }
  });

  // --- Server-Side Game Scanner & CORS-Free Proxy Routes ---
  app.post('/api/game/scan', async (req, res) => {
    try {
      const pageUrl = typeof req.body?.pageUrl === 'string' ? req.body.pageUrl.trim() : '';
      const initData = typeof req.body?.initData === 'string' ? req.body.initData.trim() : '';
      const extraApiOrigin =
        typeof req.body?.extraApiOrigin === 'string' ? req.body.extraApiOrigin.trim() : '';

      if (!pageUrl) {
        res.status(400).json({ ok: false, error: 'Thiếu địa chỉ URL của trang game.' });
        return;
      }

      const result = await scanGameServerSide({ pageUrl, initData, extraApiOrigin });
      res.json({ ok: true, data: result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Quét game thất bại.',
      });
    }
  });

  app.post('/api/game/refresh-auth', async (req, res) => {
    try {
      const exchangeUrl =
        typeof req.body?.exchangeUrl === 'string' ? req.body.exchangeUrl.trim() : '';
      const pageOrigin =
        typeof req.body?.pageOrigin === 'string' ? req.body.pageOrigin.trim() : '';
      const initData = typeof req.body?.initData === 'string' ? req.body.initData.trim() : '';

      if (!exchangeUrl || !initData) {
        res.status(400).json({ ok: false, error: 'Thiếu thông tin đổi phiên xác thực.' });
        return;
      }

      const result = await refreshGameAuth({ exchangeUrl, pageOrigin, initData });
      res.json({ ok: true, data: result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Không làm mới được token xác thực.',
      });
    }
  });

  app.post('/api/game/request', async (req, res) => {
    try {
      const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
      const method = typeof req.body?.method === 'string' ? req.body.method.trim() : 'GET';
      const pageOrigin =
        typeof req.body?.pageOrigin === 'string' ? req.body.pageOrigin.trim() : '';
      const initData = typeof req.body?.initData === 'string' ? req.body.initData.trim() : '';
      const authMode = (
        typeof req.body?.authMode === 'string' ? req.body.authMode : 'tma'
      ) as AuthModeId;
      const contentType =
        req.body?.contentType === 'form' || req.body?.contentType === 'json'
          ? (req.body.contentType as 'json' | 'form')
          : undefined;
      const jwtToken = typeof req.body?.jwtToken === 'string' ? req.body.jwtToken : undefined;
      const cookieHeader =
        typeof req.body?.cookieHeader === 'string' ? req.body.cookieHeader : undefined;
      const body = typeof req.body?.body === 'string' ? req.body.body : undefined;
      const extraHeaders =
        req.body?.extraHeaders && typeof req.body.extraHeaders === 'object'
          ? (req.body.extraHeaders as Record<string, string>)
          : undefined;

      if (!url) {
        res.status(400).json({ ok: false, error: 'Thiếu URL endpoint cần gọi.' });
        return;
      }

      const result = await executeGameRequest({
        url,
        method,
        pageOrigin,
        initData,
        authMode,
        contentType,
        jwtToken,
        cookieHeader,
        body,
        extraHeaders,
      });

      res.json({ ok: true, data: result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Gọi API game thất bại.',
      });
    }
  });

  // --- Dò danh sách nhiệm vụ từ API (tab Video thường chỉ render bằng JS) ---
  app.post('/api/game/tasks/probe', async (req, res) => {
    try {
      const pageOrigin = typeof req.body?.pageOrigin === 'string' ? req.body.pageOrigin.trim() : '';
      const initData = typeof req.body?.initData === 'string' ? req.body.initData.trim() : '';
      const syncUrl = typeof req.body?.syncUrl === 'string' ? req.body.syncUrl.trim() : '';
      if (!pageOrigin || !initData || !syncUrl) {
        res.status(400).json({ ok: false, error: 'Thiếu phiên Mini App hoặc endpoint game.' });
        return;
      }

      const actions = Array.isArray(req.body?.actions)
        ? (req.body.actions as unknown[]).filter((a): a is string => typeof a === 'string')
        : [];
      const authMode = (
        typeof req.body?.authMode === 'string' ? req.body.authMode : 'form-init'
      ) as AuthModeId;

      const result = await probeTaskLists({
        pageOrigin,
        initData,
        syncUrl,
        authMode,
        jwtToken: typeof req.body?.jwtToken === 'string' ? req.body.jwtToken : undefined,
        cookieHeader:
          typeof req.body?.cookieHeader === 'string' ? req.body.cookieHeader : undefined,
        actions,
        execute: executeGameRequest,
      });

      res.json({ ok: true, data: result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Dò nhiệm vụ từ server thất bại.',
      });
    }
  });

  // --- Video / Rewarded-Ad Task Runner ---
  app.post('/api/game/video-task/run', async (req, res) => {
    try {
      const task = req.body?.task as VideoTaskDef | undefined;
      if (!task || task.taskId === null || task.taskId === undefined || task.taskId === '') {
        res.status(400).json({ ok: false, error: 'Thiếu taskId của nhiệm vụ video.' });
        return;
      }

      const pageOrigin = typeof req.body?.pageOrigin === 'string' ? req.body.pageOrigin.trim() : '';
      const initData = typeof req.body?.initData === 'string' ? req.body.initData.trim() : '';
      if (!pageOrigin || !initData) {
        res.status(400).json({ ok: false, error: 'Thiếu phiên Mini App (pageOrigin/initData).' });
        return;
      }

      const authMode = (
        typeof req.body?.authMode === 'string' ? req.body.authMode : 'form-init'
      ) as AuthModeId;
      const watchSecondsRaw = Number(req.body?.watchSeconds ?? 0);
      const watchSeconds = Number.isFinite(watchSecondsRaw)
        ? Math.min(90, Math.max(0, watchSecondsRaw))
        : 0;

      const result = await runVideoTask({
        task,
        pageOrigin,
        initData,
        authMode,
        jwtToken: typeof req.body?.jwtToken === 'string' ? req.body.jwtToken : undefined,
        cookieHeader:
          typeof req.body?.cookieHeader === 'string' ? req.body.cookieHeader : undefined,
        syncUrl: typeof req.body?.syncUrl === 'string' ? req.body.syncUrl : undefined,
        syncBody: typeof req.body?.syncBody === 'string' ? req.body.syncBody : undefined,
        adBlockId: typeof req.body?.adBlockId === 'string' ? req.body.adBlockId : undefined,
        watchSeconds,
        openAdLink: Boolean(req.body?.openAdLink),
        maxAttempts: Math.min(14, Math.max(1, Number(req.body?.maxAttempts) || 10)),
        execute: executeGameRequest,
      });

      res.json({ ok: true, data: result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Chạy nhiệm vụ video thất bại.',
      });
    }
  });

  // --- Vòng tự động: Ads 1-2 + mở khoá Bonus 3-4-5 ---
  app.post('/api/game/ads-cycle/run', async (req, res) => {
    try {
      const pageOrigin = typeof req.body?.pageOrigin === 'string' ? req.body.pageOrigin.trim() : '';
      const initData = typeof req.body?.initData === 'string' ? req.body.initData.trim() : '';
      const syncUrl = typeof req.body?.syncUrl === 'string' ? req.body.syncUrl.trim() : '';
      const syncBody = typeof req.body?.syncBody === 'string' ? req.body.syncBody.trim() : '';

      if (!pageOrigin || !initData || !syncUrl) {
        res.status(400).json({ ok: false, error: 'Thiếu phiên Mini App hoặc endpoint đồng bộ (sync).' });
        return;
      }

      if (!/^https?:\/\//i.test(pageOrigin) || !/^https?:\/\//i.test(syncUrl)) {
        res.status(400).json({ ok: false, error: 'Địa chỉ trang game hoặc endpoint sync không hợp lệ.' });
        return;
      }

      const tasks = sanitizeVideoTasks(req.body?.tasks);
      const candidates = sanitizeCandidates(req.body?.candidates);
      const discoveredActions = sanitizeStringList(req.body?.discoveredActions, 80, 80);
      const adBlockId =
        typeof req.body?.adBlockId === 'string' && req.body.adBlockId.trim()
          ? req.body.adBlockId.trim().slice(0, 64)
          : undefined;
      const gate = sanitizeGate(req.body?.gate);

      const authMode = (
        typeof req.body?.authMode === 'string' ? req.body.authMode : 'form-init'
      ) as AuthModeId;

      const watchSecondsRaw = Number(req.body?.watchSeconds ?? 0);
      const watchSeconds = Number.isFinite(watchSecondsRaw)
        ? Math.min(90, Math.max(0, watchSecondsRaw))
        : 0;
      const cyclesRaw = Number(req.body?.cycles ?? 12);
      const cycles = Number.isFinite(cyclesRaw) ? Math.min(20, Math.max(1, cyclesRaw)) : 12;

      const tgToken = resolveTgToken(req);

      const result = await runAdsCycle({
        pageOrigin,
        initData,
        authMode,
        jwtToken: typeof req.body?.jwtToken === 'string' ? req.body.jwtToken : undefined,
        cookieHeader:
          typeof req.body?.cookieHeader === 'string' ? req.body.cookieHeader : undefined,
        syncUrl,
        syncBody:
          syncBody || 'initData={{initDataUrl}}&startParam=&action=sync&sellAmount=0&taskId=0&url=&wallet=',
        tasks,
        candidates,
        discoveredActions,
        adBlockId,
        gate,
        cycles,
        watchSeconds,
        openAdLink: Boolean(req.body?.openAdLink),
        joinChannel: tgToken
          ? async (link: string) => joinTelegramChannel(tgToken, link)
          : undefined,
        execute: executeGameRequest,
      });

      res.json({ ok: true, data: result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Chạy vòng nhiệm vụ thất bại.',
      });
    }
  });

  // --- Server-Side Background Worker Routes (chạy nền kể cả khi thoát tab) ---
  app.get('/api/bg/status', (req, res) => {
    const key = resolveWorkerKey(req, res, false);
    const snapshot = getWorkerSnapshot(key);
    res.json({ ok: true, data: snapshot });
  });

  app.post('/api/bg/automation/start', (req, res) => {
    if (!verifyBgMutationCsrf(req, res)) return;
    try {
      const pageOrigin = typeof req.body?.pageOrigin === 'string' ? req.body.pageOrigin.trim() : '';
      const initData = typeof req.body?.initData === 'string' ? req.body.initData.trim() : '';
      if (!pageOrigin || !initData || !/^https?:\/\//i.test(pageOrigin)) {
        res.status(400).json({ ok: false, error: 'Thiếu phiên Mini App hợp lệ (pageOrigin/initData).' });
        return;
      }

      const syncUrl = typeof req.body?.syncUrl === 'string' ? req.body.syncUrl.trim() : '';
      if (syncUrl && !/^https?:\/\//i.test(syncUrl)) {
        res.status(400).json({ ok: false, error: 'Địa chỉ endpoint sync không hợp lệ.' });
        return;
      }

      const endpoints = sanitizeEndpoints(req.body?.endpoints);
      const videoTasks = sanitizeVideoTasks(req.body?.videoTasks);
      const candidates = sanitizeCandidates(req.body?.candidates);
      const discoveredActions = sanitizeStringList(req.body?.discoveredActions, 80, 80);
      const videoAutoInCycle = Boolean(req.body?.videoAutoInCycle);
      const adsCycleInAuto = Boolean(req.body?.adsCycleInAuto);

      if (endpoints.length === 0 && !videoAutoInCycle && !(adsCycleInAuto && syncUrl)) {
        res.status(400).json({
          ok: false,
          error: 'Chưa có đường dẫn API hoặc nhiệm vụ nào để chạy nền.',
        });
        return;
      }

      const rawTgToken = resolveTgToken(req);
      const validTgToken =
        rawTgToken && hasPersistedOrActiveSession(rawTgToken) ? rawTgToken : undefined;

      const intervalRaw = Number(req.body?.intervalMinutes ?? 5);
      const intervalMinutes = Number.isFinite(intervalRaw)
        ? Math.min(60, Math.max(1, Math.round(intervalRaw)))
        : 5;
      const watchRaw = Number(req.body?.watchSeconds ?? 0);
      const watchSeconds = Number.isFinite(watchRaw) ? Math.min(90, Math.max(0, watchRaw)) : 0;
      const adsCyclesRaw = Number(req.body?.adsCycles ?? 8);
      const adsCycles = Number.isFinite(adsCyclesRaw)
        ? Math.min(20, Math.max(1, Math.round(adsCyclesRaw)))
        : 8;

      const key = resolveWorkerKey(req, res, true)!;
      const snapshot = startBackgroundAutomation(key, {
        pageOrigin,
        initData,
        fetchedAt: typeof req.body?.fetchedAt === 'number' ? req.body.fetchedAt : Date.now(),
        authMode: (typeof req.body?.authMode === 'string' ? req.body.authMode : 'form-init') as AuthModeId,
        jwtToken: typeof req.body?.jwtToken === 'string' ? req.body.jwtToken : undefined,
        cookieHeader: typeof req.body?.cookieHeader === 'string' ? req.body.cookieHeader : undefined,
        jwtExchangeUrl:
          typeof req.body?.jwtExchangeUrl === 'string' && /^https?:\/\//i.test(req.body.jwtExchangeUrl)
            ? req.body.jwtExchangeUrl.trim()
            : undefined,
        tgToken: validTgToken,
        botUsername:
          typeof req.body?.botUsername === 'string' && req.body.botUsername.trim()
            ? req.body.botUsername.trim().slice(0, 64)
            : 'rancutekiemtien_bot',
        appShortName:
          typeof req.body?.appShortName === 'string'
            ? req.body.appShortName.trim().slice(0, 64)
            : 'app',
        autoRefreshSession: Boolean(req.body?.autoRefreshSession) && Boolean(validTgToken),
        intervalMinutes,
        endpoints,
        syncUrl: syncUrl || undefined,
        syncBody: typeof req.body?.syncBody === 'string' ? req.body.syncBody.slice(0, 2048) : undefined,
        videoAutoInCycle,
        adsCycleInAuto,
        videoTasks,
        candidates,
        discoveredActions,
        adBlockId:
          typeof req.body?.adBlockId === 'string' && req.body.adBlockId.trim()
            ? req.body.adBlockId.trim().slice(0, 64)
            : undefined,
        watchSeconds,
        openAdLink: Boolean(req.body?.openAdLink),
        gate: sanitizeGate(req.body?.gate),
        adsCycles,
      });

      res.json({ ok: true, workerToken: key, data: snapshot });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Không khởi động được tiến trình chạy nền.',
      });
    }
  });

  app.post('/api/bg/automation/run-once', (req, res) => {
    if (!verifyBgMutationCsrf(req, res)) return;
    try {
      const pageOrigin = typeof req.body?.pageOrigin === 'string' ? req.body.pageOrigin.trim() : '';
      const initData = typeof req.body?.initData === 'string' ? req.body.initData.trim() : '';
      if (!pageOrigin || !initData || !/^https?:\/\//i.test(pageOrigin)) {
        res.status(400).json({ ok: false, error: 'Thiếu phiên Mini App hợp lệ (pageOrigin/initData).' });
        return;
      }
      const syncUrl = typeof req.body?.syncUrl === 'string' ? req.body.syncUrl.trim() : '';
      if (syncUrl && !/^https?:\/\//i.test(syncUrl)) {
        res.status(400).json({ ok: false, error: 'Địa chỉ endpoint sync không hợp lệ.' });
        return;
      }

      const endpoints = sanitizeEndpoints(req.body?.endpoints);
      const videoTasks = sanitizeVideoTasks(req.body?.videoTasks);
      const candidates = sanitizeCandidates(req.body?.candidates);
      const discoveredActions = sanitizeStringList(req.body?.discoveredActions, 80, 80);
      const rawTgToken = resolveTgToken(req);
      const validTgToken =
        rawTgToken && hasPersistedOrActiveSession(rawTgToken) ? rawTgToken : undefined;

      const intervalRaw = Number(req.body?.intervalMinutes ?? 5);
      const intervalMinutes = Number.isFinite(intervalRaw)
        ? Math.min(60, Math.max(1, Math.round(intervalRaw)))
        : 5;
      const watchRaw = Number(req.body?.watchSeconds ?? 0);
      const watchSeconds = Number.isFinite(watchRaw) ? Math.min(90, Math.max(0, watchRaw)) : 0;
      const adsCyclesRaw = Number(req.body?.adsCycles ?? 8);
      const adsCycles = Number.isFinite(adsCyclesRaw)
        ? Math.min(20, Math.max(1, Math.round(adsCyclesRaw)))
        : 8;

      const key = resolveWorkerKey(req, res, true)!;
      const snapshot = runBackgroundAutomationOnce(key, {
        pageOrigin,
        initData,
        fetchedAt: typeof req.body?.fetchedAt === 'number' ? req.body.fetchedAt : Date.now(),
        authMode: (typeof req.body?.authMode === 'string' ? req.body.authMode : 'form-init') as AuthModeId,
        jwtToken: typeof req.body?.jwtToken === 'string' ? req.body.jwtToken : undefined,
        cookieHeader: typeof req.body?.cookieHeader === 'string' ? req.body.cookieHeader : undefined,
        jwtExchangeUrl:
          typeof req.body?.jwtExchangeUrl === 'string' && /^https?:\/\//i.test(req.body.jwtExchangeUrl)
            ? req.body.jwtExchangeUrl.trim()
            : undefined,
        tgToken: validTgToken,
        botUsername:
          typeof req.body?.botUsername === 'string' && req.body.botUsername.trim()
            ? req.body.botUsername.trim().slice(0, 64)
            : 'rancutekiemtien_bot',
        appShortName:
          typeof req.body?.appShortName === 'string'
            ? req.body.appShortName.trim().slice(0, 64)
            : 'app',
        autoRefreshSession: Boolean(req.body?.autoRefreshSession) && Boolean(validTgToken),
        intervalMinutes,
        endpoints,
        syncUrl: syncUrl || undefined,
        syncBody: typeof req.body?.syncBody === 'string' ? req.body.syncBody.slice(0, 2048) : undefined,
        videoAutoInCycle: Boolean(req.body?.videoAutoInCycle),
        adsCycleInAuto: Boolean(req.body?.adsCycleInAuto),
        videoTasks,
        candidates,
        discoveredActions,
        adBlockId:
          typeof req.body?.adBlockId === 'string' && req.body.adBlockId.trim()
            ? req.body.adBlockId.trim().slice(0, 64)
            : undefined,
        watchSeconds,
        openAdLink: Boolean(req.body?.openAdLink),
        gate: sanitizeGate(req.body?.gate),
        adsCycles,
      });

      res.json({ ok: true, workerToken: key, data: snapshot });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Không chạy được lượt tự động.',
      });
    }
  });

  app.post('/api/bg/automation/stop', (req, res) => {
    if (!verifyBgMutationCsrf(req, res)) return;
    const key = resolveWorkerKey(req, res, false);
    const snapshot = key ? stopBackgroundAutomation(key) : getWorkerSnapshot(undefined);
    res.json({ ok: true, data: snapshot });
  });

  app.post('/api/bg/ads-cycle/start', (req, res) => {
    if (!verifyBgMutationCsrf(req, res)) return;
    try {
      const pageOrigin = typeof req.body?.pageOrigin === 'string' ? req.body.pageOrigin.trim() : '';
      const initData = typeof req.body?.initData === 'string' ? req.body.initData.trim() : '';
      const syncUrl = typeof req.body?.syncUrl === 'string' ? req.body.syncUrl.trim() : '';
      const syncBody = typeof req.body?.syncBody === 'string' ? req.body.syncBody.trim() : '';

      if (!pageOrigin || !initData || !syncUrl) {
        res.status(400).json({
          ok: false,
          error: 'Thiếu phiên Mini App hoặc endpoint đồng bộ (sync).',
        });
        return;
      }

      if (!/^https?:\/\//i.test(pageOrigin) || !/^https?:\/\//i.test(syncUrl)) {
        res.status(400).json({
          ok: false,
          error: 'Địa chỉ trang game hoặc endpoint sync không hợp lệ.',
        });
        return;
      }

      const rawTgToken = resolveTgToken(req);
      const validTgToken =
        rawTgToken && hasPersistedOrActiveSession(rawTgToken) ? rawTgToken : undefined;

      const watchRaw = Number(req.body?.watchSeconds ?? 0);
      const watchSeconds = Number.isFinite(watchRaw) ? Math.min(90, Math.max(0, watchRaw)) : 0;
      const cyclesRaw = Number(req.body?.cycles ?? 12);
      const cycles = Number.isFinite(cyclesRaw) ? Math.min(20, Math.max(1, Math.round(cyclesRaw))) : 12;

      const key = resolveWorkerKey(req, res, true)!;
      const snapshot = startBackgroundAdsCycle(key, {
        pageOrigin,
        initData,
        authMode: (typeof req.body?.authMode === 'string' ? req.body.authMode : 'form-init') as AuthModeId,
        jwtToken: typeof req.body?.jwtToken === 'string' ? req.body.jwtToken : undefined,
        cookieHeader: typeof req.body?.cookieHeader === 'string' ? req.body.cookieHeader : undefined,
        tgToken: validTgToken,
        syncUrl,
        syncBody: syncBody ? syncBody.slice(0, 2048) : undefined,
        tasks: sanitizeVideoTasks(req.body?.tasks),
        candidates: sanitizeCandidates(req.body?.candidates),
        discoveredActions: sanitizeStringList(req.body?.discoveredActions, 80, 80),
        adBlockId:
          typeof req.body?.adBlockId === 'string' && req.body.adBlockId.trim()
            ? req.body.adBlockId.trim().slice(0, 64)
            : undefined,
        gate: sanitizeGate(req.body?.gate),
        cycles,
        watchSeconds,
        openAdLink: Boolean(req.body?.openAdLink),
      });

      res.json({ ok: true, workerToken: key, data: snapshot });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Không khởi chạy được vòng Ads + Bonus.',
      });
    }
  });

  app.post('/api/bg/ads-cycle/stop', (req, res) => {
    if (!verifyBgMutationCsrf(req, res)) return;
    const key = resolveWorkerKey(req, res, false);
    const snapshot = key ? stopBackgroundAdsCycle(key) : getWorkerSnapshot(undefined);
    res.json({ ok: true, data: snapshot });
  });

  app.post('/api/bg/logs/clear', (req, res) => {
    if (!verifyBgMutationCsrf(req, res)) return;
    const key = resolveWorkerKey(req, res, false);
    const snapshot = key ? clearBackgroundLogs(key) : getWorkerSnapshot(undefined);
    res.json({ ok: true, data: snapshot });
  });

  // --- Dedicated Bot #2: Lucky Money Tap Bot APIs ---
  const ALLOWED_TAP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'GET']);
  const ALLOWED_SYNC_METHODS = new Set(['GET', 'POST']);
  const ALLOWED_REFILL_METHODS = new Set(['POST', 'PUT', 'GET']);
  const ALLOWED_AUTH_MODES = new Set<AuthModeId>([
    'form-init',
    'jwt-bearer',
    'cookie',
    'tma',
    'x-tg-init-data',
    'x-init-data',
    'init-data-hdr',
    'bearer-init',
    'raw-auth',
    'query-init',
    'none',
  ]);

  const parseAuthMode = (raw: unknown): AuthModeId =>
    typeof raw === 'string' && ALLOWED_AUTH_MODES.has(raw as AuthModeId)
      ? (raw as AuthModeId)
      : 'tma';

  const sanitizeTapCandidates = (raw: unknown): TapEndpointCandidate[] => {
    if (!Array.isArray(raw)) return [];
    const out: TapEndpointCandidate[] = [];
    for (const item of raw.slice(0, 16)) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const url = typeof rec.url === 'string' ? rec.url.trim() : '';
      if (!url || !/^https?:\/\//i.test(url)) continue;
      const methodRaw = typeof rec.method === 'string' ? rec.method.toUpperCase() : 'POST';
      const method = (ALLOWED_TAP_METHODS.has(methodRaw) ? methodRaw : 'POST') as TapEndpointCandidate['method'];
      out.push({
        id: typeof rec.id === 'string' ? rec.id.slice(0, 160) : `${method}:${url}`,
        label: typeof rec.label === 'string' ? rec.label.slice(0, 120) : url,
        url,
        method,
        contentType: rec.contentType === 'form' ? 'form' : 'json',
        bodyTemplate: typeof rec.bodyTemplate === 'string' ? rec.bodyTemplate.slice(0, 2048) : '',
        role: rec.role === 'sync' || rec.role === 'refill' ? rec.role : 'tap',
        source: rec.source === 'js-trace' || rec.source === 'scan' ? rec.source : 'common',
        confidence: typeof rec.confidence === 'number' && Number.isFinite(rec.confidence) ? rec.confidence : 50,
      });
    }
    return out;
  };

  app.post('/api/lucky/scan', createRateLimiter(20), async (req, res) => {
    try {
      const pageUrl = typeof req.body?.pageUrl === 'string' ? req.body.pageUrl.trim() : '';
      const initData = typeof req.body?.initData === 'string' ? req.body.initData.trim() : '';
      const extraApiOrigin =
        typeof req.body?.extraApiOrigin === 'string' ? req.body.extraApiOrigin.trim() : undefined;

      if (!pageUrl || !/^https:\/\//i.test(pageUrl)) {
        res.status(400).json({ ok: false, error: 'Cần cung cấp URL HTTPS hợp lệ của Mini App Lucky Money.' });
        return;
      }

      const data = await scanTapGame({ pageUrl, initData, extraApiOrigin });
      res.json({ ok: true, data });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Không quét được API Tap của Lucky Money.',
      });
    }
  });

  app.post('/api/lucky/probe-tap', createRateLimiter(20), async (req, res) => {
    try {
      const pageOrigin = typeof req.body?.pageOrigin === 'string' ? req.body.pageOrigin.trim() : '';
      const initData = typeof req.body?.initData === 'string' ? req.body.initData.trim() : '';
      const candidates = sanitizeTapCandidates(req.body?.candidates);

      if (!pageOrigin || !/^https?:\/\//i.test(pageOrigin) || candidates.length === 0) {
        res.status(400).json({ ok: false, error: 'Thiếu pageOrigin hoặc danh sách ứng viên Tap để dò.' });
        return;
      }
      await assertSafeUrl(pageOrigin);
      for (const c of candidates) {
        await assertSafeUrl(c.url);
      }

      const data = await probeWorkingTapEndpoint({
        candidates,
        pageOrigin,
        initData,
        authMode: parseAuthMode(req.body?.authMode),
        jwtToken: typeof req.body?.jwtToken === 'string' ? req.body.jwtToken : undefined,
        cookieHeader: typeof req.body?.cookieHeader === 'string' ? req.body.cookieHeader : undefined,
        currentEnergy: typeof req.body?.currentEnergy === 'number' ? req.body.currentEnergy : null,
        previousBalance: typeof req.body?.previousBalance === 'number' ? req.body.previousBalance : null,
      });
      res.json({ ok: true, data });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Dò endpoint Tap thất bại.',
      });
    }
  });

  app.post('/api/lucky/tap-once', createRateLimiter(60), async (req, res) => {
    try {
      const pageOrigin = typeof req.body?.pageOrigin === 'string' ? req.body.pageOrigin.trim() : '';
      const initData = typeof req.body?.initData === 'string' ? req.body.initData.trim() : '';
      const tapUrl = typeof req.body?.tapUrl === 'string' ? req.body.tapUrl.trim() : '';

      if (!pageOrigin || !tapUrl || !/^https?:\/\//i.test(pageOrigin) || !/^https?:\/\//i.test(tapUrl)) {
        res.status(400).json({ ok: false, error: 'Thiếu phiên Mini App hoặc địa chỉ Tap URL hợp lệ.' });
        return;
      }
      await assertSafeUrl(pageOrigin);
      await assertSafeUrl(tapUrl);

      const methodRaw = typeof req.body?.tapMethod === 'string' ? req.body.tapMethod.toUpperCase() : 'POST';
      const tapMethod = (ALLOWED_TAP_METHODS.has(methodRaw) ? methodRaw : 'POST') as 'POST' | 'PUT' | 'PATCH' | 'GET';
      const tapsRaw = Number(req.body?.taps ?? 10);
      const taps = Number.isFinite(tapsRaw) ? Math.min(500, Math.max(1, Math.round(tapsRaw))) : 10;

      const data = await executeSingleTapBatch({
        tapUrl,
        tapMethod,
        tapContentType: req.body?.tapContentType === 'form' ? 'form' : 'json',
        tapBodyTemplate:
          typeof req.body?.tapBodyTemplate === 'string'
            ? req.body.tapBodyTemplate.slice(0, 2048)
            : '{"count": {{taps}}, "taps": {{taps}}, "availableTaps": {{energy}}, "timestamp": {{timestamp}}}',
        pageOrigin,
        initData,
        authMode: parseAuthMode(req.body?.authMode),
        jwtToken: typeof req.body?.jwtToken === 'string' ? req.body.jwtToken : undefined,
        cookieHeader: typeof req.body?.cookieHeader === 'string' ? req.body.cookieHeader : undefined,
        taps,
        currentEnergy: typeof req.body?.currentEnergy === 'number' ? req.body.currentEnergy : null,
        previousBalance: typeof req.body?.previousBalance === 'number' ? req.body.previousBalance : null,
      });

      res.json({ ok: true, data });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Gửi lệnh Tap thất bại.',
      });
    }
  });

  app.get('/api/lucky/bg/status', (req, res) => {
    const key = resolveWorkerKey(req, res, false);
    res.json({ ok: true, data: getTapWorkerSnapshot(key) });
  });

  app.post('/api/lucky/bg/start', async (req, res) => {
    if (!verifyBgMutationCsrf(req, res)) return;
    try {
      const pageOrigin = typeof req.body?.pageOrigin === 'string' ? req.body.pageOrigin.trim() : '';
      const initData = typeof req.body?.initData === 'string' ? req.body.initData.trim() : '';
      const tapUrl = typeof req.body?.tapUrl === 'string' ? req.body.tapUrl.trim() : '';

      if (!pageOrigin || !tapUrl || !/^https?:\/\//i.test(pageOrigin) || !/^https?:\/\//i.test(tapUrl)) {
        res.status(400).json({ ok: false, error: 'Thiếu phiên Mini App hoặc địa chỉ Tap URL hợp lệ.' });
        return;
      }

      const syncUrl = typeof req.body?.syncUrl === 'string' ? req.body.syncUrl.trim() : '';
      if (syncUrl && !/^https?:\/\//i.test(syncUrl)) {
        res.status(400).json({ ok: false, error: 'Địa chỉ Sync URL không hợp lệ.' });
        return;
      }
      const refillUrl = typeof req.body?.refillUrl === 'string' ? req.body.refillUrl.trim() : '';
      if (refillUrl && !/^https?:\/\//i.test(refillUrl)) {
        res.status(400).json({ ok: false, error: 'Địa chỉ Refill URL không hợp lệ.' });
        return;
      }

      await assertSafeUrl(pageOrigin);
      await assertSafeUrl(tapUrl);
      if (syncUrl) await assertSafeUrl(syncUrl);
      if (refillUrl) await assertSafeUrl(refillUrl);
      const rawJwtExchange =
        typeof req.body?.jwtExchangeUrl === 'string' && /^https?:\/\//i.test(req.body.jwtExchangeUrl)
          ? req.body.jwtExchangeUrl.trim()
          : undefined;
      if (rawJwtExchange) await assertSafeUrl(rawJwtExchange);

      const rawTgToken = resolveTgToken(req);
      const validTgToken =
        rawTgToken && hasPersistedOrActiveSession(rawTgToken) ? rawTgToken : undefined;

      const tapMethodRaw = typeof req.body?.tapMethod === 'string' ? req.body.tapMethod.toUpperCase() : 'POST';
      const tapMethod = (ALLOWED_TAP_METHODS.has(tapMethodRaw) ? tapMethodRaw : 'POST') as
        | 'POST'
        | 'PUT'
        | 'PATCH'
        | 'GET';
      const syncMethodRaw = typeof req.body?.syncMethod === 'string' ? req.body.syncMethod.toUpperCase() : 'GET';
      const syncMethod = (ALLOWED_SYNC_METHODS.has(syncMethodRaw) ? syncMethodRaw : 'GET') as 'GET' | 'POST';
      const refillMethodRaw = typeof req.body?.refillMethod === 'string' ? req.body.refillMethod.toUpperCase() : 'POST';
      const refillMethod = (ALLOWED_REFILL_METHODS.has(refillMethodRaw) ? refillMethodRaw : 'POST') as
        | 'POST'
        | 'PUT'
        | 'GET';

      const tapsPerBatchRaw = Number(req.body?.tapsPerBatch ?? 10);
      const tapsPerBatch = Number.isFinite(tapsPerBatchRaw)
        ? Math.min(500, Math.max(1, Math.round(tapsPerBatchRaw)))
        : 10;
      const delayMsRaw = Number(req.body?.delayMs ?? 2500);
      const delayMs = Number.isFinite(delayMsRaw)
        ? Math.min(60_000, Math.max(500, Math.round(delayMsRaw)))
        : 2500;
      const minEnergyRaw = Number(req.body?.minEnergy ?? 20);
      const minEnergy = Number.isFinite(minEnergyRaw)
        ? Math.min(100_000, Math.max(0, Math.round(minEnergyRaw)))
        : 20;
      const restSecondsRaw = Number(req.body?.restSeconds ?? 60);
      const restSeconds = Number.isFinite(restSecondsRaw)
        ? Math.min(600, Math.max(5, Math.round(restSecondsRaw)))
        : 60;

      const rawBot =
        typeof req.body?.botUsername === 'string' && req.body.botUsername.trim()
          ? req.body.botUsername.trim().replace(/^@+/, '').slice(0, 64)
          : 'EarnMoneywithLuckyMoney_bot';
      const botUsername = /^[a-zA-Z0-9_]{3,64}$/.test(rawBot)
        ? rawBot
        : 'EarnMoneywithLuckyMoney_bot';

      const rawShort = typeof req.body?.appShortName === 'string' ? req.body.appShortName.trim().slice(0, 64) : '';
      const appShortName = /^[a-zA-Z0-9_-]{1,64}$/.test(rawShort) ? rawShort : '';

      const rawTelemetry = req.body?.initialTelemetry;
      let initialTelemetry: TapTelemetry | undefined;
      if (rawTelemetry && typeof rawTelemetry === 'object') {
        const t = rawTelemetry as Record<string, unknown>;
        initialTelemetry = {
          balance: typeof t.balance === 'number' && Number.isFinite(t.balance) ? t.balance : null,
          balanceKey: typeof t.balanceKey === 'string' ? t.balanceKey.slice(0, 40) : undefined,
          energy: typeof t.energy === 'number' && Number.isFinite(t.energy) ? t.energy : null,
          maxEnergy: typeof t.maxEnergy === 'number' && Number.isFinite(t.maxEnergy) ? t.maxEnergy : null,
          earnPerTap: typeof t.earnPerTap === 'number' && Number.isFinite(t.earnPerTap) ? t.earnPerTap : null,
          regenPerSec: typeof t.regenPerSec === 'number' && Number.isFinite(t.regenPerSec) ? t.regenPerSec : null,
          refillsLeft: typeof t.refillsLeft === 'number' && Number.isFinite(t.refillsLeft) ? t.refillsLeft : null,
        };
      }

      const key = resolveWorkerKey(req, res, true)!;
      const snapshot = startTapWorker(
        key,
        {
          botUsername,
          appShortName,
          pageOrigin,
          initData,
          fetchedAt: typeof req.body?.fetchedAt === 'number' ? req.body.fetchedAt : Date.now(),
          authMode: parseAuthMode(req.body?.authMode),
          jwtToken: typeof req.body?.jwtToken === 'string' ? req.body.jwtToken : undefined,
          cookieHeader: typeof req.body?.cookieHeader === 'string' ? req.body.cookieHeader : undefined,
          jwtExchangeUrl:
            typeof req.body?.jwtExchangeUrl === 'string' && /^https?:\/\//i.test(req.body.jwtExchangeUrl)
              ? req.body.jwtExchangeUrl.trim()
              : undefined,
          tgToken: validTgToken,
          autoRefreshSession: Boolean(req.body?.autoRefreshSession) && Boolean(validTgToken),
          tapUrl,
          tapMethod,
          tapContentType: req.body?.tapContentType === 'form' ? 'form' : 'json',
          tapBodyTemplate:
            typeof req.body?.tapBodyTemplate === 'string'
              ? req.body.tapBodyTemplate.slice(0, 2048)
              : '{"count": {{taps}}, "taps": {{taps}}, "availableTaps": {{energy}}, "timestamp": {{timestamp}}}',
          syncUrl: syncUrl || undefined,
          syncMethod,
          syncContentType: req.body?.syncContentType === 'form' ? 'form' : 'json',
          syncBody: typeof req.body?.syncBody === 'string' ? req.body.syncBody.slice(0, 2048) : undefined,
          refillUrl: refillUrl || undefined,
          refillMethod,
          refillContentType: req.body?.refillContentType === 'form' ? 'form' : 'json',
          refillBody: typeof req.body?.refillBody === 'string' ? req.body.refillBody.slice(0, 2048) : undefined,
          autoRefill: Boolean(req.body?.autoRefill),
          tapsPerBatch,
          delayMs,
          minEnergy,
          restSeconds,
        },
        initialTelemetry,
      );

      res.json({ ok: true, workerToken: key, data: snapshot });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Không khởi động được Auto Tap chạy nền.',
      });
    }
  });

  app.post('/api/lucky/bg/stop', (req, res) => {
    if (!verifyBgMutationCsrf(req, res)) return;
    const key = resolveWorkerKey(req, res, false);
    const snapshot = key ? stopTapWorker(key) : getTapWorkerSnapshot(undefined);
    res.json({ ok: true, data: snapshot });
  });

  app.post('/api/lucky/bg/logs/clear', (req, res) => {
    if (!verifyBgMutationCsrf(req, res)) return;
    const key = resolveWorkerKey(req, res, false);
    const snapshot = key ? clearTapWorkerLogs(key) : getTapWorkerSnapshot(undefined);
    res.json({ ok: true, data: snapshot });
  });

  app.get('/api/download-source', (_req, res) => {
    const zipPath = path.resolve(__dirname, 'public', 'rancute-auto-source.zip');
    if (!fs.existsSync(zipPath)) {
      res.status(404).json({ ok: false, error: 'Chưa có file zip mã nguồn.' });
      return;
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="rancute-auto-source.zip"');
    res.sendFile(zipPath);
  });

  // --- Vite Dev Middleware or Static Production Build ---
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = fs.existsSync(path.join(__dirname, 'index.html'))
      ? __dirname
      : path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
