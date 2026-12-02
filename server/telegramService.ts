import crypto from 'node:crypto';
import os from 'node:os';
import { Api, Logger, TelegramClient, password as tgPassword, sessions } from 'telegram';
import { loadEncryptedJson, saveEncryptedJson } from './secureStore.ts';

export interface TelegramUserSummary {
  id: string;
  firstName: string;
  lastName: string;
  username: string;
  phone: string;
}

export interface SendCodeDetails {
  token: string;
  phone: string;
  deliveryType: 'app' | 'sms' | 'fragment' | 'email' | 'call' | 'other';
  deliveryLabel: string;
  timeout: number;
}

export interface QrStartResult {
  token: string;
  loginUrl: string;
  expiresAt: number;
}

export interface QrPollResult {
  status: 'pending' | 'need_password' | 'authorized';
  loginUrl?: string;
  expiresAt?: number;
  user?: TelegramUserSummary;
  sessionString?: string;
}

export interface GameSessionResult {
  methodUsed: string;
  botUsername: string;
  appShortName: string;
  pageUrl: string;
  pageOrigin: string;
  initData: string;
  tgUser: {
    id?: number;
    first_name?: string;
    last_name?: string;
    username?: string;
  } | null;
  authDate: number | null;
  fetchedAt: number;
  steps: string[];
}

interface SessionEntry {
  client: TelegramClient;
  phone: string;
  phoneCodeHash?: string;
  authorized: boolean;
  user?: TelegramUserSummary;
  lastActiveAt: number;
  // QR login tracking (prevents mutating QR token on every poll)
  qrLoginUrl?: string;
  qrExpiresAt?: number;
  qrUpdateReceived?: boolean;
  qrNeedPassword?: boolean;
  qrChecking?: boolean;
  sessionString?: string;
}

interface PersistedSessionRecord {
  sessionString: string;
  user: TelegramUserSummary;
  phone: string;
  savedAt: number;
  lastActiveAt: number;
}

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_ACTIVE_SESSIONS = 60;
const CONNECT_TIMEOUT_MS = 20_000;
const sessionStore = new Map<string, SessionEntry>();
const persistedStore = new Map<string, PersistedSessionRecord>();
const pendingRestores = new Map<string, Promise<SessionEntry | null>>();

const PERSIST_FILENAME = 'tg-sessions.enc';

function deriveLegacyHostnameKey(): Buffer {
  const envSecret = (process.env.SESSION_SECRET || '').trim();
  const ikm =
    envSecret.length >= 16
      ? envSecret
      : `${os.hostname()}:${process.cwd()}:${process.env.K_SERVICE || process.env.HOSTNAME || 'local'}`;
  return Buffer.from(
    crypto.hkdfSync('sha256', ikm, 'rc-tg-session-salt-v1', 'aes-256-gcm-key', 32),
  );
}

function loadPersistedSessions(): void {
  const parsed = loadEncryptedJson<Record<string, PersistedSessionRecord>>(
    PERSIST_FILENAME,
    deriveLegacyHostnameKey(),
  );
  if (!parsed || typeof parsed !== 'object') return;
  const now = Date.now();
  let loadedAny = false;
  for (const [token, rec] of Object.entries(parsed)) {
    if (
      /^[a-f0-9]{64}$/.test(token) &&
      rec &&
      typeof rec.sessionString === 'string' &&
      rec.sessionString.length >= 32 &&
      rec.user &&
      now - (rec.lastActiveAt || rec.savedAt || 0) <= SESSION_TTL_MS
    ) {
      persistedStore.set(token, rec);
      loadedAny = true;
    }
  }
  // Re-encrypt under the stable master key if loaded from legacy key
  if (loadedAny) {
    flushPersistedSessions();
  }
}

function flushPersistedSessions(): void {
  const now = Date.now();
  const obj: Record<string, PersistedSessionRecord> = {};
  for (const [token, rec] of persistedStore.entries()) {
    if (now - (rec.lastActiveAt || rec.savedAt || 0) <= SESSION_TTL_MS) {
      obj[token] = rec;
    } else {
      persistedStore.delete(token);
    }
  }
  saveEncryptedJson(PERSIST_FILENAME, obj);
}

function persistAuthorizedSession(
  token: string,
  sessionString: string,
  user: TelegramUserSummary,
): void {
  if (!/^[a-f0-9]{64}$/.test(token) || sessionString.trim().length < 32) return;
  const now = Date.now();
  persistedStore.set(token, {
    sessionString: sessionString.trim(),
    user,
    phone: user.phone || '',
    savedAt: now,
    lastActiveAt: now,
  });
  // Cap persisted entries at MAX_ACTIVE_SESSIONS
  if (persistedStore.size > MAX_ACTIVE_SESSIONS) {
    let oldestKey: string | null = null;
    let oldestAt = Infinity;
    for (const [k, v] of persistedStore.entries()) {
      if (v.lastActiveAt < oldestAt) {
        oldestAt = v.lastActiveAt;
        oldestKey = k;
      }
    }
    if (oldestKey && oldestKey !== token) persistedStore.delete(oldestKey);
  }
  flushPersistedSessions();
}

function removePersistedSession(token: string): void {
  if (persistedStore.delete(token)) {
    flushPersistedSessions();
  }
}

loadPersistedSessions();

function storeSession(token: string, entry: SessionEntry): void {
  if (sessionStore.size >= MAX_ACTIVE_SESSIONS) {
    let oldestToken: string | null = null;
    let oldestTime = Infinity;
    for (const [k, v] of sessionStore.entries()) {
      if (v.lastActiveAt < oldestTime) {
        oldestTime = v.lastActiveAt;
        oldestToken = k;
      }
    }
    if (oldestToken) {
      const evicted = sessionStore.get(oldestToken);
      sessionStore.delete(oldestToken);
      evicted?.client.disconnect().catch(() => {});
    }
  }
  sessionStore.set(token, entry);
}

// Open-source Telegram Desktop public client identifier (fallback when env vars are not set).
const PUBLIC_DESKTOP_API_ID = 2040;
const PUBLIC_DESKTOP_API_HASH = 'b18441a1ff607e10a989891a5462e627';

function getTelegramAppConfig(): { apiId: number; apiHash: string } {
  const envId = Number.parseInt(process.env.TELEGRAM_API_ID || '', 10);
  const envHash = (process.env.TELEGRAM_API_HASH || '').trim();
  if (Number.isFinite(envId) && envId > 0 && envHash.length >= 16) {
    return { apiId: envId, apiHash: envHash };
  }
  return { apiId: PUBLIC_DESKTOP_API_ID, apiHash: PUBLIC_DESKTOP_API_HASH };
}

function createQuietLogger(): Logger {
  const logger = new Logger();
  logger.setLevel('none' as never);
  return logger;
}

function createClient(sessionString = ''): TelegramClient {
  const { apiId, apiHash } = getTelegramAppConfig();
  return new TelegramClient(new sessions.StringSession(sessionString), apiId, apiHash, {
    connectionRetries: 4,
    retryDelay: 1000,
    useWSS: true,
    deviceModel: 'Desktop',
    systemVersion: 'Windows 10',
    appVersion: '5.10.3 x64',
    langCode: 'vi',
    systemLangCode: 'vi',
    baseLogger: createQuietLogger(),
  });
}

async function connectWithTimeout(client: TelegramClient, timeoutMs = CONNECT_TIMEOUT_MS): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      client.connect(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Kết nối tới máy chủ Telegram quá thời gian chờ. Vui lòng kiểm tra mạng và thử lại.'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function normalizePhone(input: string): string {
  const cleaned = input.replace(/[\s().-]/g, '').trim();
  if (!cleaned) throw new Error('Vui lòng nhập số điện thoại.');
  if (cleaned.startsWith('0') && cleaned.length >= 9 && cleaned.length <= 11) {
    return `+84${cleaned.slice(1)}`;
  }
  if (cleaned.startsWith('84') && !cleaned.startsWith('+') && cleaned.length >= 10) {
    return `+${cleaned}`;
  }
  if (!cleaned.startsWith('+')) {
    return `+${cleaned}`;
  }
  return cleaned;
}

function describeCodeDelivery(sentType: Api.auth.TypeSentCodeType | undefined): {
  deliveryType: SendCodeDetails['deliveryType'];
  deliveryLabel: string;
} {
  const cls = sentType?.className || '';
  if (cls === 'auth.SentCodeTypeApp') {
    return {
      deliveryType: 'app',
      deliveryLabel:
        'Telegram báo đã gửi mã vào tin nhắn "Telegram" trong ứng dụng Telegram trên thiết bị đang đăng nhập của bạn.',
    };
  }
  if (cls === 'auth.SentCodeTypeSms' || cls === 'auth.SentCodeTypeFirebaseSms') {
    return {
      deliveryType: 'sms',
      deliveryLabel:
        'Telegram chọn gửi mã qua tin nhắn SMS (không gửi vào app Telegram). Nếu không nhận được SMS, hãy chuyển sang tab Quét mã QR.',
    };
  }
  if (cls === 'auth.SentCodeTypeFragmentSms') {
    return {
      deliveryType: 'fragment',
      deliveryLabel: 'Telegram gửi mã xác minh qua Fragment (số ẩn danh).',
    };
  }
  if (cls === 'auth.SentCodeTypeEmailCode' || cls === 'auth.SentCodeTypeSetUpEmailRequired') {
    return {
      deliveryType: 'email',
      deliveryLabel: 'Telegram yêu cầu hoặc đã gửi mã xác minh về Email đăng nhập của bạn.',
    };
  }
  if (
    cls === 'auth.SentCodeTypeCall' ||
    cls === 'auth.SentCodeTypeFlashCall' ||
    cls === 'auth.SentCodeTypeMissedCall'
  ) {
    return {
      deliveryType: 'call',
      deliveryLabel: 'Telegram chọn xác minh qua cuộc gọi điện thoại.',
    };
  }
  return {
    deliveryType: 'other',
    deliveryLabel: `Telegram đã tạo mã xác minh (${cls || 'mặc định'}). Nếu không thấy mã sau 15 giây, hãy bấm "Gửi lại mã" hoặc dùng Quét mã QR.`,
  };
}

function formatTelegramError(err: unknown): string {
  const msg =
    err && typeof err === 'object' && 'errorMessage' in err && typeof err.errorMessage === 'string'
      ? err.errorMessage
      : err instanceof Error
        ? err.message
        : String(err || 'Lỗi không xác định');

  if (msg.includes('PHONE_NUMBER_INVALID')) return 'Số điện thoại không hợp lệ. Ví dụ: 0912345678 hoặc +84912345678.';
  if (msg.includes('PHONE_NUMBER_BANNED')) return 'Số điện thoại này đang bị Telegram khóa.';
  if (msg.includes('PHONE_NUMBER_FLOOD')) return 'Số điện thoại đã yêu cầu mã quá nhiều lần. Hãy dùng tab Quét mã QR để đăng nhập ngay.';
  if (msg.includes('PHONE_CODE_INVALID')) return 'Mã xác minh không đúng. Hãy kiểm tra lại tin nhắn từ Telegram.';
  if (msg.includes('PHONE_CODE_EXPIRED')) return 'Mã xác minh đã hết hạn. Vui lòng bấm gửi lại mã mới.';
  if (msg.includes('PASSWORD_HASH_INVALID')) return 'Mật khẩu xác minh 2 bước (2FA) không đúng.';
  if (msg.includes('SESSION_PASSWORD_NEEDED')) return 'Tài khoản có bật xác minh 2 bước (2FA). Vui lòng nhập mật khẩu.';
  if (msg.includes('SEND_CODE_UNAVAILABLE')) return 'Telegram tạm từ chối gửi lại mã qua kênh này. Hãy chuyển sang tab Quét mã QR.';
  if (msg.includes('AUTH_TOKEN_EXPIRED')) return 'Mã QR vừa hết hạn — đang tự tạo mã mới.';
  if (msg.includes('AUTH_KEY_UNREGISTERED') || msg.includes('SESSION_REVOKED')) {
    return 'Phiên Telegram đã hết hạn hoặc bị thu hồi. Vui lòng đăng nhập lại.';
  }
  const floodMatch = msg.match(/FLOOD_WAIT_(\d+)/);
  if (floodMatch) {
    const secs = Number.parseInt(floodMatch[1], 10);
    return `Telegram giới hạn tạm thời. Vui lòng thử lại sau ${secs} giây hoặc dùng Quét mã QR.`;
  }
  if (msg.includes('BOT_APP_INVALID') || msg.includes('BOT_INVALID')) {
    return 'Không tìm thấy Mini App với tên bot hoặc tên ngắn đã nhập.';
  }
  if (msg.includes('USERNAME_NOT_OCCUPIED') || msg.includes('Cannot find any entity')) {
    return 'Không tìm thấy bot Telegram này. Hãy kiểm tra lại tên bot.';
  }
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket/i.test(msg)) {
    return 'Không kết nối được tới máy chủ Telegram. Vui lòng kiểm tra kết nối mạng (hoặc tắt VPN/Proxy).';
  }
  return msg;
}

function mapUser(me: Api.User): TelegramUserSummary {
  return {
    id: me.id ? me.id.toString() : '',
    firstName: me.firstName || '',
    lastName: me.lastName || '',
    username: me.username || '',
    phone: me.phone ? `+${me.phone}` : '',
  };
}

function toBase64Url(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function cleanupExpiredSessions(): void {
  const now = Date.now();
  for (const [token, entry] of sessionStore.entries()) {
    if (now - entry.lastActiveAt > SESSION_TTL_MS) {
      entry.client.disconnect().catch(() => {});
      sessionStore.delete(token);
    }
  }
}

setInterval(cleanupExpiredSessions, 15 * 60 * 1000).unref();

export function getSessionEntry(token: string | undefined): SessionEntry | null {
  if (!token) return null;
  const entry = sessionStore.get(token);
  if (!entry) return null;
  entry.lastActiveAt = Date.now();
  const persisted = persistedStore.get(token);
  if (persisted) persisted.lastActiveAt = entry.lastActiveAt;
  return entry;
}

export function hasPersistedOrActiveSession(token: string | undefined): boolean {
  if (!token) return false;
  const active = sessionStore.get(token);
  if (active?.authorized) return true;
  const persisted = persistedStore.get(token);
  if (!persisted) return false;
  return Date.now() - (persisted.lastActiveAt || persisted.savedAt) <= SESSION_TTL_MS;
}

export async function ensureSessionEntry(token: string | undefined): Promise<SessionEntry | null> {
  if (!token) return null;
  const active = getSessionEntry(token);
  if (active && active.authorized) return active;

  const persisted = persistedStore.get(token);
  if (!persisted) return active;

  if (Date.now() - (persisted.lastActiveAt || persisted.savedAt) > SESSION_TTL_MS) {
    removePersistedSession(token);
    return null;
  }

  const inflight = pendingRestores.get(token);
  if (inflight) return inflight;

  const restorePromise = (async (): Promise<SessionEntry | null> => {
    const client = createClient(persisted.sessionString);
    try {
      await connectWithTimeout(client);
      const ok = await client.checkAuthorization();
      if (!ok) {
        await client.disconnect().catch(() => {});
        removePersistedSession(token);
        return null;
      }
      const me = (await client.getMe()) as Api.User;
      const user = mapUser(me);
      const freshSession =
        String((client.session as sessions.StringSession).save() || '') ||
        persisted.sessionString;
      const entry: SessionEntry = {
        client,
        phone: user.phone,
        authorized: true,
        user,
        sessionString: freshSession,
        lastActiveAt: Date.now(),
      };
      storeSession(token, entry);
      persistAuthorizedSession(token, freshSession, user);
      return entry;
    } catch (err) {
      await client.disconnect().catch(() => {});
      const msg =
        err && typeof err === 'object' && 'errorMessage' in err && typeof err.errorMessage === 'string'
          ? err.errorMessage
          : err instanceof Error
            ? err.message
            : '';
      if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|USER_DEACTIVATED/i.test(msg)) {
        removePersistedSession(token);
      }
      return null;
    } finally {
      pendingRestores.delete(token);
    }
  })();

  pendingRestores.set(token, restorePromise);
  return restorePromise;
}

export interface ChannelJoinResult {
  ok: boolean;
  message: string;
  title?: string;
}

function describeChannelError(err: unknown): string {
  const msg =
    err && typeof err === 'object' && 'errorMessage' in err && typeof err.errorMessage === 'string'
      ? err.errorMessage
      : err instanceof Error
        ? err.message
        : String(err || 'Lỗi không xác định');

  const flood = msg.match(/FLOOD_WAIT_(\d+)/);
  if (flood) return `Telegram giới hạn tạm thời, thử lại sau ${flood[1]} giây.`;
  if (msg.includes('USER_ALREADY_PARTICIPANT')) return 'Tài khoản đã ở trong kênh này rồi.';
  if (msg.includes('INVITE_HASH_EXPIRED')) return 'Link mời đã hết hạn — nhập link kênh công khai (t.me/tenkenh).';
  if (msg.includes('INVITE_HASH_INVALID')) return 'Link mời không hợp lệ.';
  if (msg.includes('CHANNEL_PRIVATE')) return 'Kênh này là kênh riêng, tài khoản chưa được vào.';
  if (msg.includes('CHANNEL_INVALID')) return 'Không tìm thấy kênh từ link này.';
  if (msg.includes('Cannot find any entity') || msg.includes('USERNAME_NOT_OCCUPIED')) {
    return 'Không tìm thấy kênh từ link này — kiểm tra lại link.';
  }
  if (msg.includes('AUTH_KEY_UNREGISTERED') || msg.includes('SESSION_REVOKED')) {
    return 'Phiên Telegram đã hết hạn, đăng nhập lại rồi thử tiếp.';
  }
  return msg;
}

/**
 * Vào kênh Telegram bằng chính tài khoản đã đăng nhập (MTProto).
 * Dùng cho cổng "Bonus ads 3-4-5": bấm vào là game mở kênh thông báo của bot,
 * quay lại mới mở khoá 3 nhiệm vụ — ở đây tool làm đúng việc đó thay người dùng.
 */
export async function joinTelegramChannel(
  token: string,
  rawLink: string,
): Promise<ChannelJoinResult> {
  const entry = await ensureSessionEntry(token);
  if (!entry || !entry.authorized) {
    throw new Error('Chưa đăng nhập Telegram hoặc phiên đã hết hạn.');
  }

  const trimmedLink = rawLink.trim();
  if (!trimmedLink || trimmedLink.length > 512) {
    throw new Error('Link kênh Telegram không hợp lệ.');
  }

  const match = /^(?:https?:\/\/)?(?:www\.)?t(?:elegram)?\.me\/(.+)$/i.exec(trimmedLink);
  if (!match) {
    throw new Error('Link mở khoá không phải link Telegram (dạng t.me/tenkenh).');
  }
  const slug = match[1].split(/[?#]/)[0].replace(/\/+$/, '');
  if (!slug) {
    throw new Error('Link Telegram thiếu tên kênh.');
  }

  const client = entry.client;
  if (!client.connected) {
    await connectWithTimeout(client);
  }

  try {
    if (slug.startsWith('+') || /^joinchat\//i.test(slug)) {
      const hash = slug.replace(/^joinchat\//i, '').replace(/^\+/, '');
      if (!/^[a-zA-Z0-9_-]{6,64}$/.test(hash)) {
        throw new Error('Link mời kênh Telegram không hợp lệ.');
      }
      const info = await client.invoke(new Api.messages.CheckChatInvite({ hash }));
      if (info instanceof Api.ChatInviteAlready) {
        return { ok: true, message: 'Tài khoản đã ở trong kênh này rồi.' };
      }
      const joined = await client.invoke(new Api.messages.ImportChatInvite({ hash }));
      const joinedChats =
        joined && 'chats' in joined && Array.isArray(joined.chats) ? joined.chats : [];
      const chat = joinedChats[0];
      const title = chat && 'title' in chat ? chat.title : undefined;
      return {
        ok: true,
        message: `Đã tham gia kênh${title ? ` «${title}»` : ''}.`,
        title,
      };
    }

    const username = slug.split('/')[0];
    if (!/^[a-zA-Z0-9_]{3,64}$/.test(username)) {
      throw new Error('Tên kênh Telegram không hợp lệ.');
    }
    const entity = await client.getEntity(username);

    if (entity instanceof Api.User && entity.bot) {
      throw new Error('Link này là bot, không phải kênh — nhập link kênh thông báo (t.me/tenkenh).');
    }
    if (!(entity instanceof Api.Channel)) {
      throw new Error('Link này không phải kênh Telegram.');
    }

    const title = entity.title || username;
    try {
      await client.invoke(new Api.channels.JoinChannel({ channel: entity }));
      return { ok: true, message: `Đã vào kênh «${title}».`, title };
    } catch (err) {
      const msg =
        err && typeof err === 'object' && 'errorMessage' in err && typeof err.errorMessage === 'string'
          ? err.errorMessage
          : '';
      if (msg.includes('USER_ALREADY_PARTICIPANT')) {
        return { ok: true, message: `Tài khoản đã ở trong kênh «${title}».`, title };
      }
      throw err;
    }
  } catch (err) {
    throw new Error(describeChannelError(err));
  }
}

async function invokeSendCodeWithRetry(
  client: TelegramClient,
  phone: string,
  apiId: number,
  apiHash: string,
): Promise<Api.auth.SentCode> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await client.invoke(
        new Api.auth.SendCode({
          phoneNumber: phone,
          apiId,
          apiHash,
          settings: new Api.CodeSettings({}),
        }),
      );
      if (res instanceof Api.auth.SentCode) {
        return res;
      }
      throw new Error('Telegram trả về trạng thái gửi mã không mong đợi.');
    } catch (err) {
      const msg =
        err && typeof err === 'object' && 'errorMessage' in err && typeof err.errorMessage === 'string'
          ? err.errorMessage
          : err instanceof Error
            ? err.message
            : String(err || '');

      const migrateMatch = msg.match(/(?:PHONE|USER|NETWORK)_MIGRATE_(\d+)/);
      if (migrateMatch && attempt < 2) {
        const dcId = Number.parseInt(migrateMatch[1], 10);
        if (Number.isFinite(dcId) && dcId > 0) {
          await client._switchDC(dcId);
          continue;
        }
      }
      if (attempt < 2 && msg.includes('AUTH_RESTART')) {
        continue;
      }
      throw err;
    }
  }
  throw new Error('Không gửi được mã xác minh.');
}

export async function sendLoginCode(rawPhone: string, oldToken?: string): Promise<SendCodeDetails> {
  if (oldToken) {
    await logoutSession(oldToken).catch(() => {});
  }
  const phone = normalizePhone(rawPhone);
  const { apiId, apiHash } = getTelegramAppConfig();
  const client = createClient('');

  try {
    await connectWithTimeout(client);
    const res = await invokeSendCodeWithRetry(client, phone, apiId, apiHash);

    if (!res.phoneCodeHash) {
      await client.disconnect().catch(() => {});
      throw new Error('Telegram không trả về mã phiên xác thực. Vui lòng thử lại.');
    }

    const token = crypto.randomBytes(32).toString('hex');
    storeSession(token, {
      client,
      phone,
      phoneCodeHash: res.phoneCodeHash,
      authorized: false,
      lastActiveAt: Date.now(),
    });

    const delivery = describeCodeDelivery(res.type);
    return {
      token,
      phone,
      deliveryType: delivery.deliveryType,
      deliveryLabel: delivery.deliveryLabel,
      timeout: typeof res.timeout === 'number' ? res.timeout : 60,
    };
  } catch (err) {
    await client.disconnect().catch(() => {});
    throw new Error(formatTelegramError(err));
  }
}

export async function resendLoginCode(token: string): Promise<Omit<SendCodeDetails, 'token'>> {
  const entry = getSessionEntry(token);
  if (!entry || !entry.phoneCodeHash) {
    throw new Error('Phiên gửi mã không tồn tại hoặc đã hết hạn. Vui lòng nhập lại số điện thoại.');
  }

  try {
    const res = await entry.client.invoke(
      new Api.auth.ResendCode({
        phoneNumber: entry.phone,
        phoneCodeHash: entry.phoneCodeHash,
      }),
    );

    if (!(res instanceof Api.auth.SentCode)) {
      throw new Error('Không thể gửi lại mã xác minh.');
    }

    entry.phoneCodeHash = res.phoneCodeHash;
    const delivery = describeCodeDelivery(res.type);
    return {
      phone: entry.phone,
      deliveryType: delivery.deliveryType,
      deliveryLabel: delivery.deliveryLabel,
      timeout: typeof res.timeout === 'number' ? res.timeout : 60,
    };
  } catch (err) {
    throw new Error(formatTelegramError(err));
  }
}

export async function startQrLogin(oldToken?: string): Promise<QrStartResult> {
  if (oldToken) {
    await logoutSession(oldToken).catch(() => {});
  }

  const { apiId, apiHash } = getTelegramAppConfig();
  const client = createClient('');

  try {
    await connectWithTimeout(client);
    const res = await client.invoke(
      new Api.auth.ExportLoginToken({
        apiId,
        apiHash,
        exceptIds: [],
      }),
    );

    if (!(res instanceof Api.auth.LoginToken)) {
      await client.disconnect().catch(() => {});
      throw new Error('Không khởi tạo được mã QR từ Telegram.');
    }

    const token = crypto.randomBytes(32).toString('hex');
    const loginUrl = `tg://login?token=${toBase64Url(res.token)}`;
    const expiresAt = res.expires * 1000;

    const entry: SessionEntry = {
      client,
      phone: '',
      authorized: false,
      lastActiveAt: Date.now(),
      qrLoginUrl: loginUrl,
      qrExpiresAt: expiresAt,
      qrUpdateReceived: false,
      qrNeedPassword: false,
      qrChecking: false,
    };

    // Listen for Telegram push update when user scans the QR code on their phone
    client.addEventHandler((update: unknown) => {
      if (update instanceof Api.UpdateLoginToken) {
        entry.qrUpdateReceived = true;
      }
    });

    storeSession(token, entry);
    return { token, loginUrl, expiresAt };
  } catch (err) {
    await client.disconnect().catch(() => {});
    throw new Error(formatTelegramError(err));
  }
}

export async function pollQrLogin(token: string): Promise<QrPollResult> {
  const entry = getSessionEntry(token);
  if (!entry) {
    throw new Error('Phiên mã QR đã hết hạn. Vui lòng tạo mã QR mới.');
  }

  if (entry.authorized && entry.user) {
    return {
      status: 'authorized',
      user: entry.user,
      sessionString: entry.sessionString,
    };
  }

  if (entry.qrNeedPassword) {
    return { status: 'need_password' };
  }

  const now = Date.now();
  const isNearExpiry = !entry.qrExpiresAt || now >= entry.qrExpiresAt - 2000;

  // Keep the displayed QR code stable until user scans it (UpdateLoginToken) or it is about to expire
  if (!entry.qrUpdateReceived && !isNearExpiry) {
    return {
      status: 'pending',
      loginUrl: entry.qrLoginUrl,
      expiresAt: entry.qrExpiresAt,
    };
  }

  if (entry.qrChecking) {
    return {
      status: 'pending',
      loginUrl: entry.qrLoginUrl,
      expiresAt: entry.qrExpiresAt,
    };
  }

  entry.qrChecking = true;
  const { apiId, apiHash } = getTelegramAppConfig();
  const client = entry.client;

  try {
    if (!client.connected) {
      await connectWithTimeout(client);
    }

    const res = await client.invoke(
      new Api.auth.ExportLoginToken({
        apiId,
        apiHash,
        exceptIds: [],
      }),
    );

    if (res instanceof Api.auth.LoginTokenSuccess) {
      const me = (await client.getMe()) as Api.User;
      const user = mapUser(me);
      const sessionString = String(
        (client.session as sessions.StringSession).save() || '',
      );
      entry.authorized = true;
      entry.user = user;
      entry.phone = user.phone;
      entry.sessionString = sessionString;
      persistAuthorizedSession(token, sessionString, user);
      return { status: 'authorized', user, sessionString };
    }

    if (res instanceof Api.auth.LoginTokenMigrateTo) {
      await client._switchDC(res.dcId);
      const imported = await client.invoke(
        new Api.auth.ImportLoginToken({ token: res.token }),
      );
      if (imported instanceof Api.auth.LoginTokenSuccess) {
        const me = (await client.getMe()) as Api.User;
        const user = mapUser(me);
        const sessionString = String(
          (client.session as sessions.StringSession).save() || '',
        );
        entry.authorized = true;
        entry.user = user;
        entry.phone = user.phone;
        entry.sessionString = sessionString;
        persistAuthorizedSession(token, sessionString, user);
        return { status: 'authorized', user, sessionString };
      }
      throw new Error('Chuyển vùng dữ liệu Telegram không thành công. Hãy quét lại mã QR.');
    }

    if (res instanceof Api.auth.LoginToken) {
      entry.qrUpdateReceived = false;
      entry.qrLoginUrl = `tg://login?token=${toBase64Url(res.token)}`;
      entry.qrExpiresAt = res.expires * 1000;
      return {
        status: 'pending',
        loginUrl: entry.qrLoginUrl,
        expiresAt: entry.qrExpiresAt,
      };
    }

    throw new Error('Trạng thái mã QR không xác định.');
  } catch (err) {
    const msg =
      err && typeof err === 'object' && 'errorMessage' in err && typeof err.errorMessage === 'string'
        ? err.errorMessage
        : err instanceof Error
          ? err.message
          : String(err || '');

    if (msg.includes('SESSION_PASSWORD_NEEDED')) {
      entry.qrNeedPassword = true;
      return { status: 'need_password' };
    }
    throw new Error(formatTelegramError(err));
  } finally {
    entry.qrChecking = false;
  }
}

export async function verifyLoginCode(
  token: string,
  rawCode: string,
): Promise<{
  needPassword: boolean;
  user?: TelegramUserSummary;
  sessionString?: string;
}> {
  const entry = getSessionEntry(token);
  if (!entry || !entry.phoneCodeHash) {
    throw new Error('Phiên gửi mã không tồn tại hoặc đã hết hạn. Vui lòng gửi lại mã.');
  }

  const code = rawCode.replace(/\s+/g, '').trim();
  if (!/^\d{4,8}$/.test(code)) {
    throw new Error('Mã xác minh phải là 4–8 chữ số.');
  }

  try {
    await entry.client.invoke(
      new Api.auth.SignIn({
        phoneNumber: entry.phone,
        phoneCodeHash: entry.phoneCodeHash,
        phoneCode: code,
      }),
    );

    const me = (await entry.client.getMe()) as Api.User;
    const user = mapUser(me);
    const sessionString = String(
      (entry.client.session as sessions.StringSession).save() || '',
    );
    entry.authorized = true;
    entry.user = user;
    entry.phoneCodeHash = undefined;
    entry.sessionString = sessionString;
    persistAuthorizedSession(token, sessionString, user);

    return { needPassword: false, user, sessionString };
  } catch (err) {
    const msg =
      err && typeof err === 'object' && 'errorMessage' in err && typeof err.errorMessage === 'string'
        ? err.errorMessage
        : err instanceof Error
          ? err.message
          : String(err || '');

    if (msg.includes('SESSION_PASSWORD_NEEDED')) {
      return { needPassword: true };
    }
    throw new Error(formatTelegramError(err));
  }
}

export async function verifyTwoFactorPassword(
  token: string,
  passwordInput: string,
): Promise<{
  user: TelegramUserSummary;
  sessionString: string;
}> {
  const entry = getSessionEntry(token);
  if (!entry) {
    throw new Error('Phiên đăng nhập không tồn tại hoặc đã hết hạn.');
  }
  if (!passwordInput) {
    throw new Error('Vui lòng nhập mật khẩu xác minh 2 bước.');
  }

  try {
    const srpInfo = await entry.client.invoke(new Api.account.GetPassword());
    const check = await tgPassword.computeCheck(srpInfo, passwordInput);
    await entry.client.invoke(new Api.auth.CheckPassword({ password: check }));

    const me = (await entry.client.getMe()) as Api.User;
    const user = mapUser(me);
    const sessionString = String(
      (entry.client.session as sessions.StringSession).save() || '',
    );
    entry.authorized = true;
    entry.user = user;
    entry.phone = user.phone;
    entry.phoneCodeHash = undefined;
    entry.qrNeedPassword = false;
    entry.sessionString = sessionString;
    persistAuthorizedSession(token, sessionString, user);

    return { user, sessionString };
  } catch (err) {
    throw new Error(formatTelegramError(err));
  }
}

export async function restoreSavedSession(sessionString: string): Promise<{
  token: string;
  user: TelegramUserSummary;
}> {
  const trimmed = sessionString.trim();
  if (trimmed.length < 32) {
    throw new Error('Chuỗi phiên Telegram không hợp lệ.');
  }

  const client = createClient(trimmed);
  try {
    await connectWithTimeout(client);
    const ok = await client.checkAuthorization();
    if (!ok) {
      await client.disconnect().catch(() => {});
      throw new Error('Chuỗi phiên này đã hết hạn hoặc bị thu hồi.');
    }

    const me = (await client.getMe()) as Api.User;
    const user = mapUser(me);
    const token = crypto.randomBytes(32).toString('hex');
    storeSession(token, {
      client,
      phone: user.phone,
      authorized: true,
      user,
      sessionString: trimmed,
      lastActiveAt: Date.now(),
    });
    persistAuthorizedSession(token, trimmed, user);

    return { token, user };
  } catch (err) {
    await client.disconnect().catch(() => {});
    throw new Error(formatTelegramError(err));
  }
}

export async function logoutSession(token: string | undefined): Promise<void> {
  if (!token) return;
  removePersistedSession(token);
  const entry = sessionStore.get(token);
  if (!entry) return;
  sessionStore.delete(token);
  await entry.client.disconnect().catch(() => {});
}

export function parseWebViewUrl(rawUrl: string): {
  pageUrl: string;
  pageOrigin: string;
  initData: string;
  tgUser: GameSessionResult['tgUser'];
  authDate: number | null;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('URL Mini App trả về không hợp lệ.');
  }

  const hashStr = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
  const hashParams = new URLSearchParams(hashStr);
  const queryParams = parsed.searchParams;

  let initData =
    hashParams.get('tgWebAppData') ||
    queryParams.get('tgWebAppData') ||
    hashParams.get('initData') ||
    queryParams.get('initData') ||
    '';

  if (initData && !initData.includes('=') && initData.includes('%3D')) {
    try {
      initData = decodeURIComponent(initData);
    } catch {
      // Keep original
    }
  }

  const cleanUrl = new URL(parsed.toString());
  cleanUrl.hash = '';
  const pageUrl = cleanUrl.toString();
  const pageOrigin = cleanUrl.origin;

  let tgUser: GameSessionResult['tgUser'] = null;
  let authDate: number | null = null;

  if (initData) {
    const dataParams = new URLSearchParams(initData);
    const userJson = dataParams.get('user');
    if (userJson) {
      try {
        tgUser = JSON.parse(userJson);
      } catch {
        tgUser = null;
      }
    }
    const authDateStr = dataParams.get('auth_date');
    if (authDateStr) {
      const n = Number.parseInt(authDateStr, 10);
      if (Number.isFinite(n)) authDate = n;
    }
  }

  return { pageUrl, pageOrigin, initData, tgUser, authDate };
}

export async function requestGameSession(
  token: string,
  rawBotUsername: string,
  rawAppShortName: string,
): Promise<GameSessionResult> {
  const entry = await ensureSessionEntry(token);
  if (!entry || !entry.authorized) {
    throw new Error('Bạn chưa đăng nhập Telegram hoặc phiên đã hết hạn.');
  }

  const cleanedBotInput = rawBotUsername
    .trim()
    .replace(/^https?:\/\/(?:www\.)?t(?:elegram)?\.me\//i, '')
    .split(/[?#/]/)[0]
    .replace(/^@+/, '');
  const botUsername = cleanedBotInput;
  const appShortName = rawAppShortName.trim();

  if (!/^[a-zA-Z0-9_]{3,64}$/.test(botUsername)) {
    throw new Error('Tên bot Telegram không hợp lệ.');
  }
  if (appShortName && !/^[a-zA-Z0-9_-]{1,64}$/.test(appShortName)) {
    throw new Error('Tên ngắn (short name) của Mini App không hợp lệ.');
  }

  const client = entry.client;
  if (!client.connected) {
    await connectWithTimeout(client);
  }

  const steps: string[] = [];

  try {
    const botEntity = await client.getEntity(botUsername);
    const inputPeer = await client.getInputEntity(botEntity);
    const inputUser = new Api.InputUser({
      userId: (botEntity as Api.User).id,
      accessHash: (botEntity as Api.User).accessHash!,
    });

    let webViewUrl = '';
    let methodUsed = '';

    // Strategy 1: RequestAppWebView (android)
    if (appShortName && !webViewUrl) {
      try {
        steps.push(`Thử RequestAppWebView (${botUsername}/${appShortName}, android)`);
        const res = await client.invoke(
          new Api.messages.RequestAppWebView({
            peer: inputPeer,
            app: new Api.InputBotAppShortName({
              botId: inputUser,
              shortName: appShortName,
            }),
            platform: 'android',
            writeAllowed: true,
          }),
        );
        if (res.url) {
          webViewUrl = res.url;
          methodUsed = `RequestAppWebView (${appShortName} · android)`;
        }
      } catch (e) {
        steps.push(`  → Bỏ qua: ${e instanceof Error ? e.message : 'không hỗ trợ'}`);
      }
    }

    // Strategy 2: RequestAppWebView (ios)
    if (appShortName && !webViewUrl) {
      try {
        steps.push(`Thử RequestAppWebView (${botUsername}/${appShortName}, ios)`);
        const res = await client.invoke(
          new Api.messages.RequestAppWebView({
            peer: inputPeer,
            app: new Api.InputBotAppShortName({
              botId: inputUser,
              shortName: appShortName,
            }),
            platform: 'ios',
            writeAllowed: true,
          }),
        );
        if (res.url) {
          webViewUrl = res.url;
          methodUsed = `RequestAppWebView (${appShortName} · ios)`;
        }
      } catch (e) {
        steps.push(`  → Bỏ qua: ${e instanceof Error ? e.message : 'không hỗ trợ'}`);
      }
    }

    // Strategy 3: Bot menu button URL via GetFullUser -> RequestWebView
    if (!webViewUrl) {
      try {
        steps.push('Thử đọc nút Menu của bot (GetFullUser → RequestWebView)');
        const full = await client.invoke(new Api.users.GetFullUser({ id: inputUser }));
        const menuButton = full.fullUser?.botInfo?.menuButton;
        const menuUrl =
          menuButton && 'url' in menuButton && typeof menuButton.url === 'string'
            ? menuButton.url
            : '';

        if (menuUrl) {
          const res = await client.invoke(
            new Api.messages.RequestWebView({
              peer: inputPeer,
              bot: inputUser,
              platform: 'android',
              fromBotMenu: true,
              url: menuUrl,
            }),
          );
          if (res.url) {
            webViewUrl = res.url;
            methodUsed = 'RequestWebView (Menu Button)';
          }
        }
      } catch (e) {
        steps.push(`  → Bỏ qua: ${e instanceof Error ? e.message : 'không có menu button'}`);
      }
    }

    // Strategy 4: RequestMainWebView fallback
    if (!webViewUrl) {
      try {
        steps.push('Thử RequestMainWebView (android)');
        const res = await client.invoke(
          new Api.messages.RequestMainWebView({
            peer: inputPeer,
            bot: inputUser,
            platform: 'android',
          }),
        );
        if (res.url) {
          webViewUrl = res.url;
          methodUsed = 'RequestMainWebView (android)';
        }
      } catch (e) {
        steps.push(`  → Bỏ qua: ${e instanceof Error ? e.message : 'không hỗ trợ'}`);
      }
    }

    // Strategy 5: RequestSimpleWebView fallback
    if (!webViewUrl) {
      try {
        steps.push('Thử RequestSimpleWebView (android)');
        const res = await client.invoke(
          new Api.messages.RequestSimpleWebView({
            bot: inputUser,
            platform: 'android',
          }),
        );
        if (res.url) {
          webViewUrl = res.url;
          methodUsed = 'RequestSimpleWebView (android)';
        }
      } catch (e) {
        steps.push(`  → Bỏ qua: ${e instanceof Error ? e.message : 'không hỗ trợ'}`);
      }
    }

    // Strategy 6: Read inline/reply WebApp keyboard button from recent bot messages (or send /start once)
    if (!webViewUrl) {
      try {
        steps.push('Thử đọc nút mở Mini App trong tin nhắn của bot');
        const extractButtonUrl = (msgs: Api.Message[]): { url?: string; shortName?: string } => {
          for (const m of msgs) {
            const markup = m.replyMarkup;
            if (!markup || !('rows' in markup) || !Array.isArray(markup.rows)) continue;
            for (const row of markup.rows) {
              if (!row || !Array.isArray(row.buttons)) continue;
              for (const btn of row.buttons) {
                if (
                  (btn instanceof Api.KeyboardButtonWebView ||
                    btn instanceof Api.KeyboardButtonSimpleWebView) &&
                  typeof btn.url === 'string' &&
                  /^https:\/\//i.test(btn.url)
                ) {
                  return { url: btn.url };
                }
                if (btn instanceof Api.KeyboardButtonUrl && typeof btn.url === 'string') {
                  const shortM = new RegExp(
                    `^https?:\\/\\/(?:www\\.)?t\\.me\\/${botUsername}\\/([a-zA-Z0-9_-]{1,64})`,
                    'i',
                  ).exec(btn.url);
                  if (shortM) return { shortName: shortM[1] };
                }
              }
            }
          }
          return {};
        };

        let messages = (await client.getMessages(inputPeer, { limit: 6 })) as Api.Message[];
        let found = extractButtonUrl(messages);

        if (!found.url && !found.shortName) {
          steps.push('  → Gửi /start cho bot để lấy nút Mini App…');
          await client.sendMessage(inputPeer, { message: '/start' });
          await new Promise((r) => setTimeout(r, 1800));
          messages = (await client.getMessages(inputPeer, { limit: 6 })) as Api.Message[];
          found = extractButtonUrl(messages);
        }

        if (found.url) {
          const res = await client.invoke(
            new Api.messages.RequestWebView({
              peer: inputPeer,
              bot: inputUser,
              platform: 'android',
              url: found.url,
            }),
          );
          if (res.url) {
            webViewUrl = res.url;
            methodUsed = 'RequestWebView (Nút tin nhắn bot)';
          }
        } else if (found.shortName) {
          const res = await client.invoke(
            new Api.messages.RequestAppWebView({
              peer: inputPeer,
              app: new Api.InputBotAppShortName({
                botId: inputUser,
                shortName: found.shortName,
              }),
              platform: 'android',
              writeAllowed: true,
            }),
          );
          if (res.url) {
            webViewUrl = res.url;
            methodUsed = `RequestAppWebView (${found.shortName} · từ nút bot)`;
          }
        }
      } catch (e) {
        steps.push(`  → Bỏ qua: ${e instanceof Error ? e.message : 'không thấy nút WebApp'}`);
      }
    }

    if (!webViewUrl) {
      throw new Error(
        'Không lấy được đường dẫn Mini App từ bot. Hãy kiểm tra lại tên bot và tên ngắn (short name), hoặc dán URL thủ công.',
      );
    }

    const parsed = parseWebViewUrl(webViewUrl);
    if (!parsed.initData) {
      steps.push('Cảnh báo: URL trả về không chứa tgWebAppData, sẽ vẫn dùng URL trang game để quét.');
    }

    return {
      methodUsed,
      botUsername,
      appShortName,
      pageUrl: parsed.pageUrl,
      pageOrigin: parsed.pageOrigin,
      initData: parsed.initData,
      tgUser: parsed.tgUser,
      authDate: parsed.authDate,
      fetchedAt: Date.now(),
      steps,
    };
  } catch (err) {
    throw new Error(formatTelegramError(err));
  }
}
