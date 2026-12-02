import { useMemo, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  Loader2,
  Play,
  Plus,
  Radar,
  RefreshCw,
  Search,
  Trash2,
  Unlock,
  Video,
} from 'lucide-react';
import type {
  ActivityLog,
  AdsCycleResult,
  AuthModeId,
  LogLevel,
  TaskCandidate,
  TaskProbeLog,
  VideoTaskDef,
  VideoTaskRunResult,
} from '../types';

interface VideoTasksViewProps {
  tasks: VideoTaskDef[];
  results: Record<string, VideoTaskRunResult>;
  runningTaskId: string | null;
  isRunningAll: boolean;
  hasSession: boolean;
  adBlockId: string;
  watchSeconds: number;
  openAdLink: boolean;
  autoInCycle: boolean;
  onChangeWatchSeconds: (seconds: number) => void;
  onToggleOpenAdLink: (enabled: boolean) => void;
  onToggleAutoInCycle: (enabled: boolean) => void;
  onRunTask: (task: VideoTaskDef) => void;
  onRunAll: () => void;
  onStop: () => void;
  onAddManualTask: (task: VideoTaskDef) => void;
  onRemoveTask: (id: string) => void;
  onGoScanner: () => void;
  candidates: TaskCandidate[];
  isProbing: boolean;
  probeLogs: TaskProbeLog[];
  hasSyncEndpoint: boolean;
  onProbe: () => void;
  onAddCandidate: (candidate: TaskCandidate) => void;
  onAddAllCandidates: () => void;
  gateLink: string;
  gateTaskId: string;
  cycleCount: number;
  cycleRunning: boolean;
  cycleResult: AdsCycleResult | null;
  onChangeGateLink: (value: string) => void;
  onChangeGateTaskId: (value: string) => void;
  onChangeCycleCount: (value: number) => void;
  onRunCycle: () => void;
  onStopCycle: () => void;
  logs: ActivityLog[];
  onClearLogs: () => void;
  syncUrl?: string;
  authMode?: AuthModeId;
  discoveredActions?: string[];
  isReloading?: boolean;
  onReloadTasks?: () => void;
  activeAccountLabel?: string;
}

function isSafeHttpUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function statusOf(
  task: VideoTaskDef,
  result?: VideoTaskRunResult,
): { label: string; tone: string; icon: typeof Clock } {
  if (!result) {
    return task.completed
      ? { label: 'Đã xong hôm nay', tone: 'text-emerald-700 bg-emerald-50 border-emerald-200', icon: CheckCircle2 }
      : { label: 'Chờ chạy', tone: 'text-slate-600 bg-slate-50 border-slate-200', icon: Clock };
  }
  if (result.success && result.verified) {
    return { label: 'Đã nhận thưởng', tone: 'text-emerald-700 bg-emerald-50 border-emerald-200', icon: CheckCircle2 };
  }
  if (result.success) {
    return { label: 'Server báo thành công', tone: 'text-sky-700 bg-sky-50 border-sky-200', icon: CheckCircle2 };
  }
  return { label: 'Chưa nhận được', tone: 'text-red-700 bg-red-50 border-red-200', icon: AlertCircle };
}

export function VideoTasksView({
  tasks,
  results,
  runningTaskId,
  isRunningAll,
  hasSession,
  adBlockId,
  watchSeconds,
  openAdLink,
  autoInCycle,
  onChangeWatchSeconds,
  onToggleOpenAdLink,
  onToggleAutoInCycle,
  onRunTask,
  onRunAll,
  onStop,
  onAddManualTask,
  onRemoveTask,
  onGoScanner,
  candidates,
  isProbing,
  probeLogs,
  hasSyncEndpoint,
  onProbe,
  onAddCandidate,
  onAddAllCandidates,
  gateLink,
  gateTaskId,
  cycleCount,
  cycleRunning,
  cycleResult,
  onChangeGateLink,
  onChangeGateTaskId,
  onChangeCycleCount,
  onRunCycle,
  onStopCycle,
  logs,
  onClearLogs,
  syncUrl = '',
  authMode,
  discoveredActions = [],
  isReloading = false,
  onReloadTasks,
  activeAccountLabel = '',
}: VideoTasksViewProps) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [manualId, setManualId] = useState('');
  const [manualTitle, setManualTitle] = useState('');
  const [manualUrl, setManualUrl] = useState('');
  const [logScope, setLogScope] = useState<'all' | 'bonus' | 'video' | 'errors'>('all');
  const [logSearch, setLogSearch] = useState('');
  const [copiedBonus, setCopiedBonus] = useState(false);
  const [copiedAll, setCopiedAll] = useState(false);

  const pending = tasks.filter((t) => !t.completed && !results[t.id]?.success).length;
  const busy = Boolean(runningTaskId) || isRunningAll;
  const knownIds = new Set(tasks.map((t) => String(t.taskId)));
  const freshCandidates = candidates.filter((c) => !knownIds.has(String(c.taskId)));
  const shownCandidates = freshCandidates.slice(0, 60);

  interface UnifiedLogRow {
    id: string;
    timestamp: number;
    scope: 'bonus' | 'video';
    tag: string;
    level: LogLevel;
    message: string;
    detail?: string;
  }

  const unifiedLogs = useMemo<UnifiedLogRow[]>(() => {
    const rows: UnifiedLogRow[] = [];

    if (cycleResult?.steps) {
      cycleResult.steps.forEach((step, idx) => {
        const level: LogLevel = step.ok
          ? step.phase === 'done' || step.phase === 'unlock' || (step.phase === 'run' && step.label.startsWith('Xong'))
            ? 'success'
            : 'info'
          : step.phase === 'run' || step.phase === 'sync'
            ? 'error'
            : 'warn';
        rows.push({
          id: `bonus-step-${step.at}-${idx}`,
          timestamp: step.at || cycleResult.finishedAt || Date.now(),
          scope: 'bonus',
          tag: `BONUS:${step.phase.toUpperCase()}`,
          level,
          message: step.label,
          detail: step.detail,
        });
      });
    }

    const bonusMsgRe = /(bonus|cụm ads|vòng ads|mở khoá|cổng bonus|kênh thông báo)/i;
    const videoMsgRe = /(nhiệm vụ video|video|quảng cáo|dò server|dò danh sách|taskId|chạy vòng|ads)/i;

    for (const item of logs) {
      const hay = `${item.message} ${item.detail || ''}`;
      if (bonusMsgRe.test(hay)) {
        rows.push({
          id: `log-${item.id}`,
          timestamp: item.timestamp,
          scope: 'bonus',
          tag: 'BONUS',
          level: item.level,
          message: item.message,
          detail: item.detail,
        });
      } else if (videoMsgRe.test(hay) || item.category === 'auto') {
        rows.push({
          id: `log-${item.id}`,
          timestamp: item.timestamp,
          scope: 'video',
          tag: 'VIDEO',
          level: item.level,
          message: item.message,
          detail: item.detail,
        });
      }
    }

    rows.sort((a, b) => b.timestamp - a.timestamp);
    return rows.slice(0, 350);
  }, [cycleResult, logs]);

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return unifiedLogs.filter((row) => {
      if (logScope === 'bonus' && row.scope !== 'bonus') return false;
      if (logScope === 'video' && row.scope !== 'video') return false;
      if (logScope === 'errors' && row.level !== 'error' && row.level !== 'warn') return false;
      if (q) {
        const hay = `${row.tag} ${row.message} ${row.detail || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [unifiedLogs, logScope, logSearch]);

  async function handleCopyBonusLog() {
    if (!cycleResult) return;
    const header = [
      '=== NHẬT KÝ CỤM ADS 1-2 + BONUS 3-4-5 ===',
      `Sync URL: ${syncUrl || '(chưa có)'}`,
      `Auth mode: ${authMode || '(chưa rõ)'}`,
      `AdBlock ID: ${adBlockId || '(trống)'}`,
      `Gate input: taskId=${gateTaskId || '(trống)'} | link=${gateLink || '(trống)'}`,
      `Gate detected: ${cycleResult.gate ? `taskId=${cycleResult.gate.taskId ?? 'trống'} | link=${cycleResult.gate.link || 'trống'}` : '(không có)'}`,
      `Actions từ game: ${discoveredActions.slice(0, 20).join(', ') || '(trống)'}`,
      `Kết quả: ${cycleResult.successCount}/${cycleResult.runCount} · Lý do dừng: ${cycleResult.stoppedReason || 'đang chạy'}`,
      cycleResult.lastSyncPreview ? `Sync gần nhất: ${cycleResult.lastSyncPreview}` : '',
      '--- CÁC BƯỚC ---',
    ].filter(Boolean);

    const lines = cycleResult.steps.map((s) => {
      const t = s.at ? new Date(s.at).toLocaleTimeString('vi-VN') : '--:--:--';
      return `${t} [${s.phase.toUpperCase()}] ${s.ok ? 'OK' : 'ERR'} ${s.label}${s.detail ? ` — ${s.detail}` : ''}`;
    });

    try {
      await navigator.clipboard.writeText([...header, ...lines].join('\n'));
      setCopiedBonus(true);
      setTimeout(() => setCopiedBonus(false), 2000);
    } catch {
      // Ignore clipboard failure
    }
  }

  async function handleCopyAllVideoBonusLogs() {
    const header = [
      '=== NHẬT KÝ HOẠT ĐỘNG VIDEO & BONUS ===',
      `Sync URL: ${syncUrl || '(chưa có)'} | Auth: ${authMode || '(chưa rõ)'} | AdBlock: ${adBlockId || '(trống)'}`,
      `Gate: taskId=${gateTaskId || '(trống)'} | link=${gateLink || '(trống)'}`,
      `Tasks hiện có: ${tasks.map((t) => `#${t.taskId}(${t.title}${t.completed ? ':xong' : ''})`).join(', ') || '(trống)'}`,
      `Actions từ game: ${discoveredActions.slice(0, 20).join(', ') || '(trống)'}`,
      cycleResult?.lastSyncPreview ? `Sync gần nhất: ${cycleResult.lastSyncPreview}` : '',
      '--- CHI TIẾT NHẬT KÝ ---',
    ].filter(Boolean);

    const lines = filteredLogs.map((l) => {
      const t = new Date(l.timestamp).toLocaleTimeString('vi-VN');
      return `${t} [${l.tag}] [${l.level.toUpperCase()}] ${l.message}${l.detail ? ` — ${l.detail}` : ''}`;
    });

    const attemptDump: string[] = [];
    for (const [taskKey, res] of Object.entries(results)) {
      if (!res?.attempts?.length) continue;
      attemptDump.push(`--- Thử nghiệm chi tiết ${taskKey} (#${res.taskId} ${res.title}) ---`);
      for (const a of res.attempts) {
        attemptDump.push(
          `  [${a.status || 'ERR'}] ${a.label} (${a.durationMs}ms) appOk=${a.appOk} -> ${a.message || a.preview || '—'}`,
        );
      }
    }

    try {
      await navigator.clipboard.writeText([...header, ...lines, ...attemptDump].join('\n'));
      setCopiedAll(true);
      setTimeout(() => setCopiedAll(false), 2000);
    } catch {
      // Ignore clipboard failure
    }
  }

  function handleAddManual() {
    const id = manualId.trim();
    if (!id) return;
    onAddManualTask({
      id: `video:manual:${id}`,
      taskId: Number.isFinite(Number(id)) ? Number(id) : id,
      title: manualTitle.trim() || `Nhiệm vụ video #${id}`,
      kind: 'video',
      taskUrl: manualUrl.trim() || undefined,
      contentType: 'form',
      actions: ['do_task', 'watch_ad', 'do_video_task', 'complete_task'],
      completed: false,
      source: 'manual',
      note: 'Thêm thủ công.',
    });
    setManualId('');
    setManualTitle('');
    setManualUrl('');
  }

  return (
    <div className="space-y-6">
      {/* Panel điều khiển */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <Video className="w-4 h-4 text-emerald-600" />
              Bộ chạy nhiệm vụ video
            </h2>
            <p className="text-xs text-slate-500 mt-1 max-w-2xl">
              Tự dò đúng lệnh nhận thưởng cho từng nhiệm vụ xem video/quảng cáo, thử lần lượt các biến thể
              rồi đồng bộ lại trạng thái game để xác nhận tiền đã vào ví.
              {activeAccountLabel ? (
                <span className="ml-1.5 text-slate-700 font-medium">
                  · Tài khoản: {activeAccountLabel}
                </span>
              ) : null}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {onReloadTasks && (
              <button
                type="button"
                disabled={isReloading || busy || (!hasSession && !activeAccountLabel)}
                onClick={onReloadTasks}
                title="Lấy lại phiên game theo tài khoản hiện tại và tải lại danh sách nhiệm vụ không cần F5"
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 disabled:opacity-50 rounded-md cursor-pointer"
              >
                <RefreshCw className={`w-4 h-4 ${isReloading ? 'animate-spin text-emerald-600' : ''}`} />
                {isReloading ? 'Đang làm mới…' : 'Làm mới nhiệm vụ'}
              </button>
            )}
            {busy ? (
              <button
                type="button"
                onClick={onStop}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-md cursor-pointer"
              >
                <Loader2 className="w-4 h-4 animate-spin" />
                Đang chạy… (bấm để dừng)
              </button>
            ) : (
              <button
                type="button"
                disabled={!hasSession || pending === 0 || isReloading}
                onClick={onRunAll}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-md cursor-pointer"
              >
                <Play className="w-4 h-4" />
                Chạy tất cả ({pending})
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-3 border-t border-slate-200">
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-xs font-medium text-slate-700">Chờ mô phỏng xem video</div>
              <div className="text-[11px] text-slate-500">Giữ kết nối đủ lâu trước khi nhận thưởng</div>
            </div>
            <select
              value={watchSeconds}
              disabled={busy}
              onChange={(e) => onChangeWatchSeconds(Number(e.target.value))}
              className="px-3 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-md disabled:opacity-60"
            >
              <option value={0}>0 giây</option>
              <option value={5}>5 giây</option>
              <option value={10}>10 giây</option>
              <option value={15}>15 giây</option>
              <option value={30}>30 giây</option>
            </select>
          </div>

          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-xs font-medium text-slate-700">Mở link quảng cáo trước</div>
              <div className="text-[11px] text-slate-500">Gửi lượt mở link rồi mới nhận thưởng</div>
            </div>
            <input
              type="checkbox"
              checked={openAdLink}
              disabled={busy}
              onChange={(e) => onToggleOpenAdLink(e.target.checked)}
              aria-label="Mở link quảng cáo trước khi nhận thưởng"
              className="w-4 h-4 accent-emerald-600 cursor-pointer disabled:opacity-40"
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-xs font-medium text-slate-700">Chạy kèm chế độ tự động</div>
              <div className="text-[11px] text-slate-500">Mỗi chu kỳ tự làm lại nhiệm vụ video còn thiếu</div>
            </div>
            <input
              type="checkbox"
              checked={autoInCycle}
              onChange={(e) => onToggleAutoInCycle(e.target.checked)}
              aria-label="Chạy nhiệm vụ video trong chu kỳ tự động"
              className="w-4 h-4 accent-emerald-600 cursor-pointer"
            />
          </div>
        </div>

        {adBlockId && (
          <div className="text-[11px] text-slate-500 font-mono">
            Ads block ID phát hiện được: {adBlockId}
          </div>
        )}
      </div>

      {/* Vòng tự động: Ads 1-2 + mở khoá Bonus 3-4-5 */}
      <div className="bg-white border border-emerald-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <Unlock className="w-4 h-4 text-emerald-600" />
              Chạy trọn cụm Ads 1-2 + Bonus 3-4-5
            </h2>
            <p className="text-xs text-slate-500 mt-1 max-w-2xl">
              Chạy nền trên máy chủ: tự đồng bộ nhiệm vụ mới nhất, vào kênh thông báo, gửi lệnh mở khoá bonus
              và chạy lần lượt Ads + Bonus mà không cần treo tab.
            </p>
          </div>
          {cycleRunning ? (
            <button
              type="button"
              onClick={onStopCycle}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-md cursor-pointer shrink-0"
            >
              <Loader2 className="w-4 h-4 animate-spin" />
              Dừng vòng chạy
            </button>
          ) : (
            <button
              type="button"
              disabled={!hasSession || !hasSyncEndpoint}
              onClick={onRunCycle}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-md cursor-pointer shrink-0"
            >
              <RefreshCw className="w-4 h-4" />
              Chạy cả vòng ({cycleCount})
            </button>
          )}
        </div>

        {cycleRunning && (
          <div className="rounded-md bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-800">
            Vòng Ads + Bonus đang chạy nền trên máy chủ — bạn có thể thoát tab hoặc chuyển sang ứng dụng khác, tiến trình vẫn chạy tiếp và tự cập nhật khi quay lại.
          </div>
        )}

        {!cycleRunning && (!hasSession || !hasSyncEndpoint) && (
          <div className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
            {!hasSession
              ? 'Chưa có phiên Mini App — hoàn tất Bước 2 trước khi chạy vòng Ads + Bonus.'
              : 'Chưa có endpoint đồng bộ của game — hãy bấm Quét game ở Bước 3 trước.'}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-3 border-t border-slate-200">
          <label className="block">
            <span className="text-xs font-medium text-slate-700">Link kênh mở khoá</span>
            <span className="block text-[11px] text-slate-500 mb-1">
              Link kênh thông báo bot mở khi bấm cổng bonus
            </span>
            <input
              type="text"
              value={gateLink}
              disabled={cycleRunning}
              onChange={(e) => onChangeGateLink(e.target.value)}
              placeholder="https://t.me/tenkenh"
              className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:border-emerald-600 disabled:opacity-60"
            />
          </label>
          <label className="block">
            <span className="text-xs font-medium text-slate-700">taskId cổng bonus</span>
            <span className="block text-[11px] text-slate-500 mb-1">
              Số của nhiệm vụ “Bonus ads 3-4-5” (nếu biết)
            </span>
            <input
              type="text"
              inputMode="numeric"
              value={gateTaskId}
              disabled={cycleRunning}
              onChange={(e) => onChangeGateTaskId(e.target.value)}
              placeholder="vd: 9"
              className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:border-emerald-600 disabled:opacity-60"
            />
          </label>
          <label className="block">
            <span className="text-xs font-medium text-slate-700">Số vòng tối đa</span>
            <span className="block text-[11px] text-slate-500 mb-1">
              Mỗi vòng = mở khoá (nếu cần) + làm 1 nhiệm vụ
            </span>
            <select
              value={cycleCount}
              disabled={cycleRunning}
              onChange={(e) => onChangeCycleCount(Number(e.target.value))}
              className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md disabled:opacity-60"
            >
              {[4, 6, 8, 10, 12, 16].map((n) => (
                <option key={n} value={n}>
                  {n} vòng
                </option>
              ))}
            </select>
          </label>
        </div>

        {cycleResult && (
          <div className="pt-3 border-t border-slate-200 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                <span className="font-semibold text-slate-900">
                  Xong {cycleResult.successCount}/{cycleResult.runCount} nhiệm vụ
                </span>
                <span className="text-slate-600">{cycleResult.stoppedReason || (cycleRunning ? 'Đang chạy…' : '')}</span>
                {cycleResult.profile && Object.keys(cycleResult.profile).length > 0 && (
                  <span className="text-slate-500">
                    {Object.entries(cycleResult.profile)
                      .map(([label, value]) => `${label}: ${value}`)
                      .join(' · ')}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={handleCopyBonusLog}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
              >
                {copiedBonus ? (
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                {copiedBonus ? 'Đã chép nhật ký Bonus' : 'Sao chép nhật ký Bonus'}
              </button>
            </div>

            {cycleResult.results.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {cycleResult.results.map((item, idx) => (
                  <span
                    key={`cycle-${String(item.taskId)}-${idx}`}
                    className={`inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded border ${
                      item.success
                        ? 'text-emerald-700 bg-emerald-50 border-emerald-200'
                        : 'text-amber-700 bg-amber-50 border-amber-200'
                    }`}
                    title={item.message}
                  >
                    {item.success ? (
                      <CheckCircle2 className="w-3 h-3" />
                    ) : (
                      <AlertCircle className="w-3 h-3" />
                    )}
                    #{String(item.taskId)} {item.title}
                  </span>
                ))}
              </div>
            )}

            {/* Bảng nhật ký từng bước của Cụm Ads & Bonus (luôn hiển thị rõ chi tiết) */}
            <div className="rounded-md border border-slate-200 overflow-hidden">
              <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className="font-semibold text-slate-700">
                  Nhật ký chi tiết Cụm Ads & Bonus ({cycleResult.steps.length} bước)
                </span>
                {cycleResult.gate && (
                  <span className="font-mono text-slate-500">
                    Gate: taskId={String(cycleResult.gate.taskId ?? '0')}
                    {cycleResult.gate.link ? ` · ${cycleResult.gate.link}` : ''}
                  </span>
                )}
              </div>
              <div className="max-h-72 overflow-y-auto divide-y divide-slate-100">
                {cycleResult.steps.map((step, index) => (
                  <div key={`step-${index}`} className="px-3 py-2 text-[11px] flex items-start gap-2.5">
                    <span className="font-mono tabular-nums text-slate-400 shrink-0">
                      {step.at ? new Date(step.at).toLocaleTimeString('vi-VN') : '--:--:--'}
                    </span>
                    <span
                      className={`font-mono uppercase text-[10px] font-semibold px-1.5 py-0.5 rounded shrink-0 ${
                        step.ok
                          ? 'bg-emerald-50 text-emerald-700'
                          : step.phase === 'run' || step.phase === 'sync'
                            ? 'bg-red-50 text-red-700'
                            : 'bg-amber-50 text-amber-700'
                      }`}
                    >
                      {step.phase}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className={step.ok ? 'text-slate-800 font-medium' : 'text-red-700 font-medium'}>
                        {step.label}
                      </div>
                      {step.detail && (
                        <div className="font-mono text-[11px] text-slate-500 mt-0.5 break-words whitespace-pre-wrap">
                          {step.detail}
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Mọi nhiệm vụ bộ quét nhặt được — kể cả tab Video mà game render bằng JS */}
      {(candidates.length > 0 || hasSyncEndpoint) && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-xs font-semibold text-slate-900">
                Nhiệm vụ quét được trên game ({freshCandidates.length} chưa đưa vào)
              </h3>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Liệt kê mọi taskId tìm thấy trong HTML/JS/trạng thái game. Nhiệm vụ nào không nằm trong
                danh sách video ở dưới thì bấm “Chạy như video” để đưa sang.
              </p>
            </div>
            <div className="flex items-center gap-2">
              {freshCandidates.length > 0 && (
                <button
                  type="button"
                  onClick={onAddAllCandidates}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Thêm tất cả
                </button>
              )}
              <button
                type="button"
                disabled={!hasSyncEndpoint || isProbing}
                onClick={onProbe}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-md cursor-pointer"
              >
                {isProbing ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Radar className="w-3.5 h-3.5" />
                )}
                {isProbing ? 'Đang dò…' : 'Dò nhiệm vụ từ server'}
              </button>
            </div>
          </div>

          {shownCandidates.length === 0 ? (
            <div className="px-5 py-4 text-xs text-slate-500">
              Chưa có taskId nào ngoài danh sách video. Bấm “Dò nhiệm vụ từ server” để gọi thẳng API danh
              sách nhiệm vụ của game.
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {shownCandidates.map((candidate) => (
                <div
                  key={`cand-${String(candidate.taskId)}`}
                  className="px-5 py-2 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="text-xs text-slate-800 truncate">
                      {candidate.title || `Nhiệm vụ #${String(candidate.taskId)} (chưa rõ loại)`}
                    </div>
                    <div className="text-[10px] text-slate-500 font-mono mt-0.5 flex flex-wrap gap-x-3">
                      <span>taskId={String(candidate.taskId)}</span>
                      <span className="uppercase">
                        {candidate.videoHint ? 'video/ads' : 'chưa rõ'}
                      </span>
                      {candidate.url && <span className="truncate max-w-[220px]">{candidate.url}</span>}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onAddCandidate(candidate)}
                    className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-emerald-700 border border-emerald-300 hover:bg-emerald-50 rounded-md cursor-pointer"
                  >
                    <Plus className="w-3 h-3" />
                    Chạy như video
                  </button>
                </div>
              ))}
            </div>
          )}

          {probeLogs.length > 0 && (
            <details className="border-t border-slate-200">
              <summary className="px-5 py-2 text-[11px] text-slate-600 cursor-pointer">
                Chi tiết dò server ({probeLogs.length} lần gọi)
              </summary>
              <div className="px-5 pb-3 space-y-1">
                {probeLogs.map((log, index) => (
                  <div key={`probe-${index}`} className="text-[10px] font-mono text-slate-600">
                    <span className={log.httpOk ? 'text-emerald-700' : 'text-red-600'}>
                      [{log.status || 'ERR'}]
                    </span>{' '}
                    {log.action} → {log.found} nhiệm vụ {log.message ? `· ${log.message}` : ''}
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      )}

      {/* Danh sách nhiệm vụ */}
      {tasks.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-lg px-6 py-8 text-center space-y-3">
          <div className="text-sm font-medium text-slate-900">Chưa có nhiệm vụ video nào</div>
          <p className="text-xs text-slate-500 max-w-xl mx-auto">
            Quét lại game ở Bước 3 để bộ quét đọc bảng nhiệm vụ, hoặc thêm thủ công bên dưới nếu bạn đã
            biết taskId của nhiệm vụ xem video.
          </p>
          <button
            type="button"
            onClick={onGoScanner}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-md cursor-pointer"
          >
            <Radar className="w-3.5 h-3.5" />
            Quay lại Bước 3 để quét
          </button>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-slate-900">
              Nhiệm vụ video phát hiện được ({tasks.length})
            </h3>
            <span className="text-[11px] text-slate-400">
              {tasks.filter((t) => t.completed).length} đã xong hôm nay
            </span>
          </div>
          <div className="divide-y divide-slate-200">
            {tasks.map((task) => {
              const result = results[task.id];
              const status = statusOf(task, result);
              const StatusIcon = status.icon;
              const isThisRunning = runningTaskId === task.id;
              return (
                <div key={task.id} className="px-5 py-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-medium text-slate-900">{task.title}</span>
                        <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                          {task.kind}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border ${status.tone}`}
                        >
                          <StatusIcon className="w-3 h-3" />
                          {status.label}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 font-mono mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span>taskId={String(task.taskId)}</span>
                        {task.reward && <span>thưởng: {task.reward}</span>}
                        {task.actions.length > 0 && (
                          <span>action: {task.actions.slice(0, 3).join(' / ')}</span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {task.taskUrl && isSafeHttpUrl(task.taskUrl) && (
                        <a
                          href={task.taskUrl}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          Mở link
                        </a>
                      )}
                      <button
                        type="button"
                        disabled={busy || !hasSession}
                        onClick={() => onRunTask(task)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-md cursor-pointer"
                      >
                        {isThisRunning ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Play className="w-3.5 h-3.5" />
                        )}
                        {isThisRunning ? 'Đang chạy' : 'Chạy'}
                      </button>
                      {task.source === 'manual' && (
                        <button
                          type="button"
                          onClick={() => onRemoveTask(task.id)}
                          className="p-1.5 text-slate-400 hover:text-red-600 cursor-pointer"
                          aria-label="Xoá nhiệm vụ"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  {result && (
                    <div className="text-xs text-slate-600">
                      <span className={result.success ? 'text-emerald-700' : 'text-red-600'}>
                        {result.message}
                      </span>
                      {result.attempts.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setExpanded(expanded === task.id ? null : task.id)}
                          className="ml-2 text-[11px] font-medium text-slate-500 hover:text-slate-800 cursor-pointer"
                        >
                          {expanded === task.id ? 'Ẩn chi tiết' : `Chi tiết ${result.attempts.length} lần thử`}
                        </button>
                      )}
                    </div>
                  )}

                  {expanded === task.id && result && (
                    <div className="mt-1 border border-slate-200 rounded-md divide-y divide-slate-100 text-[11px] font-mono">
                      {result.attempts.map((attempt, index) => (
                        <div key={`${attempt.action}-${index}`} className="px-3 py-1.5">
                          <div className="flex items-center gap-2">
                            <span
                              className={
                                attempt.appOk && attempt.httpOk
                                  ? 'text-emerald-700'
                                  : 'text-amber-700'
                              }
                            >
                              {attempt.status || 'ERR'}
                            </span>
                            <span className="text-slate-700">{attempt.label}</span>
                            <span className="text-slate-400">{attempt.durationMs}ms</span>
                          </div>
                          <div className="text-slate-500 truncate">
                            {attempt.message || attempt.preview || '—'}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Thêm thủ công */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
        <div>
          <h3 className="text-xs font-semibold text-slate-900">Thêm nhiệm vụ video thủ công</h3>
          <p className="text-[11px] text-slate-500 mt-0.5">
            Dùng khi game đổi giao diện khiến bộ quét không đọc được taskId. Nhập đúng số nhiệm vụ là chạy được.
          </p>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
          <input
            type="text"
            inputMode="numeric"
            placeholder="taskId (vd: 7)"
            value={manualId}
            onChange={(e) => setManualId(e.target.value)}
            className="px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:border-emerald-600"
          />
          <input
            type="text"
            placeholder="Tên nhiệm vụ (tuỳ chọn)"
            value={manualTitle}
            onChange={(e) => setManualTitle(e.target.value)}
            className="px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:border-emerald-600"
          />
          <input
            type="text"
            placeholder="Link quảng cáo (tuỳ chọn)"
            value={manualUrl}
            onChange={(e) => setManualUrl(e.target.value)}
            className="px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:border-emerald-600"
          />
          <button
            type="button"
            disabled={!manualId.trim()}
            onClick={handleAddManual}
            className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 disabled:opacity-50 rounded-md cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            Thêm vào danh sách
          </button>
        </div>
      </div>

      {/* Bảng nhật ký hoạt động tổng hợp cho Task Video & Task Bonus */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-xs font-semibold text-slate-900">
              Bảng nhật ký hoạt động — Task Video &amp; Task Bonus ({filteredLogs.length})
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Hiển thị đầy đủ lệnh gửi lên game, mã HTTP và phản hồi từ máy chủ để dễ kiểm tra lỗi.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder="Tìm nhật ký…"
                value={logSearch}
                onChange={(e) => setLogSearch(e.target.value)}
                className="pl-8 pr-2.5 py-1 text-xs bg-white border border-slate-300 rounded-md w-36 focus:outline-none focus:border-emerald-600"
              />
            </div>
            <select
              value={logScope}
              onChange={(e) => setLogScope(e.target.value as 'all' | 'bonus' | 'video' | 'errors')}
              className="px-2.5 py-1 text-xs bg-white border border-slate-300 rounded-md"
            >
              <option value="all">Tất cả (Video + Bonus)</option>
              <option value="bonus">Chỉ Cụm Ads &amp; Bonus</option>
              <option value="video">Chỉ Nhiệm vụ Video</option>
              <option value="errors">Chỉ lỗi &amp; cảnh báo</option>
            </select>
            <button
              type="button"
              onClick={handleCopyAllVideoBonusLogs}
              disabled={filteredLogs.length === 0 && Object.keys(results).length === 0}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 disabled:opacity-50 rounded-md cursor-pointer"
            >
              {copiedAll ? (
                <Check className="w-3.5 h-3.5 text-emerald-600" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              {copiedAll ? 'Đã chép' : 'Sao chép'}
            </button>
            <button
              type="button"
              onClick={onClearLogs}
              disabled={unifiedLogs.length === 0}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-600 hover:text-red-600 disabled:opacity-50 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Xoá
            </button>
          </div>
        </div>

        <div className="max-h-96 overflow-y-auto divide-y divide-slate-100">
          {filteredLogs.length === 0 ? (
            <div className="px-5 py-8 text-center text-xs text-slate-400">
              Chưa có nhật ký nào cho Nhiệm vụ Video hoặc Cụm Ads &amp; Bonus. Hãy bấm chạy để xem chi tiết từng bước tại đây.
            </div>
          ) : (
            filteredLogs.map((row) => (
              <div
                key={row.id}
                className="px-5 py-2.5 flex items-start gap-3 text-xs hover:bg-slate-50/70"
              >
                <span className="font-mono tabular-nums text-slate-400 shrink-0">
                  {new Date(row.timestamp).toLocaleTimeString('vi-VN')}
                </span>
                <span
                  className={`font-mono text-[10px] font-semibold px-1.5 py-0.5 rounded shrink-0 ${
                    row.scope === 'bonus'
                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                      : 'bg-slate-100 text-slate-700 border border-slate-200'
                  }`}
                >
                  {row.tag}
                </span>
                <span
                  className={`font-mono uppercase text-[10px] font-semibold w-12 shrink-0 pt-0.5 ${
                    row.level === 'success'
                      ? 'text-emerald-700'
                      : row.level === 'error'
                        ? 'text-red-600'
                        : row.level === 'warn'
                          ? 'text-amber-700'
                          : 'text-slate-500'
                  }`}
                >
                  {row.level}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-slate-800 break-words">{row.message}</div>
                  {row.detail && (
                    <div className="font-mono text-[11px] text-slate-500 mt-0.5 break-words whitespace-pre-wrap">
                      {row.detail}
                    </div>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
