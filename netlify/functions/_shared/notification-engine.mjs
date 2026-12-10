import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { getFirestoreCompat, FieldValue, Timestamp, FieldPath } from './supabase-firestore-compat.mjs';

function normalizeTelegramBotToken(value) {
  let token = String(value ?? '').trim();

  // Accept the raw BotFather token, a mistakenly prefixed `bot` token,
  // or a complete Telegram Bot API URL ending in /getMe (or another method).
  token = token.replace(/^(["'`])\s*|\s*(["'`])$/g, '').trim();
  const urlMatch = token.match(/^https?:\/\/api\.telegram\.org\/bot([^\s/?#]+)(?:[/?#].*)?$/i);
  if (urlMatch) {
    token = urlMatch[1];
  } else {
    // Also handle a copied URL with surrounding explanatory text or spaces.
    const embeddedUrlMatch = token.match(/https?:\/\/api\.telegram\.org\/bot([^\s/?#]+)/i);
    if (embeddedUrlMatch) token = embeddedUrlMatch[1];
  }

  token = token.trim();
  // Some copy/paste workflows insert a space after the literal `bot` prefix.
  token = token.replace(/^bot\s*(?=\d+:)/i, '');
  // A token cannot contain whitespace; remove accidental line wraps from copied values.
  token = token.replace(/\s+/g, '');
  // Extract a token-shaped value even when a label such as "Bot token:" was copied too.
  const tokenMatch = token.match(/(\d+:[A-Za-z0-9_-]+)/);
  return tokenMatch ? tokenMatch[1] : token;
}
const telegramToken = normalizeTelegramBotToken(process.env.TELEGRAM_BOT_TOKEN);
const appUrl = process.env.VASTRRAM_APP_URL || 'https://vastrrambymonika-customer-order-crm.netlify.app/';
let supabaseClient = null;
let db = null;
let notificationsRef = null;
let telegramAccessRef = null;
let adminAuth = null;
// Warm Netlify instances reuse the active Telegram recipients briefly. This avoids
// re-reading access + subscriber documents for bursts of immediate order events.
let telegramRecipientsCache = null;
let telegramRecipientsCacheAt = 0;
let telegramRecipientsLoadPromise = null;
let telegramRecipientsCacheGeneration = 0;
const TELEGRAM_RECIPIENT_CACHE_MS = 20000;
function invalidateTelegramRecipientsCache() {
  telegramRecipientsCacheGeneration += 1;
  telegramRecipientsCache = null;
  telegramRecipientsCacheAt = 0;
  telegramRecipientsLoadPromise = null;
}

function initializeSupabaseServices() {
  if (supabaseClient && db && notificationsRef && adminAuth) return;
  const url = String(process.env.SUPABASE_URL || process.env.VASTRRAM_SUPABASE_URL || '').trim();
  const secretKey = String(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const missing = [!url ? 'SUPABASE_URL' : '', !secretKey ? 'SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY)' : ''].filter(Boolean);
  if (missing.length) throw new Error(`Missing Netlify Function environment variable(s): ${missing.join(', ')}.`);
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url)) throw new Error('SUPABASE_URL must be your project URL, for example https://your-project-ref.supabase.co.');
  supabaseClient = createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  db = getFirestoreCompat(supabaseClient);
  notificationsRef = db.collection('settings').doc('notifications');
  telegramAccessRef = db.collection('settings').doc('telegramAccess');
  adminAuth = supabaseClient.auth;
}

export function getAdminDb() {
  initializeSupabaseServices();
  return db;
}

function requireTelegramToken() {
  if (!telegramToken) throw new Error('Missing Netlify Function environment variable TELEGRAM_BOT_TOKEN.');
  const separator = telegramToken.indexOf(':');
  const tokenId = separator > 0 ? telegramToken.slice(0, separator) : '';
  const tokenSecret = separator > 0 ? telegramToken.slice(separator + 1) : '';
  if (!/^\d+$/.test(tokenId) || !/^[A-Za-z0-9_-]+$/.test(tokenSecret)) {
    throw new Error('The saved Telegram bot token could not be read. Enter the complete token issued by @BotFather, or paste the complete Telegram Bot API URL. Do not use an example placeholder.');
  }
}

export async function verifyAdminIdToken(idToken) {
  initializeSupabaseServices();
  const expectedUid = String(process.env.VASTRRAM_ADMIN_UID || '').trim();
  if (!expectedUid) throw new Error('Missing Netlify Function environment variable VASTRRAM_ADMIN_UID. Set it to the Supabase Auth admin user UUID.');
  if (!idToken) throw new Error('Sign in to VastrRam again and retry.');
  const { data, error: authError } = await adminAuth.getUser(idToken);
  if (authError || !data?.user) {
    const error = new Error('Your Supabase session is invalid or expired. Sign in again.');
    error.statusCode = 401;
    throw error;
  }
  if (data.user.id !== expectedUid) {
    const error = new Error('This action is restricted to the VastrRam admin account.');
    error.statusCode = 403;
    throw error;
  }
  return { ...data.user, uid: data.user.id };
}

export async function connectTelegramChat() {
  initializeSupabaseServices();
  requireTelegramToken();
  return discoverChat();
}

export async function sendTestTelegramMessage() {
  initializeSupabaseServices();
  requireTelegramToken();
  return sendTestMessage();
}

function scryptAsync(password, salt) {
  return new Promise((resolve, reject) => crypto.scrypt(password, salt, 64, (error, derived) => error ? reject(error) : resolve(derived)));
}

function safeEqualHex(left, right) {
  try {
    const a = Buffer.from(String(left || ''), 'hex');
    const b = Buffer.from(String(right || ''), 'hex');
    return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
  } catch { return false; }
}

function webhookSecret() {
  const secret = String(process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(secret)) {
    throw new Error('Set TELEGRAM_WEBHOOK_SECRET in Netlify. Use 32–256 characters containing only letters, numbers, underscores or hyphens, then redeploy.');
  }
  return secret;
}

async function getTelegramRecipients(forceRefresh = false) {
  initializeSupabaseServices();
  const now = Date.now();
  if (!forceRefresh && Array.isArray(telegramRecipientsCache) && now - telegramRecipientsCacheAt < TELEGRAM_RECIPIENT_CACHE_MS) {
    return [...telegramRecipientsCache];
  }
  // Coalesce simultaneous order-save requests in the same warm Netlify instance.
  // Without this, a burst of concurrent events can all read the same access and
  // subscriber documents before the first request populates the short cache.
  if (telegramRecipientsLoadPromise) return [...await telegramRecipientsLoadPromise];
  const generation = telegramRecipientsCacheGeneration;
  const loadPromise = (async () => {
    const accessSnap = await telegramAccessRef.get();
    const access = accessSnap.exists ? accessSnap.data() || {} : {};
    let recipients = [];
    if (access.enabled === true) {
      const subscribers = await telegramAccessRef.collection('subscribers').where('status', '==', 'active').get();
      recipients = subscribers.docs.map(doc => String(doc.id)).filter(Boolean);
    } else {
      const legacySnap = await notificationsRef.get();
      const legacyChatId = String((legacySnap.data() || {}).telegramChatId || '').trim();
      recipients = legacyChatId ? [legacyChatId] : [];
    }
    const unique = [...new Set(recipients)];
    if (generation === telegramRecipientsCacheGeneration) {
      telegramRecipientsCache = unique;
      telegramRecipientsCacheAt = Date.now();
    }
    return unique;
  })();
  telegramRecipientsLoadPromise = loadPromise;
  try {
    return [...await loadPromise];
  } finally {
    if (telegramRecipientsLoadPromise === loadPromise) telegramRecipientsLoadPromise = null;
  }
}

export async function configureTelegramPasswordAccess(password) {
  initializeSupabaseServices();
  requireTelegramToken();
  const value = String(password || '');
  if (value.length < 8 || value.length > 128) throw new Error('Choose a password between 8 and 128 characters.');
  const secret = webhookSecret();
  const baseUrl = String(process.env.URL || process.env.DEPLOY_PRIME_URL || appUrl).replace(/\/+$/, '');
  if (!/^https:\/\//i.test(baseUrl)) throw new Error('Netlify site URL is not available. Set VASTRRAM_APP_URL to your HTTPS site URL.');
  const salt = crypto.randomBytes(16).toString('hex');
  const passwordHash = (await scryptAsync(value, salt)).toString('hex');
  const bot = await telegramApi('getMe');
  const webhookUrl = `${baseUrl}/.netlify/functions/telegram-webhook`;
  await telegramApi('setWebhook', { url: webhookUrl, secret_token: secret, allowed_updates: ['message'], drop_pending_updates: true });
  await telegramAccessRef.set({
    enabled: true,
    passwordSalt: salt,
    passwordHash,
    passwordUpdatedAt: FieldValue.serverTimestamp(),
    webhookUrl,
    webhookConfiguredAt: FieldValue.serverTimestamp(),
    botUsername: String(bot.username || ''),
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });

  // Preserve the existing single-chat setup by enrolling its linked chat as the first subscriber.
  const legacySnap = await notificationsRef.get();
  const legacyChatId = String((legacySnap.data() || {}).telegramChatId || '').trim();
  if (legacyChatId) {
    await telegramAccessRef.collection('subscribers').doc(legacyChatId).set({
      status: 'active', chatId: legacyChatId, firstName: 'Existing admin',
      source: 'legacy-admin-link', joinedAt: FieldValue.serverTimestamp(), approvedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  }
  invalidateTelegramRecipientsCache();
  const recipientIds = await getTelegramRecipients(true);
  for (const chatId of recipientIds) {
    await sendTelegramMessage(chatId, `✅ VastrRam password-protected access is enabled.

To add another account, open @${bot.username || 'your bot'}, press Start and send the access password.
Send /stop to disconnect your account.`);
  }
  return { enabled: true, botUsername: String(bot.username || ''), webhookUrl, enrolledCount: recipientIds.length };
}

export async function disableTelegramPasswordAccess() {
  initializeSupabaseServices();
  await telegramAccessRef.set({ enabled: false, disabledAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  invalidateTelegramRecipientsCache();
  return { enabled: false };
}

export async function listTelegramSubscribers() {
  initializeSupabaseServices();
  const accessSnap = await telegramAccessRef.get();
  const access = accessSnap.exists ? accessSnap.data() || {} : {};
  const snap = await telegramAccessRef.collection('subscribers').orderBy('joinedAt', 'desc').limit(100).get();
  const subscribers = snap.docs.map(doc => {
    const data = doc.data() || {};
    return { chatId: doc.id, status: String(data.status || 'inactive'), firstName: String(data.firstName || ''), lastName: String(data.lastName || ''), username: String(data.username || ''), joinedAt: data.joinedAt?.toDate ? data.joinedAt.toDate().toISOString() : null };
  });
  return { enabled: access.enabled === true, botUsername: String(access.botUsername || ''), subscribers };
}

export async function removeTelegramSubscriber(chatId) {
  initializeSupabaseServices();
  const id = String(chatId || '').trim();
  if (!/^-?\d{1,25}$/.test(id)) throw new Error('Invalid Telegram Chat ID.');
  await telegramAccessRef.collection('subscribers').doc(id).set({ status: 'revoked', revokedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  invalidateTelegramRecipientsCache();
  await sendTelegramMessage(id, 'Your VastrRam notification access has been removed by the admin. Contact the admin if you need access again.').catch(() => null);
  return { removed: true, chatId: id };
}

export async function handleTelegramWebhook(request) {
  initializeSupabaseServices();
  requireTelegramToken();
  const expectedSecret = webhookSecret();
  const receivedSecret = String(request.headers.get('x-telegram-bot-api-secret-token') || '');
  if (!receivedSecret || Buffer.byteLength(receivedSecret) !== Buffer.byteLength(expectedSecret) || !crypto.timingSafeEqual(Buffer.from(receivedSecret), Buffer.from(expectedSecret))) {
    return { ok: false, status: 401, error: 'Webhook secret verification failed.' };
  }
  const update = await request.json().catch(() => ({}));
  const message = update?.message;
  if (!message?.chat?.id || message.chat.type !== 'private' || typeof message.text !== 'string') return { ok: true, ignored: true };
  const chatId = String(message.chat.id);
  const text = message.text.trim();
  const subscriberRef = telegramAccessRef.collection('subscribers').doc(chatId);
  const existingSnap = await subscriberRef.get();
  const existing = existingSnap.exists ? existingSnap.data() || {} : {};

  if (/^\/stop(?:@\w+)?$/i.test(text)) {
    await subscriberRef.set({ status: 'revoked', chatId, revokedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    invalidateTelegramRecipientsCache();
    await sendTelegramMessage(chatId, 'You have disconnected from VastrRam notifications. Send the access password again to reconnect.');
    return { ok: true };
  }
  if (/^\/help(?:@\w+)?$/i.test(text)) {
    await sendTelegramMessage(chatId, 'VastrRam notification access help:\n1. Send the access password supplied by your admin to connect.\n2. Send /stop to disconnect.\n3. Contact your VastrRam admin if you need a new password.');
    return { ok: true };
  }
  const accessSnap = await telegramAccessRef.get();
  const access = accessSnap.exists ? accessSnap.data() || {} : {};
  if (access.enabled !== true || !access.passwordSalt || !access.passwordHash) {
    await sendTelegramMessage(chatId, 'VastrRam bot access is currently disabled. Please contact the admin.');
    return { ok: true };
  }
  if (/^\/start(?:@\w+)?(?:\s|$)/i.test(text)) {
    if (existing.status === 'active') await sendTelegramMessage(chatId, '✅ Your Telegram account is already connected to VastrRam notifications. Send /stop to disconnect.');
    else await sendTelegramMessage(chatId, 'Welcome to VastrRam notifications. Please send the access password provided by your VastrRam admin to connect this Telegram account.');
    return { ok: true };
  }
  if (existing.status === 'active') {
    await sendTelegramMessage(chatId, '✅ Your account is connected. Send /stop to disconnect or /help for help.');
    return { ok: true };
  }

  const attemptsRef = telegramAccessRef.collection('attempts').doc(stableId(chatId));
  const attemptSnap = await attemptsRef.get();
  const attemptData = attemptSnap.exists ? attemptSnap.data() || {} : {};
  const now = Date.now();
  const lockUntil = Number(attemptData.lockUntil || 0);
  if (lockUntil > now) {
    const waitMinutes = Math.max(1, Math.ceil((lockUntil - now) / 60000));
    await sendTelegramMessage(chatId, `Too many incorrect attempts. Please try again in about ${waitMinutes} minute(s).`);
    return { ok: true };
  }

  const suppliedHash = (await scryptAsync(text, String(access.passwordSalt))).toString('hex');
  if (safeEqualHex(suppliedHash, access.passwordHash)) {
    const from = message.from || {};
    await subscriberRef.set({
      status: 'active', chatId, firstName: String(from.first_name || message.chat.first_name || ''),
      lastName: String(from.last_name || message.chat.last_name || ''), username: String(from.username || ''),
      source: 'password', joinedAt: FieldValue.serverTimestamp(), approvedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    invalidateTelegramRecipientsCache();
    await attemptsRef.delete().catch(() => null);
    await sendTelegramMessage(chatId, '✅ Password accepted. This Telegram account is now connected to VastrRam notifications.\n\nYou will receive enabled CRM alerts here. Send /stop at any time to disconnect.');
    return { ok: true, connected: true };
  }

  await db.runTransaction(async transaction => {
    const snap = await transaction.get(attemptsRef);
    const current = snap.exists ? snap.data() || {} : {};
    const currentStart = Number(current.windowStartedAt || 0);
    const withinWindow = currentStart && now - currentStart < 15 * 60 * 1000;
    const count = (withinWindow ? Number(current.count || 0) : 0) + 1;
    const windowStartedAt = withinWindow ? currentStart : now;
    transaction.set(attemptsRef, { count, windowStartedAt, lockUntil: count >= 5 ? now + 15 * 60 * 1000 : 0, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  });
  const latestAttempt = await attemptsRef.get();
  const count = Number((latestAttempt.data() || {}).count || 1);
  await sendTelegramMessage(chatId, count >= 5 ? 'Incorrect password. Too many attempts; access is temporarily locked for 15 minutes.' : 'Incorrect password. Please try again or contact your VastrRam admin.');
  return { ok: true, connected: false };
}

const SECTIONS = ['upcoming', 'overduePayment', 'readyToShip'];
const DEFAULT_TEMPLATES = {
  upcoming: '🔔 UPCOMING / OVERDUE DELIVERY\nOrder: {{order_id}}\nCustomer: {{customer_name}}\nPhone: {{customer_phone}}\nOrder date: {{order_date}}\nDelivery date: {{delivery_date}}\nOrder status: {{order_status}}\nOrder amount: {{order_amount}}\nRemaining: {{remaining_amount}}\nItems: {{items_list}}',
  overduePayment: '💳 COMPLETED ORDER · OVERDUE PAYMENT\nOrder: {{order_id}}\nCustomer: {{customer_name}}\nPhone: {{customer_phone}}\nOrder date: {{order_date}}\nCompleted date: {{completed_date}}\nPayment status: {{payment_status}}\nOrder amount: {{order_amount}}\nPaid: {{paid_amount}}\nRemaining: {{remaining_amount}}\nItems: {{items_list}}',
  readyToShip: '📦 READY TO SHIP / SHIPPED\nOrder: {{order_id}}\nCustomer: {{customer_name}}\nPhone: {{customer_phone}}\nOrder date: {{order_date}}\nDelivery date: {{delivery_date}}\nDelivery status: {{delivery_status}}\nDelivery partner: {{delivery_partner}}\nTracking ID: {{tracking_id}}\nOrder amount: {{order_amount}}\nRemaining: {{remaining_amount}}\nItems: {{items_list}}'
};
const DEFAULT_PREFS = {
  upcoming: { enabled: false, totalAlerts: 1, intervalMinutes: 30, template: DEFAULT_TEMPLATES.upcoming },
  overduePayment: { enabled: false, totalAlerts: 1, intervalMinutes: 30, template: DEFAULT_TEMPLATES.overduePayment },
  readyToShip: { enabled: false, totalAlerts: 1, intervalMinutes: 30, template: DEFAULT_TEMPLATES.readyToShip }
};

function normalizeTriggerDelayMinutes(value) {
  const n = Number(value ?? 0);
  return [0, 30, 60, 120, 240].includes(n) ? n : 0;
}

function normalizeHighlightDurationSeconds(value) {
  const n = Number(value ?? 5);
  return [3, 5, 8, 10, 15, 20].includes(n) ? n : 5;
}

function normalizePrefs(value) {
  const input = value && typeof value === 'object' ? value : {};
  const allowed = [30, 60, 90, 120, 180];
  const result = {};
  for (const key of SECTIONS) {
    const raw = input[key] && typeof input[key] === 'object' ? input[key] : {};
    const total = Number(raw.totalAlerts ?? 1);
    const interval = Number(raw.intervalMinutes ?? 30);
    const template = typeof raw.template === 'string' && raw.template.trim() ? raw.template.trim().slice(0, 3500) : DEFAULT_TEMPLATES[key];
    result[key] = {
      enabled: raw.enabled === true,
      totalAlerts: Number.isInteger(total) ? Math.max(1, Math.min(5, total)) : 1,
      intervalMinutes: allowed.includes(interval) ? interval : 30,
      template
    };
  }
  return result;
}

// Browser preferences are read and written through this authenticated Admin SDK
// endpoint. This avoids silent failures when older client Firestore rules do not
// yet include settings/notifications, while the scheduler reads the same document.
export async function getNotificationPreferences() {
  initializeSupabaseServices();
  const snap = await notificationsRef.get();
  const data = snap.exists ? snap.data() || {} : {};
  const lastSuccess = data.telegramLastSuccessAt?.toDate
    ? data.telegramLastSuccessAt.toDate().toISOString()
    : null;
  const lastError = String(data.telegramLastError || '');
  return {
    sections: normalizePrefs(data.sections),
    triggerDelayMinutes: normalizeTriggerDelayMinutes(data.triggerDelayMinutes),
    highlightDurationSeconds: normalizeHighlightDurationSeconds(data.highlightDurationSeconds),
    lastSuccessAt: lastSuccess,
    lastError
  };
}

export async function saveNotificationPreferences(value, triggerDelayValue = 0, highlightDurationValue = 5) {
  initializeSupabaseServices();
  const sections = normalizePrefs(value);
  const triggerDelayMinutes = normalizeTriggerDelayMinutes(triggerDelayValue);
  const highlightDurationSeconds = normalizeHighlightDurationSeconds(highlightDurationValue);

  // When a category is enabled/disabled, rebuild orderStates quietly. This keeps
  // orders saved while that category was disabled from being replayed as new alerts
  // after it is re-enabled, while still scheduling future date-based transitions.
  const previousSnap = await notificationsRef.get();
  const previousData = previousSnap.exists ? previousSnap.data() || {} : {};
  const previousSections = normalizePrefs(previousData.sections || DEFAULT_PREFS);
  const categoryEnablementChanged = SECTIONS.some(section => previousSections[section].enabled !== sections[section].enabled);
  const update = {
    sections,
    triggerDelayMinutes,
    highlightDurationSeconds,
    notificationPreferencesSavedAt: FieldValue.serverTimestamp(),
    telegramLastError: FieldValue.delete(),
    updatedAt: FieldValue.serverTimestamp()
  };
  if (categoryEnablementChanged) {
    update.telegramReadOptimizedSchedulePrefsFingerprint = 'rebaseline-required';
  }
  await notificationsRef.set(update, { merge: true });
  return { sections, triggerDelayMinutes, highlightDurationSeconds, savedAt: new Date().toISOString(), scheduleRebaselineRequired: categoryEnablementChanged };
}

function dateKeyInIndia(value) {
  if (value == null || value === '') return null;
  let date;
  if (value && typeof value.toDate === 'function') date = value.toDate();
  else if (value && typeof value.seconds === 'number') date = new Date(value.seconds * 1000);
  else if (typeof value === 'string') {
    const text = value.trim();
    let match;
    if ((match = text.match(/^(\d{2})\/(\d{2})\/(\d{4})$/))) {
      const day = Number(match[1]), month = Number(match[2]), year = Number(match[3]);
      date = new Date(Date.UTC(year, month - 1, day));
      if (date.getUTCDate() !== day || date.getUTCMonth() !== month - 1 || date.getUTCFullYear() !== year) return null;
    } else if ((match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/))) {
      const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
      date = new Date(Date.UTC(year, month - 1, day));
      if (date.getUTCDate() !== day || date.getUTCMonth() !== month - 1 || date.getUTCFullYear() !== year) return null;
      return `${match[1]}-${match[2]}-${match[3]}`;
    } else date = new Date(text);
  } else date = new Date(value);
  if (!date || Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function dayOrdinal(key) {
  if (!key) return null;
  const [year, month, day] = key.split('-').map(Number);
  if (![year, month, day].every(Number.isFinite)) return null;
  return Math.floor(Date.UTC(year, month - 1, day) / 86400000);
}

function daysUntil(value) {
  const due = dayOrdinal(dateKeyInIndia(value));
  const today = dayOrdinal(dateKeyInIndia(new Date()));
  return due === null || today === null ? null : due - today;
}

function daysSince(value) {
  const result = daysUntil(value);
  return result === null ? null : -result;
}

function isCompleted(order) {
  return String(order.orderStatus || '').trim().toLowerCase() === 'completed' || !!order.completedDate;
}

function deliveryStatus(order) {
  if (!isCompleted(order)) return 'Ordered';
  const value = String(order.deliveryStatus || 'Ready to ship').trim();
  const normalized = value === 'Orders' ? 'Ready to ship' : value;
  return ['Ready to ship', 'Shipped', 'Delivered'].includes(normalized) ? normalized : 'Ready to ship';
}

function outstanding(order) {
  return Math.max(0, Number(order.amount || 0) - Number(order.paidAmount || 0));
}

function timestampMillis(value) {
  if (!value) return 0;
  try {
    if (typeof value.toMillis === 'function') return value.toMillis();
    if (typeof value.toDate === 'function') return value.toDate().getTime();
    if (typeof value.seconds === 'number') return value.seconds * 1000;
    if (typeof value === 'string') {
      const text = value.trim();
      const india = text.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
      if (india) return Date.UTC(Number(india[3]), Number(india[2]) - 1, Number(india[1]));
    }
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : 0;
  } catch { return 0; }
}

function orderModifiedAtMillis(order) {
  return timestampMillis(order?.updatedAt)
    || timestampMillis(order?.createdAt)
    || timestampMillis(order?.createdDate)
    || timestampMillis(order?.date)
    || 0;
}

function membership(order, dashboardPrefs) {
  if (!order) return { upcoming: false, overduePayment: false, readyToShip: false };
  const orderStatus = String(order.orderStatus || 'Pending').trim().toLowerCase();
  const paymentStatus = String(order.paymentStatus || 'Unpaid').trim().toLowerCase();
  const deliveryWindow = Number.isInteger(dashboardPrefs.deliveryWindowDays) ? Math.max(0, dashboardPrefs.deliveryWindowDays) : 7;
  const overdueAfter = Number.isInteger(dashboardPrefs.overdueAfterDays) ? Math.max(0, dashboardPrefs.overdueAfterDays) : 7;
  const dueDays = daysUntil(order.deliveryDate);
  const completedAge = order.completedDate ? daysSince(order.completedDate) : null;
  const unpaid = ['unpaid', 'partially paid', 'partial paid', 'partial', 'part-paid', 'part paid'].includes(paymentStatus);
  const completed = isCompleted(order);
  return {
    upcoming: orderStatus !== 'completed' && !!order.deliveryDate && dueDays !== null && dueDays <= deliveryWindow,
    overduePayment: orderStatus === 'completed' && unpaid && outstanding(order) > 0 && completedAge !== null && completedAge >= overdueAfter,
    readyToShip: completed && ['Ready to ship', 'Shipped'].includes(deliveryStatus(order))
  };
}

function shiftDateKey(key, days) {
  const ordinal = dayOrdinal(key);
  if (ordinal === null) return null;
  return new Date((ordinal + Number(days || 0)) * 86400000).toISOString().slice(0, 10);
}

function indiaMidnightMillis(dateKey) {
  if (!dateKey) return 0;
  const [year, month, day] = dateKey.split('-').map(Number);
  if (![year, month, day].every(Number.isFinite)) return 0;
  // India is UTC+05:30. Convert local midnight to its UTC epoch value.
  return Date.UTC(year, month - 1, day) - (330 * 60 * 1000);
}

function nextMembershipCheckAt(order, dashboardPrefs, current = membership(order, dashboardPrefs)) {
  const candidates = [];
  const deliveryWindow = Number.isInteger(dashboardPrefs.deliveryWindowDays) ? Math.max(0, dashboardPrefs.deliveryWindowDays) : 7;
  const overdueAfter = Number.isInteger(dashboardPrefs.overdueAfterDays) ? Math.max(0, dashboardPrefs.overdueAfterDays) : 7;
  const orderStatus = String(order?.orderStatus || 'Pending').trim().toLowerCase();

  // Keep these conditions identical to membership(): the Dashboard uses orderStatus
  // for upcoming/overdue, while Ready-to-Ship also recognizes completedDate.
  if (orderStatus !== 'completed' && !current.upcoming && order?.deliveryDate) {
    const dueKey = dateKeyInIndia(order.deliveryDate);
    const checkKey = shiftDateKey(dueKey, -deliveryWindow);
    const checkAt = indiaMidnightMillis(checkKey);
    if (checkAt > Date.now()) candidates.push(checkAt);
  }

  // Overdue-payment membership can change solely because the completed order ages.
  const paymentStatus = String(order?.paymentStatus || 'Unpaid').trim().toLowerCase();
  const unpaid = ['unpaid', 'partially paid', 'partial paid', 'partial', 'part-paid', 'part paid'].includes(paymentStatus);
  if (orderStatus === 'completed' && unpaid && outstanding(order) > 0 && !current.overduePayment && order?.completedDate) {
    const completedKey = dateKeyInIndia(order.completedDate);
    const checkKey = shiftDateKey(completedKey, overdueAfter);
    const checkAt = indiaMidnightMillis(checkKey);
    if (checkAt > Date.now()) candidates.push(checkAt);
  }

  return candidates.length ? Timestamp.fromMillis(Math.min(...candidates)) : null;
}

function sameMembership(left = {}, right = {}) {
  return SECTIONS.every(section => Boolean(left?.[section]) === Boolean(right?.[section]));
}

function sameTimestamp(left, right) {
  return timestampMillis(left) === timestampMillis(right);
}

function formatMoney(value) {
  return `₹${Number(value || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

function templateDate(value) {
  if (value == null || value === '') return '—';
  let date;
  if (value && typeof value.toDate === 'function') date = value.toDate();
  else if (value && typeof value.seconds === 'number') date = new Date(value.seconds * 1000);
  else if (typeof value === 'string') {
    const text = value.trim();
    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (iso) return `${iso[3]}/${iso[2]}/${iso[1]}`;
    const india = text.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (india) return text;
    date = new Date(text);
  } else date = new Date(value);
  if (!date || Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' }).format(date);
}

function templateTimestamp(value) {
  if (!value) return '—';
  let date;
  if (typeof value.toDate === 'function') date = value.toDate();
  else if (typeof value.seconds === 'number') date = new Date(value.seconds * 1000);
  else date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
}

function buildTemplateValues(section, order, customer, alertNumber, totalAlerts) {
  const c = customer && typeof customer === 'object' ? customer : {};
  const lines = Array.isArray(order.items) ? order.items : [];
  const itemCount = lines.length;
  const totalQuantity = lines.reduce((sum, line) => sum + Math.max(0, Number(line?.qty || 0)), 0);
  const itemSubtotal = lines.reduce((sum, line) => sum + Math.max(0, Number(line?.qty || 0)) * Math.max(0, Number(line?.rate || 0)), 0);
  const itemsList = lines.length ? lines.map(line => `${String(line?.name || 'Item')} × ${Number(line?.qty || 0)} @ ${formatMoney(line?.rate || 0)}`).join('\n') : '—';
  const itemNames = lines.length ? lines.map(line => String(line?.name || 'Item')).join(', ') : '—';
  const itemQuantities = lines.length ? lines.map(line => String(Number(line?.qty || 0))).join(', ') : '—';
  const itemRates = lines.length ? lines.map(line => formatMoney(line?.rate || 0)).join(', ') : '—';
  const itemAmounts = lines.length ? lines.map(line => formatMoney(Math.max(0, Number(line?.qty || 0)) * Math.max(0, Number(line?.rate || 0)))).join(', ') : '—';
  const orderAmount = Number(order.amount || 0);
  const paidAmount = Math.max(0, Number(order.paidAmount || 0));
  const remainingAmount = outstanding(order);
  const gstEnabled = order.gstEnabled !== false;
  const gstRate = Number(order.gstRate ?? 18);
  const gstMode = String(order.gstPricingMode || 'inclusive');
  const gstBase = gstEnabled && gstMode === 'inclusive' ? itemSubtotal / (1 + gstRate / 100) : itemSubtotal;
  const gstAmount = gstEnabled ? (gstMode === 'inclusive' ? itemSubtotal - gstBase : itemSubtotal * gstRate / 100) : 0;
  const shippingCharge = order.shippingChargeEnabled === true ? Math.max(0, Number(order.shippingCharge || 0)) : 0;
  const finalTotal = Number.isFinite(orderAmount) && orderAmount > 0 ? orderAmount : (itemSubtotal + (gstEnabled && gstMode === 'exclusive' ? gstAmount : 0) + shippingCharge);
  const deliveryDate = templateDate(order.deliveryDate);
  const completedDate = templateDate(order.completedDate);
  const orderDate = templateDate(order.createdDate || order.date);
  const sectionLabel = section === 'upcoming' ? 'Upcoming / overdue delivery' : section === 'overduePayment' ? 'Completed order with overdue payment' : 'Ready to Ship / Shipped';
  const yesNo = value => value === true ? 'Yes' : 'No';
  return {
    order_id: String(order.orderNo || order.id || '—'),
    order_number: String(order.orderNo || order.id || '—'),
    order_document_id: String(order.id || '—'),
    customer_id: String(order.customerId || c.id || '—'),
    customer_name: String(c.name || order.customerName || order.customer || order.__notificationCustomerName || 'Customer'),
    customer_phone: String(c.phone || order.customerPhone || '—'),
    customer_city: String(c.city || '—'),
    customer_address: String(c.address || '—'),
    order_date: orderDate,
    date: orderDate,
    created_date: orderDate,
    delivery_date: deliveryDate,
    completed_date: completedDate,
    order_status: String(order.orderStatus || 'Pending'),
    payment_status: String(order.paymentStatus || (remainingAmount <= 0 ? 'Paid' : paidAmount > 0 ? 'Partially Paid' : 'Unpaid')),
    delivery_status: deliveryStatus(order),
    temple: String(order.temple || '—'),
    festival: String(order.festival || '—'),
    items_list: itemsList,
    item_names: itemNames,
    item_quantities: itemQuantities,
    item_rates: itemRates,
    item_amounts: itemAmounts,
    item_count: String(itemCount),
    total_quantity: String(totalQuantity),
    items_subtotal: formatMoney(itemSubtotal),
    subtotal: formatMoney(itemSubtotal),
    order_amount: formatMoney(orderAmount),
    amount: formatMoney(orderAmount),
    final_total: formatMoney(finalTotal),
    paid_amount: formatMoney(paidAmount),
    remaining_amount: formatMoney(remainingAmount),
    balance_amount: formatMoney(remainingAmount),
    gst_enabled: yesNo(gstEnabled),
    gst_rate: `${gstRate}%`,
    gst_pricing_mode: gstMode,
    gst_amount: formatMoney(gstAmount),
    taxable_amount: formatMoney(gstBase),
    shipping_charge_enabled: yesNo(order.shippingChargeEnabled === true),
    shipping_charge: formatMoney(shippingCharge),
    delivery_partner: String(order.deliveryPartner || '—'),
    tracking_id: String(order.trackingId || '—'),
    notes: String(order.notes || '—'),
    created_at: templateTimestamp(order.createdAt),
    updated_at: templateTimestamp(order.updatedAt),
    customer_advance_balance: formatMoney(c.advanceBalance || order.customerAdvanceBalance || 0),
    notification_type: sectionLabel,
    alert_number: String(alertNumber || 1),
    total_alerts: String(totalAlerts || 1)
  };
}

function renderTelegramTemplate(section, order, customer, alertNumber, totalAlerts, customTemplate) {
  const template = typeof customTemplate === 'string' && customTemplate.trim() ? customTemplate : DEFAULT_TEMPLATES[section];
  const values = buildTemplateValues(section, order, customer, alertNumber, totalAlerts);
  const rendered = String(template || '').replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (token, key) => Object.prototype.hasOwnProperty.call(values, key) ? values[key] : '—').trim();
  return (rendered || `${values.notification_type}\nOrder: ${values.order_id}\nCustomer: ${values.customer_name}`).slice(0, 3900);
}

function buildMessage(section, order, customerName) {
  const orderNumber = String(order.orderNo || order.id || '');
  const name = customerName || 'Customer';
  if (section === 'upcoming') {
    return { title: 'Upcoming / overdue delivery', body: `${name} · Order ${orderNumber} · Due ${String(order.deliveryDate || 'date not set')}` };
  }
  if (section === 'overduePayment') {
    return { title: 'Completed order with overdue payment', body: `${name} · Order ${orderNumber} · Remaining ${formatMoney(outstanding(order))}` };
  }
  return { title: 'Ready to Ship / Shipped', body: `${name} · Order ${orderNumber} · ${deliveryStatus(order)}` };
}

function stableId(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

async function telegramApi(method, body = {}) {
  requireTelegramToken();
  const response = await fetch(`https://api.telegram.org/bot${telegramToken}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  let result;
  try { result = await response.json(); } catch { result = null; }
  if (!response.ok || !result?.ok) {
    const description = result?.description || `HTTP ${response.status}`;
    if (method === 'getMe' && (response.status === 404 || result?.error_code === 404 || /not found/i.test(description))) {
      throw new Error('Telegram getMe failed: Not Found. Check TELEGRAM_BOT_TOKEN in Netlify. The function automatically removes an accidental "bot" prefix or full Telegram API URL, but the remaining token must be the current complete token issued by @BotFather. If you regenerated the token, replace the Netlify value with the newest token and redeploy.');
    }
    throw new Error(`Telegram ${method} failed: ${description}`);
  }
  return result.result;
}

async function sendTelegramMessage(chatId, text) {
  // Send plain Telegram messages without an inline CRM button.
  // The app URL remains available for the webhook URL fallback above.
  return telegramApi('sendMessage', {
    chat_id: String(chatId),
    text,
    link_preview_options: { is_disabled: true }
  });
}

async function discoverChat() {
  const me = await telegramApi('getMe');
  const webhook = await telegramApi('getWebhookInfo');
  if (webhook?.url) {
    throw new Error('This bot currently has a webhook configured. Remove that webhook before using getUpdates-based chat discovery, or enter the Chat ID manually in the CRM Settings.');
  }
  const updates = await telegramApi('getUpdates', { timeout: 0, allowed_updates: ['message'] });
  const matches = (updates || []).filter(update => {
    const message = update.message;
    return message?.chat?.type === 'private' && /^\/start(?:\s|$)/i.test(String(message.text || '').trim());
  });
  if (!matches.length) {
    throw new Error('No /start message found. Open your bot in Telegram, press Start, send /start, then run Discover Chat again.');
  }
  const latest = matches.sort((a, b) => Number(a.update_id) - Number(b.update_id)).at(-1);
  const chat = latest.message.chat;
  const chatId = String(chat.id);
  await notificationsRef.set({
    telegramChatId: chatId,
    telegramBotUsername: String(me.username || ''),
    telegramLinkedAt: FieldValue.serverTimestamp(),
    telegramLastError: FieldValue.delete(),
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  const userName = [chat.first_name, chat.last_name].filter(Boolean).join(' ').trim() || 'there';
  const sent = await sendTelegramMessage(chatId, `✅ VastrRam notifications connected, ${userName}.\nYour CRM alerts will arrive in this Telegram chat.`);
  await notificationsRef.set({ telegramLastSuccessAt: FieldValue.serverTimestamp(), telegramLastMessageId: sent.message_id }, { merge: true });
  console.log(`Telegram bot @${me.username || 'bot'} linked to a private chat. Test message sent successfully.`);
  return { chatId, botUsername: String(me.username || ''), messageId: sent.message_id };
}

async function sendTestMessage() {
  const chatIds = await getTelegramRecipients();
  if (!chatIds.length) throw new Error('No Telegram recipients are connected. Set an access password and ask users to open the bot, press Start, and send that password.');
  let sentCount = 0;
  let lastMessageId = null;
  const failed = [];
  for (const chatId of chatIds) {
    try {
      const sent = await sendTelegramMessage(chatId, '✅ VastrRam Telegram test successful. Your bot connection is working.');
      sentCount += 1;
      lastMessageId = sent.message_id;
    } catch (error) {
      failed.push(`${chatId}: ${String(error.message || error).slice(0, 160)}`);
    }
  }
  if (!sentCount) throw new Error(`Test message failed for all ${chatIds.length} connected account(s). ${failed.join(' | ')}`);
  await notificationsRef.set({ telegramLastSuccessAt: FieldValue.serverTimestamp(), telegramLastMessageId: lastMessageId, telegramLastError: failed.length ? failed.join(' | ').slice(0, 400) : FieldValue.delete() }, { merge: true });
  console.log(`Telegram test message sent to ${sentCount}/${chatIds.length} connected account(s).`);
  return { recipientCount: chatIds.length, sentCount, messageId: lastMessageId };
}

async function seedAndDetectNewEntries(order, prefs, dashboardPrefs, baselineInitialized, triggerDelayMinutes = 0) {
  const current = membership(order, dashboardPrefs);
  const stateRef = notificationsRef.collection('orderStates').doc(String(order.id));
  const generatedAt = Date.now();
  const modifiedAt = orderModifiedAtMillis(order) || generatedAt;
  const firstSendAt = Math.max(generatedAt, modifiedAt + normalizeTriggerDelayMinutes(triggerDelayMinutes) * 60 * 1000);
  const customerName = String(order.__notificationCustomerName || order.customerName || order.customer || 'Customer');
  // A scheduled fallback can rediscover the same saved order after a prior worker
  // run, especially when the admin browser is closed. Derive the queue identity
  // from the order's persisted event version rather than from the worker run time.
  // This makes a re-scan of the same change resolve to the same queue document.
  const plans = SECTIONS.filter(section => prefs[section].enabled && current[section]).map(section => {
    const message = buildMessage(section, order, customerName);
    const notificationEventKey = stableId(`${order.id}|${section}|${modifiedAt}`);
    return { section, queueId: notificationEventKey, notificationEventKey, ...message };
  });
  const nextCheckAt = nextMembershipCheckAt(order, dashboardPrefs, current);

  await db.runTransaction(async transaction => {
    const stateSnap = await transaction.get(stateRef);
    const previousData = stateSnap.exists ? stateSnap.data() || {} : {};
    const previous = previousData.active || {};

    // A baseline/migration pass quietly records existing membership and the next
    // date-driven transition. It never creates alerts for records already present.
    if (!baselineInitialized) {
      const payload = {
        active: current,
        nextCheckAt: nextCheckAt || FieldValue.delete(),
        lastSeenAt: FieldValue.serverTimestamp()
      };
      if (!stateSnap.exists) payload.seededAt = FieldValue.serverTimestamp();
      if (!stateSnap.exists || !sameMembership(previous, current) || !sameTimestamp(previousData.nextCheckAt, nextCheckAt)) {
        transaction.set(stateRef, payload, { merge: true });
      }
      return;
    }

    // After baseline initialization, an order with no state document is a new CRM order.
    const newlyEntered = plans.filter(plan => !stateSnap.exists || previous[plan.section] !== true);
    const refs = newlyEntered.map(plan => notificationsRef.collection('queue').doc(plan.queueId));
    const existingQueueSnaps = [];
    for (const ref of refs) existingQueueSnaps.push(await transaction.get(ref));

    // The order-state document is the transaction's idempotency lock. Firestore
    // retries a conflicting transaction against the new state; the deterministic
    // event-key queue reference also prevents a re-scan from creating a duplicate.
    // Avoid a write on every order save / scheduled pass when the section state
    // and time-based next check have not changed.
    if (!stateSnap.exists || !sameMembership(previous, current) || !sameTimestamp(previousData.nextCheckAt, nextCheckAt)) {
      transaction.set(stateRef, {
        active: current,
        nextCheckAt: nextCheckAt || FieldValue.delete(),
        lastSeenAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }

    newlyEntered.forEach((plan, index) => {
      // If an earlier worker already queued this persisted order version, do not
      // create another queue item even if a later schedule migration re-baselines
      // the order-state document.
      if (existingQueueSnaps[index]?.exists) return;
      transaction.create(refs[index], {
        section: plan.section,
        orderId: String(order.id),
        orderNo: String(order.orderNo || order.id),
        title: plan.title,
        body: plan.body,
        notificationEventKey: plan.notificationEventKey,
        sentCount: 0,
        attempts: 0,
        status: 'pending',
        createdAt: FieldValue.serverTimestamp(),
        orderModifiedAtMillis: modifiedAt,
        nextAt: Timestamp.fromMillis(firstSendAt),
        expiresAt: Timestamp.fromMillis(Date.now() + 24 * 60 * 60 * 1000)
      });
    });
  });
  return { current, nextCheckAt, planned: plans.length };
}

const QUEUE_PROCESSING_LOCK_MS = 5 * 60 * 1000;
const SCHEDULED_WORKER_LOCK_MS = 28 * 60 * 1000;

function notificationDeliveryId(queue, queueDocId, alertNumber, currentOrder = null) {
  const orderId = String(queue.orderId || currentOrder?.id || '');
  const section = String(queue.section || '');
  // Prefer the current persisted order version so old queue documents with
  // different/random event keys still collapse to the same logical event.
  const modifiedAt = orderModifiedAtMillis(currentOrder)
    || Number(queue.orderModifiedAtMillis || 0)
    || timestampMillis(queue.createdAt)
    || 0;
  const canonicalEventKey = orderId && section && modifiedAt
    ? stableId(`${orderId}|${section}|${modifiedAt}`)
    : '';
  const eventKey = canonicalEventKey || String(queue.notificationEventKey || queueDocId);
  return stableId(`${eventKey}|alert:${Math.max(1, Number(alertNumber || 1))}`);
}

async function claimQueueForDelivery(queueRef, now = Date.now(), currentOrder = null) {
  const token = crypto.randomUUID();
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(queueRef);
    if (!snapshot.exists) return null;
    const queue = snapshot.data() || {};
    if (queue.status !== 'pending') return null;
    const nextAt = timestampMillis(queue.nextAt);
    if (nextAt > now) return null;
    const lockUntil = timestampMillis(queue.processingUntil);
    if (lockUntil > now) return null;

    const alertNumber = Math.max(1, Number(queue.sentCount || 0) + 1);
    const deliveryId = notificationDeliveryId(queue, queueRef.id, alertNumber, currentOrder);
    const deliveryRef = notificationsRef.collection('deliveries').doc(deliveryId);
    const deliverySnap = await transaction.get(deliveryRef);
    const delivery = deliverySnap.exists ? deliverySnap.data() || {} : {};
    if (delivery.status === 'sent') {
      // Older builds could create separate queue rows for the same saved order
      // event. Only the first queue is allowed to deliver each alert number.
      transaction.update(queueRef, {
        status: 'duplicate',
        duplicateOfDeliveryId: deliveryId,
        duplicateSuppressedAt: FieldValue.serverTimestamp(),
        nextAt: Timestamp.fromMillis(now + 365 * 24 * 60 * 60 * 1000),
        updatedAt: FieldValue.serverTimestamp()
      });
      return { duplicate: true };
    }
    if (timestampMillis(delivery.processingUntil) > now) return null;

    const processingUntil = Timestamp.fromMillis(now + QUEUE_PROCESSING_LOCK_MS);
    transaction.update(queueRef, {
      processingToken: token,
      processingUntil,
      processingStartedAt: FieldValue.serverTimestamp()
    });
    transaction.set(deliveryRef, {
      status: 'processing',
      orderId: String(queue.orderId || ''),
      section: String(queue.section || ''),
      notificationEventKey: String(queue.notificationEventKey || ''),
      alertNumber,
      processingToken: token,
      processingUntil,
      processingStartedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return { token, queue, deliveryRef, deliveryId, alertNumber };
  });
}

async function getSentRecipientDeliveries(deliveryRef, chatIds) {
  const ids = [...new Set((chatIds || []).map(value => String(value || '')).filter(Boolean))];
  if (!ids.length) return new Map();
  const refs = ids.map(chatId => deliveryRef.collection('recipients').doc(stableId(chatId)));
  const snapshots = await getDocumentsByRefs(refs);
  const result = new Map();
  snapshots.forEach(snapshot => {
    if (!snapshot.exists) return;
    const data = snapshot.data() || {};
    if (data.status === 'sent') result.set(String(data.chatId || ''), data);
  });
  return result;
}

async function markRecipientDeliverySent(deliveryRef, chatId, telegramMessage) {
  const id = String(chatId || '');
  if (!id) return;
  const recipientRef = deliveryRef.collection('recipients').doc(stableId(id));
  // Store the successful Telegram response immediately, before the queue/history
  // finalization transaction. If finalization or the scheduled invocation fails,
  // the next run skips this recipient instead of sending the same message again.
  await recipientRef.set({
    status: 'sent',
    chatId: id,
    telegramMessageId: telegramMessage?.message_id || null,
    sentAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
}

async function updateClaimedQueue(queueRef, token, fields, deliveryRef = null) {
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(queueRef);
    if (!snapshot.exists) return false;
    const current = snapshot.data() || {};
    const deliverySnap = deliveryRef ? await transaction.get(deliveryRef) : null;
    if (current.status !== 'pending' || current.processingToken !== token) return false;
    transaction.update(queueRef, {
      ...fields,
      processingToken: FieldValue.delete(),
      processingUntil: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp()
    });
    if (deliverySnap?.exists && (deliverySnap.data() || {}).processingToken === token) {
      transaction.set(deliveryRef, {
        status: 'released',
        processingToken: FieldValue.delete(),
        processingUntil: FieldValue.delete(),
        releasedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }
    return true;
  });
}

async function finalizeClaimedQueueDelivery(queueRef, token, deliveryRef, historyRef, historyData, queueFields) {
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(queueRef);
    if (!snapshot.exists) return false;
    const current = snapshot.data() || {};
    const deliverySnap = deliveryRef ? await transaction.get(deliveryRef) : null;
    const delivery = deliverySnap?.exists ? deliverySnap.data() || {} : {};
    if (current.status !== 'pending' || current.processingToken !== token) return false;
    if (deliveryRef && (delivery.status !== 'processing' || delivery.processingToken !== token)) return false;
    // The sent marker and queue completion commit atomically. Another queue row
    // for this same event/alert number will be suppressed on its next claim.
    transaction.set(historyRef, historyData, { merge: true });
    transaction.update(queueRef, {
      ...queueFields,
      processingToken: FieldValue.delete(),
      processingUntil: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp()
    });
    if (deliveryRef) transaction.set(deliveryRef, {
      status: 'sent',
      sentAt: FieldValue.serverTimestamp(),
      telegramMessageId: historyData.telegramMessageId || null,
      recipientCount: Number(historyData.recipientCount || 0),
      processingToken: FieldValue.delete(),
      processingUntil: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return true;
  });
}

async function processQueue(queueSnap, orderMap, customerMap, prefs, dashboardPrefs, chatIds, onlyOrderId = null, triggerDelayMinutes = 0) {
  const now = Date.now();
  let sentCount = 0;
  let lastSuccess = null;
  for (const queueDoc of queueSnap.docs) {
    const queueRef = queueDoc.ref;
    const visibleQueue = queueDoc.data() || {};
    if (onlyOrderId && String(visibleQueue.orderId || '') !== String(onlyOrderId)) continue;

    // The immediate order-save endpoint and the 30-minute worker can overlap.
    // Claim each queue document transactionally before any Telegram send so only
    // one invocation can deliver a particular alert/repeat at a time.
    const currentOrder = orderMap.get(String(visibleQueue.orderId || '')) || null;
    const claim = await claimQueueForDelivery(queueRef, now, currentOrder);
    if (!claim || claim.duplicate) continue;
    const token = claim.token;
    const queue = claim.queue;
    const deliveryRef = claim.deliveryRef;
    const nextAt = timestampMillis(queue.nextAt);

    const finishWithoutSend = async (fields) => updateClaimedQueue(queueRef, token, fields, deliveryRef);
    if (queue.expiresAt && timestampMillis(queue.expiresAt) < now) {
      await finishWithoutSend({ status: 'cancelled', cancelReason: 'expired', nextAt: Timestamp.fromMillis(now + 365 * 24 * 60 * 60 * 1000) });
      continue;
    }
    const section = String(queue.section || '');
    const pref = prefs[section];
    const order = currentOrder || orderMap.get(String(queue.orderId || ''));
    if (!pref || !pref.enabled) {
      await finishWithoutSend({ status: 'cancelled', cancelReason: 'section-disabled', nextAt: Timestamp.fromMillis(now + 365 * 24 * 60 * 60 * 1000) });
      continue;
    }
    if (!order || !membership(order, dashboardPrefs)[section]) {
      await finishWithoutSend({ status: 'cancelled', cancelReason: 'order-left-section', nextAt: Timestamp.fromMillis(now + 365 * 24 * 60 * 60 * 1000) });
      continue;
    }

    const totalAlerts = pref.totalAlerts;
    const alreadySent = Number(queue.sentCount || 0);
    const delayMinutes = normalizeTriggerDelayMinutes(triggerDelayMinutes);
    const modifiedAt = orderModifiedAtMillis(order) || timestampMillis(queue.createdAt) || now;
    const queuedModifiedAt = Number(queue.orderModifiedAtMillis || 0);
    const delayedUntil = modifiedAt + delayMinutes * 60 * 1000;
    if (alreadySent === 0 && delayMinutes > 0 && modifiedAt !== queuedModifiedAt) {
      // A later edit restarts the quiet period. When it has elapsed already,
      // the next scheduled pass can send immediately rather than adding another delay.
      await finishWithoutSend({ orderModifiedAtMillis: modifiedAt, nextAt: Timestamp.fromMillis(Math.max(now, delayedUntil)) });
      continue;
    }
    if (alreadySent === 0 && delayMinutes > 0 && now < delayedUntil) {
      await finishWithoutSend({ nextAt: Timestamp.fromMillis(delayedUntil) });
      continue;
    }
    if (alreadySent > 0 && nextAt > now) {
      await finishWithoutSend({ nextAt: Timestamp.fromMillis(nextAt) });
      continue;
    }
    if (alreadySent >= totalAlerts) {
      await finishWithoutSend({ status: 'complete', nextAt: Timestamp.fromMillis(now + 365 * 24 * 60 * 60 * 1000) });
      continue;
    }
    if (!chatIds.length) {
      await finishWithoutSend({ nextAt: Timestamp.fromMillis(now + 5 * 60 * 1000), lastError: 'No active Telegram recipients.' });
      continue;
    }

    const nextNumber = alreadySent + 1;
    const customerRecord = customerMap.get(String(order.customerId || '')) || order.__notificationCustomer || {};
    const customerName = typeof customerRecord === 'string' ? customerRecord : String(customerRecord.name || order.customerName || order.customer || 'Customer');
    const message = buildMessage(section, order, customerName);
    const text = renderTelegramTemplate(section, order, customerRecord, nextNumber, totalAlerts, pref.template);
    try {
      const alreadyDeliveredRecipients = await getSentRecipientDeliveries(deliveryRef, chatIds);
      let delivered = alreadyDeliveredRecipients.size;
      let lastTelegramMessageId = [...alreadyDeliveredRecipients.values()]
        .map(value => value.telegramMessageId).filter(Boolean).at(-1) || null;
      const deliveryErrors = [];
      for (const chatId of chatIds) {
        if (alreadyDeliveredRecipients.has(String(chatId))) continue;
        try {
          const telegramMessage = await sendTelegramMessage(chatId, text);
          await markRecipientDeliverySent(deliveryRef, chatId, telegramMessage);
          delivered += 1;
          lastTelegramMessageId = telegramMessage.message_id;
        } catch (deliveryError) {
          deliveryErrors.push(`${chatId}: ${String(deliveryError.message || deliveryError).slice(0, 160)}`);
        }
      }
      if (!delivered) throw new Error(`Telegram delivery failed for all ${chatIds.length} recipient(s): ${deliveryErrors.join(' | ')}`);

      const historyId = `${queueDoc.id}_${nextNumber}`;
      const historyRef = notificationsRef.collection('history').doc(historyId);
      const finished = nextNumber >= totalAlerts;
      const finalized = await finalizeClaimedQueueDelivery(queueRef, token, deliveryRef, historyRef, {
        title: message.title,
        body: text,
        section,
        orderId: String(order.id),
        orderNo: String(order.orderNo || order.id),
        sentNumber: nextNumber,
        totalAlerts,
        createdAt: FieldValue.serverTimestamp(),
        readAt: null,
        source: 'telegram',
        telegramMessageId: lastTelegramMessageId,
        recipientCount: delivered
      }, {
        sentCount: nextNumber,
        totalAlerts,
        intervalMinutes: pref.intervalMinutes,
        status: finished ? 'complete' : 'pending',
        nextAt: Timestamp.fromMillis(finished ? now + 365 * 24 * 60 * 60 * 1000 : now + pref.intervalMinutes * 60 * 1000),
        lastSentAt: FieldValue.serverTimestamp(),
        lastError: deliveryErrors.length ? deliveryErrors.join(' | ').slice(0, 400) : FieldValue.delete()
      });
      if (!finalized) {
        console.warn(`Telegram message was delivered for queue ${queueDoc.id}, but its claim expired before finalization. Recipient delivery markers will prevent already-sent chats from receiving it again on retry.`);
        continue;
      }
      sentCount += 1;
      lastSuccess = { telegramLastMessageId: lastTelegramMessageId, delivered, deliveryErrors };
    } catch (error) {
      await finishWithoutSend({ attempts: Number(queue.attempts || 0) + 1, lastError: String(error.message || error).slice(0, 400), nextAt: Timestamp.fromMillis(now + 5 * 60 * 1000) });
      await notificationsRef.set({ telegramLastError: String(error.message || error).slice(0, 400), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      console.error(`Telegram send failed for pending alert ${queueDoc.id}: ${String(error.message || error)}`);
    }
  }
  if (lastSuccess) {
    await notificationsRef.set({
      telegramLastSuccessAt: FieldValue.serverTimestamp(),
      telegramLastMessageId: lastSuccess.telegramLastMessageId,
      telegramLastRecipientCount: lastSuccess.delivered,
      telegramLastError: lastSuccess.deliveryErrors.length ? lastSuccess.deliveryErrors.join(' | ').slice(0, 400) : FieldValue.delete()
    }, { merge: true });
  }
  return sentCount;
}

async function getDocumentsByRefs(refs) {
  const snapshots = [];
  for (let index = 0; index < refs.length; index += 100) {
    snapshots.push(...await db.getAll(...refs.slice(index, index + 100)));
  }
  return snapshots;
}

async function buildNotificationMapsForOrders(orderRows) {
  const orderMap = new Map();
  const customerIds = [...new Set(orderRows.map(order => String(order.customerId || '')).filter(Boolean))];
  const customerSnaps = await getDocumentsByRefs(customerIds.map(id => db.collection('customers').doc(id)));
  const customerMap = new Map(customerSnaps.filter(snap => snap.exists).map(snap => [snap.id, { id: snap.id, ...(snap.data() || {}) }]));
  for (const order of orderRows) {
    const customer = customerMap.get(String(order.customerId || '')) || {};
    order.__notificationCustomer = customer;
    order.__notificationCustomerName = String(customer.name || order.customerName || order.customer || 'Customer');
    orderMap.set(String(order.id), order);
  }
  return { orderMap, customerMap };
}

function notificationSchedulePrefsFingerprint(dashboardPrefs = {}, prefs = DEFAULT_PREFS) {
  const deliveryWindowDays = Number.isInteger(dashboardPrefs.deliveryWindowDays) ? Math.max(0, dashboardPrefs.deliveryWindowDays) : 7;
  const overdueAfterDays = Number.isInteger(dashboardPrefs.overdueAfterDays) ? Math.max(0, dashboardPrefs.overdueAfterDays) : 7;
  const enabledSections = SECTIONS.filter(section => prefs?.[section]?.enabled === true);
  return crypto.createHash('sha256').update(JSON.stringify({ deliveryWindowDays, overdueAfterDays, enabledSections })).digest('hex');
}

async function migrateNotificationSchedulePage(notificationSettings, prefs, dashboardPrefs, triggerDelayMinutes, reinitialize = false) {
  const pageSize = 100;
  const startedAt = !reinitialize && timestampMillis(notificationSettings.telegramReadOptimizedMigrationStartedAt)
    ? timestampMillis(notificationSettings.telegramReadOptimizedMigrationStartedAt)
    : Date.now();
  const cursor = reinitialize ? '' : String(notificationSettings.telegramReadOptimizedMigrationCursor || '');
  let query = db.collection('orders').orderBy(FieldPath.documentId()).limit(pageSize);
  if (cursor) query = query.startAfter(cursor);
  const pageSnap = await query.get();
  const orderRows = pageSnap.docs.map(doc => ({ id: doc.id, ...(doc.data() || {}) }));

  // Orders edited during migration are still treated as live events. Older records
  // are quietly baselined. Queue creation needs only the order snapshot; customer
  // documents are fetched later only for queues that are actually due to be sent.
  const recentRows = orderRows.filter(order => orderModifiedAtMillis(order) >= startedAt);
  const recentIds = new Set(recentRows.map(order => String(order.id)));
  for (let index = 0; index < orderRows.length; index += 10) {
    await Promise.all(orderRows.slice(index, index + 10).map(order =>
      seedAndDetectNewEntries(order, prefs, dashboardPrefs, recentIds.has(String(order.id)), triggerDelayMinutes)
    ));
  }

  const lastOrderId = pageSnap.docs.length ? pageSnap.docs[pageSnap.docs.length - 1].id : cursor;
  const done = pageSnap.size < pageSize;
  const update = {
    telegramReadOptimizedMigrationStartedAt: Timestamp.fromMillis(startedAt),
    telegramReadOptimizedMigrationCursor: lastOrderId,
    telegramReadOptimizedMigrationPrefsFingerprint: notificationSchedulePrefsFingerprint(dashboardPrefs, prefs),
    telegramReadOptimizedMigrationProcessedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  };
  if (done) {
    update.telegramBaselineInitializedAt = notificationSettings.telegramBaselineInitializedAt || FieldValue.serverTimestamp();
    update.telegramReadOptimizedScheduleInitializedAt = FieldValue.serverTimestamp();
    update.telegramReadOptimizedSchedulePrefsFingerprint = notificationSchedulePrefsFingerprint(dashboardPrefs, prefs);
    // Start the incremental fallback from the migration start so events that failed
    // to reach the immediate endpoint while migration was in progress are recovered.
    update.telegramLastOrderFallbackScanAt = Timestamp.fromMillis(startedAt);
  }
  await notificationsRef.set(update, { merge: true });
  return { checked: orderRows.length, done, cursor: lastOrderId, recentEvents: recentRows.length };
}

async function processChangedOrderFallback(notificationSettings, prefs, dashboardPrefs, triggerDelayMinutes) {
  const previousScan = timestampMillis(notificationSettings.telegramLastOrderFallbackScanAt);
  const migrationStarted = timestampMillis(notificationSettings.telegramReadOptimizedMigrationStartedAt);
  const savedPageStart = timestampMillis(notificationSettings.telegramFallbackScanStartAt);
  const cursorUpdatedAt = notificationSettings.telegramFallbackCursorUpdatedAt || null;
  const cursorDocId = String(notificationSettings.telegramFallbackCursorDocId || '');
  const scanStart = savedPageStart || Math.max(0, (previousScan || migrationStarted || (Date.now() - 60 * 60 * 1000)) - 2 * 60 * 1000);
  let query = db.collection('orders')
    .where('updatedAt', '>=', Timestamp.fromMillis(scanStart))
    .orderBy('updatedAt', 'asc')
    .orderBy(FieldPath.documentId(), 'asc')
    .limit(250);
  if (cursorUpdatedAt && cursorDocId) query = query.startAfter(cursorUpdatedAt, cursorDocId);
  const changedSnap = await query.get();
  const changedRows = changedSnap.docs.map(doc => ({ id: doc.id, ...(doc.data() || {}) }));
  if (changedRows.length) {
    // The state transition only needs order fields. Avoid reading every linked
    // customer document for changed orders which may not match an enabled alert.
    for (const order of changedRows) {
      await seedAndDetectNewEntries(order, prefs, dashboardPrefs, true, triggerDelayMinutes);
    }
  }

  const pageIsFull = changedSnap.size === 250;
  const update = { updatedAt: FieldValue.serverTimestamp() };
  if (pageIsFull) {
    const last = changedSnap.docs[changedSnap.docs.length - 1];
    const lastData = last.data() || {};
    update.telegramFallbackScanStartAt = Timestamp.fromMillis(scanStart);
    update.telegramFallbackCursorUpdatedAt = lastData.updatedAt;
    update.telegramFallbackCursorDocId = last.id;
  } else {
    update.telegramLastOrderFallbackScanAt = Timestamp.fromMillis(Date.now());
    update.telegramFallbackScanStartAt = FieldValue.delete();
    update.telegramFallbackCursorUpdatedAt = FieldValue.delete();
    update.telegramFallbackCursorDocId = FieldValue.delete();
  }
  await notificationsRef.set(update, { merge: true });
  if (pageIsFull) console.warn('VastrRam fallback order scan is continuing from a persisted cursor; additional changed orders will be handled by the next scheduled run.');
  return changedRows.length;
}

async function processScheduledNotifications() {
  initializeSupabaseServices();
  // Read the notification document first. When all categories are disabled, avoid
  // reading dashboard settings, orders, customers and orderStates on every run.
  const notificationSnap = await notificationsRef.get();
  const notificationSettings = notificationSnap.exists ? notificationSnap.data() || {} : {};
  const prefs = normalizePrefs(notificationSettings.sections || DEFAULT_PREFS);
  const triggerDelayMinutes = normalizeTriggerDelayMinutes(notificationSettings.triggerDelayMinutes);
  const anyEnabled = SECTIONS.some(section => prefs[section].enabled);

  if (!anyEnabled) {
    const now = Date.now();
    const dueQueueSnap = await notificationsRef.collection('queue')
      .where('nextAt', '<=', Timestamp.fromMillis(now))
      .limit(200)
      .get();
    let cancelled = 0;
    const batch = db.batch();
    dueQueueSnap.docs.forEach(doc => {
      const queue = doc.data() || {};
      const lockUntil = timestampMillis(queue.processingUntil);
      if (queue.status === 'pending' && lockUntil <= now) {
        batch.set(doc.ref, {
          status: 'cancelled',
          cancelReason: 'all-notification-categories-disabled',
          nextAt: Timestamp.fromMillis(now + 365 * 24 * 60 * 60 * 1000),
          processingToken: FieldValue.delete(),
          processingUntil: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        cancelled += 1;
      }
    });
    if (cancelled) await batch.commit();
    console.log(`VastrRam scheduled check skipped: all notification categories are disabled. Due queue items cancelled: ${cancelled}.`);
    return { checked: 0, sent: 0, recipients: 0, dueQueue: 0, skipped: 'all-categories-disabled', cancelled };
  }

  const dashboardSnap = await db.collection('settings').doc('dashboard').get();
  const dashboardPrefs = dashboardSnap.exists ? dashboardSnap.data() || {} : {};

  // Paginated one-time quiet migration. It processes at most 100 orders per run,
  // persists a document-ID cursor and never restarts a full scan after a partial failure.
  const currentScheduleFingerprint = notificationSchedulePrefsFingerprint(dashboardPrefs, prefs);
  const savedScheduleFingerprint = String(notificationSettings.telegramReadOptimizedSchedulePrefsFingerprint || '');
  const migrationFingerprint = String(notificationSettings.telegramReadOptimizedMigrationPrefsFingerprint || '');
  const hasMigrationCursor = !!timestampMillis(notificationSettings.telegramReadOptimizedMigrationStartedAt);
  const migrationInProgressForCurrentPrefs = hasMigrationCursor && migrationFingerprint === currentScheduleFingerprint;
  const schedulePrefsChanged = !!notificationSettings.telegramReadOptimizedScheduleInitializedAt
    && savedScheduleFingerprint !== currentScheduleFingerprint
    && !migrationInProgressForCurrentPrefs;
  const scheduleMigrationDone = !!notificationSettings.telegramReadOptimizedScheduleInitializedAt
    && savedScheduleFingerprint === currentScheduleFingerprint;
  let checked = 0;
  if (!scheduleMigrationDone) {
    if (schedulePrefsChanged) {
      console.log('VastrRam dashboard notification thresholds changed; quietly rebuilding the date-based order schedule in pages.');
    }
    const resetMigration = schedulePrefsChanged || (hasMigrationCursor && !migrationInProgressForCurrentPrefs);
    const migration = await migrateNotificationSchedulePage(notificationSettings, prefs, dashboardPrefs, triggerDelayMinutes, resetMigration);
    checked += migration.checked;
    console.log(`VastrRam schedule migration page: ${migration.checked} order(s); complete=${migration.done}; cursor=${migration.cursor || 'start'}; recent events=${migration.recentEvents}.`);
  } else {
    checked += await processChangedOrderFallback(notificationSettings, prefs, dashboardPrefs, triggerDelayMinutes);
  }

  // Date-driven membership transitions are required only for Upcoming and Overdue
  // Payment. Ready-to-Ship changes are event-driven when the order is saved.
  if (prefs.upcoming.enabled || prefs.overduePayment.enabled) {
    const dueStatesSnap = await notificationsRef.collection('orderStates')
      .where('nextCheckAt', '<=', Timestamp.fromMillis(Date.now()))
      .limit(100)
      .get();
    const dueIds = dueStatesSnap.docs.map(doc => doc.id);
    if (dueIds.length) {
      const dueOrderSnaps = await getDocumentsByRefs(dueIds.map(id => db.collection('orders').doc(id)));
      const dueOrders = dueOrderSnaps.filter(snap => snap.exists).map(snap => ({ id: snap.id, ...(snap.data() || {}) }));
      for (const order of dueOrders) {
        // Customer records are fetched only if a newly-created queue becomes due.
        await seedAndDetectNewEntries(order, prefs, dashboardPrefs, true, triggerDelayMinutes);
      }
      const missingIds = dueOrderSnaps.filter(snap => !snap.exists).map(snap => snap.id);
      for (const id of missingIds) {
        await notificationsRef.collection('orderStates').doc(id).set({ nextCheckAt: FieldValue.delete(), orphanedAt: FieldValue.serverTimestamp() }, { merge: true });
      }
      checked += dueOrders.length;
    }
  }

  // Query only queue documents whose next send time is due. The processQueue claim
  // transaction prevents an immediate request and this worker from sending the same item.
  const dueQueueSnap = await notificationsRef.collection('queue')
    .where('nextAt', '<=', Timestamp.fromMillis(Date.now()))
    .limit(200)
    .get();
  const activeQueueDocs = dueQueueSnap.docs.filter(doc => {
    const queue = doc.data() || {};
    return queue.status === 'pending' && prefs[String(queue.section || '')]?.enabled;
  });
  const settledDueQueueDocs = dueQueueSnap.docs.filter(doc => (doc.data() || {}).status !== 'pending');
  if (settledDueQueueDocs.length) {
    const futureQueueAt = Timestamp.fromMillis(Date.now() + 365 * 24 * 60 * 60 * 1000);
    await Promise.all(settledDueQueueDocs.map(doc => doc.ref.set({ nextAt: futureQueueAt, readOptimizedSettledAt: FieldValue.serverTimestamp() }, { merge: true })));
  }
  const nowForDisabled = Date.now();
  const disabledDueQueueDocs = dueQueueSnap.docs.filter(doc => {
    const queue = doc.data() || {};
    return queue.status === 'pending'
      && !prefs[String(queue.section || '')]?.enabled
      && timestampMillis(queue.processingUntil) <= nowForDisabled;
  });
  if (disabledDueQueueDocs.length) {
    await Promise.all(disabledDueQueueDocs.map(doc => doc.ref.set({
      status: 'cancelled',
      cancelReason: 'section-disabled',
      nextAt: Timestamp.fromMillis(nowForDisabled + 365 * 24 * 60 * 60 * 1000),
      processingToken: FieldValue.delete(),
      processingUntil: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true })));
  }
  if (!activeQueueDocs.length) {
    console.log(`VastrRam scheduled check complete. Due order transitions checked: ${checked}; no enabled Telegram queue items are due.`);
    return { checked, sent: 0, recipients: 0, dueQueue: 0, migrated: !scheduleMigrationDone };
  }

  const queueOrderIds = [...new Set(activeQueueDocs.map(doc => String((doc.data() || {}).orderId || '')).filter(Boolean))];
  const queueOrderSnaps = await getDocumentsByRefs(queueOrderIds.map(id => db.collection('orders').doc(id)));
  const queueOrders = queueOrderSnaps.filter(snap => snap.exists).map(snap => ({ id: snap.id, ...(snap.data() || {}) }));
  const { orderMap, customerMap } = await buildNotificationMapsForOrders(queueOrders);
  const chatIds = await getTelegramRecipients();
  if (!chatIds.length) {
    console.warn('Telegram queue is due, but no active Telegram recipients are connected. Queue items remain pending.');
    return { checked, sent: 0, recipients: 0, dueQueue: activeQueueDocs.length };
  }
  const sent = await processQueue(dueQueueSnap, orderMap, customerMap, prefs, dashboardPrefs, chatIds, null, triggerDelayMinutes);
  console.log(`VastrRam Telegram check complete. Date transitions checked: ${checked}; due queue items: ${activeQueueDocs.length}; alerts sent: ${sent}.`);
  return { checked, sent, recipients: chatIds.length, dueQueue: activeQueueDocs.length, migrated: !scheduleMigrationDone };
}

export async function runImmediateOrderNotifications(orderId) {
  initializeSupabaseServices();
  const id = String(orderId || '').trim();
  if (!id) throw new Error('Order ID is required for an immediate notification check.');

  // Read the notification preferences first. When all categories are disabled,
  // return without reading the order, dashboard, customer or queue collections.
  const notificationSnap = await notificationsRef.get();
  const notificationSettings = notificationSnap.exists ? notificationSnap.data() || {} : {};
  const prefs = normalizePrefs(notificationSettings.sections || DEFAULT_PREFS);
  const enabledSections = SECTIONS.filter(section => prefs[section].enabled);
  if (!enabledSections.length) {
    return { checked: 0, queued: 0, sent: 0, recipients: 0, skipped: 'all-categories-disabled', matchedSections: [] };
  }

  const needsDashboardThresholds = prefs.upcoming.enabled || prefs.overduePayment.enabled;
  const [targetSnap, dashboardSnap] = await Promise.all([
    db.collection('orders').doc(id).get(),
    needsDashboardThresholds
      ? db.collection('settings').doc('dashboard').get()
      : Promise.resolve({ exists: false, data: () => ({}) })
  ]);
  if (!targetSnap.exists) throw new Error('The saved order could not be found for its notification check.');

  const dashboardPrefs = dashboardSnap.exists ? dashboardSnap.data() || {} : {};
  const triggerDelayMinutes = normalizeTriggerDelayMinutes(notificationSettings.triggerDelayMinutes);
  const targetOrder = { id: targetSnap.id, ...(targetSnap.data() || {}) };
  const current = membership(targetOrder, dashboardPrefs);
  const matchedSections = enabledSections.filter(section => current[section]);
  if (!matchedSections.length) {
    // Record current membership even when the matching category is disabled or
    // the order is outside every enabled category. This prevents a later fallback
    // scan from misclassifying an old Dashboard card as a brand-new entry.
    await seedAndDetectNewEntries(targetOrder, prefs, dashboardPrefs, true, triggerDelayMinutes);
    return { checked: 1, queued: 0, sent: 0, recipients: 0, skipped: 'no-enabled-category-match', matchedSections: [] };
  }

  // Persist the new category entry using the order-state transaction. Customer
  // data is intentionally not loaded during the quiet period.
  const { current: seededCurrent } = await seedAndDetectNewEntries(targetOrder, prefs, dashboardPrefs, true, triggerDelayMinutes);
  if (triggerDelayMinutes > 0) {
    return { checked: 1, queued: matchedSections.length, sent: 0, recipients: 0, deferred: true, delayMinutes: triggerDelayMinutes, reason: 'configured-quiet-period', matchedSections };
  }

  const orderQueueSnap = await notificationsRef.collection('queue').where('orderId', '==', id).get();
  const now = Date.now();
  const pendingForOrder = orderQueueSnap.docs.filter(doc => {
    const queue = doc.data() || {};
    return queue.status === 'pending'
      && matchedSections.includes(String(queue.section || ''))
      && timestampMillis(queue.nextAt) <= now;
  });
  if (!pendingForOrder.length) {
    return { checked: 1, queued: 0, sent: 0, recipients: 0, matchedSections };
  }

  const [chatIds, customerSnap] = await Promise.all([
    getTelegramRecipients(),
    targetOrder.customerId ? db.collection('customers').doc(String(targetOrder.customerId)).get() : Promise.resolve(null)
  ]);
  if (!chatIds.length) return { checked: 1, queued: pendingForOrder.length, sent: 0, recipients: 0, pending: true, matchedSections };
  requireTelegramToken();

  const customer = customerSnap?.exists ? { id: customerSnap.id, ...(customerSnap.data() || {}) } : {};
  const customerMap = new Map();
  if (targetOrder.customerId) customerMap.set(String(targetOrder.customerId), customer);
  targetOrder.__notificationCustomer = customer;
  targetOrder.__notificationCustomerName = String(customer.name || targetOrder.customerName || targetOrder.customer || 'Customer');
  const orderMap = new Map([[id, targetOrder]]);
  const filteredQueueSnap = { docs: pendingForOrder };
  const sent = await processQueue(filteredQueueSnap, orderMap, customerMap, prefs, dashboardPrefs, chatIds, id, 0);
  console.log(`Immediate VastrRam order event ${id}: categories=${matchedSections.join(',')}; sent=${sent}; recipients=${chatIds.length}.`);
  return { checked: 1, queued: pendingForOrder.length, sent, recipients: chatIds.length, matchedSections, seededCurrent };
}

export async function runScheduledNotifications() {
  initializeSupabaseServices();
  requireTelegramToken();

  // Netlify may retry or overlap a scheduled invocation after a slow response.
  // Use one short-lived Firestore lease for the scheduled scanner; event/alert
  // delivery markers below remain the final idempotency guard across invocations.
  const lockRef = notificationsRef.collection('runtimeLocks').doc('scheduled-worker');
  const token = crypto.randomUUID();
  const acquiredAt = Date.now();
  const acquired = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(lockRef);
    const lock = snapshot.exists ? snapshot.data() || {} : {};
    if (timestampMillis(lock.lockUntil) > acquiredAt) return false;
    transaction.set(lockRef, {
      token,
      lockUntil: Timestamp.fromMillis(acquiredAt + SCHEDULED_WORKER_LOCK_MS),
      startedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return true;
  });
  if (!acquired) {
    console.log('VastrRam scheduled check skipped: another scheduled worker still holds the lease.');
    return { checked: 0, sent: 0, recipients: 0, dueQueue: 0, skipped: 'scheduled-worker-already-running' };
  }

  try {
    return await processScheduledNotifications();
  } finally {
    // Only the worker that owns the lease may release it. An expired/reacquired
    // lease must never be deleted by a late-finishing invocation.
    await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(lockRef);
      if (!snapshot.exists) return;
      const lock = snapshot.data() || {};
      if (lock.token === token) transaction.delete(lockRef);
    }).catch(error => console.warn('Could not release the VastrRam scheduled-worker lease; it will expire automatically.', error));
  }
}


// Retain cleared notification activity for 90 days, then prune only the
// notification-history collection through a narrowly scoped server RPC.
// Financial collections and audit records are deliberately untouched.
export async function runClearedNotificationRetention() {
  initializeSupabaseServices();
  const now = Date.now();
  const cutoffEpoch = Math.floor((now - 90 * 24 * 60 * 60 * 1000) / 1000);
  const lockRef = notificationsRef.collection('runtimeLocks').doc('cleared-history-retention');
  const token = crypto.randomUUID();
  const acquired = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(lockRef);
    const lock = snapshot.exists ? snapshot.data() || {} : {};
    if (timestampMillis(lock.lastRunAt) > now - 24 * 60 * 60 * 1000) return false;
    if (timestampMillis(lock.lockUntil) > now) return false;
    transaction.set(lockRef, { token, lockUntil: Timestamp.fromMillis(now + 15 * 60 * 1000), startedAt: FieldValue.serverTimestamp() }, { merge: true });
    return true;
  });
  if (!acquired) return { deleted: 0, skipped: 'retention-already-run-or-locked' };
  try {
    const { data, error } = await supabaseClient.rpc('vastrram_prune_cleared_notifications', { p_cutoff_epoch: cutoffEpoch, p_limit: 2000 });
    if (error) throw new Error(error.message || 'Supabase notification retention RPC failed.');
    const deleted = Number(data || 0);
    await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(lockRef);
      if (!snapshot.exists || snapshot.data()?.token !== token) return;
      transaction.set(lockRef, { lastRunAt: FieldValue.serverTimestamp(), lockUntil: Timestamp.fromMillis(0), token: null }, { merge: true });
    });
    console.log(`VastrRam cleared-notification retention completed: deleted=${deleted}; retentionDays=90.`);
    return { deleted, retentionDays: 90 };
  } catch (error) {
    await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(lockRef);
      if (!snapshot.exists || snapshot.data()?.token !== token) return;
      transaction.set(lockRef, { lockUntil: Timestamp.fromMillis(0), token: null }, { merge: true });
    }).catch(() => {});
    throw error;
  }
}
