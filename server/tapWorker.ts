import {
  executeGameRequest,
  refreshGameAuth,
  type AuthModeId,
} from './gameScanner.ts';
import { requestGameSession } from './telegramService.ts';
import { loadEncryptedJson, saveEncryptedJson } from './secureStore.ts';
import {
  executeSingleTapBatch,
  extractTapTelemetry,
  mergeTelemetry,
  type TapTelemetry,
} from './tapEngine.ts';

export type TapLogLevel = 'info' | 'success' | 'warn' | 'error';

export interface TapActivityLog {
  id: string;
  timestamp: number;
  level: TapLogLevel;
  message: string;
  detail?: string;
}

export interface TapWorkerConfig {
  botUsername: string;
  appShortName: string;
  pageOrigin: string;
  initData: string;
  fetchedAt: number;
  authMode: AuthModeId;
  jwtToken?: string;
  cookieHeader?: string;
  jwtExchangeUrl?: string;
  tgToken?: string;
  autoRefreshSession: boolean;

  tapUrl: string;
  tapMethod: 'POST' | 'PUT' | 'PATCH' | 'GET';
  tapContentType: 'json' | 'form';
  tapBodyTemplate: string;

  syncUrl?: string;
  syncMethod?: 'GET' | 'POST';
  syncContentType?: 'json' | 'form';
  syncBody?: string;

  refillUrl?: string;
  refillMethod?: 'POST' | 'PUT' | 'GET';
  refillContentType?: 'json' | 'form';
  refillBody?: string;
  autoRefill: boolean;

  tapsPerBatch: number;
  delayMs: number;
  minEnergy: number;
  restSeconds: number;
}

export interface TapWorkerSnapshot {
  hasWorker: boolean;
  running: boolean;
  status: 'idle' | 'tapping' | 'resting' | 'stopping';
  botUsername: string;
  pageOrigin: string;
  tapUrl: string;
  startedAt: number | null;
  restingUntil: number | null;
  lastTapAt: number | null;
  telemetry: TapTelemetry;
  stats: {
    batchesSent: number;
    totalTaps: number;
    totalEarned: number;
    successCount: number;
    errorCount: number;
    refillsUsed: number;
  };
  configSummary: {
    tapsPerBatch: number;
    delayMs: number;
    minEnergy: number;
    restSeconds: number;
    autoRefill: boolean;
    autoRefreshSession: boolean;
  };
  logs: TapActivityLog[];
  updatedAt: number;
}

interface TapWorkerState {
  key: string;
  runId: number;
  config: TapWorkerConfig | null;
  running: boolean;
  stopRequested: boolean;
  status: 'idle' | 'tapping' | 'resting' | 'stopping';
  startedAt: number | null;
  restingUntil: number | null;
  lastTapAt: number | null;
  telemetry: TapTelemetry;
  stats: {
    batchesSent: number;
    totalTaps: number;
    totalEarned: number;
    successCount: number;
    errorCount: number;
    refillsUsed: number;
  };
  logs: TapActivityLog[];
  updatedAt: number;
  expiresAt: number;
}

const WORKER_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_WORKERS = 50;
const MAX_LOGS = 200;
const MAX_CONSECUTIVE_ERRORS = 8;
const TAP_PERSIST_FILENAME = 'tap-workers.enc';

interface PersistedTapWorker {
  key: string;
  config: TapWorkerConfig;
  startedAt: number;
  telemetry: TapTelemetry;
  stats: TapWorkerState['stats'];
}

const tapWorkers = new Map<string, TapWorkerState>();

function flushPersistedTapWorkers(): void {
  const out: PersistedTapWorker[] = [];
  for (const w of tapWorkers.values()) {
    if (w.running && !w.stopRequested && w.config) {
      out.push({
        key: w.key,
        config: w.config,
        startedAt: w.startedAt || Date.now(),
        telemetry: w.telemetry,
        stats: { ...w.stats },
      });
    }
  }
  saveEncryptedJson(TAP_PERSIST_FILENAME, out);
}

function emptyTelemetry(): TapTelemetry {
  return {
    balance: null,
    energy: null,
    maxEnergy: null,
    earnPerTap: null,
    regenPerSec: null,
    refillsLeft: null,
  };
}

function createEmptyWorker(key: string): TapWorkerState {
  const now = Date.now();
  return {
    key,
    runId: 0,
    config: null,
    running: false,
    stopRequested: false,
    status: 'idle',
    startedAt: null,
    restingUntil: null,
    lastTapAt: null,
    telemetry: emptyTelemetry(),
    stats: {
      batchesSent: 0,
      totalTaps: 0,
      totalEarned: 0,
      successCount: 0,
      errorCount: 0,
      refillsUsed: 0,
    },
    logs: [],
    updatedAt: now,
    expiresAt: now + WORKER_TTL_MS,
  };
}

function touchWorker(w: TapWorkerState): void {
  const now = Date.now();
  w.updatedAt = now;
  w.expiresAt = now + WORKER_TTL_MS;
}

function getOrCreateWorker(key: string): TapWorkerState {
  const existing = tapWorkers.get(key);
  if (existing) {
    touchWorker(existing);
    return existing;
  }
  if (tapWorkers.size >= MAX_WORKERS) {
    let oldestKey: string | null = null;
    let oldestAt = Infinity;
    for (const [k, v] of tapWorkers.entries()) {
      if (!v.running && v.updatedAt < oldestAt) {
        oldestAt = v.updatedAt;
        oldestKey = k;
      }
    }
    if (oldestKey) tapWorkers.delete(oldestKey);
  }
  const fresh = createEmptyWorker(key);
  tapWorkers.set(key, fresh);
  return fresh;
}

function pushTapLog(
  w: TapWorkerState,
  level: TapLogLevel,
  message: string,
  detail?: string,
): void {
  w.logs.unshift({
    id: `tap-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: Date.now(),
    level,
    message,
    detail: detail ? detail.slice(0, 320) : undefined,
  });
  if (w.logs.length > MAX_LOGS) {
    w.logs.length = MAX_LOGS;
  }
  touchWorker(w);
}

async function interruptibleSleep(ms: number, shouldStop: () => boolean): Promise<void> {
  if (ms <= 0) return;
  const endAt = Date.now() + ms;
  while (Date.now() < endAt) {
    if (shouldStop()) return;
    const step = Math.min(300, endAt - Date.now());
    await new Promise<void>((resolve) => setTimeout(resolve, step));
  }
}

function buildSnapshot(w: TapWorkerState | undefined): TapWorkerSnapshot {
  if (!w) {
    return {
      hasWorker: false,
      running: false,
      status: 'idle',
      botUsername: 'EarnMoneywithLuckyMoney_bot',
      pageOrigin: '',
      tapUrl: '',
      startedAt: null,
      restingUntil: null,
      lastTapAt: null,
      telemetry: emptyTelemetry(),
      stats: {
        batchesSent: 0,
        totalTaps: 0,
        totalEarned: 0,
        successCount: 0,
        errorCount: 0,
        refillsUsed: 0,
      },
      configSummary: {
        tapsPerBatch: 10,
        delayMs: 2500,
        minEnergy: 20,
        restSeconds: 60,
        autoRefill: true,
        autoRefreshSession: true,
      },
      logs: [],
      updatedAt: Date.now(),
    };
  }

  return {
    hasWorker: Boolean(w.config || w.logs.length > 0),
    running: w.running,
    status: w.status,
    botUsername: w.config?.botUsername || 'EarnMoneywithLuckyMoney_bot',
    pageOrigin: w.config?.pageOrigin || '',
    tapUrl: w.config?.tapUrl || '',
    startedAt: w.startedAt,
    restingUntil: w.restingUntil,
    lastTapAt: w.lastTapAt,
    telemetry: { ...w.telemetry },
    stats: { ...w.stats },
    configSummary: {
      tapsPerBatch: w.config?.tapsPerBatch ?? 10,
      delayMs: w.config?.delayMs ?? 2500,
      minEnergy: w.config?.minEnergy ?? 20,
      restSeconds: w.config?.restSeconds ?? 60,
      autoRefill: w.config?.autoRefill ?? true,
      autoRefreshSession: w.config?.autoRefreshSession ?? true,
    },
    logs: w.logs.slice(0, 120),
    updatedAt: w.updatedAt,
  };
}

async function syncStateOnce(w: TapWorkerState): Promise<boolean> {
  const cfg = w.config;
  if (!cfg || !cfg.syncUrl) return false;
  try {
    const res = await executeGameRequest({
      url: cfg.syncUrl,
      method: cfg.syncMethod || 'GET',
      pageOrigin: cfg.pageOrigin,
      initData: cfg.initData,
      authMode: cfg.authMode,
      contentType: cfg.syncContentType || 'json',
      jwtToken: cfg.jwtToken,
      cookieHeader: cfg.cookieHeader,
      body: cfg.syncMethod === 'POST' ? cfg.syncBody : undefined,
    });
    if (res.ok && res.isJson) {
      w.telemetry = mergeTelemetry(w.telemetry, extractTapTelemetry(res.json));
      touchWorker(w);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function refreshSessionIfNeeded(w: TapWorkerState, force = false): Promise<boolean> {
  const cfg = w.config;
  if (!cfg || !cfg.autoRefreshSession || !cfg.tgToken) return false;
  const ageMin = (Date.now() - cfg.fetchedAt) / 60_000;
  if (!force && ageMin < 45) return false;

  try {
    pushTapLog(w, 'info', `Đang tự làm mới phiên Mini App @${cfg.botUsername}…`);
    const fresh = await requestGameSession(cfg.tgToken, cfg.botUsername, cfg.appShortName);
    cfg.initData = fresh.initData;
    cfg.pageOrigin = fresh.pageOrigin;
    cfg.fetchedAt = fresh.fetchedAt;

    if (cfg.jwtExchangeUrl && (cfg.authMode === 'jwt-bearer' || cfg.authMode === 'cookie')) {
      const refreshed = await refreshGameAuth({
        exchangeUrl: cfg.jwtExchangeUrl,
        pageOrigin: cfg.pageOrigin,
        initData: cfg.initData,
      });
      if (refreshed.jwtToken) cfg.jwtToken = refreshed.jwtToken;
      if (refreshed.cookieHeader) cfg.cookieHeader = refreshed.cookieHeader;
    }
    pushTapLog(w, 'success', 'Làm mới phiên Lucky Money thành công.');
    return true;
  } catch (err) {
    pushTapLog(
      w,
      'warn',
      'Không làm mới được phiên Telegram (sẽ tiếp tục dùng phiên hiện tại).',
      err instanceof Error ? err.message : undefined,
    );
    return false;
  }
}

async function tryEnergyRefill(w: TapWorkerState): Promise<boolean> {
  const cfg = w.config;
  if (!cfg || !cfg.autoRefill || !cfg.refillUrl) return false;
  try {
    const res = await executeGameRequest({
      url: cfg.refillUrl,
      method: cfg.refillMethod || 'POST',
      pageOrigin: cfg.pageOrigin,
      initData: cfg.initData,
      authMode: cfg.authMode,
      contentType: cfg.refillContentType || 'json',
      jwtToken: cfg.jwtToken,
      cookieHeader: cfg.cookieHeader,
      body: cfg.refillBody || (cfg.refillContentType === 'form' ? 'initData={{initDataUrl}}&action=refill_energy' : '{}'),
    });
    if (res.ok && res.appOk) {
      w.stats.refillsUsed += 1;
      if (res.isJson) {
        w.telemetry = mergeTelemetry(w.telemetry, extractTapTelemetry(res.json));
      }
      pushTapLog(
        w,
        'success',
        'Đã dùng hồi đầy năng lượng (Full Energy).',
        res.appMessage || res.textPreview.slice(0, 140),
      );
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function runTapLoop(w: TapWorkerState, myRunId: number): Promise<void> {
  const cfg = w.config;
  if (!cfg) return;
  const shouldAbort = () => w.stopRequested || w.runId !== myRunId;

  let consecutiveErrors = 0;

  if (cfg.syncUrl) {
    const synced = await syncStateOnce(w);
    if (synced && !shouldAbort()) {
      pushTapLog(
        w,
        'info',
        `Đồng bộ đầu phiên: số dư ${w.telemetry.balance ?? '—'} · năng lượng ${w.telemetry.energy ?? '—'}/${w.telemetry.maxEnergy ?? '—'}.`,
      );
    }
  }

  while (!shouldAbort()) {
    await refreshSessionIfNeeded(w, false);
    if (shouldAbort()) break;

    // Check energy threshold before tapping
    if (w.telemetry.energy !== null && w.telemetry.energy <= cfg.minEnergy) {
      const refilled = await tryEnergyRefill(w);
      if (!refilled) {
        const restMs = Math.max(5_000, cfg.restSeconds * 1000);
        w.status = 'resting';
        w.restingUntil = Date.now() + restMs;
        pushTapLog(
          w,
          'info',
          `Năng lượng thấp (${w.telemetry.energy}/${w.telemetry.maxEnergy ?? '?'}). Tạm nghỉ ${cfg.restSeconds}s để hồi năng lượng…`,
        );
        await interruptibleSleep(restMs, shouldAbort);
        w.restingUntil = null;
        if (shouldAbort()) break;

        w.status = 'tapping';
        if (cfg.syncUrl) {
          await syncStateOnce(w);
        } else if (w.telemetry.maxEnergy !== null) {
          // Estimate energy regen when no sync endpoint exists
          const regen = (w.telemetry.regenPerSec ?? 1) * cfg.restSeconds;
          w.telemetry.energy = Math.min(w.telemetry.maxEnergy, (w.telemetry.energy ?? 0) + regen);
        } else {
          w.telemetry.energy = null;
        }
        continue;
      }
    }

    // Clamp batch taps to available energy above minEnergy
    const availableAboveMin =
      w.telemetry.energy !== null ? Math.max(1, Math.floor(w.telemetry.energy - cfg.minEnergy)) : cfg.tapsPerBatch;
    const tapsToSend = Math.min(cfg.tapsPerBatch, availableAboveMin);

    w.status = 'tapping';
    try {
      const prevBal = w.telemetry.balance;
      const result = await executeSingleTapBatch({
        tapUrl: cfg.tapUrl,
        tapMethod: cfg.tapMethod,
        tapContentType: cfg.tapContentType,
        tapBodyTemplate: cfg.tapBodyTemplate,
        pageOrigin: cfg.pageOrigin,
        initData: cfg.initData,
        authMode: cfg.authMode,
        jwtToken: cfg.jwtToken,
        cookieHeader: cfg.cookieHeader,
        taps: tapsToSend,
        currentEnergy: w.telemetry.energy,
        previousBalance: prevBal,
      });

      w.lastTapAt = Date.now();
      w.stats.batchesSent += 1;
      w.telemetry = mergeTelemetry(w.telemetry, result.telemetry);

      if (result.ok) {
        consecutiveErrors = 0;
        w.stats.successCount += 1;
        w.stats.totalTaps += result.tapsSent;
        if (result.earnedDelta !== null && result.earnedDelta > 0) {
          w.stats.totalEarned = Number((w.stats.totalEarned + result.earnedDelta).toFixed(4));
        }

        const balStr = w.telemetry.balance !== null ? `Số dư: ${w.telemetry.balance}` : '';
        const engStr =
          w.telemetry.energy !== null
            ? `Năng lượng: ${w.telemetry.energy}${w.telemetry.maxEnergy ? `/${w.telemetry.maxEnergy}` : ''}`
            : '';
        const deltaStr =
          result.earnedDelta !== null && result.earnedDelta > 0 ? ` (+${result.earnedDelta})` : '';
        const summary = [balStr, engStr].filter(Boolean).join(' · ');

        pushTapLog(
          w,
          'success',
          `Tap x${result.tapsSent}${deltaStr} · HTTP ${result.status} (${result.durationMs}ms)`,
          summary || result.preview,
        );
      } else if (result.energyDepleted) {
        consecutiveErrors = 0;
        w.telemetry.energy = 0;
        const restMs = Math.max(5_000, cfg.restSeconds * 1000);
        w.status = 'resting';
        w.restingUntil = Date.now() + restMs;
        pushTapLog(
          w,
          'warn',
          `Server báo hết năng lượng — tự tạm nghỉ ${cfg.restSeconds}s để hồi.`,
          result.message,
        );
        await interruptibleSleep(restMs, shouldAbort);
        w.restingUntil = null;
        if (cfg.syncUrl && !shouldAbort()) {
          await syncStateOnce(w);
        }
        continue;
      } else if (result.authExpired) {
        consecutiveErrors += 1;
        w.stats.errorCount += 1;
        pushTapLog(
          w,
          'warn',
          `Phiên đăng nhập game hết hạn (HTTP ${result.status}) — đang thử làm mới…`,
          result.message,
        );
        const refreshed = await refreshSessionIfNeeded(w, true);
        if (!refreshed && consecutiveErrors >= 3) {
          pushTapLog(
            w,
            'error',
            'Dừng Auto Tap vì phiên game hết hạn và không thể tự làm mới. Hãy bấm Lấy phiên mới.',
          );
          break;
        }
      } else if (result.rateLimited) {
        consecutiveErrors += 1;
        w.stats.errorCount += 1;
        const backoffSec = Math.min(30, 5 + consecutiveErrors * 3);
        w.status = 'resting';
        w.restingUntil = Date.now() + backoffSec * 1000;
        pushTapLog(
          w,
          'warn',
          `Server giới hạn tốc độ (HTTP ${result.status}) — giảm tốc, nghỉ ${backoffSec}s.`,
          result.message,
        );
        await interruptibleSleep(backoffSec * 1000, shouldAbort);
        w.restingUntil = null;
        continue;
      } else {
        consecutiveErrors += 1;
        w.stats.errorCount += 1;
        pushTapLog(
          w,
          'error',
          `Tap x${result.tapsSent} lỗi (HTTP ${result.status || 'ERR'})`,
          `${result.message}${result.preview ? ` · ${result.preview.slice(0, 140)}` : ''}`,
        );
      }

      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        pushTapLog(
          w,
          'error',
          `Tự dừng Auto Tap sau ${MAX_CONSECUTIVE_ERRORS} lỗi liên tiếp. Kiểm tra lại Tap URL / Body Template rồi chạy lại.`,
        );
        break;
      }
    } catch (err) {
      consecutiveErrors += 1;
      w.stats.errorCount += 1;
      pushTapLog(
        w,
        'error',
        'Lỗi khi gửi lệnh Tap',
        err instanceof Error ? err.message : undefined,
      );
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        pushTapLog(
          w,
          'error',
          `Tự dừng Auto Tap sau ${MAX_CONSECUTIVE_ERRORS} lỗi liên tiếp.`,
        );
        break;
      }
    }

    // Small human-like jitter (+/- 15%) around delayMs
    const jitter = Math.round(cfg.delayMs * (0.9 + Math.random() * 0.25));
    await interruptibleSleep(Math.max(500, jitter), shouldAbort);
  }

  if (w.runId === myRunId) {
    w.running = false;
    w.stopRequested = false;
    w.status = 'idle';
    w.restingUntil = null;
    pushTapLog(w, 'info', 'Đã dừng Auto Tap chạy nền cho Lucky Money.');
    flushPersistedTapWorkers();
  }
}

export function startTapWorker(
  key: string,
  config: TapWorkerConfig,
  initialTelemetry?: TapTelemetry,
): TapWorkerSnapshot {
  const w = getOrCreateWorker(key);
  w.runId += 1;
  const myRunId = w.runId;
  w.config = config;
  if (initialTelemetry) {
    w.telemetry = mergeTelemetry(w.telemetry, initialTelemetry);
  }

  w.running = true;
  w.status = 'tapping';
  w.startedAt = Date.now();
  w.restingUntil = null;
  w.stopRequested = false;

  pushTapLog(
    w,
    'info',
    `Khởi động Auto Tap chạy nền 24/7 cho @${config.botUsername} (${config.tapsPerBatch} tap/lần · mỗi ${(config.delayMs / 1000).toFixed(1)}s).`,
    `Tap URL: ${config.tapUrl}`,
  );

  flushPersistedTapWorkers();
  void runTapLoop(w, myRunId);
  return buildSnapshot(w);
}

export function stopTapWorker(key: string): TapWorkerSnapshot {
  const w = tapWorkers.get(key);
  if (!w) return buildSnapshot(undefined);
  if (w.running) {
    w.stopRequested = true;
    w.status = 'stopping';
    pushTapLog(w, 'info', 'Đang dừng Auto Tap theo yêu cầu…');
    flushPersistedTapWorkers();
  }
  return buildSnapshot(w);
}

export function getTapWorkerSnapshot(key: string | undefined): TapWorkerSnapshot {
  if (!key) return buildSnapshot(undefined);
  const w = tapWorkers.get(key);
  if (w) touchWorker(w);
  return buildSnapshot(w);
}

export function clearTapWorkerLogs(key: string): TapWorkerSnapshot {
  const w = tapWorkers.get(key);
  if (!w) return buildSnapshot(undefined);
  w.logs = [];
  touchWorker(w);
  return buildSnapshot(w);
}

export function getTapHealth(): { activeTapWorkers: number } {
  let activeTapWorkers = 0;
  for (const w of tapWorkers.values()) {
    if (w.running) activeTapWorkers += 1;
  }
  return { activeTapWorkers };
}

function restorePersistedTapWorkersOnBoot(): void {
  const saved = loadEncryptedJson<PersistedTapWorker[]>(TAP_PERSIST_FILENAME);
  if (!Array.isArray(saved) || saved.length === 0) return;
  for (const rec of saved.slice(0, MAX_WORKERS)) {
    if (!rec || !/^[a-f0-9]{64}$/.test(rec.key) || !rec.config) continue;
    const w = getOrCreateWorker(rec.key);
    w.runId += 1;
    const myRunId = w.runId;
    w.config = rec.config;
    w.startedAt = rec.startedAt || Date.now();
    w.telemetry = rec.telemetry || emptyTelemetry();
    w.stats = rec.stats || w.stats;
    w.running = true;
    w.status = 'tapping';
    w.stopRequested = false;
    pushTapLog(w, 'info', 'Máy chủ vừa khởi động lại — tự động tiếp tục Auto Tap chạy nền.');
    setTimeout(() => {
      if (w.running && w.runId === myRunId) {
        void runTapLoop(w, myRunId);
      }
    }, 3000);
  }
}

restorePersistedTapWorkersOnBoot();

// Cleanup expired idle tap workers
setInterval(() => {
  const now = Date.now();
  for (const [key, w] of tapWorkers.entries()) {
    if (!w.running && now > w.expiresAt) {
      tapWorkers.delete(key);
    }
  }
}, 15 * 60 * 1000).unref();
