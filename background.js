const ALARM = "fastpay-review-watch";
const POLL_ALARM = "fastpay-review-poll";
const MAX_PHOTO_BYTES = 4 * 1024 * 1024;
const NOTIFIED_TTL = 30 * 24 * 60 * 60 * 1000;
const PROCESSED_TTL = 30 * 24 * 60 * 60 * 1000;
const RECEIPT_TTL = 30 * 24 * 60 * 60 * 1000;
const MAX_NOTIFY_ATTEMPTS = 3;
const INFLIGHT_TTL = 3 * 60 * 1000;
const ACCOUNT_SEEN_TTL = 30 * 60 * 1000;
const ACCOUNT_SEEN_KEEP = 2 * 60 * 60 * 1000;
const PENDING_MAX_ATTEMPTS = 20;
const PENDING_TTL = 15 * 60 * 1000;
const ARCHIVE_TTL = 90 * 24 * 60 * 60 * 1000;
const STATE_TTL = 10 * 60 * 1000;
const PAGE_ARCH = 5;

const DEFAULTS = {
  enabled: false, botToken: "", chatId: "", intervalSec: 30,
  baselineReady: false, watchValues: [], autoOpenReceipt: true
};

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
let longPollRunning = false;
let longPollAbort = null;
let longPollLastActivity = 0;

try {
  chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' });
} catch (e) { console.warn("[init] setAccessLevel", e); }

chrome.alarms.get(POLL_ALARM, a => {
  if (!a) chrome.alarms.create(POLL_ALARM, { periodInMinutes: 0.5 });
});

// ---------- migration ----------
async function ensureMigrated() {
  const s = await chrome.storage.local.get({
    migrated_v3: false, sentMessages: {}, notified: {}
  });
  if (s.migrated_v3) return;
  const n = s.notified || {};
  for (const [payinId, rec] of Object.entries(s.sentMessages || {})) {
    const key = `p:${payinId}`;
    if (n[key]) continue;
    n[key] = {
      state: "done", at: rec.sentAt || Date.now(),
      messageId: rec.messageId || null, chatId: rec.chatId || null,
      isPhoto: !!rec.isPhoto, item: rec.item || null
    };
  }
  for (const [k, v] of Object.entries(n)) {
    if (v && !v.state && v.at) n[k] = { state: "done", ...v };
  }
  await chrome.storage.local.set({ notified: n, migrated_v3: true });
}
ensureMigrated().catch(e => console.warn("[migrate]", e));

async function settings() {
  return await chrome.storage.local.get(DEFAULTS);
}

// ---------- stats ----------
function dateKey(d) {
  return d.getFullYear() + "-" + String(d.getMonth()+1).padStart(2,"0") + "-" + String(d.getDate()).padStart(2,"0");
}

function parseAmount(s) {
  const cleaned = String(s || "").replace(/[^\d,.\-]/g, "").replace(/,/g, ".");
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function fmtAmount(n) {
  if (!n) return "0,00 ₴";
  const [int, dec] = (Math.round(n * 100) / 100).toFixed(2).split(".");
  return `${int.replace(/\B(?=(\d{3})+(?!\d))/g, " ")},${dec} ₴`;
}

async function bumpStat(key, by = 1, amount = 0) {
  const today = dateKey(new Date());
  const st = await chrome.storage.local.get({ statsDaily: {} });
  const sd = st.statsDaily || {};
  if (!sd[today]) sd[today] = {
    notified: 0, confirmed: 0, rejected: 0, hidden: 0, errors: 0,
    confirmedSum: 0, rejectedSum: 0
  };
  sd[today][key] = (sd[today][key] || 0) + by;
  if (amount > 0 && (key === "confirmed" || key === "rejected")) {
    const sk = key + "Sum";
    sd[today][sk] = (sd[today][sk] || 0) + amount;
  }
  const keys = Object.keys(sd).sort();
  while (keys.length > 90) delete sd[keys.shift()];
  await chrome.storage.local.set({ statsDaily: sd });
}

// ---------- dedup ----------
function dedupKey(item) { return item.payinId ? `p:${item.payinId}` : ""; }

function paymentKey(item) {
  const acc = String(item.account || "").replace(/\D/g, "");
  const date = String(item.date || "").replace(/\s+/g, " ").trim();
  const pmt = String(item.paymentId || "").replace(/^#/, "");
  if (!pmt || !acc || !date) return "";
  return `pay:${pmt}|${acc}|${date}`;
}

async function tryReserve(key, payKey) {
  const s = await chrome.storage.local.get({ notified: {} });
  const n = s.notified || {};
  const now = Date.now();
  for (const [k, v] of Object.entries(n)) {
    if (!v || !v.at) { delete n[k]; continue; }
    if (v.state === "inflight" && (now - v.at) > INFLIGHT_TTL) delete n[k];
    else if (v.state === "done" && (now - v.at) > NOTIFIED_TTL) delete n[k];
  }
  const rec = n[key];
  if (rec) {
    if (rec.state === "done") return { ok: false, why: "already-sent", at: rec.at };
    if (rec.state === "inflight" && (now - rec.at) < INFLIGHT_TTL) return { ok: false, why: "inflight", at: rec.at };
  }
  if (payKey) {
    const prec = n[payKey];
    if (prec && prec.state === "done") return { ok: false, why: "same-payment", at: prec.at };
  }
  n[key] = { state: "inflight", at: now };
  if (payKey) n[payKey] = { state: "inflight", at: now, payinId: String(key).replace(/^p:/, "") };
  await chrome.storage.local.set({ notified: n });
  return { ok: true };
}

async function finalizeSuccess(key, payKey, item, messageId, isPhoto, chatId) {
  const s = await chrome.storage.local.get({ notified: {}, accountLastSeen: {} });
  const n = s.notified || {};
  const seen = s.accountLastSeen || {};
  const now = Date.now();
  n[key] = {
    state: "done", at: now, messageId: messageId || null,
    chatId: chatId || null, isPhoto: !!isPhoto,
    item: {
      account: item.account || "", fullAccount: item.fullAccount || "",
      payinId: item.payinId || "", paymentId: item.paymentId || "",
      amount: item.amount || "", date: item.date || "", status: item.status || "",
      pdfUrl: item.pdfUrl || "", receiptAvailable: !!item.receiptAvailable
    }
  };
  if (payKey) n[payKey] = { state: "done", at: now, payinId: item.payinId || "" };
  const digits = String(item.fullAccount || item.account || "").replace(/\D/g, "");
  if (digits.length >= 4) seen[digits.slice(-4)] = now;
  for (const k of Object.keys(seen)) if ((now - seen[k]) > ACCOUNT_SEEN_KEEP) delete seen[k];
  await chrome.storage.local.set({ notified: n, accountLastSeen: seen });
}

async function finalizeFail(key, payKey) {
  const s = await chrome.storage.local.get({ notified: {} });
  const n = s.notified || {};
  delete n[key];
  if (payKey) delete n[payKey];
  await chrome.storage.local.set({ notified: n });
}

async function getPrevLogTime(last4) {
  if (!last4 || last4.length < 4) return 0;
  const s = await chrome.storage.local.get({ accountLastSeen: {} });
  const at = (s.accountLastSeen || {})[last4] || 0;
  if (!at) return 0;
  if ((Date.now() - at) > ACCOUNT_SEEN_TTL) return 0;
  return at;
}

// ---------- utils ----------
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"]/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"
  }[ch]));
}
function maskAccount(s) {
  const raw = String(s || "").replace(/[^\d*]/g, "");
  if (!raw) return "не указан";
  if (raw.includes("*")) return raw.replace(/(.{4})(?=.)/g, "$1 ");
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 4) return digits || "не указан";
  return digits.replace(/(\d{4})(?=\d)/g, "$1 ");
}
function shortAccount(s) {
  const raw = String(s || "").replace(/\D/g, "");
  if (!raw) return "—";
  return raw.length >= 4 ? raw.slice(-4) : raw;
}
function normalizeWatch(values) {
  return (values || []).map(v => String(v || "").replace(/\D/g, "")).filter(Boolean);
}

// Разрешаем короткие значения (4-8 цифр) как суффикс/префикс.
function matchWatch(account, watch) {
  const raw = String(account || "");
  if (!watch.length) return -1;
  if (!raw.includes("*")) {
    const digits = raw.replace(/\D/g, "");
    if (!digits) return -1;
    return watch.findIndex(v => {
      if (!v) return false;
      if (v === digits) return true;
      if (v.length >= 4 && v.length <= 8 && (digits.endsWith(v) || digits.startsWith(v))) return true;
      return false;
    });
  }
  const firstStar = raw.indexOf("*");
  const lastStar = raw.lastIndexOf("*");
  const prefix = raw.slice(0, firstStar).replace(/\D/g, "");
  const suffix = raw.slice(lastStar + 1).replace(/\D/g, "");
  if ((prefix + suffix).length < 4) return -1;
  return watch.findIndex(v => {
    if (!v) return false;
    if (prefix && !v.startsWith(prefix)) return false;
    if (suffix && !v.endsWith(suffix)) return false;
    return true;
  });
}

function statusLabel(status) {
  const s = String(status || "").toLowerCase();
  if (/in\s+review|appeal|требует|review/.test(s)) return "🟡 Требует проверки";
  if (/confirm|подтвержд|approved|success|paid|обработано/.test(s)) return "🟢 Обработано";
  if (/reject|отклон|declin|fail|cancel/.test(s)) return "🔴 Отклонено";
  return `⚪ ${status || "Неизвестно"}`;
}
function receiptIsPdf(url) { return /\.pdf(?:[?#]|$)/i.test(String(url || "")); }
function fmtTime(ts) {
  const d = new Date(ts);
  return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}
function isTestPayin(payinId) { return !payinId || String(payinId).startsWith("test-"); }

// ---------- text / keyboard ----------
function buildNotificationText(item, statusOverride, isPhoto, prevLogAt) {
  const rawAcc = item.fullAccount || item.account || "";
  const primary = rawAcc ? maskAccount(rawAcc) : "не указан";
  const status = statusOverride || item.status;
  const lines = [
    "🔔 <b>НОВАЯ АПЕЛЛЯЦИЯ</b>",
    "━━━━━━━━━━",
    "",
    `💳 <b>Account:</b> <code>${escapeHtml(primary)}</code>`,
    item.paymentId ? `🆔 <b>Payment ID:</b> <code>${escapeHtml(item.paymentId)}</code>` : "",
    item.amount ? `💰 <b>Сумма:</b> ${escapeHtml(item.amount)}` : "",
    item.date ? `🕒 <b>Дата:</b> ${escapeHtml(item.date)}` : "",
    `📊 <b>Статус:</b> ${escapeHtml(statusLabel(status))}`
  ];
  if (prevLogAt) lines.push(`🔁 <i>Повтор по этому аккаунту (был лог ${fmtTime(prevLogAt)})</i>`);
  if (isPhoto) {
    lines.push("🖼 <i>Чек прикреплён фотографией выше</i>");
  } else if (!item.pdfUrl) {
    if (item.receiptAvailable) lines.push("⚠️ <i>Чек есть в карточке, но прямая ссылка не получена</i>");
    else lines.push("🚫 <i>Чек недоступен</i>");
  }
  return lines.filter(Boolean).join("\n");
}

function buildNotificationKeyboard(item, state) {
  const rows = [];
  if (state === "fresh" && !isTestPayin(item.payinId)) {
    rows.push([
      { text: "✅ Обработано", callback_data: `done:${item.payinId}` },
      { text: "❌ Отклонить", callback_data: `reject:${item.payinId}` }
    ]);
  } else if (state === "pending_confirm") {
    rows.push([{ text: "⏳ Ожидает проверки цикла (confirm)", callback_data: `pending:confirm:${item.payinId}` }]);
  } else if (state === "pending_reject") {
    rows.push([{ text: "⏳ Ожидает проверки цикла (reject)", callback_data: `pending:reject:${item.payinId}` }]);
  }
  if (item.pdfUrl) rows.push([{ text: "📄 Открыть чек", url: item.pdfUrl }]);
  rows.push([{ text: "🏠 В меню", callback_data: "menu:home" }]);
  return rows;
}

// ---------- receipt ----------
async function blobToBase64(blob) {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function captureReceipt(tab, payinId, rect) {
  if (!tab || !tab.windowId) throw new Error("no tab/windowId");
  if (!rect || rect.width < 10 || rect.height < 10) throw new Error("bad rect");
  const dataUrl = await new Promise((resolve, reject) => {
    try {
      chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" }, url => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message));
        else if (!url) reject(new Error("captureVisibleTab вернул пусто"));
        else resolve(url);
      });
    } catch (e) { reject(e); }
  });
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const sx = Math.max(0, Math.min(rect.left, bitmap.width - 1));
  const sy = Math.max(0, Math.min(rect.top, bitmap.height - 1));
  const sw = Math.max(1, Math.min(rect.width, bitmap.width - sx));
  const sh = Math.max(1, Math.min(rect.height, bitmap.height - sy));
  const canvas = new OffscreenCanvas(sw, sh);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
  const croppedBlob = await canvas.convertToBlob({ type: "image/png" });
  if (croppedBlob.size > MAX_PHOTO_BYTES) throw new Error(`скриншот слишком большой: ${Math.round(croppedBlob.size/1024)} KB`);
  const base64 = await blobToBase64(croppedBlob);
  const croppedUrl = `data:image/png;base64,${base64}`;
  const store = await chrome.storage.local.get({ receiptScreenshots: {} });
  const map = store.receiptScreenshots || {};
  map[payinId] = { dataUrl: croppedUrl, ts: Date.now() };
  const cutoff = Date.now() - RECEIPT_TTL;
  for (const k of Object.keys(map)) if (map[k] && map[k].ts && map[k].ts < cutoff) delete map[k];
  await chrome.storage.local.set({ receiptScreenshots: map });
  return { ok: true, size: croppedUrl.length };
}

// ---------- FastPay actions ----------
async function confirmPayinInFastPay(payinId) {
  if (isTestPayin(payinId)) throw new Error("Тестовые или пустые Payin ID нельзя подтверждать");
  const tabs = await chrome.tabs.query({ url: "https://fast-pay.uk/*" });
  if (!tabs.length) throw new Error("Не найдена открытая авторизованная вкладка FastPay");
  let lastError = "Заявка не найдена на открытых вкладках FastPay";
  let busyCount = 0, totalCount = 0;
  for (const tab of tabs) {
    totalCount++;
    try {
      const r = await chrome.tabs.sendMessage(tab.id, { type: "CONFIRM_PAYIN", payinId: String(payinId) });
      if (r?.ok) return r;
      if (r?.code === "BUSY_SCAN") { busyCount++; continue; }
      if (r?.error) lastError = r.error;
    } catch (e) { lastError = e.message || String(e); }
  }
  if (busyCount > 0 && busyCount === totalCount) {
    const e = new Error("Идёт цикл сканирования"); e.code = "BUSY_SCAN"; throw e;
  }
  throw new Error(lastError);
}

async function declinePayinInFastPay(payinId) {
  if (isTestPayin(payinId)) throw new Error("Тестовые или пустые Payin ID нельзя отклонять");
  const tabs = await chrome.tabs.query({ url: "https://fast-pay.uk/*" });
  if (!tabs.length) throw new Error("Не найдена открытая авторизованная вкладка FastPay");
  let lastError = "Заявка не найдена на открытых вкладках FastPay";
  let busyCount = 0, totalCount = 0;
  for (const tab of tabs) {
    totalCount++;
    try {
      const r = await chrome.tabs.sendMessage(tab.id, { type: "DECLINE_PAYIN", payinId: String(payinId) });
      if (r?.ok) return r;
      if (r?.code === "BUSY_SCAN") { busyCount++; continue; }
      if (r?.error) lastError = r.error;
    } catch (e) { lastError = e.message || String(e); }
  }
  if (busyCount > 0 && busyCount === totalCount) {
    const e = new Error("Идёт цикл сканирования"); e.code = "BUSY_SCAN"; throw e;
  }
  throw new Error(lastError);
}

// ---------- Telegram API ----------
async function tgPost(s, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${s.botToken}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  return await r.json();
}
async function tgSendMessage(s, body) { return await tgPost(s, "sendMessage", body); }
async function tgEditMessageText(s, body) { return await tgPost(s, "editMessageText", body); }

async function answerCallback(s, cqId, text, showAlert) {
  try {
    const body = { callback_query_id: cqId };
    const t = String(text || "").trim();
    if (t && t !== "OK") body.text = t.slice(0, 190);
    if (showAlert) body.show_alert = true;
    await tgPost(s, "answerCallbackQuery", body);
  } catch {}
}

async function editReplyMarkup(s, chatId, messageId, kbRows) {
  try {
    const d = await tgPost(s, "editMessageReplyMarkup", {
      chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: kbRows }
    });
    return !!d.ok;
  } catch { return false; }
}

// ---------- notification ----------
async function sendTextWithCaption(s, item, prevLogAt) {
  const data = await tgSendMessage(s, {
    chat_id: s.chatId,
    text: buildNotificationText(item, null, false, prevLogAt),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: buildNotificationKeyboard(item, "fresh") }
  });
  if (!data.ok) throw new Error(data.description || "Telegram API error");
  return { data, isPhoto: false };
}

async function sendPhotoWithCaption(s, item, dataUrl, prevLogAt) {
  const blob = await (await fetch(dataUrl, { credentials: 'include' })).blob();
  if (blob.size > MAX_PHOTO_BYTES) throw new Error(`фото слишком большое: ${Math.round(blob.size/1024)} KB`);
  const form = new FormData();
  form.append("chat_id", s.chatId);
  form.append("caption", buildNotificationText(item, null, true, prevLogAt));
  form.append("parse_mode", "HTML");
  form.append("photo", blob, `receipt_${item.payinId || Date.now()}.png`);
  form.append("reply_markup", JSON.stringify({ inline_keyboard: buildNotificationKeyboard(item, "fresh") }));
  const res = await fetch(`https://api.telegram.org/bot${s.botToken}/sendPhoto`, { method: "POST", body: form });
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(data.description || "Telegram sendPhoto error");
  return { data, isPhoto: true };
}

// ---------- brief notify ----------
let briefQueue = {};   // last4 -> { count, firstAt }

async function scheduleBrief(item) {
  const digits = String(item.fullAccount || item.account || "").replace(/\D/g, "");
  const last4 = digits.length >= 4 ? digits.slice(-4) : "????";
  if (!briefQueue[last4]) briefQueue[last4] = { count: 0, firstAt: Date.now() };
  briefQueue[last4].count += 1;
}

async function flushBriefQueue() {
  const entries = Object.entries(briefQueue);
  if (!entries.length) return;
  const s = await settings();
  if (!s.botToken || !s.chatId) return;

  briefQueue = {};
  const total = entries.reduce((a, [, v]) => a + v.count, 0);

  const lines = ["🔔 <b>Новые апелляции</b>", "━━━━━━━━━━"];
  for (const [last4, v] of entries) {
    lines.push(`💳 **** ${escapeHtml(last4)} · ${v.count}`);
  }
  lines.push("", "Открой «Новые», чтобы проверить и обработать.");

  const kb = [
    [{ text: `🔔 Новые (${total})`, callback_data: "menu:new" }],
    [{ text: "🏠 В меню", callback_data: "menu:home" }]
  ];

  try {
    const d = await tgSendMessage(s, {
      chat_id: s.chatId, text: lines.join("\n"), parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: kb }
    });
    if (!d.ok) throw new Error(d.description || "Telegram API error");
    await bumpStat("notified", total);
  } catch (e) {
    for (const [last4, v] of entries) {
      if (!briefQueue[last4]) briefQueue[last4] = { count: 0, firstAt: v.firstAt };
      briefQueue[last4].count += v.count;
    }
    await bumpStat("errors");
    await chrome.storage.local.set({ lastError: String(e.message || e), lastErrorAt: Date.now() });
  }
}

async function notify(item) {
  const s = await settings();
  if (!s.botToken || !s.chatId) throw new Error("Заполни Telegram Bot Token и Chat ID в настройках расширения.");
  const digits = String(item.fullAccount || item.account || "").replace(/\D/g, "");
  const last4 = digits.length >= 4 ? digits.slice(-4) : "";
  const prevLogAt = last4 ? await getPrevLogTime(last4) : 0;

  if (item.pdfUrl) {
    const r = await sendTextWithCaption(s, item, prevLogAt);
    return { messageId: r.data?.result?.message_id || null, isPhoto: false };
  }
  const store = await chrome.storage.local.get({ receiptScreenshots: {} });
  const shot = item.payinId ? (store.receiptScreenshots || {})[item.payinId] : null;
  if (shot && shot.dataUrl) {
    try {
      const r = await sendPhotoWithCaption(s, item, shot.dataUrl, prevLogAt);
      return { messageId: r.data?.result?.message_id || null, isPhoto: true };
    } catch (e) { console.warn("[notify] sendPhoto failed, fallback text:", e.message); }
  }
  const r = await sendTextWithCaption(s, item, prevLogAt);
  return { messageId: r.data?.result?.message_id || null, isPhoto: false };
}

// ---------- finalize action ----------
async function finishActionEdit(s, payinId, chatId, messageId, action) {
  const cstore = await chrome.storage.local.get({ notified: {} });
  const cached = (cstore.notified || {})[`p:${payinId}`];
  if (!cached || !cached.item) return false;

  const isPhoto = !!cached.isPhoto;
  const statusText = action === "reject" ? "Отклонено" : "Обработано";
  const newText = buildNotificationText(cached.item, statusText, isPhoto, 0);
  const kbRows = [];
  if (cached.item.pdfUrl) kbRows.push([{ text: "📄 Открыть чек", url: cached.item.pdfUrl }]);
  kbRows.push([{ text: "🏠 В меню", callback_data: "menu:home" }]);

  const method = isPhoto ? "editMessageCaption" : "editMessageText";
  const body = isPhoto
    ? { chat_id: chatId, message_id: messageId, caption: newText, parse_mode: "HTML", reply_markup: { inline_keyboard: kbRows } }
    : { chat_id: chatId, message_id: messageId, text: newText, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: { inline_keyboard: kbRows } };

  try {
    const d = await tgPost(s, method, body);
    if (!d.ok) return false;
  } catch { return false; }

  const st = await chrome.storage.local.get({
    processedPayins: {}, receiptScreenshots: {}, archives: {}
  });
  const processed = st.processedPayins || {};
  processed[payinId] = { action, at: Date.now() };
  const pcut = Date.now() - PROCESSED_TTL;
  for (const k of Object.keys(processed)) {
    const v = processed[k];
    const at = typeof v === "number" ? v : (v && v.at) || 0;
    if (at && at < pcut) delete processed[k];
  }

  const archives = st.archives || {};
  archives[payinId] = {
    item: cached.item,
    processedAt: Date.now(),
    reason: action === "reject" ? "rejected" : "confirmed",
    attempts: 0, lastError: ""
  };
  const acut = Date.now() - ARCHIVE_TTL;
  for (const k of Object.keys(archives)) {
    const v = archives[k];
    if (v && v.processedAt && v.processedAt < acut) delete archives[k];
  }

  const rc = st.receiptScreenshots || {};
  if (rc[payinId]) delete rc[payinId];

  await chrome.storage.local.set({
    processedPayins: processed, archives, receiptScreenshots: rc
  });
  await bumpStat(action === "reject" ? "rejected" : "confirmed", 1, parseAmount(cached.item.amount));
  return true;
}

async function markHidden(payinId) {
  const st = await chrome.storage.local.get({ notified: {}, archives: {} });
  const cached = (st.notified || {})[`p:${payinId}`];
  if (!cached || !cached.item) return false;
  const archives = st.archives || {};
  archives[payinId] = {
    item: cached.item, processedAt: Date.now(), reason: "hidden",
    attempts: 0, lastError: ""
  };
  await chrome.storage.local.set({ archives });
  await bumpStat("hidden");
  return true;
}

// ---------- views ----------
async function sendView(s, chatId, view) {
  return await tgSendMessage(s, {
    chat_id: chatId, text: view.text, parse_mode: "HTML",
    disable_web_page_preview: true, reply_markup: { inline_keyboard: view.kb }
  });
}

async function editView(s, chatId, messageId, view) {
  const d = await tgEditMessageText(s, {
    chat_id: chatId, message_id: messageId, text: view.text,
    parse_mode: "HTML", disable_web_page_preview: true,
    reply_markup: { inline_keyboard: view.kb }
  });
  if (d && d.ok) return true;
  if (d && d.description && /not modified/i.test(d.description)) return true;
  return false;
}

async function editOrSendView(s, cq, view) {
  const chatId = cq.message.chat.id;
  const messageId = cq.message.message_id;
  const isMedia = !!(cq.message.photo || cq.message.document || cq.message.video || cq.message.animation || cq.message.audio);
  if (isMedia) { await sendView(s, chatId, view); return; }
  const ok = await editView(s, chatId, messageId, view);
  if (!ok) await sendView(s, chatId, view);
}

// ---------- counts ----------
async function getCounts() {
  const st = await chrome.storage.local.get({ notified: {}, archives: {}, pendingConfirms: {} });
  const notified = st.notified || {};
  const archives = st.archives || {};
  const pending = st.pendingConfirms || {};
  let newCount = 0;
  for (const [k, v] of Object.entries(notified)) {
    if (!k.startsWith("p:")) continue;
    if (!v || v.state !== "done" || !v.item) continue;
    const pid = k.slice(2);
    if (archives[pid] || pending[pid]) continue;
    newCount++;
  }
  return { newCount, queueCount: Object.keys(pending).length, archiveCount: Object.keys(archives).length };
}

async function buildHubView() {
  const st = await settings();
  const c = await getCounts();
  const text = [
    "🎛 <b>FastPay Monitor</b>",
    "━━━━━━━━━━",
    "",
    `🔔 Новые: <b>${c.newCount}</b>`,
    `⏳ В очереди: <b>${c.queueCount}</b>`,
    `✅ Архив: <b>${c.archiveCount}</b>`,
    "",
    `Мониторинг: ${st.enabled ? "🟢 ВКЛ" : "🔴 ВЫКЛ"}`
  ].join("\n");
  const kb = [
    [{ text: `🔔 Новые (${c.newCount})`, callback_data: "menu:new" }, { text: `⏳ Очередь (${c.queueCount})`, callback_data: "menu:queue" }],
    [{ text: `✅ Архив (${c.archiveCount})`, callback_data: "menu:archive" }, { text: "📊 Статистика", callback_data: "menu:stats" }],
    [{ text: "⚙️ Настройки", callback_data: "menu:settings" }]
  ];
  return { text, kb };
}

// ---------- NEW ----------
async function collectNewItems() {
  const st = await chrome.storage.local.get({ notified: {}, archives: {}, pendingConfirms: {} });
  const notified = st.notified || {};
  const archives = st.archives || {};
  const pending = st.pendingConfirms || {};
  const list = [];
  for (const [k, v] of Object.entries(notified)) {
    if (!k.startsWith("p:")) continue;
    if (!v || v.state !== "done" || !v.item) continue;
    const pid = k.slice(2);
    if (archives[pid] || pending[pid]) continue;
    list.push({ payinId: pid, item: v.item, at: v.at || 0 });
  }
  list.sort((a, b) => a.at - b.at);
  return list;
}

async function buildNewView(page, opts) {
  const mode = opts && opts.confirm;        // "confirm" | "reject" | undefined
  const modePid = opts && opts.payinId;

  const list = await collectNewItems();
  const total = list.length;
  if (total === 0) {
    return {
      text: "🔔 <b>Новые</b>\n\nПусто. Все заявки обработаны.",
      kb: [[{ text: "🏠 В меню", callback_data: "menu:home" }]]
    };
  }
  const pages = total;
  const p = Math.max(1, Math.min(page || 1, pages));
  const cur = list[p - 1];

  // ---- режим «Вы уверены?» ----
  if (mode) {
    const targetPid = modePid || cur.payinId;
    const target = list.find(x => x.payinId === targetPid);
    if (!target) {
      return {
        text: "Заявка не найдена. Возможно, уже обработана.",
        kb: [[{ text: "◀️ К Новым", callback_data: "menu:new" }]]
      };
    }
    const t = target.item;
    const rawAcc = t.fullAccount || t.account || "";
    const acc = rawAcc ? maskAccount(rawAcc) : "не указан";
    const lines = [
      "🔔 <b>Новые</b>",
      "━━━━━━━━━━",
      `💳 <b>Account:</b> <code>${escapeHtml(acc)}</code>`
    ];
    if (t.paymentId) lines.push(`🆔 <b>Payment ID:</b> <code>${escapeHtml(t.paymentId)}</code>`);
    if (t.amount) lines.push(`💰 <b>Сумма:</b> ${escapeHtml(t.amount)}`);
    if (t.date) lines.push(`🕒 <b>Дата:</b> ${escapeHtml(t.date)}`);
    if (t.status) lines.push(`📊 <b>Статус:</b> ${escapeHtml(statusLabel(t.status))}`);
    lines.push("");
    const pidLabel = t.paymentId || `#${target.payinId}`;
    const amtLabel = t.amount || "—";
    if (mode === "reject") {
      lines.push(`⚠️ Отклонить заявку ${escapeHtml(pidLabel)} на ${escapeHtml(amtLabel)}?`);
      lines.push("Действие необратимо.");
    } else {
      lines.push(`⚠️ Подтвердить заявку ${escapeHtml(pidLabel)} на ${escapeHtml(amtLabel)}?`);
    }
    const kb = [[
      mode === "reject"
        ? { text: "❌ Да, отклонить", callback_data: `new:confirm:reject:${target.payinId}` }
        : { text: "✅ Да, подтвердить", callback_data: `new:confirm:done:${target.payinId}` },
      { text: "↩️ Назад", callback_data: `new:cancel:${target.payinId}` }
    ]];
    return { text: lines.join("\n"), kb };
  }

  // ---- обычный режим ----
  const itm = cur.item;
  const rawAcc = itm.fullAccount || itm.account || "";
  const acc = rawAcc ? maskAccount(rawAcc) : "не указан";

  const lines = [
    "🔔 <b>Новые</b>",
    "━━━━━━━━━━",
    `💳 <b>Account:</b> <code>${escapeHtml(acc)}</code>`
  ];
  if (itm.paymentId) lines.push(`🆔 <b>Payment ID:</b> <code>${escapeHtml(itm.paymentId)}</code>`);
  if (itm.amount) lines.push(`💰 <b>Сумма:</b> ${escapeHtml(itm.amount)}`);
  if (itm.date) lines.push(`🕒 <b>Дата:</b> ${escapeHtml(itm.date)}`);
  if (itm.status) lines.push(`📊 <b>Статус:</b> ${escapeHtml(statusLabel(itm.status))}`);

  const kb = [];
  kb.push([
    { text: "✅ Обработано", callback_data: `new:done:${cur.payinId}` },
    { text: "❌ Отклонить", callback_data: `new:reject:${cur.payinId}` }
  ]);
  const r2 = [];
  if (itm.pdfUrl) r2.push({ text: "📄 Чек", url: itm.pdfUrl });
  if (r2.length) kb.push(r2);
  const navRow = [];
  if (p > 1) navRow.push({ text: "◀️", callback_data: `new:page:${p-1}` });
  navRow.push({ text: `${p}/${pages}`, callback_data: "menu:new" });
  if (p < pages) navRow.push({ text: "▶️", callback_data: `new:page:${p+1}` });
  kb.push(navRow);
  kb.push([{ text: "🏠 В меню", callback_data: "menu:home" }]);
  return { text: lines.join("\n"), kb };
}

// ---------- QUEUE ----------
async function collectQueueItems() {
  const st = await chrome.storage.local.get({ notified: {}, pendingConfirms: {} });
  const notified = st.notified || {};
  const pending = st.pendingConfirms || {};
  const list = [];
  for (const [pid, rec] of Object.entries(pending)) {
    if (!rec) continue;
    const n = notified[`p:${pid}`];
    if (!n || !n.item) continue;
    list.push({ payinId: pid, item: n.item, rec });
  }
  list.sort((a, b) => (a.rec.at || 0) - (b.rec.at || 0));
  return list;
}

async function buildQueueView(page) {
  const list = await collectQueueItems();
  const total = list.length;
  if (total === 0) {
    return {
      text: "⏳ <b>В очереди</b>\n\nПусто.",
      kb: [[{ text: "🏠 В меню", callback_data: "menu:home" }]]
    };
  }
  const pages = total;
  const p = Math.max(1, Math.min(page || 1, pages));
  const cur = list[p - 1];
  const itm = cur.item;
  const rec = cur.rec;
  const rawAcc = itm.fullAccount || itm.account || "";
  const acc = rawAcc ? maskAccount(rawAcc) : "не указан";
  const actionStr = rec.action === "reject" ? "❌ Отклонение" : "✅ Подтверждение";

  const lines = [
    "⏳ <b>В очереди</b>",
    `Стр. ${p}/${pages} · всего ${total}`,
    "━━━━━━━━━━",
    "",
    `🎯 ${actionStr}`,
    `💳 <b>Account:</b> <code>${escapeHtml(acc)}</code>`
  ];
  if (itm.paymentId) lines.push(`🆔 <b>Payment ID:</b> <code>${escapeHtml(itm.paymentId)}</code>`);
  if (itm.amount) lines.push(`💰 <b>Сумма:</b> ${escapeHtml(itm.amount)}`);
  if (itm.date) lines.push(`🕒 <b>Дата:</b> ${escapeHtml(itm.date)}`);
  lines.push(`⏱ <b>В очереди с:</b> ${new Date(rec.at).toLocaleString("ru-RU")}`);
  lines.push(`🔁 <b>Попыток:</b> ${rec.attempts || 0}/${PENDING_MAX_ATTEMPTS}`);
  if (rec.lastError) lines.push(`❌ <b>Последняя ошибка:</b> ${escapeHtml(rec.lastError)}`);
  if (itm.pdfUrl) lines.push(`📄 <a href="${escapeHtml(itm.pdfUrl)}">Открыть чек</a>`);

  const kb = [
    [
      { text: "⏳ Проверить сейчас", callback_data: `queue:retry:${cur.payinId}` },
      { text: "❌ Отменить", callback_data: `queue:cancel:${cur.payinId}` }
    ]
  ];
  if (itm.pdfUrl) kb.push([{ text: "📄 Чек", url: itm.pdfUrl }]);
  const navRow = [];
  if (p > 1) navRow.push({ text: "◀️", callback_data: `queue:page:${p-1}` });
  navRow.push({ text: `${p}/${pages}`, callback_data: "menu:queue" });
  if (p < pages) navRow.push({ text: "▶️", callback_data: `queue:page:${p+1}` });
  kb.push(navRow);
  kb.push([{ text: "🏠 В меню", callback_data: "menu:home" }]);
  return { text: lines.join("\n"), kb };
}

// ---------- ARCHIVE ----------
async function buildArchiveListView(page) {
  const st = await chrome.storage.local.get({ archives: {} });
  const archives = st.archives || {};
  const list = Object.entries(archives).map(([pid, rec]) => ({ payinId: pid, rec }));
  list.sort((a, b) => (b.rec.processedAt || 0) - (a.rec.processedAt || 0));
  const total = list.length;
  if (total === 0) {
    return {
      text: "✅ <b>Архив</b>\n\nПусто.",
      kb: [[{ text: "🏠 В меню", callback_data: "menu:home" }]]
    };
  }
  const pages = Math.max(1, Math.ceil(total / PAGE_ARCH));
  const p = Math.max(1, Math.min(page || 1, pages));
  const chunk = list.slice((p - 1) * PAGE_ARCH, (p - 1) * PAGE_ARCH + PAGE_ARCH);

  const lines = ["✅ <b>Архив</b>"];
  const kb = [];
  for (const it of chunk) {
    const item = it.rec.item || {};
    const last4 = shortAccount(item.fullAccount || item.account);
    const time = fmtTime(it.rec.processedAt || 0);
    const icon = it.rec.reason === "confirmed" ? "✅" : it.rec.reason === "rejected" ? "❌" : "🗑";
    const label = `${icon} ***${last4} · ${item.amount || "—"} · ${time}`;
    kb.push([{ text: label, callback_data: `arch:view:${it.payinId}` }]);
  }
  const navRow = [];
  if (p > 1) navRow.push({ text: "◀️", callback_data: `arch:page:${p-1}` });
  navRow.push({ text: `${p}/${pages}`, callback_data: "menu:archive" });
  if (p < pages) navRow.push({ text: "▶️", callback_data: `arch:page:${p+1}` });
  kb.push(navRow);
  kb.push([{ text: "🧹 Очистить архив", callback_data: "arch:clear" }]);
  kb.push([{ text: "🏠 В меню", callback_data: "menu:home" }]);
  return { text: lines.join("\n"), kb };
}

async function buildArchiveDetailView(payinId) {
  const st = await chrome.storage.local.get({ archives: {} });
  const rec = (st.archives || {})[payinId];
  if (!rec) {
    return { text: "Запись не найдена", kb: [[{ text: "◀️ К архиву", callback_data: "menu:archive" }]] };
  }
  const item = rec.item || {};
  const rawAcc = item.fullAccount || item.account || "";
  const acc = rawAcc ? maskAccount(rawAcc) : "не указан";
  const reasonStr = rec.reason === "confirmed" ? "✅ Подтверждено"
                  : rec.reason === "rejected" ? "❌ Отклонено"
                  : "🗑 Скрыто";
  const lines = [reasonStr, `💳 <b>Account:</b> <code>${escapeHtml(acc)}</code>`];
  if (item.paymentId) lines.push(`🆔 <b>Payment ID:</b> <code>${escapeHtml(item.paymentId)}</code>`);
  if (item.amount) lines.push(`💰 <b>Сумма:</b> ${escapeHtml(item.amount)}`);
  if (item.date) lines.push(`🕒 <b>Дата:</b> ${escapeHtml(item.date)}`);
  if (item.status) lines.push(`📊 <b>Статус:</b> ${escapeHtml(statusLabel(item.status))}`);
  if (rec.processedAt) lines.push(`⏱ <b>Обработано:</b> ${new Date(rec.processedAt).toLocaleString("ru-RU")}`);
  if (item.pdfUrl) {
    lines.push(`📄 <a href="${escapeHtml(item.pdfUrl)}">Открыть чек</a>`);
  }
  const kb = [
    [{ text: "↩️ Вернуть в Новые", callback_data: `arch:restore:${payinId}` }],
    [{ text: "🗑 Удалить", callback_data: `arch:delete:${payinId}` }],
    [{ text: "◀️ К архиву", callback_data: "menu:archive" }, { text: "🏠 В меню", callback_data: "menu:home" }]
  ];
  return { text: lines.join("\n"), kb };
}

function buildArchiveClearConfirm(count) {
  return {
    text: `Удалить все ${count} записей архива?\n\nЭто не затронет дедуп и не отправит повторных уведомлений.`,
    kb: [
      [{ text: "✅ Да, очистить", callback_data: "arch:clear:confirm" }, { text: "❌ Отмена", callback_data: "menu:archive" }]
    ]
  };
}

// ---------- STATS ----------
async function buildStatsView() {
  const st = await chrome.storage.local.get({
    statsDaily: {}, archives: {}, lastScanAt: null
  });
  const sd = st.statsDaily || {};
  const archives = st.archives || {};

  const today = new Date();
  const todayKey = dateKey(today);
  const empty = {
    notified: 0, confirmed: 0, rejected: 0, hidden: 0, errors: 0,
    confirmedSum: 0, rejectedSum: 0
  };
  const todayStats = { ...empty, ...(sd[todayKey] || {}) };
  const weekSum = { ...empty };
  for (let i = 0; i < 7; i++) {
    const k = dateKey(new Date(today.getTime() - i * 86400000));
    const s = sd[k];
    if (!s) continue;
    for (const f of Object.keys(weekSum)) weekSum[f] += (Number(s[f]) || 0);
  }

  let archConfirmed = 0, archConfirmedSum = 0;
  let archRejected = 0, archRejectedSum = 0;
  let archHidden = 0;
  for (const rec of Object.values(archives)) {
    if (!rec) continue;
    const amt = parseAmount(rec?.item?.amount);
    if (rec.reason === "confirmed") { archConfirmed++; archConfirmedSum += amt; }
    else if (rec.reason === "rejected") { archRejected++; archRejectedSum += amt; }
    else if (rec.reason === "hidden") { archHidden++; }
  }

  const line = (icon, count, sum) =>
    `${icon} ${count} · ${fmtAmount(sum)}`;

  const text = [
    "📊 <b>Статистика</b>",
    "",
    "<b>Сегодня</b>",
    line("✅", todayStats.confirmed, todayStats.confirmedSum),
    line("❌", todayStats.rejected, todayStats.rejectedSum),
    `🔔 Уведомлений: ${todayStats.notified}`,
    "",
    "<b>7 дней</b>",
    line("✅", weekSum.confirmed, weekSum.confirmedSum),
    line("❌", weekSum.rejected, weekSum.rejectedSum),
    `🗑 Скрыто: ${weekSum.hidden}`,
    "",
    "<b>Всего (архив)</b>",
    line("✅", archConfirmed, archConfirmedSum),
    line("❌", archRejected, archRejectedSum),
    `🗑 Скрыто: ${archHidden}`,
    "",
    `📅 <b>Последний скан:</b> ${st.lastScanAt ? new Date(st.lastScanAt).toLocaleString("ru-RU") : "—"}`,
    `⚠️ <b>Ошибок за 7 дней:</b> ${weekSum.errors}`
  ].join("\n");

  return {
    text,
    kb: [
      [{ text: "🔄 Обновить", callback_data: "menu:stats" }],
      [{ text: "🏠 В меню", callback_data: "menu:home" }]
    ]
  };
}

// ---------- SETTINGS ----------
async function buildSettingsView() {
  const s = await settings();
  const watch = normalizeWatch(s.watchValues);
  const warn = watch.length ? "" : "\n\n⚠️ <b>Добавь хотя бы 1 карту</b> — без неё сканирование не работает.";

  const text = [
    "⚙️ <b>Настройки</b>",
    "━━━━━━━━━━",
    "",
    `Мониторинг: ${s.enabled ? "🟢 ВКЛ" : "🔴 ВЫКЛ"}`,
    `Интервал: <b>${s.intervalSec}с</b>`,
    `Watch-карт: <b>${watch.length}</b>${warn}`
  ].join("\n");

  const kb = [
    [{ text: s.enabled ? "🔴 Остановить" : "🟢 Запустить", callback_data: "set:toggle" }],
    [{ text: "▶️ Сканировать сейчас", callback_data: "set:scan" }],
    [{ text: `⏱ Интервал: ${s.intervalSec}с →`, callback_data: "set:interval" }],
    [{ text: "📋 Watch-карты", callback_data: "watch:list" }],
    [{ text: "🧪 Тест Telegram", callback_data: "set:test" }],
    [{ text: "🔄 Сбросить известные", callback_data: "set:reset" }],
    [{ text: "🏠 В меню", callback_data: "menu:home" }]
  ];
  return { text, kb };
}

async function buildWatchListView() {
  const s = await settings();
  const watch = normalizeWatch(s.watchValues);
  const lines = ["📋 <b>Watch-карты</b>", "━━━━━━━━━━", ""];
  const kb = [];
  if (!watch.length) {
    lines.push("Список пуст.");
  } else {
    let shortCount = 0;
    watch.forEach((v, i) => {
      const short = v.length < 13;
      if (short) shortCount++;
      lines.push(`${i + 1}. <code>${escapeHtml(v)}</code>${short ? " ⚠️ короткий" : ""}`);
      kb.push([{ text: `🗑 Удалить #${i + 1}`, callback_data: `watch:del:${i}` }]);
    });
    if (shortCount > 0) {
      lines.push("");
      lines.push(`⚠️ <b>${shortCount} коротких записей</b> больше не совпадают. Удали их и добавь полные номера.`);
    }
  }
  kb.push([{ text: "➕ Добавить карту", callback_data: "watch:add" }]);
  kb.push([{ text: "◀️ Настройки", callback_data: "menu:settings" }, { text: "🏠 В меню", callback_data: "menu:home" }]);
  return { text: lines.join("\n"), kb };
}

function buildResetConfirmView() {
  return {
    text: "Очистить базу известных?\nСледующий скан уведомит обо всех совпадениях заново. Архив не тронется.",
    kb: [
      [{ text: "✅ Да", callback_data: "set:reset:confirm" }, { text: "❌ Отмена", callback_data: "menu:settings" }]
    ]
  };
}

// ---------- FSM ----------
async function setState(chatId, state, payload) {
  const st = await chrome.storage.local.get({ tgState: {} });
  const map = st.tgState || {};
  map[String(chatId)] = { state, payload: payload || {}, at: Date.now() };
  await chrome.storage.local.set({ tgState: map });
}
async function clearState(chatId) {
  const st = await chrome.storage.local.get({ tgState: {} });
  const map = st.tgState || {};
  delete map[String(chatId)];
  await chrome.storage.local.set({ tgState: map });
}
async function getState(chatId) {
  const st = await chrome.storage.local.get({ tgState: {} });
  const rec = (st.tgState || {})[String(chatId)];
  if (!rec) return null;
  if ((Date.now() - rec.at) > STATE_TTL) {
    await clearState(chatId);
    return null;
  }
  return rec;
}

// ---------- action helpers ----------
async function requestAction(s, cq, payinId, action, fromMenu) {
  const st = await chrome.storage.local.get({
    processedPayins: {}, confirmedPayins: {}, declinedPayins: {}, pendingConfirms: {}
  });
  const processed = st.processedPayins || {};
  const confirmed = st.confirmedPayins || {};
  const declined = st.declinedPayins || {};
  const pending = st.pendingConfirms || {};

  if (processed[payinId]) {
    await answerCallback(s, cq.id, "Заявка уже обработана", false);
    if (fromMenu) await editOrSendView(s, cq, await buildNewView(1));
    return;
  }
  if (action === "confirm" && declined[payinId]) {
    await answerCallback(s, cq.id, "❌ Заявка уже отклонена. Подтверждение невозможно.", true);
    if (fromMenu) await editOrSendView(s, cq, await buildNewView(1));
    return;
  }
  if (action === "reject" && confirmed[payinId]) {
    await answerCallback(s, cq.id, "✅ Заявка уже подтверждена. Отклонение невозможно.", true);
    if (fromMenu) await editOrSendView(s, cq, await buildNewView(1));
    return;
  }
  if (pending[payinId]) {
    await answerCallback(s, cq.id, `⏳ Уже в очереди (${pending[payinId].action})`, false);
    if (fromMenu) await editOrSendView(s, cq, await buildNewView(1));
    return;
  }

  pending[payinId] = {
    action,
    chatId: cq.message.chat.id,
    messageId: fromMenu ? null : cq.message.message_id,
    at: Date.now(),
    attempts: 0,
    lastError: "",
    origin: fromMenu ? "menu" : "notify"
  };
  await chrome.storage.local.set({ pendingConfirms: pending });

  await answerCallback(s, cq.id, action === "reject"
    ? "⏳ В очереди на отклонение"
    : "⏳ В очереди на подтверждение", false);

  if (!fromMenu) {
    const cstore = await chrome.storage.local.get({ notified: {} });
    const cached = (cstore.notified || {})[`p:${payinId}`];
    if (cached?.item) {
      const kbRows = buildNotificationKeyboard(cached.item, action === "reject" ? "pending_reject" : "pending_confirm");
      await editReplyMarkup(s, cq.message.chat.id, cq.message.message_id, kbRows);
    }
  } else {
    await editOrSendView(s, cq, await buildNewView(1));
  }

  processPendingConfirms();
}

// ---------- callback router ----------
async function handleCallback(s, cq) {
  const data = String(cq.data || "");
  const msg = cq.message;
  if (!msg) return;

  const chatId = String(msg.chat.id);
  if (s.chatId && String(s.chatId) !== chatId) {
    await answerCallback(s, cq.id, "Этот чат не настроен для управления.", true);
    return;
  }

  if (data.startsWith("pending:")) {
    await answerCallback(s, cq.id, "⏳ Уже в очереди, ждёт завершения цикла", false);
    processPendingConfirms();
    return;
  }

  if (data.startsWith("done:") || data.startsWith("reject:")) {
    const action = data.startsWith("reject:") ? "reject" : "confirm";
    const payinId = data.slice(action === "reject" ? 7 : 5);
    await requestAction(s, cq, payinId, action, false);
    return;
  }

  if (data === "menu:home") { await editOrSendView(s, cq, await buildHubView()); await answerCallback(s, cq.id, "OK", false); return; }
  if (data === "menu:new") { await editOrSendView(s, cq, await buildNewView(1)); await answerCallback(s, cq.id, "OK", false); return; }
  if (data === "menu:queue") { await editOrSendView(s, cq, await buildQueueView(1)); await answerCallback(s, cq.id, "OK", false); return; }
  if (data === "menu:archive") { await editOrSendView(s, cq, await buildArchiveListView(1)); await answerCallback(s, cq.id, "OK", false); return; }
  if (data === "menu:stats") { await editOrSendView(s, cq, await buildStatsView()); await answerCallback(s, cq.id, "OK", false); return; }
  if (data === "menu:settings") { await editOrSendView(s, cq, await buildSettingsView()); await answerCallback(s, cq.id, "OK", false); return; }

  if (data.startsWith("new:page:")) {
    const p = Number(data.slice(9)) || 1;
    await editOrSendView(s, cq, await buildNewView(p));
    await answerCallback(s, cq.id, "OK", false);
    return;
  }
  if (data.startsWith("new:confirm:done:")) {
    const pid = data.slice(17);
    await requestAction(s, cq, pid, "confirm", true);
    return;
  }
  if (data.startsWith("new:confirm:reject:")) {
    const pid = data.slice(19);
    await requestAction(s, cq, pid, "reject", true);
    return;
  }
  if (data.startsWith("new:cancel:")) {
    await editOrSendView(s, cq, await buildNewView(1));
    await answerCallback(s, cq.id, "↩️ Отменено", false);
    return;
  }
  if (data.startsWith("new:done:")) {
    const pid = data.slice(9);
    await editOrSendView(s, cq, await buildNewView(1, { confirm: "confirm", payinId: pid }));
    await answerCallback(s, cq.id, "❓ Подтверждение", false);
    return;
  }
  if (data.startsWith("new:reject:")) {
    const pid = data.slice(11);
    await editOrSendView(s, cq, await buildNewView(1, { confirm: "reject", payinId: pid }));
    await answerCallback(s, cq.id, "❓ Подтверждение", false);
    return;
  }

  if (data.startsWith("queue:page:")) {
    const p = Number(data.slice(11)) || 1;
    await editOrSendView(s, cq, await buildQueueView(p));
    await answerCallback(s, cq.id, "OK", false);
    return;
  }
  if (data.startsWith("queue:retry:")) {
    await answerCallback(s, cq.id, "⏳ Пробую выполнить", false);
    processPendingConfirms();
    return;
  }
  if (data.startsWith("queue:cancel:")) {
    const pid = data.slice(13);
    const st = await chrome.storage.local.get({ pendingConfirms: {} });
    const pending = st.pendingConfirms || {};
    if (pending[pid]) {
      delete pending[pid];
      await chrome.storage.local.set({ pendingConfirms: pending });
      await answerCallback(s, cq.id, "❌ Отменено", false);
    } else {
      await answerCallback(s, cq.id, "Запись не найдена", false);
    }
    await editOrSendView(s, cq, await buildQueueView(1));
    return;
  }

  if (data.startsWith("arch:page:")) {
    const p = Number(data.slice(10)) || 1;
    await editOrSendView(s, cq, await buildArchiveListView(p));
    await answerCallback(s, cq.id, "OK", false);
    return;
  }
  if (data.startsWith("arch:view:")) {
    const pid = data.slice(10);
    await editOrSendView(s, cq, await buildArchiveDetailView(pid));
    await answerCallback(s, cq.id, "OK", false);
    return;
  }
  if (data.startsWith("arch:restore:")) {
    const pid = data.slice(13);
    const st = await chrome.storage.local.get({
      archives: {}, processedPayins: {}, confirmedPayins: {}, declinedPayins: {}
    });
    const archives = st.archives || {};
    const processed = st.processedPayins || {};
    const confirmed = st.confirmedPayins || {};
    const declined = st.declinedPayins || {};
    delete archives[pid];
    delete processed[pid];
    delete confirmed[pid];
    delete declined[pid];
    await chrome.storage.local.set({
      archives, processedPayins: processed, confirmedPayins: confirmed, declinedPayins: declined
    });
    await answerCallback(s, cq.id, "↩️ Возвращено в Новые", false);
    await editOrSendView(s, cq, await buildArchiveListView(1));
    return;
  }
  if (data.startsWith("arch:delete:")) {
    const pid = data.slice(12);
    const st = await chrome.storage.local.get({ archives: {} });
    const archives = st.archives || {};
    delete archives[pid];
    await chrome.storage.local.set({ archives });
    await answerCallback(s, cq.id, "🗑 Удалено", false);
    await editOrSendView(s, cq, await buildArchiveListView(1));
    return;
  }
  if (data === "arch:clear") {
    const st = await chrome.storage.local.get({ archives: {} });
    const count = Object.keys(st.archives || {}).length;
    if (!count) {
      await answerCallback(s, cq.id, "Архив пуст", false);
      return;
    }
    await editOrSendView(s, cq, buildArchiveClearConfirm(count));
    await answerCallback(s, cq.id, "OK", false);
    return;
  }
  if (data === "arch:clear:confirm") {
    await chrome.storage.local.set({ archives: {} });
    await answerCallback(s, cq.id, "🧹 Архив очищен", false);
    await editOrSendView(s, cq, await buildArchiveListView(1));
    return;
  }

  if (data === "set:toggle") {
    const cur = await settings();
    if (!cur.enabled) {
      const watch = normalizeWatch(cur.watchValues);
      if (!watch.length) {
        await answerCallback(s, cq.id, "❌ Сначала добавь хотя бы 1 карту → 📋 Watch-карты", true);
        await editOrSendView(s, cq, await buildSettingsView());
        return;
      }
      const tabs = await chrome.tabs.query({ url: "https://fast-pay.uk/*" });
      if (!tabs.length) {
        await answerCallback(s, cq.id, "⚠️ Открой FastPay > Payins > Review. Включаю, скан начнётся, когда откроешь.", true);
      }
    }
    await chrome.storage.local.set({ enabled: !cur.enabled });
    const now = await settings();
    await chrome.alarms.clear(ALARM);
    if (now.enabled) {
      chrome.alarms.create(ALARM, { periodInMinutes: Math.max(0.5, (Number(now.intervalSec) || 30) / 60) });
      const tabs = await chrome.tabs.query({ url: "https://fast-pay.uk/*" });
      for (const tab of tabs) {
        try { await chrome.tabs.sendMessage(tab.id, { type: "SCAN_NOW" }); } catch {}
      }
    }
    await answerCallback(s, cq.id, now.enabled ? "🟢 Запущено" : "🔴 Остановлено", false);
    await editOrSendView(s, cq, await buildSettingsView());
    return;
  }

  if (data === "set:scan") {
    const tabs = await chrome.tabs.query({ url: "https://fast-pay.uk/*" });
    if (!tabs.length) {
      await answerCallback(s, cq.id, "❌ Открой FastPay > Payins > Review в браузере", true);
      return;
    }
    const cur = await settings();
    const watch = normalizeWatch(cur.watchValues);
    if (!watch.length) {
      await answerCallback(s, cq.id, "❌ Нет watch-карт. Добавь хотя бы 1.", true);
      return;
    }
    await answerCallback(s, cq.id, "▶️ Сканирую...", false);
    for (const tab of tabs) {
      try { await chrome.tabs.sendMessage(tab.id, { type: "SCAN_NOW" }); } catch {}
    }
    const checkChatId = msg.chat.id;
    setTimeout(async () => {
      const st = await chrome.storage.local.get({
        lastScanAt: null, lastFound: 0, lastNew: 0, lastError: "", lastScanDiag: null
      });
      const when = st.lastScanAt ? new Date(st.lastScanAt).toLocaleTimeString("ru-RU") : "—";
      const d = st.lastScanDiag || {};
      const lines = [
        "🔎 <b>Ручной скан</b>",
        `Время: ${when}`,
        `Страниц: ${d.pages ?? "—"}`,
        `Карточек: ${d.total ?? "—"}`,
        `Совпало с watch: ${d.matched ?? "—"}`,
        `Отправлено в Telegram: ${d.sent ?? "—"}`,
        `Уже отправлены: ${d.skip_dup ?? "—"}`,
        `Не совпало с watch: ${d.skip_no_match ?? "—"}`,
        `Без payinId: ${d.skip_no_payin ?? "—"}`,
        st.lastError ? `❌ Ошибка: ${escapeHtml(st.lastError)}` : ""
      ].filter(Boolean).join("\n");
      await sendView(s, checkChatId, {
        text: lines,
        kb: [[{ text: "🔄 Ещё раз", callback_data: "set:scan" }, { text: "⚙️ Настройки", callback_data: "menu:settings" }]]
      });
    }, 10000);
    return;
  }

  if (data === "set:interval") {
    const cur = await settings();
    const map = { 30: 60, 60: 120, 120: 300, 300: 30 };
    const next = map[cur.intervalSec] || 30;
    await chrome.storage.local.set({ intervalSec: next });
    if (cur.enabled) {
      await chrome.alarms.clear(ALARM);
      chrome.alarms.create(ALARM, { periodInMinutes: Math.max(0.5, next / 60) });
    }
    await answerCallback(s, cq.id, `⏱ ${next}с`, false);
    await editOrSendView(s, cq, await buildSettingsView());
    return;
  }
  if (data === "set:test") {
    await answerCallback(s, cq.id, "Тест отправлен", false);
    try {
      await notify({
        account: "0000000000001234", fullAccount: "0000000000001234",
        payinId: "test-" + Date.now(), paymentId: "#TEST",
        amount: "300,00 ₴", date: new Date().toLocaleString("ru-RU"),
        status: "Требует проверки", receiptAvailable: false,
        pageUrl: "https://fast-pay.uk/payins"
      });
    } catch (e) {
      await answerCallback(s, cq.id, "❌ " + (e.message || e), true);
    }
    return;
  }
  if (data === "set:reset") {
    await editOrSendView(s, cq, buildResetConfirmView());
    await answerCallback(s, cq.id, "OK", false);
    return;
  }
  if (data === "set:reset:confirm") {
    await chrome.storage.local.set({
      notified: {},
      notifyAttempts: {},
      receiptTriedMap: {},
      processedPayins: {},
      confirmedPayins: {},
      declinedPayins: {},
      pendingConfirms: {},
      baselineReady: true,
      pdfUrlCache: {},
      receiptScreenshots: {},
      accountLastSeen: {},
      lastScanDiag: null
    });
    briefQueue = {};
    await answerCallback(s, cq.id, "🔄 Сброшено", false);
    await editOrSendView(s, cq, await buildSettingsView());
    return;
  }

  if (data === "watch:list") {
    await editOrSendView(s, cq, await buildWatchListView());
    await answerCallback(s, cq.id, "OK", false);
    return;
  }
  if (data.startsWith("watch:del:")) {
    const idx = Number(data.slice(10));
    const cur = await settings();
    const list = normalizeWatch(cur.watchValues);
    if (idx >= 0 && idx < list.length) {
      list.splice(idx, 1);
      await chrome.storage.local.set({ watchValues: list });
      await answerCallback(s, cq.id, "🗑 Удалено", false);
    } else {
      await answerCallback(s, cq.id, "Не найдено", false);
    }
    await editOrSendView(s, cq, await buildWatchListView());
    return;
  }
  if (data === "watch:add") {
    await setState(chatId, "watch_add", {});
    await editOrSendView(s, cq, {
      text: "Отправь <b>полный номер карты</b> цифрами (13–19 цифр)",
      kb: [[{ text: "❌ Отмена", callback_data: "menu:settings" }]]
    });
    await answerCallback(s, cq.id, "Жду номер", false);
    return;
  }

  await answerCallback(s, cq.id, "Неизвестная команда", false);
}

// ---------- pending queue ----------
let pendingProcessing = false;

async function processPendingConfirms() {
  if (pendingProcessing) return;
  pendingProcessing = true;
  let processedCount = 0;
  let brokeOnBusy = false;
  try {
    const s = await settings();
    if (!s.botToken) return;
    const st = await chrome.storage.local.get({
      pendingConfirms: {}, processedPayins: {}, confirmedPayins: {}, declinedPayins: {}
    });
    const pending = st.pendingConfirms || {};
    const processed = st.processedPayins || {};
    const confirmed = st.confirmedPayins || {};
    const declined = st.declinedPayins || {};
    const now = Date.now();

    let dirty = false;
    for (const [pid, rec] of Object.entries(pending)) {
      if (!rec) { delete pending[pid]; dirty = true; continue; }
      if ((now - rec.at) > PENDING_TTL) { delete pending[pid]; dirty = true; continue; }
      if (rec.attempts >= PENDING_MAX_ATTEMPTS) {
        if (rec.origin !== "menu" && rec.chatId && rec.messageId) {
          const cstore = await chrome.storage.local.get({ notified: {} });
          const cached = (cstore.notified || {})[`p:${pid}`];
          if (cached?.item) {
            const kbRows = buildNotificationKeyboard(cached.item, "fresh");
            await editReplyMarkup(s, rec.chatId, rec.messageId, kbRows);
          }
        }
        delete pending[pid]; dirty = true;
        await bumpStat("errors");
      }
    }
    if (dirty) await chrome.storage.local.set({ pendingConfirms: pending });

    for (const [payinId, rec] of Object.entries(pending)) {
      if (processed[payinId]) {
        delete pending[payinId];
        await chrome.storage.local.set({ pendingConfirms: pending });
        processedCount++;
        continue;
      }

      const alreadyDone = rec.action === "reject" ? !!declined[payinId] : !!confirmed[payinId];
      if (!alreadyDone) {
        try {
          if (rec.action === "reject") await declinePayinInFastPay(payinId);
          else await confirmPayinInFastPay(payinId);
        } catch (e) {
          if (e.code === "BUSY_SCAN") { brokeOnBusy = true; break; }
          rec.attempts = (rec.attempts || 0) + 1;
          rec.lastError = String(e.message || e);
          pending[payinId] = rec;
          await chrome.storage.local.set({ pendingConfirms: pending });
          if (rec.attempts >= PENDING_MAX_ATTEMPTS) {
            if (rec.origin !== "menu" && rec.chatId && rec.messageId) {
              const cstore = await chrome.storage.local.get({ notified: {} });
              const cached = (cstore.notified || {})[`p:${payinId}`];
              if (cached?.item) {
                const kbRows = buildNotificationKeyboard(cached.item, "fresh");
                await editReplyMarkup(s, rec.chatId, rec.messageId, kbRows);
              }
            }
            delete pending[payinId];
            await chrome.storage.local.set({ pendingConfirms: pending });
            await bumpStat("errors");
          }
          continue;
        }
        if (rec.action === "reject") {
          declined[payinId] = Date.now();
          const dcut = Date.now() - PROCESSED_TTL;
          for (const k of Object.keys(declined)) if (declined[k] < dcut) delete declined[k];
          await chrome.storage.local.set({ declinedPayins: declined });
        } else {
          confirmed[payinId] = Date.now();
          const ccut = Date.now() - PROCESSED_TTL;
          for (const k of Object.keys(confirmed)) if (confirmed[k] < ccut) delete confirmed[k];
          await chrome.storage.local.set({ confirmedPayins: confirmed });
        }
      }

      if (rec.origin === "menu") {
        const cstore = await chrome.storage.local.get({ notified: {}, archives: {} });
        const cached = (cstore.notified || {})[`p:${payinId}`];
        if (cached && cached.item) {
          const archives = cstore.archives || {};
          archives[payinId] = {
            item: cached.item,
            processedAt: Date.now(),
            reason: rec.action === "reject" ? "rejected" : "confirmed",
            attempts: rec.attempts || 0, lastError: rec.lastError || ""
          };
          const processedStore = await chrome.storage.local.get({ processedPayins: {} });
          const pMap = processedStore.processedPayins || {};
          pMap[payinId] = { action: rec.action, at: Date.now() };
          await chrome.storage.local.set({ archives, processedPayins: pMap });
          await bumpStat(rec.action === "reject" ? "rejected" : "confirmed", 1, parseAmount(cached.item.amount));

          // NEW: доредактировать исходное уведомление, если оно было в чате
          if (cached.messageId && cached.chatId) {
            try {
              const isPhoto = !!cached.isPhoto;
              const statusText = rec.action === "reject" ? "Отклонено" : "Обработано";
              const newText = buildNotificationText(cached.item, statusText, isPhoto, 0);
              const kbRows = [];
              if (cached.item.pdfUrl) kbRows.push([{ text: "📄 Открыть чек", url: cached.item.pdfUrl }]);
              kbRows.push([{ text: "🏠 В меню", callback_data: "menu:home" }]);
              const method = isPhoto ? "editMessageCaption" : "editMessageText";
              const body = isPhoto
                ? { chat_id: cached.chatId, message_id: cached.messageId, caption: newText, parse_mode: "HTML", reply_markup: { inline_keyboard: kbRows } }
                : { chat_id: cached.chatId, message_id: cached.messageId, text: newText, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: { inline_keyboard: kbRows } };
              await tgPost(s, method, body);
            } catch {}
          }
        }
        delete pending[payinId];
        await chrome.storage.local.set({ pendingConfirms: pending });
        processedCount++;
        continue;
      }

      const ok = await finishActionEdit(s, payinId, rec.chatId, rec.messageId, rec.action);
      if (ok) {
        delete pending[payinId];
        await chrome.storage.local.set({ pendingConfirms: pending });
        processedCount++;
      } else {
        rec.attempts = (rec.attempts || 0) + 1;
        pending[payinId] = rec;
        await chrome.storage.local.set({ pendingConfirms: pending });
      }
    }
  } catch (e) {
    console.warn("[pending] process error", e);
  } finally {
    pendingProcessing = false;
    try {
      const check = await chrome.storage.local.get({ pendingConfirms: {} });
      const remaining = Object.keys(check.pendingConfirms || {}).length;
      if (remaining > 0 && (processedCount > 0 || brokeOnBusy)) {
        setTimeout(() => { processPendingConfirms().catch(() => {}); }, 800);
      }
    } catch {}
  }
}

// ---------- Telegram long polling ----------
async function longPollOnce() {
  const s = await settings();
  if (!s.botToken) return { ok: false, reason: "no-token" };

  const store = await chrome.storage.local.get({ tgUpdateOffset: null });
  let offset = store.tgUpdateOffset;

  if (offset === null || offset === undefined) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${s.botToken}/getUpdates?offset=-1&limit=1`);
      const d = await r.json();
      if (d.ok && d.result && d.result.length) {
        const last = d.result[d.result.length - 1];
        offset = last.update_id + 1;
        await chrome.storage.local.set({ tgUpdateOffset: offset });
        try {
          if (last.callback_query) await handleCallback(s, last.callback_query);
          else if (last.message && last.message.text) await handleMessage(s, last.message);
        } catch (e) { console.warn("[poll] init update error", e); }
      } else {
        offset = 0;
        await chrome.storage.local.set({ tgUpdateOffset: offset });
      }
      longPollLastActivity = Date.now();
      return { ok: true, reason: "init" };
    } catch (e) {
      return { ok: false, reason: String(e) };
    }
  }

  longPollAbort = new AbortController();
  const url = new URL(`https://api.telegram.org/bot${s.botToken}/getUpdates`);
  url.searchParams.set("offset", String(offset));
  url.searchParams.set("timeout", "25");
  url.searchParams.set("allowed_updates", JSON.stringify(["callback_query", "message"]));

  let data;
  try {
    const r = await fetch(url, { signal: longPollAbort.signal });
    data = await r.json();
  } catch (e) {
    if (e.name === "AbortError") return { ok: false, reason: "abort" };
    return { ok: false, reason: String(e) };
  } finally {
    longPollAbort = null;
  }

  if (!data || !data.ok) {
    console.warn("[poll] getUpdates error", data);
    return { ok: false, reason: "tg-error", code: data && data.error_code };
  }

  let newOffset = offset;
  for (const u of data.result || []) {
    newOffset = u.update_id + 1;
    try {
      if (u.callback_query) await handleCallback(s, u.callback_query);
      else if (u.message && u.message.text) await handleMessage(s, u.message);
    } catch (e) { console.warn("[poll] update error", e); }
  }
  if (newOffset !== offset) await chrome.storage.local.set({ tgUpdateOffset: newOffset });
  longPollLastActivity = Date.now();
  return { ok: true };
}

async function longPollLoop() {
  if (longPollRunning) return;
  longPollRunning = true;
  try {
    while (true) {
      try {
        const s = await settings();
        if (!s.botToken) break;
        const r = await longPollOnce();
        if (!r.ok && r.reason === "no-token") break;
        if (!r.ok && r.reason !== "init") await sleep(1200);
      } catch (e) {
        console.warn("[poll] iteration crash", e);
        await sleep(2000);
      }
    }
  } finally {
    longPollRunning = false;
  }
}

async function pollUpdates() {
  if (!longPollRunning) longPollLoop().catch(() => {});
}

// ---------- message handler ----------
async function handleMessage(s, message) {
  const chatId = String(message.chat.id);
  const text = String(message.text || "").trim();

  if (!s.chatId) {
    await chrome.storage.local.set({ chatId });
    s.chatId = chatId;
  } else if (String(s.chatId) !== chatId) {
    return;
  }

  if (/^\/(start|menu)\b/i.test(text)) {
    await clearState(chatId);
    const v = await buildHubView();
    await sendView(s, chatId, v);
    return;
  }
  if (/^\/new\b/i.test(text)) {
    await clearState(chatId);
    const v = await buildNewView(1);
    await sendView(s, chatId, v);
    return;
  }

  const state = await getState(chatId);
  if (state && state.state === "watch_add") {
    const digits = text.replace(/\D/g, "");
    if (digits.length < 13) {
      await sendView(s, chatId, {
        text: "❌ Нужен <b>полный номер карты</b> (13–19 цифр). Короткие суффиксы не принимаются.\n/menu — отмена.",
        kb: [[{ text: "❌ Отмена", callback_data: "menu:settings" }]]
      });
      return;
    }
    if (digits.length > 19) {
      await sendView(s, chatId, {
        text: "❌ Слишком длинный номер. Максимум 19 цифр.\n/menu — отмена.",
        kb: [[{ text: "❌ Отмена", callback_data: "menu:settings" }]]
      });
      return;
    }
    const cur = await settings();
    const list = normalizeWatch(cur.watchValues);
    if (!list.includes(digits)) list.push(digits);
    await chrome.storage.local.set({ watchValues: list });
    await clearState(chatId);
    const v = await buildWatchListView();
    await sendView(s, chatId, v);
    return;
  }

  await sendView(s, chatId, {
    text: "Команды:\n/start — меню\n/new — новые заявки",
    kb: [[{ text: "🏠 В меню", callback_data: "menu:home" }]]
  });
}

// ---------- alarms ----------
chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name === POLL_ALARM) {
    const stale = (Date.now() - longPollLastActivity) > 60000;
    if (!longPollRunning || stale) {
      if (longPollAbort) { try { longPollAbort.abort(); } catch {} }
      longPollLoop().catch(() => {});
    }
    try { await processPendingConfirms(); } catch {}
    return;
  }
  if (alarm.name !== ALARM) return;
  const s = await settings();
  if (!s.enabled) return;
  const tabs = await chrome.tabs.query({ url: "https://fast-pay.uk/*" });
  for (const tab of tabs) {
    try { await chrome.tabs.sendMessage(tab.id, { type: "SCAN_NOW" }); } catch {}
  }
});

// ---------- messages ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg.type === "FOUND_ITEMS") {
      await ensureMigrated();
      const s = await settings();
      const incoming = Array.isArray(msg.items) ? msg.items : [];
      const watch = normalizeWatch(s.watchValues);
      const results = [];
      for (const item of incoming) {
        const key = dedupKey(item);
        if (!key) { results.push({ key: "", reason: "skipped", why: "no-payinId" }); continue; }
        const matchIndex = watch.length ? matchWatch(item.account, watch) : -1;
        if (watch.length > 0 && matchIndex < 0) { results.push({ key, reason: "skipped", why: "no-watch-match" }); continue; }
        const attStore = await chrome.storage.local.get({ notifyAttempts: {} });
        const attempts = attStore.notifyAttempts || {};
        const rec = attempts[key] || { n: 0, lastAt: 0, lastError: "" };
        if (rec.n >= MAX_NOTIFY_ATTEMPTS) { results.push({ key, reason: "skipped", why: "attempts-exhausted" }); continue; }
        const payKey = paymentKey(item);
        const reserve = await tryReserve(key, payKey);
        if (!reserve.ok) { results.push({ key, reason: "skipped", why: reserve.why, at: reserve.at }); continue; }
        const enriched = { ...item, fullAccount: matchIndex >= 0 ? watch[matchIndex] : "" };
        let isValidReceipt = false;
        if (enriched.pdfUrl) {
          try {
            const u = new URL(enriched.pdfUrl);
            isValidReceipt = /^https?:$/.test(u.protocol) && /\.(pdf|png|jpe?g|webp|gif)(?:[?#]|$)/i.test(u.pathname);
          } catch {}
        }
        const cleanItem = isValidReceipt ? enriched : { ...enriched, pdfUrl: "" };
        try {
          await finalizeSuccess(key, payKey, cleanItem, null, false, s.chatId);
          await scheduleBrief(cleanItem);
          if (attempts[key]) { delete attempts[key]; await chrome.storage.local.set({ notifyAttempts: attempts }); }
          results.push({ key, reason: "sent", messageId: null });
        } catch (e) {
          await finalizeFail(key, payKey);
          rec.n += 1; rec.lastAt = Date.now(); rec.lastError = String(e.message || e);
          attempts[key] = rec;
          await chrome.storage.local.set({ notifyAttempts: attempts, lastError: rec.lastError, lastErrorAt: rec.lastAt });
          results.push({ key, reason: "failed", error: rec.lastError });
        }
      }
      await chrome.storage.local.set({
        lastScanAt: Date.now(),
        lastFound: incoming.length,
        lastNew: results.filter(r => r.reason === "sent").length
      });
      const primary = results[0] || { reason: "skipped", why: "empty" };
      sendResponse({ ok: true, reason: primary.reason, why: primary.why, messageId: primary.messageId, results });

    } else if (msg.type === "CAPTURE_RECEIPT") {
      try {
        const result = await captureReceipt(sender.tab, msg.payinId, msg.rect);
        sendResponse(result);
      } catch (e) { sendResponse({ ok: false, error: String(e.message || e) }); }

    } else if (msg.type === "SCAN_IDLE") {
      sendResponse({ ok: true });
      processPendingConfirms().catch(() => {});
      flushBriefQueue().catch(() => {});

    } else if (msg.type === "STATUS") {
      const s = await settings();
      sendResponse({
        enabled: s.enabled, baselineReady: !!s.baselineReady,
        lastScanAt: s.lastScanAt || null, lastFound: s.lastFound || 0,
        lastNew: s.lastNew || 0, lastError: s.lastError || ""
      });

    } else if (msg.type === "RESET_KNOWN") {
      await chrome.storage.local.set({
        notified: {}, notifyAttempts: {}, receiptTriedMap: {},
        processedPayins: {}, confirmedPayins: {}, declinedPayins: {},
        pendingConfirms: {}, baselineReady: true,
        pdfUrlCache: {}, receiptScreenshots: {}, accountLastSeen: {},
        lastScanDiag: null
      });
      briefQueue = {};
      sendResponse({ ok: true });

    } else if (msg.type === "TEST_TELEGRAM") {
      try {
        await notify({
          account: "0000000000001234", fullAccount: "0000000000001234",
          payinId: "test-" + Date.now(), paymentId: "#TEST",
          amount: "300,00 ₴", date: new Date().toLocaleString("ru-RU"),
          status: "Требует проверки", receiptAvailable: false,
          pageUrl: "https://fast-pay.uk/payins"
        });
        sendResponse({ ok: true });
      } catch (e) { sendResponse({ ok: false, error: e.message }); }
    }
  })();
  return true;
});

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local") return;
  if (changes.enabled || changes.intervalSec) {
    const s = await settings();
    await chrome.alarms.clear(ALARM);
    if (s.enabled) {
      chrome.alarms.create(ALARM, {
        periodInMinutes: Math.max(0.5, (Number(s.intervalSec) || 30) / 60)
      });
    }
  }
  if (changes.botToken) {
    if (changes.botToken.newValue) {
      if (longPollAbort) { try { longPollAbort.abort(); } catch {} }
      setTimeout(() => { longPollLoop().catch(() => {}); }, 200);
    } else {
      if (longPollAbort) { try { longPollAbort.abort(); } catch {} }
    }
  }
});

setTimeout(() => { processPendingConfirms().catch(() => {}); }, 2500);
setTimeout(() => { longPollLoop().catch(() => {}); }, 1000);