import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BatteryCharging,
  Check,
  Coins,
  Copy,
  ExternalLink,
  Link2,
  MousePointerClick,
  Play,
  Radar,
  RefreshCw,
  Search,
  Square,
  Trash2,
  Zap,
} from 'lucide-react';
import {
  clearLuckyBgLogs,
  getLuckyBgStatus,
  luckyProbeTap,
  luckyScanGame,
  luckyTapOnce,
  startLuckyBgTap,
  stopLuckyBgTap,
  tgGetGameSession,
} from '../api';
import type {
  AuthModeId,
  GameSessionData,
  TapActivityLog,
  TapEndpointCandidate,
  TapProbeAttempt,
  TapScanResult,
  TapTelemetry,
  TapWorkerSnapshot,
} from '../types';

const DEFAULT_BOT_USERNAME = 'EarnMoneywithLuckyMoney_bot';
const DEFAULT_BOT_PROFILE_URL = 'https://t.me/EarnMoneywithLuckyMoney_bot?profile';

interface LuckyMoneyTapViewProps {
  tgToken: string | null;
  bgTokenRef: React.MutableRefObject<string | null>;
  onGoConnect: () => void;
  onStatusChange?: (snap: TapWorkerSnapshot) => void;
}

const EMPTY_TELEMETRY: TapTelemetry = {
  balance: null,
  energy: null,
  maxEnergy: null,
  earnPerTap: null,
  regenPerSec: null,
  refillsLeft: null,
};

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatNumber(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '—';
  return n.toLocaleString('vi-VN');
}

export function LuckyMoneyTapView({
  tgToken,
  bgTokenRef,
  onGoConnect,
  onStatusChange,
}: LuckyMoneyTapViewProps) {
  // Connection & Session State
  const [connectTab, setConnectTab] = useState<'telegram' | 'manual'>(
    tgToken ? 'telegram' : 'manual',
  );
  const [botUsername, setBotUsername] = useState(DEFAULT_BOT_USERNAME);
  const [appShortName, setAppShortName] = useState('');
  const [manualUrl, setManualUrl] = useState('');
  const [manualInitData, setManualInitData] = useState('');
  const [extraApiOrigin, setExtraApiOrigin] = useState('');

  const [session, setSession] = useState<GameSessionData | null>(null);
  const [scanResult, setScanResult] = useState<TapScanResult | null>(null);

  const [authMode, setAuthMode] = useState<AuthModeId>('tma');
  const [jwtToken, setJwtToken] = useState('');
  const [cookieHeader, setCookieHeader] = useState('');
  const [jwtExchangeUrl, setJwtExchangeUrl] = useState('');

  // Editable Tap Config
  const [tapUrl, setTapUrl] = useState('');
  const [tapMethod, setTapMethod] = useState<'POST' | 'PUT' | 'PATCH' | 'GET'>('POST');
  const [tapContentType, setTapContentType] = useState<'json' | 'form'>('json');
  const [tapBodyTemplate, setTapBodyTemplate] = useState(
    '{"count": {{taps}}, "taps": {{taps}}, "availableTaps": {{energy}}, "timestamp": {{timestamp}}}',
  );
  const [syncUrl, setSyncUrl] = useState('');
  const [syncMethod, setSyncMethod] = useState<'GET' | 'POST'>('GET');
  const [syncContentType, setSyncContentType] = useState<'json' | 'form'>('json');
  const [syncBody, setSyncBody] = useState('');
  const [refillUrl, setRefillUrl] = useState('');
  const [refillMethod, setRefillMethod] = useState<'POST' | 'PUT' | 'GET'>('POST');
  const [refillContentType, setRefillContentType] = useState<'json' | 'form'>('json');
  const [refillBody, setRefillBody] = useState('{}');

  // Auto Tap Parameters
  const [tapsPerBatch, setTapsPerBatch] = useState(15);
  const [delayMs, setDelayMs] = useState(2500);
  const [minEnergy, setMinEnergy] = useState(20);
  const [restSeconds, setRestSeconds] = useState(60);
  const [autoRefill, setAutoRefill] = useState(true);
  const [autoRefreshSession, setAutoRefreshSession] = useState(true);

  // Live Runtime State
  const [loadingSession, setLoadingSession] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [probing, setProbing] = useState(false);
  const [tappingOnce, setTappingOnce] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [probeAttempts, setProbeAttempts] = useState<TapProbeAttempt[]>([]);
  const [localTelemetry, setLocalTelemetry] = useState<TapTelemetry>(EMPTY_TELEMETRY);
  const [localLogs, setLocalLogs] = useState<TapActivityLog[]>([]);
  const [bgSnapshot, setBgSnapshot] = useState<TapWorkerSnapshot | null>(null);
  const [nowTick, setNowTick] = useState(Date.now());
  const [copiedLogs, setCopiedLogs] = useState(false);

  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  const pushLocalLog = useCallback(
    (level: TapActivityLog['level'], message: string, detail?: string) => {
      setLocalLogs((prev) => [
        {
          id: `local-tap-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          timestamp: Date.now(),
          level,
          message,
          detail,
        },
        ...prev.slice(0, 149),
      ]);
    },
    [],
  );

  const applySnapshot = useCallback((snap: TapWorkerSnapshot) => {
    setBgSnapshot(snap);
    onStatusChangeRef.current?.(snap);
    if (snap.telemetry.balance !== null || snap.telemetry.energy !== null) {
      setLocalTelemetry((prev) => ({
        balance: snap.telemetry.balance ?? prev.balance,
        balanceKey: snap.telemetry.balanceKey || prev.balanceKey,
        energy: snap.telemetry.energy ?? prev.energy,
        maxEnergy: snap.telemetry.maxEnergy ?? prev.maxEnergy,
        earnPerTap: snap.telemetry.earnPerTap ?? prev.earnPerTap,
        regenPerSec: snap.telemetry.regenPerSec ?? prev.regenPerSec,
        refillsLeft: snap.telemetry.refillsLeft ?? prev.refillsLeft,
      }));
    }
  }, []);

  const refreshBgStatus = useCallback(async () => {
    try {
      const snap = await getLuckyBgStatus(bgTokenRef.current);
      if (snap.hasWorker) {
        applySnapshot(snap);
      }
    } catch {
      // Ignore transient network hiccups
    }
  }, [applySnapshot, bgTokenRef]);

  useEffect(() => {
    void refreshBgStatus();
  }, [refreshBgStatus]);

  useEffect(() => {
    if (tgToken && connectTab === 'manual' && !session) {
      setConnectTab('telegram');
    }
  }, [tgToken, connectTab, session]);

  useEffect(() => {
    if (!bgSnapshot?.running) return;
    const id = window.setInterval(() => {
      void refreshBgStatus();
    }, 2000);
    return () => window.clearInterval(id);
  }, [bgSnapshot?.running, refreshBgStatus]);

  useEffect(() => {
    if (!bgSnapshot?.running && !bgSnapshot?.restingUntil) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [bgSnapshot?.running, bgSnapshot?.restingUntil]);

  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void refreshBgStatus();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [refreshBgStatus]);

  const selectTapCandidate = useCallback((cand: TapEndpointCandidate) => {
    setTapUrl(cand.url);
    setTapMethod(cand.method);
    setTapContentType(cand.contentType);
    setTapBodyTemplate(cand.bodyTemplate);
  }, []);

  const runScanForSession = useCallback(
    async (targetSession: GameSessionData) => {
      setScanning(true);
      setError(null);
      pushLocalLog('info', `Đang quét mã nguồn & API Tap của ${targetSession.pageOrigin}…`);
      try {
        const res = await luckyScanGame({
          pageUrl: targetSession.pageUrl,
          initData: targetSession.initData,
          extraApiOrigin: extraApiOrigin.trim() || undefined,
        });
        setScanResult(res);
        setAuthMode(res.authMode.id);
        setJwtToken(res.authMode.jwtToken || '');
        setCookieHeader(res.authMode.cookieHeader || '');
        setJwtExchangeUrl(res.authMode.jwtExchangeUrl || '');

        if (res.recommendedTap) {
          selectTapCandidate(res.recommendedTap);
        }
        if (res.recommendedSync) {
          setSyncUrl(res.recommendedSync.url);
          setSyncMethod(res.recommendedSync.method === 'POST' ? 'POST' : 'GET');
          setSyncContentType(res.recommendedSync.contentType);
          setSyncBody(res.recommendedSync.bodyTemplate);
        }
        if (res.recommendedRefill) {
          setRefillUrl(res.recommendedRefill.url);
          setRefillMethod(
            res.recommendedRefill.method === 'GET' || res.recommendedRefill.method === 'PUT'
              ? res.recommendedRefill.method
              : 'POST',
          );
          setRefillContentType(res.recommendedRefill.contentType);
          setRefillBody(res.recommendedRefill.bodyTemplate);
        }

        setLocalTelemetry(res.telemetry);
        const keyScanNotes = res.scanLogs
          .filter(
            (line) =>
              /cổng|POST|HTML|Trích xuất|PHP|Đồng bộ|Phát hiện/i.test(line) &&
              !/^Đang tải trang game/i.test(line),
          )
          .slice(0, 6);
        for (const note of keyScanNotes) {
          pushLocalLog(
            note.startsWith('✓') ? 'success' : note.startsWith('×') ? 'warn' : 'info',
            `[Quét] ${note}`,
          );
        }
        const fromCode = res.tapCandidates.filter((c) => c.source !== 'common').length;
        pushLocalLog(
          'success',
          `Quét xong (${res.authMode.label}): ${res.tapCandidates.length} ứng viên Tap (${fromCode} từ mã game), ${res.syncCandidates.length} Sync.`,
          res.recommendedTap ? `Gợi ý Tap: ${res.recommendedTap.method} ${res.recommendedTap.url}` : undefined,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Không quét được API Tap.';
        setError(msg);
        pushLocalLog('error', msg);
      } finally {
        setScanning(false);
      }
    },
    [extraApiOrigin, pushLocalLog, selectTapCandidate],
  );

  async function handleLaunchAndScan(e?: React.FormEvent) {
    if (e) e.preventDefault();
    if (!tgToken) {
      setError('Cần đăng nhập Telegram ở Bước 01 trước, hoặc chuyển sang tab Nhập URL thủ công.');
      return;
    }

    setError(null);
    setLoadingSession(true);
    pushLocalLog('info', `Đang mở Mini App @${botUsername}…`);
    try {
      const data = await tgGetGameSession(tgToken, botUsername, appShortName);
      setSession(data);
      pushLocalLog('success', `Lấy phiên Lucky Money thành công (${data.pageOrigin}) qua ${data.methodUsed}.`);
      setLoadingSession(false);
      await runScanForSession(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không mở được Mini App Lucky Money.';
      setError(msg);
      pushLocalLog('error', msg);
      setLoadingSession(false);
    }
  }

  async function handleApplyManual(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmed = manualUrl.trim();
    if (!trimmed) {
      setError('Vui lòng dán URL HTTPS của Mini App Lucky Money.');
      return;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:') {
        setError('Chỉ hỗ trợ địa chỉ HTTPS công khai.');
        return;
      }
      let initData = manualInitData.trim();
      if (!initData && parsed.hash) {
        const hp = new URLSearchParams(parsed.hash.slice(1));
        initData = hp.get('tgWebAppData') || hp.get('initData') || '';
      }
      const cleanUrl = new URL(parsed.toString());
      cleanUrl.hash = '';

      let tgUser: GameSessionData['tgUser'] = null;
      let authDate: number | null = null;
      if (initData) {
        const dp = new URLSearchParams(initData);
        const u = dp.get('user');
        if (u) {
          try {
            tgUser = JSON.parse(u);
          } catch {
            tgUser = null;
          }
        }
        const ad = dp.get('auth_date');
        if (ad) {
          const n = Number.parseInt(ad, 10);
          if (Number.isFinite(n)) authDate = n;
        }
      }

      const manualSession: GameSessionData = {
        methodUsed: 'Nhập thủ công',
        botUsername: botUsername || DEFAULT_BOT_USERNAME,
        appShortName,
        pageUrl: cleanUrl.toString(),
        pageOrigin: cleanUrl.origin,
        initData,
        tgUser,
        authDate,
        fetchedAt: Date.now(),
        steps: ['Áp dụng URL & initData thủ công cho Lucky Money.'],
      };
      setSession(manualSession);
      pushLocalLog('success', `Đã áp dụng phiên thủ công: ${cleanUrl.origin}`);
      await runScanForSession(manualSession);
    } catch {
      setError('URL không hợp lệ.');
    }
  }

  async function handleProbeTap() {
    if (!session || !scanResult || scanResult.tapCandidates.length === 0) {
      setError('Hãy quét Mini App trước khi tự dò nút Tap.');
      return;
    }
    setProbing(true);
    setError(null);
    pushLocalLog('info', `Đang dò ${scanResult.tapCandidates.length} ứng viên Tap (gửi thử 1 tap)…`);
    try {
      const res = await luckyProbeTap({
        candidates: scanResult.tapCandidates,
        pageOrigin: session.pageOrigin,
        initData: session.initData,
        authMode,
        jwtToken: jwtToken || undefined,
        cookieHeader: cookieHeader || undefined,
        currentEnergy: localTelemetry.energy,
        previousBalance: localTelemetry.balance,
      });
      setProbeAttempts(res.attempts);
      setLocalTelemetry((prev) => ({
        balance: res.telemetry.balance ?? prev.balance,
        balanceKey: res.telemetry.balanceKey || prev.balanceKey,
        energy: res.telemetry.energy ?? prev.energy,
        maxEnergy: res.telemetry.maxEnergy ?? prev.maxEnergy,
        earnPerTap: res.telemetry.earnPerTap ?? prev.earnPerTap,
        regenPerSec: res.telemetry.regenPerSec ?? prev.regenPerSec,
        refillsLeft: res.telemetry.refillsLeft ?? prev.refillsLeft,
      }));
      if (res.matched) {
        selectTapCandidate(res.matched);
        pushLocalLog(
          'success',
          `Tìm thấy API Tap hoạt động: ${res.matched.method} ${res.matched.url}`,
          `Body: ${res.matched.bodyTemplate}`,
        );
      } else {
        pushLocalLog(
          'warn',
          `Đã thử ${res.attempts.length} ứng viên nhưng chưa có endpoint nào trả về thành công.`,
          'Kiểm tra danh sách thử bên dưới hoặc điền tay Tap URL từ tab Network.',
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Tự dò nút Tap thất bại.';
      setError(msg);
      pushLocalLog('error', msg);
    } finally {
      setProbing(false);
    }
  }

  async function handleTapOnce() {
    if (!session || !tapUrl.trim()) {
      setError('Cần có phiên Mini App và địa chỉ Tap URL trước khi thử Tap.');
      return;
    }
    setTappingOnce(true);
    setError(null);
    try {
      const res = await luckyTapOnce({
        pageOrigin: session.pageOrigin,
        initData: session.initData,
        authMode,
        jwtToken: jwtToken || undefined,
        cookieHeader: cookieHeader || undefined,
        tapUrl: tapUrl.trim(),
        tapMethod,
        tapContentType,
        tapBodyTemplate,
        taps: tapsPerBatch,
        currentEnergy: localTelemetry.energy,
        previousBalance: localTelemetry.balance,
      });
      setLocalTelemetry((prev) => ({
        balance: res.telemetry.balance ?? prev.balance,
        balanceKey: res.telemetry.balanceKey || prev.balanceKey,
        energy: res.telemetry.energy ?? prev.energy,
        maxEnergy: res.telemetry.maxEnergy ?? prev.maxEnergy,
        earnPerTap: res.telemetry.earnPerTap ?? prev.earnPerTap,
        regenPerSec: res.telemetry.regenPerSec ?? prev.regenPerSec,
        refillsLeft: res.telemetry.refillsLeft ?? prev.refillsLeft,
      }));
      pushLocalLog(
        res.ok ? 'success' : 'error',
        `[Thử Tap x${res.tapsSent}] ${res.message} · HTTP ${res.status || 'ERR'} (${res.durationMs}ms)`,
        res.preview,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Thử Tap thất bại.';
      setError(msg);
      pushLocalLog('error', msg);
    } finally {
      setTappingOnce(false);
    }
  }

  async function handleStartBgTap() {
    if (!session || !tapUrl.trim()) {
      setError('Cần lấy phiên Mini App và chọn/nhập Tap URL trước khi bắt đầu Auto Tap.');
      return;
    }
    setError(null);
    try {
      const { workerToken, data } = await startLuckyBgTap(
        {
          botUsername,
          appShortName,
          pageOrigin: session.pageOrigin,
          initData: session.initData,
          fetchedAt: session.fetchedAt,
          authMode,
          jwtToken: jwtToken || undefined,
          cookieHeader: cookieHeader || undefined,
          jwtExchangeUrl: jwtExchangeUrl || undefined,
          autoRefreshSession: autoRefreshSession && Boolean(tgToken),
          tapUrl: tapUrl.trim(),
          tapMethod,
          tapContentType,
          tapBodyTemplate,
          syncUrl: syncUrl.trim() || undefined,
          syncMethod,
          syncContentType,
          syncBody: syncBody.trim() || undefined,
          refillUrl: refillUrl.trim() || undefined,
          refillMethod,
          refillContentType,
          refillBody: refillBody.trim() || undefined,
          autoRefill,
          tapsPerBatch,
          delayMs,
          minEnergy,
          restSeconds,
          initialTelemetry: localTelemetry,
        },
        tgToken,
        bgTokenRef.current,
      );
      if (workerToken) bgTokenRef.current = workerToken;
      applySnapshot(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không khởi động được Auto Tap chạy nền.';
      setError(msg);
      pushLocalLog('error', msg);
    }
  }

  async function handleStopBgTap() {
    try {
      const snap = await stopLuckyBgTap(bgTokenRef.current);
      applySnapshot(snap);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không dừng được Auto Tap.');
    }
  }

  async function handleClearLogs() {
    setLocalLogs([]);
    try {
      const snap = await clearLuckyBgLogs(bgTokenRef.current);
      applySnapshot(snap);
    } catch {
      // Ignore if no server worker yet
    }
  }

  const mergedLogs = useMemo(() => {
    const byId = new Map<string, TapActivityLog>();
    for (const item of bgSnapshot?.logs || []) byId.set(item.id, item);
    for (const item of localLogs) {
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
    return Array.from(byId.values())
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, 150);
  }, [bgSnapshot?.logs, localLogs]);

  function handleCopyLogs() {
    const text = mergedLogs
      .map(
        (l) =>
          `[${formatTime(l.timestamp)}] [${l.level.toUpperCase()}] ${l.message}${l.detail ? ` | ${l.detail}` : ''}`,
      )
      .join('\n');
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(() => {
        setCopiedLogs(true);
        setTimeout(() => setCopiedLogs(false), 1800);
      });
    }
  }

  const isRunning = Boolean(bgSnapshot?.running);
  const restRemainingSec =
    bgSnapshot?.restingUntil && bgSnapshot.restingUntil > nowTick
      ? Math.ceil((bgSnapshot.restingUntil - nowTick) / 1000)
      : 0;

  const energyPct =
    localTelemetry.energy !== null && localTelemetry.maxEnergy && localTelemetry.maxEnergy > 0
      ? Math.min(100, Math.max(0, Math.round((localTelemetry.energy / localTelemetry.maxEnergy) * 100)))
      : null;

  return (
    <div className="space-y-6">
      {/* Top Bot Identity & Primary Action Banner */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5 min-w-0">
          <div className="w-10 h-10 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-700 flex items-center justify-center shrink-0">
            <Coins className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-base font-bold text-slate-900">
                Lucky Money Auto Tap
              </h2>
              <span className="text-xs font-mono px-2 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
                @{botUsername}
              </span>
              {isRunning && (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                  {bgSnapshot?.status === 'resting'
                    ? `Đang hồi năng lượng (${restRemainingSec}s)`
                    : 'Đang chạy nền trên máy chủ'}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Tab chạy độc lập hoàn toàn với Rắn Cute — có thể chạy song song trên nền kể cả khi thoát tab.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          <a
            href={DEFAULT_BOT_PROFILE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors"
          >
            Mở bot trên Telegram
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
          {isRunning ? (
            <button
              type="button"
              onClick={() => void handleStopBgTap()}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md cursor-pointer"
            >
              <Square className="w-3.5 h-3.5" />
              Dừng Auto Tap
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleStartBgTap()}
              disabled={!session || !tapUrl.trim()}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 rounded-md cursor-pointer"
            >
              <Play className="w-3.5 h-3.5" />
              Chạy Auto Tap nền
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="px-4 py-3 text-sm text-red-700 bg-red-50 border border-red-200 rounded-md">
          {error}
        </div>
      )}

      {/* Live Telemetry Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Số dư Lucky Money</span>
            <Coins className="w-4 h-4 text-amber-500" />
          </div>
          <div className="mt-2 text-xl font-bold font-mono tabular-nums text-slate-900">
            {formatNumber(localTelemetry.balance)}
          </div>
          <div className="mt-1 text-xs text-emerald-700 font-mono tabular-nums">
            {bgSnapshot?.stats.totalEarned
              ? `+${formatNumber(bgSnapshot.stats.totalEarned)} phiên này`
              : localTelemetry.earnPerTap
                ? `+${localTelemetry.earnPerTap} / tap`
                : 'Chưa đồng bộ'}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Năng lượng (Energy)</span>
            <BatteryCharging className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="mt-2 text-xl font-bold font-mono tabular-nums text-slate-900">
            {localTelemetry.energy !== null ? formatNumber(localTelemetry.energy) : '—'}
            {localTelemetry.maxEnergy !== null && (
              <span className="text-xs font-normal text-slate-400">
                {' '}
                / {formatNumber(localTelemetry.maxEnergy)}
              </span>
            )}
          </div>
          {energyPct !== null ? (
            <div className="mt-2 h-1.5 bg-slate-100 rounded-full overflow-hidden">
              <div
                className="h-full bg-emerald-500 transition-all duration-300"
                style={{ width: `${energyPct}%` }}
              />
            </div>
          ) : (
            <div className="mt-1 text-xs text-slate-400">Tự đọc khi đồng bộ / tap</div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Tổng lượt Tap</span>
            <MousePointerClick className="w-4 h-4 text-indigo-600" />
          </div>
          <div className="mt-2 text-xl font-bold font-mono tabular-nums text-slate-900">
            {formatNumber(bgSnapshot?.stats.totalTaps ?? 0)}
          </div>
          <div className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
            {bgSnapshot?.stats.successCount ?? 0} lần OK · {bgSnapshot?.stats.errorCount ?? 0} lỗi
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Trạng thái nền</span>
            <Zap className={`w-4 h-4 ${isRunning ? 'text-emerald-600' : 'text-slate-400'}`} />
          </div>
          <div className="mt-2 text-base font-bold text-slate-900">
            {!isRunning
              ? 'Đang nghỉ'
              : bgSnapshot?.status === 'resting'
                ? `Hồi năng lượng (${restRemainingSec}s)`
                : 'Đang Tap tự động'}
          </div>
          <div className="mt-1 text-xs text-slate-500 truncate">
            {bgSnapshot?.lastTapAt
              ? `Lần cuối: ${formatTime(bgSnapshot.lastTapAt)}`
              : session
                ? `Phiên: ${session.pageOrigin.replace(/^https:\/\//, '')}`
                : 'Chưa lấy phiên'}
          </div>
        </div>
      </div>

      {/* Step 1: Connect & Scan Lucky Money Bot */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="border-b border-slate-200 px-5 flex items-center justify-between">
          <div className="flex">
            <button
              type="button"
              onClick={() => {
                setConnectTab('telegram');
                setError(null);
              }}
              className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors cursor-pointer ${
                connectTab === 'telegram'
                  ? 'border-emerald-600 text-slate-900'
                  : 'border-transparent text-slate-500 hover:text-slate-700'
              }`}
            >
              1. Lấy phiên qua Telegram
            </button>
            <button
              type="button"
              onClick={() => {
                setConnectTab('manual');
                setError(null);
              }}
              className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors cursor-pointer ${
                connectTab === 'manual'
                  ? 'border-emerald-600 text-slate-900'
                  : 'border-transparent text-slate-500 hover:text-slate-700'
              }`}
            >
              Nhập URL / initData thủ công
            </button>
          </div>
          {session && (
            <span className="hidden sm:inline text-xs font-mono text-emerald-700">
              Đã kết nối · {session.pageOrigin.replace(/^https:\/\//, '')}
            </span>
          )}
        </div>

        <div className="p-5">
          {connectTab === 'telegram' ? (
            !tgToken ? (
              <div className="py-4 flex flex-col sm:flex-row items-center justify-between gap-3 bg-slate-50 border border-slate-200 rounded-md px-4">
                <p className="text-sm text-slate-600">
                  Đăng nhập tài khoản Telegram ở <strong className="text-slate-900">Bước 01</strong> dùng chung cho cả 2 bot, hoặc nhập URL Mini App thủ công.
                </p>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={onGoConnect}
                    className="px-3.5 py-2 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-md cursor-pointer"
                  >
                    Đăng nhập Telegram
                  </button>
                  <button
                    type="button"
                    onClick={() => setConnectTab('manual')}
                    className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
                  >
                    Nhập thủ công
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleLaunchAndScan} className="space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-600 mb-1">
                      Tên bot Telegram
                    </label>
                    <input
                      type="text"
                      value={botUsername}
                      onChange={(e) => setBotUsername(e.target.value)}
                      placeholder="EarnMoneywithLuckyMoney_bot"
                      className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:border-emerald-600"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-600 mb-1">
                      Short name (để trống nếu mở từ Menu / Start)
                    </label>
                    <input
                      type="text"
                      value={appShortName}
                      onChange={(e) => setAppShortName(e.target.value)}
                      placeholder="(tự động dò)"
                      className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:border-emerald-600"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-600 mb-1">
                      API Origin phụ (nếu backend tách domain)
                    </label>
                    <input
                      type="text"
                      value={extraApiOrigin}
                      onChange={(e) => setExtraApiOrigin(e.target.value)}
                      placeholder="https://api.example.com (tùy chọn)"
                      className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:border-emerald-600"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="submit"
                    disabled={loadingSession || scanning}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-md cursor-pointer"
                  >
                    <RefreshCw
                      className={`w-4 h-4 ${loadingSession || scanning ? 'animate-spin' : ''}`}
                    />
                    {loadingSession
                      ? 'Đang lấy phiên bot…'
                      : scanning
                        ? 'Đang quét API Tap…'
                        : 'Lấy phiên & Quét API Tap'}
                  </button>
                  {session && (
                    <button
                      type="button"
                      disabled={scanning}
                      onClick={() => void runScanForSession(session)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-md cursor-pointer"
                    >
                      <Radar className="w-4 h-4" />
                      Quét lại API
                    </button>
                  )}
                </div>
              </form>
            )
          ) : (
            <form onSubmit={handleApplyManual} className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">
                  URL trang Mini App Lucky Money (HTTPS)
                </label>
                <div className="relative">
                  <Link2 className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="url"
                    required
                    value={manualUrl}
                    onChange={(e) => setManualUrl(e.target.value)}
                    placeholder="https://.../#tgWebAppData=..."
                    className="w-full pl-9 pr-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:border-emerald-600"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">
                  Chuỗi initData (bỏ trống nếu đã nằm trong URL)
                </label>
                <textarea
                  rows={2}
                  value={manualInitData}
                  onChange={(e) => setManualInitData(e.target.value)}
                  placeholder="query_id=...&user=...&auth_date=...&hash=..."
                  className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:border-emerald-600"
                />
              </div>
              <button
                type="submit"
                disabled={scanning}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-md cursor-pointer"
              >
                <Radar className="w-4 h-4" />
                {scanning ? 'Đang quét…' : 'Áp dụng & Quét API Tap'}
              </button>
            </form>
          )}
        </div>
      </div>

      {/* Step 2: Discovered Tap Candidates & Tap Config */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Tap Endpoint & Payload Editor */}
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                2. Cấu hình lệnh Tap & Đồng bộ
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Tự điền sau khi quét, hoặc bấm "Tự dò nút Tap" để tìm endpoint đang hoạt động.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!session || !scanResult || probing}
                onClick={() => void handleProbeTap()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 disabled:opacity-45 rounded-md cursor-pointer"
              >
                <Search className="w-3.5 h-3.5" />
                {probing ? 'Đang dò…' : 'Tự dò nút Tap'}
              </button>
              <button
                type="button"
                disabled={!session || !tapUrl.trim() || tappingOnce}
                onClick={() => void handleTapOnce()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 rounded-md cursor-pointer"
              >
                <MousePointerClick className="w-3.5 h-3.5" />
                {tappingOnce ? 'Đang gửi…' : `Thử Tap x${tapsPerBatch}`}
              </button>
            </div>
          </div>

          {scanResult && scanResult.tapCandidates.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-slate-600">
                Ứng viên API Tap phát hiện ({scanResult.tapCandidates.length}):
              </div>
              <div className="max-h-40 overflow-y-auto border border-slate-200 rounded-md divide-y divide-slate-100">
                {scanResult.tapCandidates.map((cand) => {
                  const selected = tapUrl === cand.url && tapBodyTemplate === cand.bodyTemplate;
                  const cleanLabel = cand.label
                    .replace(new RegExp(`^${cand.method}\\s+`, 'i'), '')
                    .trim();
                  return (
                    <button
                      key={cand.id}
                      type="button"
                      onClick={() => selectTapCandidate(cand)}
                      className={`w-full text-left px-3 py-2 flex items-center justify-between gap-2 text-xs transition-colors cursor-pointer ${
                        selected ? 'bg-emerald-50 text-emerald-950' : 'hover:bg-slate-50 text-slate-700'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="font-medium truncate">
                          <span className="font-mono text-[11px] mr-1.5 text-slate-500">
                            {cand.method}
                          </span>
                          {cleanLabel}
                        </div>
                        <div className="font-mono text-[11px] text-slate-500 truncate">
                          {cand.bodyTemplate || '(không có body)'}
                        </div>
                      </div>
                      <span
                        className={`shrink-0 text-[10px] font-medium px-1.5 py-0.5 rounded ${
                          cand.source === 'js-trace'
                            ? 'bg-emerald-100 text-emerald-800'
                            : cand.source === 'scan'
                              ? 'bg-sky-100 text-sky-800'
                              : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        {cand.source === 'js-trace'
                          ? 'Mã JS'
                          : cand.source === 'scan'
                            ? 'Quét'
                            : 'Gợi ý'}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {scanResult && scanResult.scanLogs.length > 0 && (
            <details className="bg-slate-50 border border-slate-200 rounded-md px-3 py-2">
              <summary className="text-xs font-medium text-slate-700 cursor-pointer select-none">
                Chi tiết phân tích mã nguồn ({scanResult.scanLogs.length} bước)
              </summary>
              <div className="mt-2 max-h-32 overflow-y-auto space-y-1 font-mono text-[11px] text-slate-600">
                {scanResult.scanLogs.map((line, i) => (
                  <div key={i} className="break-words">
                    • {line}
                  </div>
                ))}
              </div>
            </details>
          )}

          {probeAttempts.length > 0 && (
            <div className="bg-slate-50 border border-slate-200 rounded-md p-3 space-y-1.5">
              <div className="text-xs font-semibold text-slate-700">
                Kết quả dò nút Tap ({probeAttempts.filter((a) => a.ok).length}/{probeAttempts.length} hợp lệ):
              </div>
              <div className="max-h-28 overflow-y-auto space-y-1 font-mono text-[11px]">
                {probeAttempts.map((att, idx) => (
                  <div
                    key={`${att.candidateId}-${idx}`}
                    className={att.ok ? 'text-emerald-700' : 'text-slate-500'}
                  >
                    {att.ok ? '✓' : '×'} [{att.status || 'ERR'}] {att.label} → {att.message}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
            <div className="sm:col-span-3">
              <label className="block text-xs font-medium text-slate-600 mb-1">Phương thức</label>
              <select
                value={tapMethod}
                onChange={(e) => setTapMethod(e.target.value as 'POST' | 'PUT' | 'PATCH' | 'GET')}
                className="w-full px-2.5 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md"
              >
                <option value="POST">POST</option>
                <option value="PUT">PUT</option>
                <option value="PATCH">PATCH</option>
                <option value="GET">GET</option>
              </select>
            </div>
            <div className="sm:col-span-6">
              <label className="block text-xs font-medium text-slate-600 mb-1">Tap URL</label>
              <input
                type="url"
                value={tapUrl}
                onChange={(e) => setTapUrl(e.target.value)}
                placeholder="https://.../api/tap"
                className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md"
              />
            </div>
            <div className="sm:col-span-3">
              <label className="block text-xs font-medium text-slate-600 mb-1">Định dạng</label>
              <select
                value={tapContentType}
                onChange={(e) => setTapContentType(e.target.value as 'json' | 'form')}
                className="w-full px-2.5 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md"
              >
                <option value="json">JSON</option>
                <option value="form">Form</option>
              </select>
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-xs font-medium text-slate-600">
                Body Template gửi khi Tap
              </label>
              <div className="flex items-center gap-1 text-[11px] font-mono">
                {['{{taps}}', '{{energy}}', '{{timestamp}}'].map((tok) => (
                  <button
                    key={tok}
                    type="button"
                    onClick={() => setTapBodyTemplate((prev) => `${prev}${tok}`)}
                    className="px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
                  >
                    {tok}
                  </button>
                ))}
              </div>
            </div>
            <textarea
              rows={2}
              value={tapBodyTemplate}
              onChange={(e) => setTapBodyTemplate(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Sync / Trạng thái URL (tùy chọn)
              </label>
              <input
                type="url"
                value={syncUrl}
                onChange={(e) => setSyncUrl(e.target.value)}
                placeholder="https://.../api/me"
                className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Hồi năng lượng URL (Refill · tùy chọn)
              </label>
              <input
                type="url"
                value={refillUrl}
                onChange={(e) => setRefillUrl(e.target.value)}
                placeholder="https://.../api/refill"
                className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md"
              />
            </div>
          </div>
        </div>

        {/* Right: Speed, Energy & Background Controls */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              3. Nhịp Tap & Tự động hồi năng lượng
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Chạy trực tiếp trên máy chủ — thoát tab hay tắt màn hình vẫn tiếp tục Tap.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Số tap / lần gửi
              </label>
              <input
                type="number"
                min={1}
                max={500}
                value={tapsPerBatch}
                onChange={(e) => setTapsPerBatch(Math.max(1, Math.min(500, Number(e.target.value) || 1)))}
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Độ trễ mỗi lần (ms)
              </label>
              <input
                type="number"
                min={500}
                max={60000}
                step={250}
                value={delayMs}
                onChange={(e) => setDelayMs(Math.max(500, Math.min(60000, Number(e.target.value) || 2500)))}
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Nghỉ khi năng lượng ≤
              </label>
              <input
                type="number"
                min={0}
                max={100000}
                value={minEnergy}
                onChange={(e) => setMinEnergy(Math.max(0, Number(e.target.value) || 0))}
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Thời gian hồi (giây)
              </label>
              <input
                type="number"
                min={5}
                max={600}
                value={restSeconds}
                onChange={(e) => setRestSeconds(Math.max(5, Math.min(600, Number(e.target.value) || 60)))}
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md"
              />
            </div>
          </div>

          <div className="space-y-2 pt-1">
            <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={autoRefill}
                onChange={(e) => setAutoRefill(e.target.checked)}
                className="rounded border-slate-300 text-emerald-600"
              />
              Tự kích hoạt hồi đầy năng lượng (Full Energy) khi cạn nếu có API
            </label>
            <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={autoRefreshSession}
                onChange={(e) => setAutoRefreshSession(e.target.checked)}
                disabled={!tgToken}
                className="rounded border-slate-300 text-emerald-600"
              />
              Tự làm mới phiên Telegram khi initData sắp hết hạn
            </label>
          </div>

          <div className="pt-2">
            {isRunning ? (
              <button
                type="button"
                onClick={() => void handleStopBgTap()}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md cursor-pointer"
              >
                <Square className="w-4 h-4" />
                Dừng Auto Tap chạy nền
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleStartBgTap()}
                disabled={!session || !tapUrl.trim()}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 rounded-md cursor-pointer"
              >
                <Play className="w-4 h-4" />
                Bắt đầu Auto Tap chạy nền
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Step 4: Activity Log Table for Lucky Money Tap */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Nhật kí hoạt động · Lucky Money Tap ({mergedLogs.length})
            </h3>
            <p className="text-xs text-slate-500">
              Ghi nhận từng đợt Tap, số dư cộng thêm, năng lượng còn lại và phản hồi từ máy chủ game.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={mergedLogs.length === 0}
              onClick={handleCopyLogs}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 rounded-md cursor-pointer"
            >
              {copiedLogs ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedLogs ? 'Đã sao chép' : 'Sao chép nhật kí'}
            </button>
            <button
              type="button"
              disabled={mergedLogs.length === 0}
              onClick={() => void handleClearLogs()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-red-700 bg-white border border-slate-200 hover:border-red-200 disabled:opacity-45 rounded-md cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Xoá
            </button>
          </div>
        </div>

        {mergedLogs.length === 0 ? (
          <div className="px-5 py-8 text-center text-xs text-slate-500">
            Chưa có hoạt động nào. Bấm “Lấy phiên &amp; Quét API Tap” ở trên để bắt đầu.
          </div>
        ) : (
          <div className="max-h-80 overflow-y-auto">
            <table className="w-full text-left border-collapse">
              <thead className="bg-slate-50 sticky top-0 border-b border-slate-200 text-[11px] font-semibold text-slate-500 uppercase">
                <tr>
                  <th className="py-2 px-4 w-24">Giờ</th>
                  <th className="py-2 px-3 w-20">Trạng thái</th>
                  <th className="py-2 px-3">Nội dung</th>
                  <th className="py-2 px-4">Chi tiết phản hồi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {mergedLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-50/70">
                    <td className="py-2 px-4 font-mono text-[11px] text-slate-500 whitespace-nowrap align-top">
                      {formatTime(log.timestamp)}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap align-top">
                      <span
                        className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase ${
                          log.level === 'success'
                            ? 'bg-emerald-100 text-emerald-800'
                            : log.level === 'error'
                              ? 'bg-red-100 text-red-700'
                              : log.level === 'warn'
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-slate-100 text-slate-700'
                        }`}
                      >
                        {log.level === 'success'
                          ? 'OK'
                          : log.level === 'error'
                            ? 'LỖI'
                            : log.level === 'warn'
                              ? 'CẢNH BÁO'
                              : 'INFO'}
                      </span>
                    </td>
                    <td className="py-2 px-3 text-slate-800 font-medium align-top">
                      {log.message}
                    </td>
                    <td className="py-2 px-4 font-mono text-[11px] text-slate-500 break-all align-top">
                      {log.detail || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
