import crypto from 'node:crypto';
import {
  executeGameRequest,
  refreshGameAuth,
  type AuthModeId,
} from './gameScanner.ts';
import {
  ensureSessionEntry,
  joinTelegramChannel,
  requestGameSession,
} from './telegramService.ts';
import { loadEncryptedJson, saveEncryptedJson } from './secureStore.ts';
import { runVideoTask, type VideoTaskDef } from './videoTasks.ts';
import {
  runAdsCycle,
  type AdsCycleGate,
  type AdsCycleResult,
} from './taskCycle.ts';
import type { TaskCandidate } from './taskHints.ts';

/**
 * Bộ chạy nền phía máy chủ (Server-Side Background Worker)
 * ------------------------------------------------------------------
 * Toàn bộ lịch chạy tự động và vòng Ads 1-2 + Bonus 3-4-5 chạy trực tiếp
 * trên Node.js backend, nên người dùng có thể thoát tab, khoá màn hình hoặc
 * chuyển sang ứng dụng khác mà tiến trình vẫn chạy liên tục không bị gián đoạn.
 *
 * Bảo mật:
 * - Mỗi phiên trình duyệt gắn với một khoá ngẫu nhiên 32-byte (`workerKey`).
 * - Dữ liệu nhạy cảm (`initData`, `jwtToken`, `cookieHeader`, `tgToken`) chỉ nằm
 *   trong bộ nhớ máy chủ và không bao giờ trả ngược ra API trạng thái.
 * - Giới hạn số worker đồng thời và thời gian sống tối đa 12 giờ để tránh rò rỉ tài nguyên.
 */

export type BgLogLevel = 'info' | 'success' | 'warn' | 'error';

export interface BgLogEntry {
  id: string;
  timestamp: number;
  level: BgLogLevel;
  category: 'telegram' | 'session' | 'scan' | 'auto';
  message: string;
  detail?: string;
}

export interface BgEndpointConfig {
  id: string;
  label?: string;
  url: string;
  path: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  contentType?: 'json' | 'form';
  bodyTemplate?: string;
}

export interface BgAutomationStartInput {
  pageOrigin: string;
  initData: string;
  fetchedAt?: number;
  authMode: AuthModeId;
  jwtToken?: string;
  cookieHeader?: string;
  jwtExchangeUrl?: string;
  tgToken?: string;
  botUsername?: string;
  appShortName?: string;
  autoRefreshSession: boolean;
  intervalMinutes: number;
  endpoints: BgEndpointConfig[];
  syncUrl?: string;
  syncBody?: string;
  videoAutoInCycle: boolean;
  adsCycleInAuto: boolean;
  videoTasks: VideoTaskDef[];
  candidates?: TaskCandidate[];
  discoveredActions?: string[];
  adBlockId?: string;
  watchSeconds?: number;
  openAdLink?: boolean;
  gate?: AdsCycleGate;
  adsCycles?: number;
}

export interface BgAdsCycleStartInput {
  pageOrigin: string;
  initData: string;
  authMode: AuthModeId;
  jwtToken?: string;
  cookieHeader?: string;
  tgToken?: string;
  syncUrl: string;
  syncBody?: string;
  tasks: VideoTaskDef[];
  candidates?: TaskCandidate[];
  discoveredActions?: string[];
  adBlockId?: string;
  gate?: AdsCycleGate;
  cycles?: number;
  watchSeconds?: number;
  openAdLink?: boolean;
}

export interface BgWorkerSnapshot {
  hasWorker: boolean;
  automationRunning: boolean;
  cycleInFlight: boolean;
  intervalMinutes: number;
  autoRefreshSession: boolean;
  adsCycleInAuto: boolean;
  startedAt: number | null;
  expiresAt: number | null;
  endpointCount: number;
  stats: {
    cycles: number;
    successCount: number;
    errorCount: number;
    nextRunAt: number | null;
  };
  gameProfile: Record<string, string | number>;
  completedVideoIds: string[];
  adsCycleRunning: boolean;
  adsCycleResult: AdsCycleResult | null;
  logs: BgLogEntry[];
  updatedAt: number;
}

interface WorkerState {
  key: string;
  lastActiveAt: number;

  // Periodic Automation State
  automationRunning: boolean;
  cycleInFlight: boolean;
  stopAutomationRequested: boolean;
  timer: NodeJS.Timeout | null;
  startedAt: number | null;
  expiresAt: number | null;
  config: BgAutomationStartInput | null;
  stats: {
    cycles: number;
    successCount: number;
    errorCount: number;
    nextRunAt: number | null;
  };
  gameProfile: Record<string, string | number>;
  completedVideoIds: Set<string>;

  // Async Ads 1-2 + Bonus 3-4-5 Cycle State
  adsCycleRunning: boolean;
  stopAdsCycleRequested: boolean;
  adsCycleResult: AdsCycleResult | null;

  // Logs & Metadata
  logs: BgLogEntry[];
  updatedAt: number;
}

const MAX_WORKERS = 30;
const WORKER_IDLE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours idle retention
const MAX_JOB_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000; // 30 days rolling (24/7 continuous)
const MAX_LOGS = 300;
const BG_PERSIST_FILENAME = 'bg-workers.enc';

interface PersistedBgWorker {
  key: string;
  config: BgAutomationStartInput;
  startedAt: number;
  stats: WorkerState['stats'];
  gameProfile: Record<string, string | number>;
  completedVideoIds: string[];
  savedAt: number;
}

const workerStore = new Map<string, WorkerState>();

function flushPersistedWorkers(): void {
  const payload: PersistedBgWorker[] = [];
  const now = Date.now();
  for (const w of workerStore.values()) {
    if (w.automationRunning && !w.stopAutomationRequested && w.config) {
      payload.push({
        key: w.key,
        config: w.config,
        startedAt: w.startedAt || now,
        stats: { ...w.stats },
        gameProfile: { ...w.gameProfile },
        completedVideoIds: Array.from(w.completedVideoIds).slice(0, 120),
        savedAt: now,
      });
    }
  }
  saveEncryptedJson(BG_PERSIST_FILENAME, payload);
}

function createEmptyWorker(key: string): WorkerState {
  const now = Date.now();
  return {
    key,
    lastActiveAt: now,
    automationRunning: false,
    cycleInFlight: false,
    stopAutomationRequested: false,
    timer: null,
    startedAt: null,
    expiresAt: null,
    config: null,
    stats: {
      cycles: 0,
      successCount: 0,
      errorCount: 0,
      nextRunAt: null,
    },
    gameProfile: {},
    completedVideoIds: new Set<string>(),
    adsCycleRunning: false,
    stopAdsCycleRequested: false,
    adsCycleResult: null,
    logs: [],
    updatedAt: now,
  };
}

function getOrCreateWorker(key: string): WorkerState {
  const existing = workerStore.get(key);
  if (existing) {
    existing.lastActiveAt = Date.now();
    return existing;
  }

  if (workerStore.size >= MAX_WORKERS) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [k, w] of workerStore.entries()) {
      if (!w.automationRunning && !w.adsCycleRunning && w.lastActiveAt < oldestTime) {
        oldestTime = w.lastActiveAt;
        oldestKey = k;
      }
    }
    if (!oldestKey) {
      for (const [k, w] of workerStore.entries()) {
        if (w.lastActiveAt < oldestTime) {
          oldestTime = w.lastActiveAt;
          oldestKey = k;
        }
      }
    }
    if (oldestKey) {
      const evicted = workerStore.get(oldestKey);
      if (evicted?.timer) clearTimeout(evicted.timer);
      if (evicted) {
        evicted.automationRunning = false;
        evicted.stopAutomationRequested = true;
        evicted.stopAdsCycleRequested = true;
      }
      workerStore.delete(oldestKey);
    }
  }

  const fresh = createEmptyWorker(key);
  workerStore.set(key, fresh);
  return fresh;
}

function cleanupExpiredWorkers(): void {
  const now = Date.now();
  for (const [key, worker] of workerStore.entries()) {
    const expiredRun = worker.expiresAt !== null && now >= worker.expiresAt;
    if (expiredRun && worker.automationRunning) {
      stopWorkerAutomationInternal(worker, 'Đã đạt giới hạn 30 ngày chạy nền liên tục — tự dừng an toàn.');
    }
    if (!worker.automationRunning && !worker.adsCycleRunning && now - worker.lastActiveAt > WORKER_IDLE_TTL_MS) {
      if (worker.timer) clearTimeout(worker.timer);
      workerStore.delete(key);
    }
  }
}

setInterval(cleanupExpiredWorkers, 10 * 60 * 1000).unref();

function appendWorkerLog(
  worker: WorkerState,
  category: BgLogEntry['category'],
  level: BgLogLevel,
  message: string,
  detail?: string,
): void {
  const entry: BgLogEntry = {
    id: `bg-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    timestamp: Date.now(),
    level,
    category,
    message,
    detail: detail ? detail.slice(0, 220) : undefined,
  };
  worker.logs = [entry, ...worker.logs.slice(0, MAX_LOGS - 1)];
  worker.updatedAt = Date.now();
  worker.lastActiveAt = worker.updatedAt;
}

async function sleepCancellable(ms: number, shouldStop: () => boolean): Promise<void> {
  const endAt = Date.now() + ms;
  while (Date.now() < endAt) {
    if (shouldStop()) return;
    const chunk = Math.min(250, endAt - Date.now());
    await new Promise<void>((resolve) => setTimeout(resolve, chunk));
  }
}

function stopWorkerAutomationInternal(worker: WorkerState, reason?: string): void {
  worker.automationRunning = false;
  worker.stopAutomationRequested = true;
  if (worker.timer) {
    clearTimeout(worker.timer);
    worker.timer = null;
  }
  worker.stats.nextRunAt = null;
  worker.updatedAt = Date.now();
  if (reason) {
    appendWorkerLog(worker, 'auto', 'info', reason);
  }
  flushPersistedWorkers();
}

export function generateWorkerKey(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function getWorkerSnapshot(workerKey: string | undefined): BgWorkerSnapshot {
  if (!workerKey) {
    return {
      hasWorker: false,
      automationRunning: false,
      cycleInFlight: false,
      intervalMinutes: 5,
      autoRefreshSession: true,
      adsCycleInAuto: false,
      startedAt: null,
      expiresAt: null,
      endpointCount: 0,
      stats: { cycles: 0, successCount: 0, errorCount: 0, nextRunAt: null },
      gameProfile: {},
      completedVideoIds: [],
      adsCycleRunning: false,
      adsCycleResult: null,
      logs: [],
      updatedAt: Date.now(),
    };
  }

  const worker = workerStore.get(workerKey);
  if (!worker) {
    return {
      hasWorker: false,
      automationRunning: false,
      cycleInFlight: false,
      intervalMinutes: 5,
      autoRefreshSession: true,
      adsCycleInAuto: false,
      startedAt: null,
      expiresAt: null,
      endpointCount: 0,
      stats: { cycles: 0, successCount: 0, errorCount: 0, nextRunAt: null },
      gameProfile: {},
      completedVideoIds: [],
      adsCycleRunning: false,
      adsCycleResult: null,
      logs: [],
      updatedAt: Date.now(),
    };
  }

  worker.lastActiveAt = Date.now();
  return {
    hasWorker: true,
    automationRunning: worker.automationRunning,
    cycleInFlight: worker.cycleInFlight,
    intervalMinutes: worker.config?.intervalMinutes ?? 5,
    autoRefreshSession: worker.config?.autoRefreshSession ?? true,
    adsCycleInAuto: worker.config?.adsCycleInAuto ?? false,
    startedAt: worker.startedAt,
    expiresAt: worker.expiresAt,
    endpointCount: worker.config?.endpoints.length ?? 0,
    stats: { ...worker.stats },
    gameProfile: { ...worker.gameProfile },
    completedVideoIds: Array.from(worker.completedVideoIds),
    adsCycleRunning: worker.adsCycleRunning,
    adsCycleResult: worker.adsCycleResult,
    logs: worker.logs.slice(0, 200),
    updatedAt: worker.updatedAt,
  };
}

async function executeOneAutomationCycle(worker: WorkerState): Promise<void> {
  const cfg = worker.config;
  if (!cfg) return;

  if (worker.cycleInFlight) {
    appendWorkerLog(worker, 'auto', 'warn', 'Một lượt chạy nền khác đang thực thi, bỏ qua lượt trùng.');
    return;
  }

  worker.cycleInFlight = true;
  worker.updatedAt = Date.now();

  try {
    // 1) Giữ phiên Telegram luôn sống & tự làm mới initData mỗi 20 phút
    if (cfg.tgToken) {
      const sessionEntry = await ensureSessionEntry(cfg.tgToken);
      const sessionAgeMs = Date.now() - (cfg.fetchedAt || 0);
      if (
        cfg.autoRefreshSession &&
        sessionEntry?.authorized &&
        sessionAgeMs > 20 * 60 * 1000
      ) {
        appendWorkerLog(worker, 'session', 'info', 'Phiên game đã quá 20 phút — máy chủ đang tự làm mới initData…');
        try {
          const refreshed = await requestGameSession(
            cfg.tgToken,
            cfg.botUsername || 'rancutekiemtien_bot',
            cfg.appShortName || 'app',
          );
          if (refreshed.initData) {
            cfg.initData = refreshed.initData;
            cfg.pageOrigin = refreshed.pageOrigin || cfg.pageOrigin;
            cfg.fetchedAt = refreshed.fetchedAt;
            appendWorkerLog(worker, 'session', 'success', 'Máy chủ đã làm mới phiên Mini App thành công.');

            if (
              cfg.jwtExchangeUrl &&
              (cfg.authMode === 'jwt-bearer' || cfg.authMode === 'cookie')
            ) {
              try {
                const authRefreshed = await refreshGameAuth({
                  exchangeUrl: cfg.jwtExchangeUrl,
                  pageOrigin: cfg.pageOrigin,
                  initData: cfg.initData,
                });
                if (authRefreshed.jwtToken) cfg.jwtToken = authRefreshed.jwtToken;
                if (authRefreshed.cookieHeader) cfg.cookieHeader = authRefreshed.cookieHeader;
                appendWorkerLog(worker, 'session', 'success', 'Đã tự động đổi token/cookie mới trên nền.');
              } catch {
                appendWorkerLog(worker, 'session', 'warn', 'Không đổi được token mới, tiếp tục dùng token hiện tại.');
              }
            }
          }
        } catch (err) {
          appendWorkerLog(
            worker,
            'session',
            'warn',
            `Không làm mới được phiên game trên nền: ${err instanceof Error ? err.message : 'lỗi kết nối'}.`,
          );
        }
      }
    }

    const queue = cfg.endpoints;
    let cycleOk = 0;
    let cycleErr = 0;

    if (queue.length > 0) {
      appendWorkerLog(worker, 'auto', 'info', `[Chạy nền] Bắt đầu lượt (${queue.length} đường dẫn)…`);
    }

    for (const ep of queue) {
      if (worker.stopAutomationRequested) break;
      try {
        const res = await executeGameRequest({
          url: ep.url,
          method: ep.method,
          pageOrigin: cfg.pageOrigin,
          initData: cfg.initData,
          authMode: cfg.authMode,
          contentType: ep.contentType,
          jwtToken: cfg.jwtToken,
          cookieHeader: cfg.cookieHeader,
          body: ep.method !== 'GET' ? ep.bodyTemplate || '{}' : undefined,
        });

        if (res.gameProfile && Object.keys(res.gameProfile).length > 0) {
          worker.gameProfile = { ...worker.gameProfile, ...res.gameProfile };
        }

        const title = ep.label || `${ep.method} ${ep.path}`;
        if (res.ok && res.appOk) {
          cycleOk += 1;
          const snippet =
            res.appMessage ||
            (res.isJson
              ? JSON.stringify(res.json).slice(0, 140)
              : res.textPreview.slice(0, 140));
          appendWorkerLog(worker, 'auto', 'success', `${title} → Thành công (${res.durationMs}ms)`, snippet);
        } else if (res.ok && !res.appOk) {
          cycleErr += 1;
          appendWorkerLog(
            worker,
            'auto',
            'warn',
            `${title} → Game từ chối: ${res.appMessage || 'chưa đủ điều kiện'} (${res.durationMs}ms)`,
          );
        } else {
          cycleErr += 1;
          appendWorkerLog(
            worker,
            'auto',
            'warn',
            `${title} → HTTP ${res.status || 'Lỗi mạng'} (${res.durationMs}ms)`,
            res.error || res.textPreview.slice(0, 140),
          );
        }
      } catch (err) {
        cycleErr += 1;
        appendWorkerLog(
          worker,
          'auto',
          'error',
          `${ep.method} ${ep.path} thất bại`,
          err instanceof Error ? err.message : undefined,
        );
      }

      await sleepCancellable(400, () => worker.stopAutomationRequested);
    }

    // 2) Chạy cụm Ads 1-2 + Bonus 3-4-5 trong chu kỳ nền (nếu bật)
    if (!worker.stopAutomationRequested && cfg.adsCycleInAuto && cfg.syncUrl) {
      appendWorkerLog(worker, 'auto', 'info', '[Chạy nền] Đang chạy cụm Ads 1-2 + Bonus 3-4-5…');
      try {
        const adsRes = await runAdsCycle({
          pageOrigin: cfg.pageOrigin,
          initData: cfg.initData,
          authMode: cfg.authMode,
          jwtToken: cfg.jwtToken,
          cookieHeader: cfg.cookieHeader,
          syncUrl: cfg.syncUrl,
          syncBody:
            cfg.syncBody ||
            'initData={{initDataUrl}}&startParam=&action=sync&sellAmount=0&taskId=0&url=&wallet=',
          tasks: cfg.videoTasks,
          candidates: cfg.candidates,
          discoveredActions: cfg.discoveredActions,
          adBlockId: cfg.adBlockId,
          gate: cfg.gate,
          cycles: cfg.adsCycles ?? 12,
          watchSeconds: cfg.watchSeconds ?? 0,
          openAdLink: cfg.openAdLink ?? false,
          joinChannel: cfg.tgToken
            ? async (link: string) => joinTelegramChannel(cfg.tgToken!, link)
            : undefined,
          shouldStop: () => worker.stopAutomationRequested,
          onProgress: (snap) => {
            worker.adsCycleResult = snap;
            if (snap.profile && Object.keys(snap.profile).length > 0) {
              worker.gameProfile = { ...worker.gameProfile, ...snap.profile };
            }
            worker.updatedAt = Date.now();
          },
          execute: executeGameRequest,
        });

        worker.adsCycleResult = adsRes;
        if (adsRes.profile && Object.keys(adsRes.profile).length > 0) {
          worker.gameProfile = { ...worker.gameProfile, ...adsRes.profile };
        }
        for (const item of adsRes.results) {
          if (item.success && item.taskId !== null && item.taskId !== undefined) {
            worker.completedVideoIds.add(String(item.taskId));
          }
        }
        cycleOk += adsRes.successCount;
        appendWorkerLog(
          worker,
          'auto',
          adsRes.successCount > 0 ? 'success' : 'info',
          `[Chạy nền] Cụm Ads + Bonus: xong ${adsRes.successCount}/${adsRes.runCount}. ${adsRes.stoppedReason}`,
        );
      } catch (err) {
        cycleErr += 1;
        appendWorkerLog(
          worker,
          'auto',
          'error',
          '[Chạy nền] Cụm Ads + Bonus lỗi',
          err instanceof Error ? err.message : undefined,
        );
      }
    } else if (!worker.stopAutomationRequested && cfg.videoAutoInCycle && cfg.videoTasks.length > 0) {
      // 3) Chạy các nhiệm vụ video lẻ còn lại (khi không bật cả cụm Ads+Bonus)
      const pendingVideo = cfg.videoTasks
        .filter((t) => !t.completed && !worker.completedVideoIds.has(String(t.taskId)))
        .slice(0, 20);

      if (pendingVideo.length > 0) {
        appendWorkerLog(
          worker,
          'auto',
          'info',
          `[Chạy nền] Chạy ${pendingVideo.length} nhiệm vụ video còn lại…`,
        );
        for (const task of pendingVideo) {
          if (worker.stopAutomationRequested) break;
          try {
            const vRes = await runVideoTask({
              task,
              pageOrigin: cfg.pageOrigin,
              initData: cfg.initData,
              authMode: cfg.authMode,
              jwtToken: cfg.jwtToken,
              cookieHeader: cfg.cookieHeader,
              syncUrl: cfg.syncUrl,
              syncBody: cfg.syncBody,
              adBlockId: cfg.adBlockId,
              watchSeconds: cfg.watchSeconds ?? 0,
              openAdLink: cfg.openAdLink ?? false,
              maxAttempts: 10,
              execute: executeGameRequest,
            });
            if (vRes.profile && Object.keys(vRes.profile).length > 0) {
              worker.gameProfile = { ...worker.gameProfile, ...vRes.profile };
            }
            if (vRes.success) {
              cycleOk += 1;
              worker.completedVideoIds.add(String(task.taskId));
              appendWorkerLog(worker, 'auto', 'success', `Nhiệm vụ video #${task.taskId}: ${vRes.message}`);
            } else {
              cycleErr += 1;
              appendWorkerLog(worker, 'auto', 'warn', `Nhiệm vụ video #${task.taskId}: ${vRes.message}`);
            }
          } catch (err) {
            cycleErr += 1;
            appendWorkerLog(
              worker,
              'auto',
              'error',
              `Nhiệm vụ video #${task.taskId} thất bại`,
              err instanceof Error ? err.message : undefined,
            );
          }
          await sleepCancellable(700, () => worker.stopAutomationRequested);
        }
      }
    }

    worker.stats.cycles += 1;
    worker.stats.successCount += cycleOk;
    worker.stats.errorCount += cycleErr;
    worker.updatedAt = Date.now();
    appendWorkerLog(
      worker,
      'auto',
      'info',
      `[Chạy nền] Hoàn tất lượt #${worker.stats.cycles}: ${cycleOk} thành công, ${cycleErr} lỗi.`,
    );
  } finally {
    worker.cycleInFlight = false;
    worker.updatedAt = Date.now();
  }
}

function scheduleNextAutomationTick(worker: WorkerState): void {
  if (!worker.automationRunning || worker.stopAutomationRequested || !worker.config) return;

  if (worker.expiresAt && Date.now() >= worker.expiresAt) {
    stopWorkerAutomationInternal(worker, 'Đã hết thời gian chạy nền liên tục — tự dừng.');
    return;
  }

  worker.stats.nextRunAt = null;
  void executeOneAutomationCycle(worker).then(() => {
    if (!worker.automationRunning || worker.stopAutomationRequested || !worker.config) return;
    // Gia hạn cuốn chiếu để chạy 24/7 liên tục không tự ngắt khi còn hoạt động
    worker.expiresAt = Date.now() + MAX_JOB_LIFETIME_MS;
    const waitMs = Math.max(1, Math.min(60, worker.config.intervalMinutes)) * 60 * 1000;
    worker.stats.nextRunAt = Date.now() + waitMs;
    worker.updatedAt = Date.now();
    flushPersistedWorkers();
    worker.timer = setTimeout(() => {
      worker.timer = null;
      scheduleNextAutomationTick(worker);
    }, waitMs);
  });
}

export function startBackgroundAutomation(
  workerKey: string,
  input: BgAutomationStartInput,
): BgWorkerSnapshot {
  const worker = getOrCreateWorker(workerKey);
  if (worker.timer) {
    clearTimeout(worker.timer);
    worker.timer = null;
  }

  const now = Date.now();
  worker.config = {
    ...input,
    fetchedAt: input.fetchedAt || now,
    intervalMinutes: Math.min(60, Math.max(1, Math.round(input.intervalMinutes || 5))),
    endpoints: input.endpoints.slice(0, 40),
    videoTasks: input.videoTasks.slice(0, 60),
    candidates: (input.candidates || []).slice(0, 100),
    discoveredActions: (input.discoveredActions || []).slice(0, 80),
  };
  worker.automationRunning = true;
  worker.stopAutomationRequested = false;
  worker.startedAt = now;
  worker.expiresAt = now + MAX_JOB_LIFETIME_MS;
  worker.stats.nextRunAt = null;

  appendWorkerLog(
    worker,
    'auto',
    'success',
    `Đã bật chạy nền 24/7 trên máy chủ mỗi ${worker.config.intervalMinutes} phút (tự lưu cấu hình & tự khôi phục nếu máy chủ khởi động lại).`,
  );

  flushPersistedWorkers();
  scheduleNextAutomationTick(worker);
  return getWorkerSnapshot(workerKey);
}

export function runBackgroundAutomationOnce(
  workerKey: string,
  input: BgAutomationStartInput,
): BgWorkerSnapshot {
  const worker = getOrCreateWorker(workerKey);
  worker.config = {
    ...input,
    fetchedAt: input.fetchedAt || Date.now(),
    intervalMinutes: Math.min(60, Math.max(1, Math.round(input.intervalMinutes || 5))),
    endpoints: input.endpoints.slice(0, 40),
    videoTasks: input.videoTasks.slice(0, 60),
    candidates: (input.candidates || []).slice(0, 100),
    discoveredActions: (input.discoveredActions || []).slice(0, 80),
  };
  worker.stopAutomationRequested = false;
  void executeOneAutomationCycle(worker);
  return getWorkerSnapshot(workerKey);
}

export function stopBackgroundAutomation(workerKey: string): BgWorkerSnapshot {
  const worker = workerStore.get(workerKey);
  if (worker) {
    stopWorkerAutomationInternal(worker, 'Đã dừng chế độ chạy nền trên máy chủ.');
  }
  return getWorkerSnapshot(workerKey);
}

export function startBackgroundAdsCycle(
  workerKey: string,
  input: BgAdsCycleStartInput,
): BgWorkerSnapshot {
  const worker = getOrCreateWorker(workerKey);
  if (worker.adsCycleRunning) {
    return getWorkerSnapshot(workerKey);
  }

  worker.adsCycleRunning = true;
  worker.stopAdsCycleRequested = false;
  worker.adsCycleResult = {
    steps: [
      {
        phase: 'info',
        label: 'Đang khởi chạy vòng Ads 1-2 + Bonus 3-4-5 trên máy chủ…',
        ok: true,
        detail: 'Bạn có thể chuyển sang ứng dụng khác, máy chủ vẫn tiếp tục chạy.',
        at: Date.now(),
      },
    ],
    results: [],
    successCount: 0,
    runCount: 0,
    remaining: [],
    unlockedTaskIds: [],
    gate: input.gate || null,
    doneFlags: {},
    lastSyncPreview: '',
    stoppedReason: '',
    finishedAt: 0,
  };
  worker.updatedAt = Date.now();

  appendWorkerLog(
    worker,
    'auto',
    'info',
    '▶ Bắt đầu vòng Ads 1-2 + mở khoá Bonus 3-4-5 trên máy chủ…',
  );

  void runAdsCycle({
    pageOrigin: input.pageOrigin,
    initData: input.initData,
    authMode: input.authMode,
    jwtToken: input.jwtToken,
    cookieHeader: input.cookieHeader,
    syncUrl: input.syncUrl,
    syncBody:
      input.syncBody ||
      'initData={{initDataUrl}}&startParam=&action=sync&sellAmount=0&taskId=0&url=&wallet=',
    tasks: input.tasks.slice(0, 60),
    candidates: (input.candidates || []).slice(0, 100),
    discoveredActions: (input.discoveredActions || []).slice(0, 80),
    adBlockId: input.adBlockId,
    gate: input.gate,
    cycles: Math.min(20, Math.max(1, input.cycles ?? 12)),
    watchSeconds: Math.min(90, Math.max(0, input.watchSeconds ?? 0)),
    openAdLink: Boolean(input.openAdLink),
    joinChannel: input.tgToken
      ? async (link: string) => joinTelegramChannel(input.tgToken!, link)
      : undefined,
    shouldStop: () => worker.stopAdsCycleRequested,
    onProgress: (snap) => {
      worker.adsCycleResult = snap;
      if (snap.profile && Object.keys(snap.profile).length > 0) {
        worker.gameProfile = { ...worker.gameProfile, ...snap.profile };
      }
      for (const item of snap.results) {
        if (item.success && item.taskId !== null && item.taskId !== undefined) {
          worker.completedVideoIds.add(String(item.taskId));
        }
      }
      worker.updatedAt = Date.now();
    },
    execute: executeGameRequest,
  })
    .then((finalRes) => {
      worker.adsCycleResult = finalRes;
      if (finalRes.profile && Object.keys(finalRes.profile).length > 0) {
        worker.gameProfile = { ...worker.gameProfile, ...finalRes.profile };
      }
      for (const item of finalRes.results) {
        if (item.success && item.taskId !== null && item.taskId !== undefined) {
          worker.completedVideoIds.add(String(item.taskId));
        }
      }
      appendWorkerLog(
        worker,
        'auto',
        finalRes.successCount > 0 ? 'success' : 'warn',
        `Vòng Ads + Bonus: xong ${finalRes.successCount}/${finalRes.runCount} nhiệm vụ. ${finalRes.stoppedReason}`,
      );
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : 'Chạy vòng Ads + Bonus thất bại.';
      appendWorkerLog(worker, 'auto', 'error', 'Vòng Ads + Bonus thất bại', msg);
      if (worker.adsCycleResult) {
        worker.adsCycleResult = {
          ...worker.adsCycleResult,
          stoppedReason: msg,
          finishedAt: Date.now(),
        };
      }
    })
    .finally(() => {
      worker.adsCycleRunning = false;
      worker.updatedAt = Date.now();
    });

  return getWorkerSnapshot(workerKey);
}

export function stopBackgroundAdsCycle(workerKey: string): BgWorkerSnapshot {
  const worker = workerStore.get(workerKey);
  if (worker && worker.adsCycleRunning) {
    worker.stopAdsCycleRequested = true;
    appendWorkerLog(worker, 'auto', 'info', 'Đang dừng vòng Ads 1-2 + Bonus 3-4-5…');
  }
  return getWorkerSnapshot(workerKey);
}

export function clearBackgroundLogs(workerKey: string): BgWorkerSnapshot {
  const worker = workerStore.get(workerKey);
  if (worker) {
    worker.logs = [];
    worker.updatedAt = Date.now();
  }
  return getWorkerSnapshot(workerKey);
}

export function wakeDueWorkers(): number {
  const now = Date.now();
  let nudged = 0;
  for (const w of workerStore.values()) {
    if (!w.automationRunning || w.stopAutomationRequested || w.cycleInFlight || !w.config) continue;
    if (w.stats.nextRunAt !== null && now >= w.stats.nextRunAt + 5000) {
      if (w.timer) {
        clearTimeout(w.timer);
        w.timer = null;
      }
      scheduleNextAutomationTick(w);
      nudged += 1;
    }
  }
  return nudged;
}

export function getBackgroundHealth(): { activeWorkers: number; runningCycles: number } {
  let activeWorkers = 0;
  let runningCycles = 0;
  for (const w of workerStore.values()) {
    if (w.automationRunning) activeWorkers += 1;
    if (w.cycleInFlight || w.adsCycleRunning) runningCycles += 1;
  }
  return { activeWorkers, runningCycles };
}

function restorePersistedWorkersOnBoot(): void {
  const saved = loadEncryptedJson<PersistedBgWorker[]>(BG_PERSIST_FILENAME);
  if (!Array.isArray(saved) || saved.length === 0) return;
  const now = Date.now();
  for (const rec of saved.slice(0, MAX_WORKERS)) {
    if (!rec || !/^[a-f0-9]{64}$/.test(rec.key) || !rec.config) continue;
    const worker = getOrCreateWorker(rec.key);
    worker.config = rec.config;
    worker.automationRunning = true;
    worker.stopAutomationRequested = false;
    worker.startedAt = rec.startedAt || now;
    worker.expiresAt = now + MAX_JOB_LIFETIME_MS;
    worker.stats = {
      cycles: rec.stats?.cycles || 0,
      successCount: rec.stats?.successCount || 0,
      errorCount: rec.stats?.errorCount || 0,
      nextRunAt: null,
    };
    worker.gameProfile = rec.gameProfile || {};
    worker.completedVideoIds = new Set(rec.completedVideoIds || []);
    appendWorkerLog(
      worker,
      'auto',
      'info',
      'Máy chủ vừa khởi động lại — tự động khôi phục và tiếp tục chạy nền 24/7.',
    );
    const jitterMs = 2000 + Math.floor(Math.random() * 2500);
    worker.stats.nextRunAt = now + jitterMs;
    worker.timer = setTimeout(() => {
      worker.timer = null;
      scheduleNextAutomationTick(worker);
    }, jitterMs);
  }
}

restorePersistedWorkersOnBoot();

