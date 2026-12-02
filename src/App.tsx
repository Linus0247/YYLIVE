import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Coins,
  KeyRound,
  Menu,
  Play,
  Radar,
  Repeat,
  Square,
  Target,
  Terminal,
  Video,
  X,
} from 'lucide-react';
import {
  clearBgLogs,
  getBgStatus,
  probeTaskCandidatesRequest,
  runBgAutomationOnce,
  runVideoTaskRequest,
  scanGame,
  startBgAdsCycle,
  startBgAutomation,
  stopBgAdsCycle,
  stopBgAutomation,
  stopLuckyBgTap,
  tgGetGameSession,
  tgGetMe,
  tgLogout,
  type BgAutomationPayload,
} from './api';
import { AutomationView } from './components/AutomationView';
import { GameSessionView } from './components/GameSessionView';
import { JackpotView } from './components/JackpotView';
import { LuckyMoneyTapView } from './components/LuckyMoneyTapView';
import { ScannerView } from './components/ScannerView';
import { TelegramConnectView } from './components/TelegramConnectView';
import { VideoTasksView } from './components/VideoTasksView';
import type {
  ActivityLog,
  AdsCycleResult,
  AuthModeId,
  BgWorkerSnapshot,
  DiscoveredEndpoint,
  GameScanResult,
  GameSessionData,
  LogLevel,
  TapWorkerSnapshot,
  TaskCandidate,
  TaskProbeLog,
  TelegramUserSummary,
  VideoTaskDef,
  VideoTaskRunResult,
  WorkspaceSection,
} from './types';

const SECTION_META: Record<
  WorkspaceSection,
  { step: string; title: string; subtitle: string }
> = {
  connect: {
    step: '01',
    title: 'Kết nối Telegram',
    subtitle: 'Đăng nhập MTProto an toàn hoặc khôi phục chuỗi phiên',
  },
  session: {
    step: '02',
    title: 'Phiên Mini App',
    subtitle: 'Lấy URL trang game và initData từ @rancutekiemtien_bot',
  },
  scanner: {
    step: '03',
    title: 'Quét & Kiểm tra API',
    subtitle: 'Đọc mã HTML/JS và dò API qua máy chủ proxy không lỗi CORS',
  },
  video: {
    step: '04',
    title: 'Nhiệm vụ Video',
    subtitle: 'Tự nhận thưởng nhiệm vụ xem video/quảng cáo và xác minh lại số dư',
  },
  jackpot: {
    step: '05',
    title: 'Thử ép số Jackpot',
    subtitle: 'Kiểm tra server game có tin tham số do client gửi lên hay không',
  },
  automation: {
    step: '06',
    title: 'Chạy Tự Động',
    subtitle: 'Thực thi định kỳ các đường dẫn đã chọn và theo dõi nhật ký',
  },
  lucky: {
    step: 'TAP',
    title: 'Lucky Money Tap',
    subtitle: 'Tab riêng chạy Auto Tap nền cho @EarnMoneywithLuckyMoney_bot (độc lập với Rắn Cute)',
  },
};

function formatCountdown(msRemaining: number): string {
  if (msRemaining <= 0) return '00:00';
  const totalSec = Math.ceil(msRemaining / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export default function App() {
  const [section, setSection] = useState<WorkspaceSection>('connect');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  // Telegram Auth State (kept in React memory only)
  const [tgToken, setTgToken] = useState<string | null>(null);
  const [tgUser, setTgUser] = useState<TelegramUserSummary | null>(null);
  const [exportedSession, setExportedSession] = useState<string>('');

  // Target Bot & Game Session State
  const [botUsername, setBotUsername] = useState('rancutekiemtien_bot');
  const [appShortName, setAppShortName] = useState('app');
  const [gameSession, setGameSession] = useState<GameSessionData | null>(null);

  // Scanner & Endpoints State
  const [extraApiOrigin, setExtraApiOrigin] = useState('');
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<GameScanResult | null>(null);
  const [gameProfile, setGameProfile] = useState<Record<string, string | number>>({});
  const [endpoints, setEndpoints] = useState<DiscoveredEndpoint[]>([]);
  const [authMode, setAuthMode] = useState<AuthModeId>('tma');
  const [jwtToken, setJwtToken] = useState('');
  const [cookieHeader, setCookieHeader] = useState('');
  const [jwtExchangeUrl, setJwtExchangeUrl] = useState('');

  // Automation State (synced with Server-Side Background Worker)
  const [isRunning, setIsRunning] = useState(false);
  const [cycleInFlight, setCycleInFlight] = useState(false);
  const [bgStartedAt, setBgStartedAt] = useState<number | null>(null);
  const [bgEndpointCount, setBgEndpointCount] = useState(0);
  const [hasBgWorker, setHasBgWorker] = useState(false);
  const [intervalMinutes, setIntervalMinutes] = useState(5);
  const [autoRefreshSession, setAutoRefreshSession] = useState(true);
  const [adsCycleInAuto, setAdsCycleInAuto] = useState(true);
  const [stats, setStats] = useState<{
    cycles: number;
    successCount: number;
    errorCount: number;
    nextRunAt: number | null;
  }>({
    cycles: 0,
    successCount: 0,
    errorCount: 0,
    nextRunAt: null,
  });
  const [nowTick, setNowTick] = useState(Date.now());

  // Video / Rewarded-Ad Tasks State
  const [videoTasks, setVideoTasks] = useState<VideoTaskDef[]>([]);
  const [videoResults, setVideoResults] = useState<Record<string, VideoTaskRunResult>>({});
  const [runningVideoTaskId, setRunningVideoTaskId] = useState<string | null>(null);
  const [videoRunningAll, setVideoRunningAll] = useState(false);
  const [videoWatchSeconds, setVideoWatchSeconds] = useState(0);
  const [videoOpenAdLink, setVideoOpenAdLink] = useState(false);
  const [videoAutoInCycle, setVideoAutoInCycle] = useState(true);
  const [scanCandidates, setScanCandidates] = useState<TaskCandidate[]>([]);
  const [probeLogs, setProbeLogs] = useState<TaskProbeLog[]>([]);
  const [isProbing, setIsProbing] = useState(false);
  const [reloadingTasks, setReloadingTasks] = useState(false);

  // Vòng Ads 1-2 + mở khoá Bonus 3-4-5
  const [gateLink, setGateLink] = useState('');
  const [gateTaskId, setGateTaskId] = useState('');
  const [cycleCount, setCycleCount] = useState(12);
  const [cycleRunning, setCycleRunning] = useState(false);
  const [cycleResult, setCycleResult] = useState<AdsCycleResult | null>(null);
  const cycleRunningRef = useRef(false);

  // Bot #2: Lucky Money Tap status badge for sidebar
  const [luckyRunning, setLuckyRunning] = useState(false);
  const [luckyTotalTaps, setLuckyTotalTaps] = useState(0);

  // Activity Logs
  const [logs, setLogs] = useState<ActivityLog[]>([
    {
      id: 'init-1',
      timestamp: Date.now(),
      level: 'info',
      category: 'telegram',
      message: 'Hệ thống sẵn sàng. Bắt đầu từ Bước 1 (Đăng nhập Telegram) hoặc Bước 2 (Nhập URL Mini App).',
    },
  ]);

  // Refs to keep latest state inside async callbacks (never persisted to localStorage/sessionStorage)
  const bgTokenRef = useRef<string | null>(null);
  const sessionRef = useRef<GameSessionData | null>(null);
  const endpointsRef = useRef<DiscoveredEndpoint[]>([]);
  const authModeRef = useRef<AuthModeId>('tma');
  const jwtTokenRef = useRef<string>('');
  const cookieHeaderRef = useRef<string>('');
  const jwtExchangeUrlRef = useRef<string>('');
  const tgTokenRef = useRef<string | null>(null);
  const tgUserIdRef = useRef<string | null>(null);
  const botRef = useRef({ botUsername: 'rancutekiemtien_bot', appShortName: 'app' });
  const autoRefreshRef = useRef(true);
  const adsCycleInAutoRef = useRef(true);
  const intervalRef = useRef(5);
  const videoTasksRef = useRef<VideoTaskDef[]>([]);
  const videoResultsRef = useRef<Record<string, VideoTaskRunResult>>({});
  const videoStopRef = useRef(false);
  const videoAutoRef = useRef(true);
  const scanCandidatesRef = useRef<TaskCandidate[]>([]);
  const scanResultRef = useRef<GameScanResult | null>(null);
  const gateRef = useRef({ link: '', taskId: '', cycles: 8 });
  const videoSettingsRef = useRef({ watchSeconds: 0, openAdLink: false, adBlockId: '' });
  const syncRef = useRef<{ url: string; body: string } | null>(null);

  sessionRef.current = gameSession;
  endpointsRef.current = endpoints;
  authModeRef.current = authMode;
  jwtTokenRef.current = jwtToken;
  cookieHeaderRef.current = cookieHeader;
  jwtExchangeUrlRef.current = jwtExchangeUrl;
  tgTokenRef.current = tgToken;
  tgUserIdRef.current = tgUser?.id || null;
  botRef.current = { botUsername, appShortName };
  autoRefreshRef.current = autoRefreshSession;
  adsCycleInAutoRef.current = adsCycleInAuto;
  intervalRef.current = intervalMinutes;
  videoTasksRef.current = videoTasks;
  videoResultsRef.current = videoResults;
  videoAutoRef.current = videoAutoInCycle;
  scanCandidatesRef.current = scanCandidates;
  scanResultRef.current = scanResult;
  gateRef.current = { link: gateLink, taskId: gateTaskId, cycles: cycleCount };
  videoSettingsRef.current = {
    watchSeconds: videoWatchSeconds,
    openAdLink: videoOpenAdLink,
    adBlockId: scanResult?.adBlockIds?.[0] || '',
  };

  const syncEndpoint = useMemo(() => {
    return (
      scanResult?.endpoints.find((ep) => ep.id.endsWith('#sync')) ||
      endpoints.find((ep) => ep.method === 'POST' && /\.php(?:$|\?)/i.test(ep.path)) ||
      endpoints.find((ep) => ep.method === 'POST')
    );
  }, [scanResult, endpoints]);

  syncRef.current = syncEndpoint
    ? {
        url: syncEndpoint.url,
        body:
          syncEndpoint.bodyTemplate ||
          'initData={{initDataUrl}}&startParam=&action=sync&sellAmount=0&taskId=0&url=&wallet=',
      }
    : null;

  const appendLog = useCallback(
    (
      category: ActivityLog['category'],
      level: LogLevel,
      message: string,
      detail?: string,
    ) => {
      setLogs((prev) => [
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          timestamp: Date.now(),
          level,
          category,
          message,
          detail,
        },
        ...prev.slice(0, 299),
      ]);
    },
    [],
  );

  const applyBgSnapshot = useCallback((snap: BgWorkerSnapshot) => {
    setHasBgWorker(snap.hasWorker);
    setIsRunning(snap.automationRunning);
    setCycleInFlight(snap.cycleInFlight);
    setBgStartedAt(snap.startedAt);
    setBgEndpointCount(snap.endpointCount);
    setStats(snap.stats);

    if (snap.automationRunning && snap.intervalMinutes) {
      setIntervalMinutes(snap.intervalMinutes);
    }

    if (snap.gameProfile && Object.keys(snap.gameProfile).length > 0) {
      setGameProfile((prev) => ({ ...prev, ...snap.gameProfile }));
    }

    cycleRunningRef.current = snap.adsCycleRunning;
    setCycleRunning(snap.adsCycleRunning);
    if (snap.adsCycleResult) {
      setCycleResult(snap.adsCycleResult);
    }

    const doneIdSet = new Set(snap.completedVideoIds || []);
    const doneFlags = snap.adsCycleResult?.doneFlags || {};
    if (doneIdSet.size > 0 || Object.keys(doneFlags).length > 0) {
      setVideoTasks((prev) => {
        let changed = false;
        const next = prev.map((task) => {
          const idKey = String(task.taskId);
          if (!task.completed && (doneIdSet.has(idKey) || Boolean(doneFlags[idKey]))) {
            changed = true;
            return { ...task, completed: true };
          }
          return task;
        });
        return changed ? next : prev;
      });
    }

    if (snap.logs && snap.logs.length > 0) {
      setLogs((prev) => {
        const byId = new Map<string, ActivityLog>();
        for (const item of snap.logs) byId.set(item.id, item);
        for (const item of prev) {
          if (!byId.has(item.id)) byId.set(item.id, item);
        }
        return Array.from(byId.values())
          .sort((a, b) => b.timestamp - a.timestamp)
          .slice(0, 300);
      });
    }
  }, []);

  const refreshBgStatus = useCallback(async () => {
    try {
      const snap = await getBgStatus(bgTokenRef.current);
      if (snap.hasWorker) {
        applyBgSnapshot(snap);
      }
    } catch {
      // Ignore transient network hiccup while tab wakes up
    }
  }, [applyBgSnapshot]);

  const restoreTgAuth = useCallback(async () => {
    try {
      const me = await tgGetMe();
      if (me) {
        const wasLoggedOut = !tgTokenRef.current;
        setTgToken(me.token);
        setTgUser(me.user);
        if (wasLoggedOut) {
          const display = me.user.username ? `@${me.user.username}` : me.user.firstName || 'Telegram';
          appendLog(
            'telegram',
            'success',
            `Đã tự động khôi phục phiên đăng nhập ${display} (không cần đăng nhập lại).`,
          );
        }
      }
    } catch {
      // Ignore transient network hiccup
    }
  }, [appendLog]);

  // Auto-reconnect on mount (both Telegram login cookie & server background worker)
  useEffect(() => {
    void restoreTgAuth();
    void refreshBgStatus();
  }, [restoreTgAuth, refreshBgStatus]);

  // Poll server worker while automation or Ads Cycle is active
  useEffect(() => {
    if (!isRunning && !cycleRunning && !cycleInFlight) return;
    const id = window.setInterval(() => {
      void refreshBgStatus();
    }, 2500);
    return () => window.clearInterval(id);
  }, [isRunning, cycleRunning, cycleInFlight, refreshBgStatus]);

  // Immediately re-sync when returning from another app/tab
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (!tgTokenRef.current) {
          void restoreTgAuth();
        }
        void refreshBgStatus();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [restoreTgAuth, refreshBgStatus]);

  // Tick countdown every second while running
  useEffect(() => {
    if (!isRunning) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  const selectedEndpoints = useMemo(
    () => endpoints.filter((e) => e.enabled),
    [endpoints],
  );

  const canRunBg = useMemo(() => {
    if (!gameSession) return false;
    if (selectedEndpoints.length > 0) return true;
    if (adsCycleInAuto && Boolean(syncEndpoint)) return true;
    if (videoAutoInCycle && videoTasks.some((t) => !t.completed)) return true;
    return false;
  }, [gameSession, selectedEndpoints.length, adsCycleInAuto, syncEndpoint, videoAutoInCycle, videoTasks]);

  const resetGameWorkspaceForAccountSwitch = useCallback(() => {
    videoStopRef.current = true;
    cycleRunningRef.current = false;
    setGameSession(null);
    setScanResult(null);
    setGameProfile({});
    setEndpoints([]);
    setJwtToken('');
    setCookieHeader('');
    setJwtExchangeUrl('');
    setVideoTasks([]);
    setVideoResults({});
    setRunningVideoTaskId(null);
    setVideoRunningAll(false);
    setScanCandidates([]);
    setProbeLogs([]);
    setGateLink('');
    setGateTaskId('');
    setCycleRunning(false);
    setCycleResult(null);
  }, []);

  const handleStopAutomation = useCallback(async () => {
    videoStopRef.current = true;
    try {
      const snap = await stopBgAutomation(bgTokenRef.current);
      applyBgSnapshot(snap);
    } catch (err) {
      setIsRunning(false);
      appendLog(
        'auto',
        'error',
        'Không gửi được lệnh dừng máy chủ',
        err instanceof Error ? err.message : undefined,
      );
    }
  }, [applyBgSnapshot, appendLog]);

  const handleAuthenticated = useCallback(
    (data: { token: string; user: TelegramUserSummary; sessionString?: string }) => {
      const prevUserId = tgUserIdRef.current;
      const switchedAccount = Boolean(prevUserId && prevUserId !== data.user.id);
      setTgToken(data.token);
      setTgUser(data.user);
      if (data.sessionString) {
        setExportedSession(data.sessionString);
      }
      if (switchedAccount) {
        void stopBgAutomation(bgTokenRef.current).catch(() => {});
        void stopBgAdsCycle(bgTokenRef.current).catch(() => {});
        resetGameWorkspaceForAccountSwitch();
        const display = data.user.username ? `@${data.user.username}` : data.user.firstName || data.user.phone;
        appendLog(
          'telegram',
          'info',
          `Đã chuyển sang tài khoản ${display} — tự động xóa trạng thái nhiệm vụ của tài khoản cũ. Bạn có thể bấm "Làm mới nhiệm vụ" ở tab Nhiệm vụ để nạp ngay tài khoản mới.`,
        );
      }
    },
    [resetGameWorkspaceForAccountSwitch, appendLog],
  );

  const handleLogout = useCallback(async () => {
    await handleStopAutomation();
    await stopBgAdsCycle(bgTokenRef.current).catch(() => {});
    await stopLuckyBgTap(bgTokenRef.current).catch(() => {});
    setLuckyRunning(false);
    await tgLogout(tgToken);
    setTgToken(null);
    setTgUser(null);
    setExportedSession('');
    resetGameWorkspaceForAccountSwitch();
    appendLog('telegram', 'info', 'Đã ngắt kết nối tài khoản Telegram và làm sạch danh sách nhiệm vụ.');
  }, [tgToken, handleStopAutomation, resetGameWorkspaceForAccountSwitch, appendLog]);

  const applyFreshScanResult = useCallback(
    (result: GameScanResult, clearOldTaskStatus: boolean) => {
      setScanResult(result);
      setGameProfile(result.gameProfile || {});
      setAuthMode(result.authMode.id);
      setJwtToken(result.authMode.jwtToken || '');
      setCookieHeader(result.authMode.cookieHeader || '');
      setJwtExchangeUrl(result.authMode.jwtExchangeUrl || '');

      setEndpoints((prev) => {
        const manuals = prev.filter((e) => e.source === 'manual');
        const fresh = result.endpoints.map((ep) => ({
          ...ep,
          enabled: ep.suggestedEnabled,
        }));
        return [...fresh, ...manuals];
      });

      setVideoTasks((prev) => {
        const manuals = prev
          .filter((t) => t.source === 'manual')
          .map((t) => (clearOldTaskStatus ? { ...t, completed: false } : t));
        const fresh = result.videoTasks || [];
        const known = new Set(fresh.map((t) => t.id));
        return [...fresh, ...manuals.filter((t) => !known.has(t.id))];
      });

      if (clearOldTaskStatus) {
        setVideoResults({});
        setCycleResult(null);
        setGateLink('');
        setGateTaskId('');
      }

      const scannedVideos = result.videoTasks || [];
      const gateRegex =
        /(c[ổo]ng\s*bonus|bonus\s*ads?\s*3[\s\-_.]*4[\s\-_.]*5|m[ởo]\s*kho[áa]|unlock|k[êe]nh\s*th[ôo]ng\s*b[áa]o)/i;
      const isTgChannelUrl = (u?: string) =>
        Boolean(u) &&
        /^https?:\/\/(?:www\.)?t\.me\//i.test(u as string) &&
        !/bot(?:$|\?)/i.test(u as string);

      const gateHint =
        scannedVideos.find((task) => gateRegex.test(task.title) && isTgChannelUrl(task.taskUrl)) ||
        scannedVideos.find((task) => isTgChannelUrl(task.taskUrl)) ||
        scannedVideos.find((task) => gateRegex.test(task.title));

      if (gateHint) {
        if (gateHint.taskUrl) {
          setGateLink((prev) => (clearOldTaskStatus ? (gateHint.taskUrl as string) : prev || (gateHint.taskUrl as string)));
        }
        if (gateHint.taskId !== null && gateHint.taskId !== undefined) {
          setGateTaskId((prev) => (clearOldTaskStatus ? String(gateHint.taskId) : prev || String(gateHint.taskId)));
        }
      } else {
        const taskChannel =
          (result.tasksFound || []).find((t) => gateRegex.test(t.title) && isTgChannelUrl(t.taskUrl)) ||
          (result.tasksFound || []).find((t) => isTgChannelUrl(t.taskUrl));
        if (taskChannel) {
          if (taskChannel.taskUrl) {
            setGateLink((prev) => (clearOldTaskStatus ? (taskChannel.taskUrl as string) : prev || (taskChannel.taskUrl as string)));
          }
          if (taskChannel.rawId !== undefined) {
            setGateTaskId((prev) => (clearOldTaskStatus ? String(taskChannel.rawId) : prev || String(taskChannel.rawId)));
          }
        } else {
          const channelCandidate = (result.candidates || []).find((candidate) =>
            isTgChannelUrl(candidate.url),
          );
          if (channelCandidate?.url) {
            setGateLink((prev) => (clearOldTaskStatus ? (channelCandidate.url as string) : prev || (channelCandidate.url as string)));
            setGateTaskId((prev) => (clearOldTaskStatus ? String(channelCandidate.taskId) : prev || String(channelCandidate.taskId)));
          }
        }
      }

      setScanCandidates(result.candidates || []);
    },
    [],
  );

  const handleRunScan = useCallback(async () => {
    if (!gameSession) return;
    setScanning(true);
    setSection('scanner');
    appendLog('scan', 'info', `Đang quét ${gameSession.pageOrigin} qua máy chủ proxy…`);
    try {
      const result = await scanGame({
        pageUrl: gameSession.pageUrl,
        initData: gameSession.initData,
        extraApiOrigin: extraApiOrigin.trim() || undefined,
      });

      applyFreshScanResult(result, false);

      const detected = result.candidates || [];
      if (detected.length > 0) {
        const videoish = detected.filter((c) => c.videoHint).length;
        appendLog(
          'scan',
          'info',
          `Nhặt được ${detected.length} taskId trên game (${videoish} nằm trong vùng video/quảng cáo).`,
        );
      }

      const okCount = result.endpoints.filter((e) => e.ok).length;
      if (okCount > 0) {
        appendLog(
          'scan',
          'success',
          `Quét xong: ${okCount} API trả JSON hợp lệ, kiểu xác thực: ${result.authMode.label}.`,
        );
      } else {
        appendLog(
          'scan',
          'warn',
          `Đã đọc ${result.scriptsFetched}/${result.scriptsFound} tệp JS (${result.endpoints.length} đường dẫn phát hiện). Hãy kiểm tra mục Nhật ký quét hoặc thử gọi từng API.`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Quét game thất bại.';
      appendLog('scan', 'error', msg);
    } finally {
      setScanning(false);
    }
  }, [gameSession, extraApiOrigin, applyFreshScanResult, appendLog]);

  const handleReloadTasks = useCallback(async () => {
    setReloadingTasks(true);
    try {
      let activeSession = sessionRef.current;

      // Nếu đã đăng nhập Telegram, tự lấy lại phiên Mini App mới nhất cho tài khoản hiện tại (không cần tải lại trang!)
      if (tgTokenRef.current) {
        appendLog(
          'session',
          'info',
          `Đang làm mới phiên Mini App @${botRef.current.botUsername} cho tài khoản hiện tại…`,
        );
        const freshSession = await tgGetGameSession(
          tgTokenRef.current,
          botRef.current.botUsername,
          botRef.current.appShortName,
        );
        setGameSession(freshSession);
        sessionRef.current = freshSession;
        activeSession = freshSession;
      }

      if (!activeSession) {
        appendLog(
          'auto',
          'error',
          'Chưa có tài khoản Telegram hoặc phiên Mini App để làm mới nhiệm vụ.',
        );
        return;
      }

      appendLog('scan', 'info', `Đang tải lại danh sách nhiệm vụ từ ${activeSession.pageOrigin}…`);
      const result = await scanGame({
        pageUrl: activeSession.pageUrl,
        initData: activeSession.initData,
        extraApiOrigin: extraApiOrigin.trim() || undefined,
      });

      applyFreshScanResult(result, true);
      const pendingCount = (result.videoTasks || []).filter((t) => !t.completed).length;
      appendLog(
        'auto',
        'success',
        `Đã làm mới trang nhiệm vụ (${(result.videoTasks || []).length} nhiệm vụ, ${pendingCount} sẵn sàng chạy) mà không cần tải lại web.`,
      );
    } catch (err) {
      appendLog(
        'auto',
        'error',
        'Làm mới trang nhiệm vụ thất bại',
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setReloadingTasks(false);
    }
  }, [extraApiOrigin, applyFreshScanResult, appendLog]);

  const runVideoTaskOne = useCallback(
    async (
      task: VideoTaskDef,
      override?: { watchSeconds?: number; openAdLink?: boolean },
    ): Promise<VideoTaskRunResult | null> => {
      const session = sessionRef.current;
      if (!session) {
        appendLog('auto', 'error', 'Thiếu phiên Mini App — không chạy được nhiệm vụ video.');
        return null;
      }
      setRunningVideoTaskId(task.id);
      appendLog('auto', 'info', `▶ Nhiệm vụ video #${task.taskId}: ${task.title} — đang chạy…`);
      try {
        const result = await runVideoTaskRequest({
          task,
          pageOrigin: session.pageOrigin,
          initData: session.initData,
          authMode: authModeRef.current,
          jwtToken: jwtTokenRef.current || undefined,
          cookieHeader: cookieHeaderRef.current || undefined,
          syncUrl: syncRef.current?.url,
          syncBody: syncRef.current?.body,
          adBlockId: videoSettingsRef.current.adBlockId || undefined,
          watchSeconds: override?.watchSeconds ?? videoSettingsRef.current.watchSeconds,
          openAdLink: override?.openAdLink ?? videoSettingsRef.current.openAdLink,
          maxAttempts: 10,
        });

        setVideoResults((prev) => ({ ...prev, [task.id]: result }));

        if (result.profile && Object.keys(result.profile).length > 0) {
          setGameProfile((prev) => ({ ...prev, ...result.profile }));
        }

        const attemptsDetail = result.attempts
          .filter((a) => a.action !== 'open_link')
          .map(
            (a) =>
              `${a.action}[${a.status || 'ERR'}]: ${(a.message || a.preview || '—').replace(/\s+/g, ' ').slice(0, 120)}`,
          )
          .join(' | ');

        if (result.success) {
          setVideoTasks((prev) =>
            prev.map((t) => (t.id === task.id ? { ...t, completed: true } : t)),
          );
          appendLog(
            'auto',
            result.verified ? 'success' : 'warn',
            `Nhiệm vụ video #${task.taskId}: ${result.message}`,
            attemptsDetail || result.attempts.find((a) => a.appOk && a.action !== 'open_link')?.preview,
          );
        } else {
          appendLog(
            'auto',
            'error',
            `Nhiệm vụ video #${task.taskId}: ${result.message}`,
            attemptsDetail || undefined,
          );
        }
        return result;
      } catch (err) {
        appendLog(
          'auto',
          'error',
          `Nhiệm vụ video #${task.taskId} thất bại`,
          err instanceof Error ? err.message : undefined,
        );
        return null;
      } finally {
        setRunningVideoTaskId(null);
      }
    },
    [appendLog],
  );

  const handleRunVideoTask = useCallback(
    (task: VideoTaskDef) => {
      void runVideoTaskOne(task);
    },
    [runVideoTaskOne],
  );

  const buildVideoTaskFromCandidate = useCallback(
    (candidate: TaskCandidate): VideoTaskDef => ({
      id: `video:${String(candidate.taskId)}`,
      taskId: candidate.taskId,
      title:
        candidate.title ||
        `Nhiệm vụ video #${String(candidate.taskId)}`,
      reward: candidate.reward,
      kind: candidate.videoHint ? 'video' : 'watch',
      taskUrl: candidate.url,
      endpointUrl: syncRef.current?.url,
      contentType: 'form',
      actions: ['do_task', 'watch_ad', 'do_video_task', 'watch_video', 'complete_task'],
      completed: candidate.done,
      source: 'task-list',
      note: candidate.evidence
        ? `Chọn tay từ danh sách quét được (${candidate.evidence}).`
        : 'Chọn tay từ danh sách quét được.',
    }),
    [],
  );

  const handleAddCandidate = useCallback(
    (candidate: TaskCandidate) => {
      const task = buildVideoTaskFromCandidate(candidate);
      setVideoTasks((prev) => [task, ...prev.filter((t) => t.id !== task.id)]);
      appendLog('scan', 'info', `Đã thêm nhiệm vụ #${String(candidate.taskId)} vào bộ chạy video.`);
    },
    [appendLog, buildVideoTaskFromCandidate],
  );

  const handleAddAllCandidates = useCallback(() => {
    const known = new Set(videoTasksRef.current.map((t) => String(t.taskId)));
    const additions = scanCandidates
      .filter((c) => !known.has(String(c.taskId)))
      .map(buildVideoTaskFromCandidate);
    if (additions.length === 0) return;
    setVideoTasks((prev) => [
      ...additions,
      ...prev.filter((t) => !additions.some((a) => a.id === t.id)),
    ]);
    appendLog('scan', 'info', `Đã thêm ${additions.length} nhiệm vụ vào bộ chạy video.`);
  }, [appendLog, buildVideoTaskFromCandidate, scanCandidates]);

  const handleProbeTaskLists = useCallback(async () => {
    const session = sessionRef.current;
    const sync = syncRef.current;
    if (!session || !sync?.url) {
      appendLog('scan', 'error', 'Chưa có endpoint game — quét lại ở Bước 3 trước.');
      return;
    }
    setIsProbing(true);
    appendLog('scan', 'info', 'Đang dò danh sách nhiệm vụ từ server game…');
    try {
      const result = await probeTaskCandidatesRequest({
        pageOrigin: session.pageOrigin,
        initData: session.initData,
        syncUrl: sync.url,
        authMode: authModeRef.current,
        jwtToken: jwtTokenRef.current || undefined,
        cookieHeader: cookieHeaderRef.current || undefined,
        actions: scanResult?.actions || [],
      });
      setProbeLogs(result.logs);

      const merged = new Map(scanCandidates.map((c) => [String(c.taskId), c]));
      for (const candidate of result.tasks) {
        const key = String(candidate.taskId);
        const existing = merged.get(key);
        merged.set(key, {
          ...existing,
          ...candidate,
          title: candidate.title || existing?.title,
          url: candidate.url || existing?.url,
          videoHint: candidate.videoHint || existing?.videoHint || false,
        });
      }
      setScanCandidates(Array.from(merged.values()));

      const fresh = result.tasks.filter(
        (c) => !videoTasksRef.current.some((t) => String(t.taskId) === String(c.taskId)),
      );
      if (fresh.length > 0) {
        const additions = fresh.map(buildVideoTaskFromCandidate);
        setVideoTasks((prev) => [
          ...additions,
          ...prev.filter((t) => !additions.some((a) => a.id === t.id)),
        ]);
      }
      appendLog(
        'scan',
        fresh.length > 0 ? 'success' : 'warn',
        `Dò server: ${result.attempted} lần gọi, thêm ${fresh.length} nhiệm vụ mới.`,
      );
    } catch (err) {
      appendLog(
        'scan',
        'error',
        'Dò danh sách nhiệm vụ thất bại',
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setIsProbing(false);
    }
  }, [appendLog, buildVideoTaskFromCandidate, scanCandidates, scanResult]);

  const handleRunAllVideoTasks = useCallback(async () => {
    const queue = videoTasksRef.current.filter(
      (task) => !task.completed && !videoResultsRef.current[task.id]?.success,
    );
    if (queue.length === 0) {
      appendLog('auto', 'info', 'Tất cả nhiệm vụ video đã xong — không còn gì để chạy.');
      return;
    }
    videoStopRef.current = false;
    setVideoRunningAll(true);
    setSection('video');
    let okCount = 0;
    const failedTasks: VideoTaskDef[] = [];
    for (const task of queue) {
      if (videoStopRef.current) break;
      const result = await runVideoTaskOne(task);
      if (result?.success) okCount += 1;
      else failedTasks.push(task);
      await wait(800);
    }

    // Nhiệm vụ quảng cáo hay bị từ chối vì "chưa xem đủ" → chạy lại 1 lượt với 15s + mở link
    let failCount = failedTasks.length;
    for (const task of failedTasks) {
      if (videoStopRef.current) break;
      const retry = await runVideoTaskOne(task, {
        watchSeconds: Math.max(15, videoSettingsRef.current.watchSeconds),
        openAdLink: true,
      });
      if (retry?.success) {
        okCount += 1;
        failCount -= 1;
      }
      await wait(600);
    }
    setVideoRunningAll(false);
    appendLog(
      'auto',
      okCount > 0 ? 'success' : 'warn',
      `Kết thúc nhiệm vụ video: ${okCount} thành công, ${failCount} chưa nhận được.`,
    );
  }, [appendLog, runVideoTaskOne]);

  const handleRunAdsCycle = useCallback(async () => {
    const session = sessionRef.current;
    const sync = syncRef.current;
    if (!session || !sync?.url) {
      appendLog('auto', 'error', 'Chưa có endpoint game — quét lại ở Bước 3 trước khi chạy vòng.');
      return;
    }
    if (cycleRunningRef.current) return;

    cycleRunningRef.current = true;
    setCycleRunning(true);
    setSection('video');

    try {
      const rawGateId = gateRef.current.taskId.trim();
      const rawGateLink = gateRef.current.link.trim();
      const { workerToken, data } = await startBgAdsCycle(
        {
          pageOrigin: session.pageOrigin,
          initData: session.initData,
          authMode: authModeRef.current,
          jwtToken: jwtTokenRef.current || undefined,
          cookieHeader: cookieHeaderRef.current || undefined,
          syncUrl: sync.url,
          syncBody: sync.body,
          tasks: videoTasksRef.current,
          candidates: scanCandidatesRef.current,
          discoveredActions: scanResultRef.current?.actions || [],
          adBlockId: videoSettingsRef.current.adBlockId || undefined,
          gate:
            rawGateId || rawGateLink
              ? {
                  taskId: rawGateId
                    ? Number.isFinite(Number(rawGateId))
                      ? Number(rawGateId)
                      : rawGateId
                    : undefined,
                  link: rawGateLink || undefined,
                }
              : undefined,
          cycles: gateRef.current.cycles,
          watchSeconds: videoSettingsRef.current.watchSeconds,
          openAdLink: videoSettingsRef.current.openAdLink,
        },
        tgTokenRef.current,
        bgTokenRef.current,
      );
      if (workerToken) bgTokenRef.current = workerToken;
      applyBgSnapshot(data);
    } catch (err) {
      cycleRunningRef.current = false;
      setCycleRunning(false);
      appendLog(
        'auto',
        'error',
        'Không khởi chạy được vòng Ads + Bonus',
        err instanceof Error ? err.message : undefined,
      );
    }
  }, [appendLog, applyBgSnapshot]);

  const handleStopAdsCycle = useCallback(async () => {
    try {
      const snap = await stopBgAdsCycle(bgTokenRef.current);
      applyBgSnapshot(snap);
    } catch (err) {
      appendLog(
        'auto',
        'error',
        'Không dừng được vòng Ads + Bonus',
        err instanceof Error ? err.message : undefined,
      );
    }
  }, [appendLog, applyBgSnapshot]);

  const buildBgAutomationPayload = useCallback((): BgAutomationPayload | null => {
    const session = sessionRef.current;
    if (!session) return null;
    const rawGateId = gateRef.current.taskId.trim();
    const rawGateLink = gateRef.current.link.trim();
    return {
      pageOrigin: session.pageOrigin,
      initData: session.initData,
      fetchedAt: session.fetchedAt,
      authMode: authModeRef.current,
      jwtToken: jwtTokenRef.current || undefined,
      cookieHeader: cookieHeaderRef.current || undefined,
      jwtExchangeUrl: jwtExchangeUrlRef.current || undefined,
      botUsername: botRef.current.botUsername,
      appShortName: botRef.current.appShortName,
      autoRefreshSession: autoRefreshRef.current && Boolean(tgTokenRef.current),
      intervalMinutes: intervalRef.current,
      endpoints: endpointsRef.current
        .filter((e) => e.enabled)
        .map((ep) => ({
          id: ep.id,
          label: ep.label,
          url: ep.url,
          path: ep.path,
          method: ep.method,
          contentType: ep.contentType,
          bodyTemplate: ep.bodyTemplate,
        })),
      syncUrl: syncRef.current?.url,
      syncBody: syncRef.current?.body,
      videoAutoInCycle: videoAutoRef.current,
      adsCycleInAuto: adsCycleInAutoRef.current && Boolean(syncRef.current?.url),
      videoTasks: videoTasksRef.current,
      candidates: scanCandidatesRef.current,
      discoveredActions: scanResultRef.current?.actions || [],
      adBlockId: videoSettingsRef.current.adBlockId || undefined,
      watchSeconds: videoSettingsRef.current.watchSeconds,
      openAdLink: videoSettingsRef.current.openAdLink,
      gate:
        rawGateId || rawGateLink
          ? {
              taskId: rawGateId
                ? Number.isFinite(Number(rawGateId))
                  ? Number(rawGateId)
                  : rawGateId
                : undefined,
              link: rawGateLink || undefined,
            }
          : undefined,
      adsCycles: gateRef.current.cycles,
    };
  }, []);

  const handleRunOnce = useCallback(async () => {
    const payload = buildBgAutomationPayload();
    if (!payload) {
      appendLog('auto', 'error', 'Thiếu phiên Mini App — không thể chạy lượt này.');
      return;
    }
    try {
      const { workerToken, data } = await runBgAutomationOnce(
        payload,
        tgTokenRef.current,
        bgTokenRef.current,
      );
      if (workerToken) bgTokenRef.current = workerToken;
      applyBgSnapshot(data);
    } catch (err) {
      appendLog(
        'auto',
        'error',
        'Không chạy được lượt tự động',
        err instanceof Error ? err.message : undefined,
      );
    }
  }, [appendLog, applyBgSnapshot, buildBgAutomationPayload]);

  const handleStartAutomation = useCallback(async () => {
    const payload = buildBgAutomationPayload();
    if (!payload) {
      appendLog('auto', 'error', 'Thiếu phiên Mini App — hoàn tất Bước 2 & 3 trước.');
      return;
    }
    setSection('automation');
    try {
      const { workerToken, data } = await startBgAutomation(
        payload,
        tgTokenRef.current,
        bgTokenRef.current,
      );
      if (workerToken) bgTokenRef.current = workerToken;
      applyBgSnapshot(data);
    } catch (err) {
      appendLog(
        'auto',
        'error',
        'Không khởi động được chế độ chạy nền',
        err instanceof Error ? err.message : undefined,
      );
    }
  }, [appendLog, applyBgSnapshot, buildBgAutomationPayload]);

  const countdownText = useMemo(() => {
    if (!isRunning || !stats.nextRunAt) return '';
    return `Lượt kế sau ${formatCountdown(stats.nextRunAt - nowTick)}`;
  }, [isRunning, stats.nextRunAt, nowTick]);

  const navItems: {
    id: WorkspaceSection;
    step: string;
    label: string;
    done: boolean;
    icon: typeof KeyRound;
  }[] = [
    {
      id: 'connect',
      step: '01',
      label: 'Kết nối Telegram',
      done: Boolean(tgUser),
      icon: KeyRound,
    },
    {
      id: 'session',
      step: '02',
      label: 'Phiên Mini App',
      done: Boolean(gameSession),
      icon: Terminal,
    },
    {
      id: 'scanner',
      step: '03',
      label: 'Quét & Kiểm tra API',
      done: Boolean(scanResult),
      icon: Radar,
    },
    {
      id: 'video',
      step: '04',
      label: 'Nhiệm vụ Video',
      done: videoTasks.length > 0 && videoTasks.every((t) => t.completed),
      icon: Video,
    },
    {
      id: 'jackpot',
      step: '05',
      label: 'Thử ép số Jackpot',
      done: false,
      icon: Target,
    },
    {
      id: 'automation',
      step: '06',
      label: 'Chạy Tự Động',
      done: isRunning,
      icon: Repeat,
    },
  ];

  const logTelegram = useCallback(
    (level: LogLevel, msg: string, detail?: string) => appendLog('telegram', level, msg, detail),
    [appendLog],
  );
  const logSession = useCallback(
    (level: LogLevel, msg: string, detail?: string) => appendLog('session', level, msg, detail),
    [appendLog],
  );
  const logScan = useCallback(
    (level: LogLevel, msg: string, detail?: string) => appendLog('scan', level, msg, detail),
    [appendLog],
  );

  const currentMeta = SECTION_META[section];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex">
      {/* Mobile Sidebar Backdrop */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 bg-slate-900/40 z-30 lg:hidden"
          onClick={() => setMobileNavOpen(false)}
        />
      )}

      {/* Left Sidebar Navigation (256px) */}
      <aside
        className={`fixed lg:static inset-y-0 left-0 z-40 w-64 bg-white border-r border-slate-200 flex flex-col transition-transform duration-200 ${
          mobileNavOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
        }`}
      >
        <div className="h-14 px-5 border-b border-slate-200 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-7 h-7 rounded-md bg-emerald-600 text-white flex items-center justify-center font-mono text-xs font-bold shrink-0">
              RC
            </div>
            <span className="text-sm font-bold tracking-tight text-slate-900 truncate">
              Rắn Cute Auto
            </span>
          </div>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            className="lg:hidden p-1 text-slate-500 hover:text-slate-800 cursor-pointer"
            aria-label="Đóng menu"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto" aria-label="Các bước thực hiện">
          <div className="px-2.5 pt-2 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Quy trình vận hành
          </div>
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setSection(item.id);
                  setMobileNavOpen(false);
                }}
                className={`w-full flex items-center justify-between px-2.5 py-2 rounded-md text-sm transition-colors cursor-pointer ${
                  active
                    ? 'bg-slate-900 text-white font-medium'
                    : 'text-slate-700 hover:bg-slate-100'
                }`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Icon
                    className={`w-4 h-4 shrink-0 ${
                      active ? 'text-emerald-400' : 'text-slate-400'
                    }`}
                  />
                  <span className="truncate">{item.label}</span>
                </span>
                {item.done ? (
                  <CheckCircle2
                    className={`w-4 h-4 shrink-0 ${
                      active ? 'text-emerald-400' : 'text-emerald-600'
                    }`}
                  />
                ) : (
                  <span
                    className={`font-mono text-[11px] tabular-nums shrink-0 ${
                      active ? 'text-slate-400' : 'text-slate-400'
                    }`}
                  >
                    {item.step}
                  </span>
                )}
              </button>
            );
          })}

          <div className="pt-4 mt-3 border-t border-slate-200">
            <div className="px-2.5 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-600">
              Bot thứ 2 · Auto Tap
            </div>
            <button
              type="button"
              onClick={() => {
                setSection('lucky');
                setMobileNavOpen(false);
              }}
              className={`w-full flex items-center justify-between px-2.5 py-2.5 rounded-md text-sm transition-colors cursor-pointer ${
                section === 'lucky'
                  ? 'bg-slate-900 text-white font-medium'
                  : 'text-slate-700 hover:bg-amber-50'
              }`}
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <Coins
                  className={`w-4 h-4 shrink-0 ${
                    section === 'lucky' ? 'text-amber-400' : 'text-amber-500'
                  }`}
                />
                <span className="truncate">Lucky Money Tap</span>
              </span>
              {luckyRunning ? (
                <span className="inline-flex items-center gap-1 font-mono text-[10px] font-semibold text-emerald-500 shrink-0">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                  {luckyTotalTaps > 0 ? luckyTotalTaps : 'RUN'}
                </span>
              ) : (
                <span className="font-mono text-[10px] text-amber-600 shrink-0">TAP</span>
              )}
            </button>
          </div>
        </nav>

        {/* Compact Account & Session Summary Footer */}
        <div className="p-4 border-t border-slate-200 text-xs space-y-2 shrink-0 bg-slate-50/50">
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-500">Tài khoản</span>
            <span className="font-medium text-slate-900 truncate max-w-[140px]">
              {tgUser
                ? tgUser.username
                  ? `@${tgUser.username}`
                  : tgUser.firstName || tgUser.phone
                : 'Chưa kết nối'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-500">Mục tiêu</span>
            <span className="font-mono text-[11px] text-slate-700 truncate max-w-[140px]">
              @{botUsername}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-500">Chế độ quét</span>
            <span className="font-medium text-emerald-700">Server Proxy</span>
          </div>
        </div>
      </aside>

      {/* Main Content Shell */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar Contract (Single-row, breadcrumb left, 1 primary action right) */}
        <header className="h-14 bg-white border-b border-slate-200 px-4 lg:px-8 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="lg:hidden p-1.5 text-slate-600 hover:bg-slate-100 rounded-md cursor-pointer"
              aria-label="Mở menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-slate-400 hidden sm:inline whitespace-nowrap">
                Rắn Cute Auto
              </span>
              <span className="text-slate-300 hidden sm:inline">/</span>
              <span className="font-semibold text-slate-900 truncate">
                {currentMeta.title}
              </span>
              {gameSession && (
                <span className="hidden md:inline text-xs font-mono text-slate-500 truncate">
                  · {gameSession.pageOrigin.replace(/^https:\/\//, '')}
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {isRunning ? (
              <button
                type="button"
                onClick={() => {
                  void handleStopAutomation();
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Square className="w-3.5 h-3.5" />
                Dừng chạy nền
              </button>
            ) : canRunBg && section !== 'automation' ? (
              <button
                type="button"
                onClick={() => {
                  void handleStartAutomation();
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" />
                Chạy nền ({selectedEndpoints.length})
              </button>
            ) : gameSession && section !== 'scanner' ? (
              <button
                type="button"
                onClick={handleRunScan}
                disabled={scanning}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Radar className="w-3.5 h-3.5" />
                {scanning ? 'Đang quét…' : 'Quét game ngay'}
              </button>
            ) : null}
          </div>
        </header>

        {/* Main Viewport */}
        <main className="flex-1 p-4 lg:p-8 max-w-6xl w-full mx-auto">
          <div className="mb-6">
            <h1 className="text-xl font-bold tracking-tight text-slate-900">
              {currentMeta.title}
            </h1>
            <p className="text-sm text-slate-500 mt-1">{currentMeta.subtitle}</p>
          </div>

          {section === 'connect' && (
            <TelegramConnectView
              user={tgUser}
              exportedSession={exportedSession}
              onAuthenticated={handleAuthenticated}
              onLogout={handleLogout}
              onNextStep={() => setSection('session')}
              onLog={logTelegram}
            />
          )}

          {section === 'session' && (
            <GameSessionView
              tgToken={tgToken}
              botUsername={botUsername}
              appShortName={appShortName}
              onChangeTarget={(bot, shortName) => {
                setBotUsername(bot);
                setAppShortName(shortName);
              }}
              gameSession={gameSession}
              onSessionReady={(data) => setGameSession(data)}
              onGoConnect={() => setSection('connect')}
              onGoScanner={() => setSection('scanner')}
              onLog={logSession}
            />
          )}

          {section === 'scanner' && (
            <ScannerView
              gameSession={gameSession}
              scanResult={scanResult}
              gameProfile={gameProfile}
              endpoints={endpoints}
              authMode={authMode}
              jwtToken={jwtToken}
              cookieHeader={cookieHeader}
              extraApiOrigin={extraApiOrigin}
              scanning={scanning}
              onChangeExtraApiOrigin={setExtraApiOrigin}
              onChangeAuthMode={setAuthMode}
              onChangeJwtToken={setJwtToken}
              onRunScan={handleRunScan}
              onToggleEndpoint={(id) =>
                setEndpoints((prev) =>
                  prev.map((ep) => (ep.id === id ? { ...ep, enabled: !ep.enabled } : ep)),
                )
              }
              onBatchSelectEndpoints={(ids, enabled) => {
                const idSet = new Set(ids);
                setEndpoints((prev) =>
                  prev.map((ep) => (idSet.has(ep.id) ? { ...ep, enabled } : ep)),
                );
              }}
              onSelectFullTasks={() => {
                setEndpoints((prev) =>
                  prev.map((ep) => {
                    const isActionableTask =
                      ep.source === 'manual' ||
                      (!ep.isTemplate &&
                        (ep.category === 'task' ||
                          ep.category === 'daily' ||
                          ep.category === 'claim' ||
                          ep.category === 'farm' ||
                          ep.id.endsWith('#sync')));
                    return isActionableTask ? { ...ep, enabled: true } : ep;
                  }),
                );
              }}
              onAddManualEndpoint={(ep) => setEndpoints((prev) => [ep, ...prev])}
              onDeleteEndpoint={(id) =>
                setEndpoints((prev) => prev.filter((ep) => ep.id !== id))
              }
              onUpdateEndpointBody={(id, body) =>
                setEndpoints((prev) =>
                  prev.map((ep) => (ep.id === id ? { ...ep, bodyTemplate: body } : ep)),
                )
              }
              onUpdateEndpointUrl={(id, newUrl) =>
                setEndpoints((prev) =>
                  prev.map((ep) => {
                    if (ep.id !== id) return ep;
                    try {
                      const parsed = new URL(newUrl);
                      return {
                        ...ep,
                        url: newUrl,
                        origin: parsed.origin,
                        path: parsed.pathname + parsed.search,
                      };
                    } catch {
                      return { ...ep, url: newUrl };
                    }
                  }),
                )
              }
              onEndpointTested={(id, response) => {
                if (response.gameProfile && Object.keys(response.gameProfile).length > 0) {
                  setGameProfile((prev) => ({ ...prev, ...response.gameProfile }));
                }
                setEndpoints((prev) =>
                  prev.map((ep) => {
                    if (ep.id !== id) return ep;
                    const preview = response.error
                      ? response.error
                      : response.appMessage
                        ? response.appMessage
                        : response.isJson
                          ? JSON.stringify(response.json).slice(0, 260)
                          : response.textPreview.slice(0, 260) || `HTTP ${response.status}`;
                    return {
                      ...ep,
                      status: response.status || null,
                      ok: response.ok && response.appOk && response.isJson,
                      isJson: response.isJson,
                      durationMs: response.durationMs,
                      preview,
                    };
                  }),
                );
              }}
              onGoSession={() => setSection('session')}
              onGoAutomation={() => setSection('automation')}
              onLog={logScan}
            />
          )}

          {section === 'video' && (
            <VideoTasksView
              tasks={videoTasks}
              results={videoResults}
              runningTaskId={runningVideoTaskId}
              isRunningAll={videoRunningAll}
              hasSession={Boolean(gameSession)}
              adBlockId={scanResult?.adBlockIds?.[0] || ''}
              watchSeconds={videoWatchSeconds}
              openAdLink={videoOpenAdLink}
              autoInCycle={videoAutoInCycle}
              onChangeWatchSeconds={setVideoWatchSeconds}
              onToggleOpenAdLink={setVideoOpenAdLink}
              onToggleAutoInCycle={setVideoAutoInCycle}
              onRunTask={handleRunVideoTask}
              onRunAll={() => {
                void handleRunAllVideoTasks();
              }}
              onStop={() => {
                videoStopRef.current = true;
                void handleStopAutomation();
              }}
              isReloading={reloadingTasks}
              onReloadTasks={() => {
                void handleReloadTasks();
              }}
              activeAccountLabel={
                tgUser
                  ? tgUser.username
                    ? `@${tgUser.username}`
                    : tgUser.firstName || tgUser.phone
                  : ''
              }
              onAddManualTask={(task) =>
                setVideoTasks((prev) => [task, ...prev.filter((t) => t.id !== task.id)])
              }
              onRemoveTask={(id) =>
                setVideoTasks((prev) => prev.filter((t) => t.id !== id))
              }
              onGoScanner={() => setSection('scanner')}
              gateLink={gateLink}
              gateTaskId={gateTaskId}
              cycleCount={cycleCount}
              cycleRunning={cycleRunning}
              cycleResult={cycleResult}
              onChangeGateLink={setGateLink}
              onChangeGateTaskId={setGateTaskId}
              onChangeCycleCount={setCycleCount}
              onRunCycle={() => {
                void handleRunAdsCycle();
              }}
              onStopCycle={() => {
                void handleStopAdsCycle();
              }}
              candidates={scanCandidates}
              isProbing={isProbing}
              probeLogs={probeLogs}
              hasSyncEndpoint={Boolean(syncEndpoint)}
              onProbe={() => {
                void handleProbeTaskLists();
              }}
              onAddCandidate={handleAddCandidate}
              onAddAllCandidates={handleAddAllCandidates}
              logs={logs}
              onClearLogs={() => {
                setLogs([]);
                setCycleResult(null);
                if (hasBgWorker) {
                  void clearBgLogs(bgTokenRef.current).catch(() => {});
                }
              }}
              syncUrl={syncEndpoint?.url || ''}
              authMode={authMode}
              discoveredActions={scanResult?.actions || []}
            />
          )}

          {section === 'jackpot' && (
            <JackpotView
              gameSession={gameSession}
              endpoints={endpoints}
              gameProfile={gameProfile}
              authMode={authMode}
              jwtToken={jwtToken}
              cookieHeader={cookieHeader}
              onGoScanner={() => setSection('scanner')}
              onGoSession={() => setSection('session')}
              onLog={logScan}
            />
          )}

          {section === 'automation' && (
            <AutomationView
              selectedEndpoints={selectedEndpoints}
              bgEndpointCount={bgEndpointCount}
              gameProfile={gameProfile}
              hasTelegramAuth={Boolean(tgToken)}
              isRunning={isRunning}
              cycleInFlight={cycleInFlight}
              bgStartedAt={bgStartedAt}
              canRunBg={canRunBg}
              intervalMinutes={intervalMinutes}
              autoRefreshSession={autoRefreshSession}
              adsCycleInAuto={adsCycleInAuto}
              hasSyncEndpoint={Boolean(syncEndpoint)}
              stats={stats}
              countdownText={countdownText}
              logs={logs}
              onChangeInterval={setIntervalMinutes}
              onToggleAutoRefresh={setAutoRefreshSession}
              onToggleAdsCycleInAuto={setAdsCycleInAuto}
              onStart={() => {
                void handleStartAutomation();
              }}
              onStop={() => {
                void handleStopAutomation();
              }}
              onRunOnce={() => {
                void handleRunOnce();
              }}
              onClearLogs={() => {
                setLogs([]);
                if (hasBgWorker) {
                  void clearBgLogs(bgTokenRef.current).catch(() => {});
                }
              }}
              onGoScanner={() => setSection('scanner')}
            />
          )}

          <div className={section === 'lucky' ? 'block' : 'hidden'}>
            <LuckyMoneyTapView
              tgToken={tgToken}
              bgTokenRef={bgTokenRef}
              onGoConnect={() => setSection('connect')}
              onStatusChange={(snap: TapWorkerSnapshot) => {
                setLuckyRunning(snap.running);
                setLuckyTotalTaps(snap.stats.totalTaps);
              }}
            />
          </div>
        </main>
      </div>
    </div>
  );
}
