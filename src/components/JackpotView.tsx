import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  Play,
  SlidersHorizontal,
  Square,
  Target,
  Trash2,
  XCircle,
} from 'lucide-react';
import { proxyGameRequest } from '../api';
import type {
  AuthModeId,
  DiscoveredEndpoint,
  GameSessionData,
  LogLevel,
  ProxyRequestResponse,
} from '../types';

const DEFAULT_PARAM_NAMES = [
  'prize',
  'result',
  'reward',
  'value',
  'amount',
  'jackpot',
  'prize_id',
  'prizeIndex',
  'index',
  'win',
  'coins',
  'coin',
  'xu',
  'points',
];

interface JackpotAttempt {
  id: string;
  label: string;
  paramName: string | null;
  value: string | null;
  status: number | null;
  ok: boolean;
  appOk: boolean;
  appMessage?: string;
  hit: boolean;
  foundNumbers: number[];
  durationMs: number;
  snippet: string;
  raw: unknown;
  error?: string;
}

interface JackpotViewProps {
  gameSession: GameSessionData | null;
  endpoints: DiscoveredEndpoint[];
  gameProfile: Record<string, string | number>;
  authMode: AuthModeId;
  jwtToken: string;
  cookieHeader: string;
  onGoScanner: () => void;
  onGoSession: () => void;
  onLog: (level: LogLevel, message: string, detail?: string) => void;
}

function extractNumbers(value: unknown, out: number[] = []): number[] {
  if (typeof value === 'number' && Number.isFinite(value)) {
    out.push(value);
  } else if (typeof value === 'string') {
    const matches = value.match(/-?\d+(?:\.\d+)?/g);
    if (matches) {
      for (const m of matches) {
        const n = Number(m);
        if (Number.isFinite(n)) out.push(n);
      }
    }
  } else if (Array.isArray(value)) {
    for (const item of value) extractNumbers(item, out);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) extractNumbers(item, out);
  }
  return out;
}

function formatSnippet(res: ProxyRequestResponse): string {
  if (res.error) return res.error;
  if (res.isJson) {
    try {
      return JSON.stringify(res.json).slice(0, 600);
    } catch {
      return res.textPreview.slice(0, 600);
    }
  }
  return res.textPreview.slice(0, 600) || `HTTP ${res.status}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function JackpotView({
  gameSession,
  endpoints,
  gameProfile,
  authMode,
  jwtToken,
  cookieHeader,
  onGoScanner,
  onGoSession,
  onLog,
}: JackpotViewProps) {
  const detectedSpinEndpoint = useMemo(
    () =>
      endpoints.find((ep) =>
        /spin_jackpot/i.test(
          `${ep.label || ''} ${ep.path || ''} ${ep.bodyTemplate || ''} ${ep.url || ''}`,
        ),
      ),
    [endpoints],
  );

  const [spinUrl, setSpinUrl] = useState('');
  const [baseBody, setBaseBody] = useState('initData={{initDataUrl}}&action=spin_jackpot');
  const [contentType, setContentType] = useState<'form' | 'json'>('form');
  const [targetNumber, setTargetNumber] = useState('5000');
  const [paramListText, setParamListText] = useState(DEFAULT_PARAM_NAMES.join(', '));
  const [runBaseline, setRunBaseline] = useState(true);
  const [stopOnHit, setStopOnHit] = useState(true);
  const [running, setRunning] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [attempts, setAttempts] = useState<JackpotAttempt[]>([]);

  const stopRef = useRef(false);

  useEffect(() => {
    if (detectedSpinEndpoint && !spinUrl) {
      setSpinUrl(detectedSpinEndpoint.url);
      if (detectedSpinEndpoint.bodyTemplate) {
        setBaseBody(detectedSpinEndpoint.bodyTemplate);
      }
      if (detectedSpinEndpoint.contentType) {
        setContentType(detectedSpinEndpoint.contentType);
      }
    }
  }, [detectedSpinEndpoint, spinUrl]);

  const paramNames = useMemo(
    () =>
      paramListText
        .split(/[,\n;]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    [paramListText],
  );

  const maxSpins = paramNames.length + (runBaseline ? 1 : 0);
  const availableSpins =
    gameProfile['Lượt quay Jackpot'] ?? gameProfile.available_spins;

  const handleLoadFromScan = () => {
    if (!detectedSpinEndpoint) return;
    setSpinUrl(detectedSpinEndpoint.url);
    setBaseBody(
      detectedSpinEndpoint.bodyTemplate || 'initData={{initDataUrl}}&action=spin_jackpot',
    );
    setContentType(detectedSpinEndpoint.contentType || 'form');
  };

  const buildBody = (paramName: string | null, value: string | null): string => {
    if (contentType === 'json') {
      let obj: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(baseBody || '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        obj = {};
      }
      if (paramName && value !== null) {
        obj[paramName] = Number.isFinite(Number(value)) ? Number(value) : value;
      }
      return JSON.stringify(obj);
    }

    const base = baseBody || 'initData={{initDataUrl}}&action=spin_jackpot';
    if (!paramName || value === null) return base;
    const sep = !base || base.endsWith('&') ? '' : '&';
    return `${base}${sep}${encodeURIComponent(paramName)}=${encodeURIComponent(value)}`;
  };

  const executeAttempt = async (
    paramName: string | null,
    value: string | null,
    label: string,
  ): Promise<JackpotAttempt> => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    if (!gameSession) {
      return {
        id,
        label,
        paramName,
        value,
        status: null,
        ok: false,
        appOk: false,
        hit: false,
        foundNumbers: [],
        durationMs: 0,
        snippet: '',
        raw: null,
        error: 'Chưa có phiên Mini App',
      };
    }

    try {
      const res = await proxyGameRequest({
        url: spinUrl.trim(),
        method: 'POST',
        pageOrigin: gameSession.pageOrigin,
        initData: gameSession.initData,
        authMode,
        contentType,
        jwtToken: jwtToken || undefined,
        cookieHeader: cookieHeader || undefined,
        body: buildBody(paramName, value),
      });

      const nums = extractNumbers(res.json);
      const target = Number(targetNumber);
      const hit =
        Number.isFinite(target) &&
        nums.some((n) => Math.abs(n - target) < 1e-9) &&
        res.ok &&
        res.appOk;

      return {
        id,
        label,
        paramName,
        value,
        status: res.status || null,
        ok: res.ok,
        appOk: res.appOk,
        appMessage: res.appMessage,
        hit,
        foundNumbers: Array.from(new Set(nums)).slice(0, 24),
        durationMs: res.durationMs,
        snippet: formatSnippet(res),
        raw: res.json,
        error: res.error,
      };
    } catch (err) {
      return {
        id,
        label,
        paramName,
        value,
        status: null,
        ok: false,
        appOk: false,
        hit: false,
        foundNumbers: [],
        durationMs: 0,
        snippet: '',
        raw: null,
        error: err instanceof Error ? err.message : 'Lỗi kết nối',
      };
    }
  };

  const handleRun = async () => {
    if (!gameSession) {
      onLog('warn', 'Chưa có phiên Mini App — không chạy được ép số.');
      return;
    }
    if (!spinUrl.trim()) {
      onLog('warn', 'Chưa có đường dẫn quay jackpot. Bấm "Lấy từ bản quét" hoặc dán tay.');
      return;
    }
    if (paramNames.length === 0) {
      onLog('warn', 'Chưa nhập tên tham số nào để thử.');
      return;
    }

    stopRef.current = false;
    setRunning(true);
    setAttempts([]);
    const history: JackpotAttempt[] = [];

    if (runBaseline) {
      setStatusText('Lượt kiểm tra gốc (không ép số)…');
      const baseline = await executeAttempt(null, null, 'Kiểm tra gốc');
      history.push(baseline);
      setAttempts([...history]);
      onLog(
        baseline.ok ? 'info' : 'warn',
        `Kiểm tra gốc → ${baseline.appMessage || baseline.status || 'không phản hồi'}`,
        baseline.snippet.slice(0, 200),
      );
    }

    for (let i = 0; i < paramNames.length && !stopRef.current; i += 1) {
      const paramName = paramNames[i];
      setStatusText(`Thử ${i + 1}/${paramNames.length}: ${paramName}=${targetNumber}`);
      const attempt = await executeAttempt(
        paramName,
        targetNumber,
        `${paramName}=${targetNumber}`,
      );
      history.push(attempt);
      setAttempts([...history]);

      if (attempt.hit) {
        onLog(
          'success',
          `ĂN RỒI: server nhận tham số "${paramName}" → trả về ${targetNumber}.`,
          attempt.snippet.slice(0, 200),
        );
        if (stopOnHit) break;
      } else {
        onLog(
          'info',
          `Thử ${paramName} → ${attempt.appOk ? 'OK' : attempt.appMessage || `HTTP ${attempt.status ?? '?'}`}`,
          attempt.snippet.slice(0, 160),
        );
      }

      if (stopRef.current) break;
      await sleep(700);
    }

    setStatusText('');
    setRunning(false);
    stopRef.current = false;
  };

  const winner = attempts.find((a) => a.hit && a.paramName !== null);

  const buildReport = () => ({
    exportedAt: new Date().toISOString(),
    pageUrl: gameSession?.pageUrl || '',
    spinUrl,
    baseBody,
    contentType,
    targetNumber,
    paramNames,
    winnerParam: winner?.paramName || null,
    attempts: attempts.map((a) => ({
      label: a.label,
      param: a.paramName,
      value: a.value,
      status: a.status,
      ok: a.ok,
      appOk: a.appOk,
      appMessage: a.appMessage,
      hit: a.hit,
      numbers: a.foundNumbers,
      response: a.raw,
    })),
  });

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(buildReport(), null, 2));
      onLog('success', 'Đã copy báo cáo ép số vào clipboard.');
    } catch {
      onLog('warn', 'Trình duyệt chặn clipboard — dùng nút tải file.');
    }
  };

  const handleDownloadReport = () => {
    const blob = new Blob([JSON.stringify(buildReport(), null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'jackpot-force-report.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-5">
      {/* Warning Banner */}
      <div className="bg-amber-50 border border-amber-200 rounded-lg p-4">
        <div className="flex gap-3">
          <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
          <div className="text-sm text-amber-900 space-y-1.5">
            <p className="font-semibold">
              Đọc trước khi bấm chạy — mỗi lần thử là mất 1 lượt quay thật
            </p>
            <ul className="list-disc pl-4 space-y-1 text-amber-800">
              <li>
                Server game gần như chắc chắn tự quay. Tool chỉ gửi{' '}
                <code className="bg-amber-100 px-1 rounded">initData</code> +{' '}
                <code className="bg-amber-100 px-1 rounded">action=spin_jackpot</code>, không có
                tham số số.
              </li>
              <li>
                Nếu mục <span className="font-medium">Nhiệm vụ kênh</span> còn thì tool tự cộng
                lượt — đó vẫn là cách tăng jackpot chắc chắn nhất.
              </li>
              <li>
                Chỉ chạy khi bạn còn lượt dư. Nếu server từ chối (báo thiếu lượt / lỗi) thì dừng,
                đừng đốt lượt.
              </li>
            </ul>
            {availableSpins !== undefined && (
              <p className="font-mono text-xs text-amber-900">
                Lượt quay máy chủ báo: {String(availableSpins)}
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Config & Test Controls */}
      <div className="grid gap-5 lg:grid-cols-2">
        <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <SlidersHorizontal className="w-4 h-4 text-emerald-600" />
              Cấu hình đường dẫn quay
            </h3>
            <button
              type="button"
              onClick={handleLoadFromScan}
              disabled={!detectedSpinEndpoint}
              className="text-xs px-2.5 py-1 rounded border border-slate-300 text-slate-700 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
            >
              Lấy từ bản quét
            </button>
          </div>

          {!detectedSpinEndpoint && (
            <div className="text-xs bg-slate-50 border border-slate-200 rounded p-2.5 text-slate-600">
              Chưa thấy đường dẫn <code>spin_jackpot</code> trong bản quét.{' '}
              <button
                type="button"
                onClick={onGoScanner}
                className="text-emerald-700 underline cursor-pointer"
              >
                Qua bước 03 quét game
              </button>{' '}
              rồi quay lại, hoặc dán URL tay bên dưới.
            </div>
          )}

          <label className="block text-xs font-medium text-slate-600">
            URL endpoint quay
            <input
              value={spinUrl}
              onChange={(e) => setSpinUrl(e.target.value)}
              placeholder="https://game.example.com/api.php"
              className="mt-1 w-full font-mono text-xs px-2.5 py-2 border border-slate-300 rounded focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </label>

          <label className="block text-xs font-medium text-slate-600">
            Body gốc (giữ nguyên <code>{'{{initDataUrl}}'}</code>)
            <textarea
              value={baseBody}
              onChange={(e) => setBaseBody(e.target.value)}
              rows={3}
              className="mt-1 w-full font-mono text-xs px-2.5 py-2 border border-slate-300 rounded focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </label>

          <div className="flex items-center gap-3 text-xs">
            <span className="text-slate-600 font-medium">Kiểu gửi:</span>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="radio"
                checked={contentType === 'form'}
                onChange={() => setContentType('form')}
              />
              form
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="radio"
                checked={contentType === 'json'}
                onChange={() => setContentType('json')}
              />
              json
            </label>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
          <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
            <Target className="w-4 h-4 text-emerald-600" />
            Thử ép số
          </h3>

          <label className="block text-xs font-medium text-slate-600">
            Số bạn muốn ra
            <input
              value={targetNumber}
              onChange={(e) => setTargetNumber(e.target.value.replace(/[^\d.-]/g, ''))}
              className="mt-1 w-full font-mono text-sm px-2.5 py-2 border border-slate-300 rounded focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </label>

          <label className="block text-xs font-medium text-slate-600">
            Tên tham số sẽ thử (mỗi dòng / dấu phẩy = 1 lượt quay)
            <textarea
              value={paramListText}
              onChange={(e) => setParamListText(e.target.value)}
              rows={3}
              className="mt-1 w-full font-mono text-xs px-2.5 py-2 border border-slate-300 rounded focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </label>

          <div className="flex flex-wrap gap-3 text-xs text-slate-700">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={runBaseline}
                onChange={(e) => setRunBaseline(e.target.checked)}
              />
              Gửi 1 lượt kiểm tra gốc trước
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={stopOnHit}
                onChange={(e) => setStopOnHit(e.target.checked)}
              />
              Ăn là dừng ngay
            </label>
          </div>

          <div className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded p-2.5">
            Sẽ tốn tối đa{' '}
            <span className="font-mono font-semibold text-slate-900">{maxSpins}</span> lượt quay
            {availableSpins !== undefined && Number(availableSpins) < maxSpins && (
              <span className="text-amber-700">
                {' '}
                — nhiều hơn số lượt máy chủ báo, cân nhắc giảm danh sách
              </span>
            )}
            .
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => {
                void handleRun();
              }}
              disabled={running || !gameSession}
              className="flex items-center gap-2 px-3.5 py-2 rounded-md bg-emerald-600 text-white text-sm font-medium hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
            >
              <Play className="w-4 h-4" />
              {running ? 'Đang chạy…' : 'Chạy thử ép số'}
            </button>
            <button
              type="button"
              onClick={() => {
                stopRef.current = true;
                setStatusText('Đang dừng sau lượt hiện tại…');
              }}
              disabled={!running}
              className="flex items-center gap-2 px-3.5 py-2 rounded-md border border-slate-300 text-slate-700 text-sm hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
            >
              <Square className="w-4 h-4" />
              Dừng
            </button>
            <button
              type="button"
              onClick={() => {
                setAttempts([]);
                setStatusText('');
              }}
              disabled={running || attempts.length === 0}
              className="flex items-center gap-2 px-3.5 py-2 rounded-md border border-slate-300 text-slate-700 text-sm hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
            >
              <Trash2 className="w-4 h-4" />
              Xoá kết quả
            </button>
            {!gameSession && (
              <button
                type="button"
                onClick={onGoSession}
                className="text-xs text-emerald-700 underline self-center cursor-pointer"
              >
                Lấy phiên game trước
              </button>
            )}
          </div>

          {statusText && (
            <div className="text-xs font-mono text-slate-600 bg-slate-50 border border-slate-200 rounded px-2.5 py-2">
              {statusText}
            </div>
          )}
        </div>
      </div>

      {/* Winner Banner */}
      {winner && (
        <div className="bg-emerald-50 border border-emerald-300 rounded-lg p-4">
          <div className="flex items-center gap-2 text-emerald-800 font-semibold text-sm">
            <CheckCircle2 className="w-5 h-5" />
            Server tin client — tham số ăn là “{winner.paramName}”
          </div>
          <p className="text-xs text-emerald-700 mt-1">
            Gửi ảnh chụp mục này cho tôi, tôi làm panel chính thức để bạn nhập số là ra đúng số đó.
          </p>
        </div>
      )}

      {/* Results List */}
      {attempts.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-900">
              Kết quả thử ({attempts.length} lượt)
            </h3>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  void handleCopyJson();
                }}
                className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded border border-slate-300 text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                Copy JSON
              </button>
              <button
                type="button"
                onClick={handleDownloadReport}
                className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded border border-slate-300 text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                Tải báo cáo
              </button>
            </div>
          </div>

          <div className="divide-y divide-slate-100">
            {attempts.map((attempt) => (
              <div key={attempt.id} className="px-4 py-3 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  {attempt.hit ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                  ) : attempt.ok && attempt.appOk ? (
                    <CheckCircle2 className="w-4 h-4 text-slate-400" />
                  ) : (
                    <XCircle className="w-4 h-4 text-rose-500" />
                  )}
                  <span className="font-mono font-medium text-slate-900">{attempt.label}</span>
                  <span className="text-slate-500">HTTP {attempt.status ?? '—'}</span>
                  <span className="text-slate-500">{attempt.durationMs}ms</span>
                  {attempt.hit && (
                    <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 font-semibold">
                      ĐÚNG SỐ
                    </span>
                  )}
                  {attempt.appMessage && (
                    <span className="text-slate-600 truncate max-w-[280px]">
                      {attempt.appMessage}
                    </span>
                  )}
                </div>
                <div className="mt-1.5 font-mono text-[11px] text-slate-600 break-all whitespace-pre-wrap">
                  {attempt.snippet || attempt.error || '—'}
                </div>
                {attempt.foundNumbers.length > 0 && (
                  <div className="mt-1 text-[11px] text-slate-500">
                    Số thấy trong phản hồi: {attempt.foundNumbers.join(', ')}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
