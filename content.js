(() => {
  if (window.__fastPayReviewMonitorLoaded) return;
  window.__fastPayReviewMonitorLoaded = true;

  const STORAGE_KEY = "__fpm_pdf_cache_v1";
  const MAX_PHOTO_BYTES = 4 * 1024 * 1024;
  const RT_CUTOFF = 30 * 24 * 60 * 60 * 1000;
  const pdfCache = {};

  chrome.storage.local.get({ pdfUrlCache: {} }, s => {
    Object.assign(pdfCache, s.pdfUrlCache || {});
    syncFromLocalStorage();
    dedupPdfCache();
  });

  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== "local" || !ch.pdfUrlCache) return;
    const newVal = ch.pdfUrlCache.newValue || {};
    const oldVal = ch.pdfUrlCache.oldValue || {};
    const clearedAll = Object.keys(newVal).length === 0 && Object.keys(oldVal).length > 0;
    if (clearedAll) {
      try { localStorage.removeItem(STORAGE_KEY); } catch {}
      for (const k of Object.keys(pdfCache)) delete pdfCache[k];
    } else {
      Object.assign(pdfCache, newVal);
    }
  });

  async function dedupPdfCache() {
    try {
      const urlToPids = {};
      for (const [pid, url] of Object.entries(pdfCache)) {
        if (!url) continue;
        if (!urlToPids[url]) urlToPids[url] = [];
        urlToPids[url].push(pid);
      }
      let changed = false;
      for (const [url, pids] of Object.entries(urlToPids)) {
        if (pids.length <= 1) continue;
        pids.sort();
        for (let i = 1; i < pids.length; i++) {
          delete pdfCache[pids[i]];
          changed = true;
          console.warn(`[FPM dedup] url shared by ${pids.join(", ")}, removed from ${pids[i]}`);
        }
      }
      if (changed) await persistPdfCache();
    } catch {}
  }

  function isPdfUrlDuplicated(pid) {
    const url = pdfCache[pid];
    if (!url) return false;
    for (const [otherPid, otherUrl] of Object.entries(pdfCache)) {
      if (String(otherPid) !== String(pid) && otherUrl === url) return true;
    }
    return false;
  }

  const receiptTried = {};

  chrome.storage.local.get({ receiptTriedMap: {} }, s => {
    const now = Date.now();
    const cutoff = now - RT_CUTOFF;
    for (const [k, v] of Object.entries(s.receiptTriedMap || {})) {
      if (v && v > cutoff) receiptTried[k] = v;
    }
  });

  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== "local" || !ch.receiptTriedMap) return;
    for (const k of Object.keys(receiptTried)) delete receiptTried[k];
    Object.assign(receiptTried, ch.receiptTriedMap.newValue || {});
  });

  const markReceiptTried = (payinId) => {
    if (!payinId || receiptTried[payinId]) return;
    receiptTried[payinId] = Date.now();
    chrome.storage.local.set({ receiptTriedMap: receiptTried });
  };

  const unmarkReceiptTried = (payinId) => {
    if (!payinId || !receiptTried[payinId]) return;
    delete receiptTried[payinId];
    chrome.storage.local.set({ receiptTriedMap: receiptTried });
  };

  const cleanReceiptTried = () => {
    const now = Date.now();
    const cutoff = now - RT_CUTOFF;
    let changed = false;
    for (const k of Object.keys(receiptTried)) {
      if (!receiptTried[k] || receiptTried[k] < cutoff) {
        delete receiptTried[k];
        changed = true;
      }
    }
    if (changed) chrome.storage.local.set({ receiptTriedMap: receiptTried });
  };

  const syncFromLocalStorage = () => {
    try {
      const map = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") || {};
      let changed = false;
      for (const [payinId, url] of Object.entries(map)) {
        if (payinId && url && pdfCache[payinId] !== url) {
          pdfCache[payinId] = url;
          changed = true;
        }
      }
      if (changed) persistPdfCache();
    } catch {}
  };

  const pdfFromLocalStorage = (payinId) => {
    if (!payinId) return "";
    try {
      const map = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") || {};
      return map[payinId] || "";
    } catch { return ""; }
  };

  async function persistPdfCache() {
    try {
      const st = await chrome.storage.local.get({ pdfUrlCache: {} });
      const merged = { ...(st.pdfUrlCache || {}), ...pdfCache };
      await chrome.storage.local.set({ pdfUrlCache: merged });
    } catch {}
  }

  const TAB_SESSION_ID = Math.random().toString(36).slice(2) + "_" + Date.now().toString(36);
  const SCAN_LOCK_TTL = 3 * 60 * 1000;
  const SCAN_LOCK_HB_INTERVAL = 10 * 1000;
  const INFLIGHT_TTL = 3 * 60 * 1000;

  let scanLockHeartbeat = null;

  function startScanLockHeartbeat() {
    stopScanLockHeartbeat();
    scanLockHeartbeat = setInterval(async () => {
      try {
        const s = await chrome.storage.session.get({ scanLock: null });
        if (s.scanLock && s.scanLock.id === TAB_SESSION_ID) {
          await chrome.storage.session.set({ scanLock: { id: TAB_SESSION_ID, at: Date.now() } });
        } else {
          stopScanLockHeartbeat();
        }
      } catch {}
    }, SCAN_LOCK_HB_INTERVAL);
  }

  function stopScanLockHeartbeat() {
    if (scanLockHeartbeat) { clearInterval(scanLockHeartbeat); scanLockHeartbeat = null; }
  }

  async function acquireScanLock() {
    try {
      const now = Date.now();
      const s = await chrome.storage.session.get({ scanLock: null });
      const lock = s.scanLock;
      if (lock && lock.id !== TAB_SESSION_ID && (now - lock.at) < SCAN_LOCK_TTL) return false;
      await chrome.storage.session.set({ scanLock: { id: TAB_SESSION_ID, at: now } });
      return true;
    } catch (e) {
      console.warn("[FPM] scan lock error, proceeding", e);
      return true;
    }
  }

  async function releaseScanLock() {
    try {
      const s = await chrome.storage.session.get({ scanLock: null });
      if (s.scanLock && s.scanLock.id === TAB_SESSION_ID) {
        await chrome.storage.session.remove("scanLock");
      }
    } catch {}
  }

  let busy = false;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const norm = s => String(s || "").replace(/\s+/g, " ").trim();

  const waitFor = async (cond, timeout, interval = 150) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try { const v = cond(); if (v) return v; } catch {}
      await sleep(interval);
    }
    try { const v = cond(); if (v) return v; } catch {}
    return false;
  };

  function buttonText(el) {
    return norm([
      el?.innerText, el?.getAttribute("aria-label"),
      el?.getAttribute("data-testid"), el?.getAttribute("title")
    ].filter(Boolean).join(" "));
  }

  function normalizeWatch(values) {
    return (values || []).map(v => String(v || "").replace(/\D/g, "")).filter(Boolean);
  }

  function matchWatch(account, watch) {
    const raw = String(account || "");
    if (!watch.length) return -1;
    if (!raw.includes("*")) {
      const digits = raw.replace(/\D/g, "");
      if (!digits) return -1;
      return watch.findIndex(v => v === digits);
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

  function reviewIsActive() {
    const marker = document.querySelector('[data-testid="review-tab"]');
    const button = marker?.closest("button") || marker;
    if (!button) {
      return location.pathname.includes("/payins") &&
        [...document.querySelectorAll("button")].some(b => /confirm/i.test(buttonText(b))) &&
        [...document.querySelectorAll("button")].some(b => /reject/i.test(buttonText(b)));
    }
    return button.getAttribute("aria-pressed") === "true" ||
      button.classList.contains("p-togglebutton-checked") ||
      button.getAttribute("data-p-checked") === "true";
  }

  function pageNumber() {
    const selected = document.querySelector(".p-paginator-page-selected");
    const n = Number(norm(selected?.innerText));
    return Number.isFinite(n) && n > 0 ? n : 1;
  }

  function findCards() {
    const confirms = [...document.querySelectorAll("button, [role='button']")]
      .filter(b => /confirm|подтверд/i.test(buttonText(b)));
    const cards = new Set();
    for (const confirm of confirms) {
      let node = confirm;
      for (let depth = 0; node && depth < 14; depth++, node = node.parentElement) {
        const controls = [...node.querySelectorAll("button, a, [role='button']")];
        const hasConfirm = controls.some(b => /confirm|подтверд/i.test(buttonText(b)));
        const hasReject = controls.some(b => /reject|отклон/i.test(buttonText(b)));
        const hasReceipt = controls.some(b => /receipt|чек|pdf/i.test(buttonText(b)));
        if (hasConfirm && hasReject && hasReceipt) {
          const confirmCount = controls.filter(b => /confirm|подтверд/i.test(buttonText(b))).length;
          const rejectCount = controls.filter(b => /reject|отклон/i.test(buttonText(b))).length;
          if (confirmCount === 1 && rejectCount === 1) { cards.add(node); break; }
        }
      }
    }
    return [...cards];
  }

  function extractField(text, regex) {
    const m = text.match(regex);
    return m ? norm(m[1]) : "";
  }

  function extractAccountFromText(raw) {
    let accountRaw = extractField(raw, /\bAccount\s*:?\s*([\d\s*•·\-]+)/i);
    if (!accountRaw) {
      const masked = raw.match(/\*{2,}[\s·•\-]?\d{2,8}/);
      if (masked) accountRaw = masked[0];
    }
    if (!accountRaw) {
      let cleaned = raw;
      cleaned = cleaned.replace(/\bPayin\s*#\s*[A-Za-z0-9._\-…]+/gi, " ");
      cleaned = cleaned.replace(/(?:phone|tel|телефон|моб\.?|contact|телеф\.?)[\s:]*[\d\s+()\-]{5,}/gi, " ");
      cleaned = cleaned.replace(/[\w.+\-]+@[\w.\-]+/g, " ");
      const runs = cleaned.match(/\b\d{10,19}\b/g);
      if (runs && runs.length) {
        runs.sort((a, b) => b.length - a.length);
        accountRaw = runs[0];
      }
    }
    return String(accountRaw || "").replace(/[^\d*•·]/g, "").replace(/[•·]/g, "*");
  }

  function getPayinId(card) {
    return card.getAttribute?.("data-payin-id")
      || card.closest?.("[data-payin-id]")?.getAttribute("data-payin-id")
      || card.querySelector?.("[data-payin-id]")?.getAttribute("data-payin-id")
      || "";
  }

  function findReceiptButton(card) {
    const controls = [...card.querySelectorAll("button, a, [role='button']")];
    return controls.find(b => /receipt|чек|pdf/i.test(buttonText(b)));
  }

  function findConfirmModal() {
    return document.querySelector('[data-testid="confirm-payin-modal"]');
  }

  function findRejectModal() {
    return document.querySelector('[data-testid="reject-payin-modal"]');
  }

  function findDialog() {
    const candidates = document.querySelectorAll(
      'div.p-dialog, div[role="dialog"], .p-dialog, [data-testid*="receipt"], [data-testid*="dialog"]'
    );
    for (const d of candidates) {
      if (d.matches('[data-testid="confirm-payin-modal"]')) continue;
      if (d.closest('[data-testid="confirm-payin-modal"]')) continue;
      if (d.querySelector('[data-testid="confirm-payin-modal"]')) continue;
      if (d.matches('[data-testid="reject-payin-modal"]')) continue;
      if (d.closest('[data-testid="reject-payin-modal"]')) continue;
      if (d.offsetWidth < 40 && d.offsetHeight < 40) continue;
      return d;
    }
    return null;
  }

  function findPdfInDialog(dialog) {
    if (!dialog) return "";
    const tryUrl = raw => {
      if (!raw || typeof raw !== "string") return "";
      if (/^(data:|blob:|javascript:|about:)/i.test(raw)) return "";
      if (!/\.pdf(?:[?#]|$)/i.test(raw)) return "";
      try { return new URL(raw, location.origin).href; } catch { return ""; }
    };
    for (const el of dialog.querySelectorAll("iframe, embed, object")) {
      const u = tryUrl(el.getAttribute("src")) || tryUrl(el.getAttribute("data"));
      if (u) return u;
    }
    for (const a of dialog.querySelectorAll("a[href]")) {
      const u = tryUrl(a.getAttribute("href"));
      if (u) return u;
    }
    for (const el of dialog.querySelectorAll("[data-url], [data-pdf], [data-file], [data-src], [data-href]")) {
      for (const attr of el.attributes) {
        if (!attr.name.startsWith("data-")) continue;
        const u = tryUrl(attr.value);
        if (u) return u;
      }
    }
    return "";
  }

  function snapshotImages() {
    try {
      const set = new Set();
      for (const img of document.querySelectorAll("img")) {
        const src = img.currentSrc || img.src || img.getAttribute("src") || "";
        if (src) set.add(src);
      }
      return set;
    } catch { return new Set(); }
  }

  function collectImageCandidates(root, beforeSrcSet) {
    if (!root) return [];
    const scored = [];
    const consider = (img, src, extraScore) => {
      if (!src || typeof src !== "string") return;
      if (/^(javascript:|about:)/i.test(src)) return;
      if (beforeSrcSet && beforeSrcSet.has(src)) {
        const w = img.naturalWidth || img.width || 0;
        const h = img.naturalHeight || img.height || 0;
        if (w < 300 || h < 300) return;
      }
      let score = extraScore || 0;
      if (/^data:image\//i.test(src)) score += 6;
      if (/^blob:/i.test(src)) score += 5;
      if (/\.(png|jpe?g|webp|gif)(\?|#|$)/i.test(src)) score += 4;
      if (/\/files\//i.test(src)) score += 3;
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (w >= 400 && h >= 400) score += 4;
      else if (w >= 200 && h >= 200) score += 2;
      else if (w >= 80 || h >= 80) score += 1;
      if (score > 0) scored.push({ el: img, src, score, w, h });
    };

    for (const img of root.querySelectorAll("img")) {
      const src = img.currentSrc || img.src || img.getAttribute("src") || img.getAttribute("data-src") || "";
      consider(img, src, 0);
      const srcset = img.getAttribute("srcset") || "";
      if (srcset) {
        const first = srcset.split(",")[0].trim().split(/\s+/)[0];
        if (first) consider(img, first, 0);
      }
    }

    for (const el of root.querySelectorAll("*")) {
      try {
        const bg = getComputedStyle(el).backgroundImage;
        if (!bg || bg === "none") continue;
        const m = bg.match(/url\(["']?([^"')]+)["']?\)/);
        if (!m) continue;
        const src = m[1];
        if (/^data:image\//i.test(src)) {
          scored.push({ el, src, score: 6, w: el.offsetWidth, h: el.offsetHeight });
        } else if (/\.(png|jpe?g|webp|gif)/i.test(src) || /\/files\//i.test(src)) {
          const r = el.getBoundingClientRect();
          let score = 3;
          if (r.width >= 200 && r.height >= 200) score += 2;
          scored.push({ el, src: new URL(src, location.origin).href, score, w: r.width, h: r.height });
        }
      } catch {}
    }

    for (const canvas of root.querySelectorAll("canvas")) {
      const w = canvas.width || canvas.offsetWidth;
      const h = canvas.height || canvas.offsetHeight;
      if (w < 100 || h < 100) continue;
      scored.push({ el: canvas, src: "", score: 8, w, h, isCanvas: true });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored;
  }

  function findDialogDownloadButton(dialog) {
    if (!dialog) return null;
    if (dialog.matches?.('[data-testid="confirm-payin-modal"]')) return null;
    if (dialog.closest?.('[data-testid="confirm-payin-modal"]')) return null;
    if (dialog.querySelector?.('[data-testid="confirm-payin-modal"]')) return null;
    if (dialog.matches?.('[data-testid="reject-payin-modal"]')) return null;

    const excludeText   = /^(close|закрыть|cancel|отмен|reject|отклон|confirm|подтверд|yes|no|ok|×|\s*×\s*)$/i;
    const excludeTextSub = /close|закрыть|cancel|отмен|reject|отклон|confirm|подтверд/i;
    const excludeTestid = /submit-confirmation-button|cancel-confirmation-button|confirm-payin-button|confirm-rejection-button/i;
    const downloadRe    = /download|скачать|сохранить|save|открыть|open|pdf|просмотр|view/i;

    const all = [];
    all.push(...dialog.querySelectorAll('a[href]'));
    all.push(...dialog.querySelectorAll('.p-dialog-content button, .p-dialog button, button'));

    const uniq = [...new Set(all)].filter(el => {
      if (el.disabled) return false;
      if (el.tagName === "BUTTON" && el.type === "submit") return false;
      const testid = el.getAttribute("data-testid") || "";
      if (excludeTestid.test(testid)) return false;
      const aria = el.getAttribute("aria-label") || "";
      if (excludeText.test(aria.trim())) return false;
      if (excludeTextSub.test(aria)) return false;
      const txt = buttonText(el).trim();
      if (!txt) return true;
      if (excludeText.test(txt)) return false;
      if (excludeTextSub.test(txt)) return false;
      return true;
    });

    const anchor = uniq.find(el => el.tagName === "A" && (/\.pdf/i.test(el.getAttribute("href") || "") || el.hasAttribute("download")));
    if (anchor) return anchor;
    const byLabel = uniq.find(el => downloadRe.test(buttonText(el)));
    if (byLabel) return byLabel;
    return uniq.find(el =>
      /download|receipt|file|pdf/i.test(el.className || "") ||
      /download|receipt|file|pdf/i.test(el.id || "") ||
      /download|receipt|file|pdf/i.test(el.getAttribute("data-testid") || "")
    ) || null;
  }

  function closeDialog() {
    const dialog = findDialog();
    if (!dialog) return;
    const closeBtn = dialog.querySelector(
      'button[aria-label="Close"], button.p-dialog-header-close, .p-dialog-header-close, button[aria-label="Закрыть"]'
    );
    if (closeBtn) { closeBtn.click(); return; }
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true }));
    try { dialog.click(); } catch {}
  }

  async function closeDialogAndWait(timeout = 4000) {
    if (!findDialog()) return true;
    closeDialog();
    const gone = await waitFor(() => !findDialog(), timeout, 100);
    if (gone) await sleep(400);
    return gone;
  }

  async function captureReceiptImage(payinId, img) {
    try {
      const src = img && (img.currentSrc || img.src || img.getAttribute("src"));
      if (!payinId || !src) return false;
      const url = new URL(src, location.href);
      if (!/^https?:$/.test(url.protocol)) return false;
      for (const [otherPid, otherUrl] of Object.entries(pdfCache)) {
        if (String(otherPid) !== String(payinId) && otherUrl === url.href) {
          console.warn("[FPM receipt] img URL already belongs to", otherPid);
          return false;
        }
      }
      pdfCache[payinId] = url.href;
      await persistPdfCache();
      console.log(`[FPM receipt] ${payinId} ← img ${url.href.slice(0, 120)}`);
      return true;
    } catch { return false; }
  }

  function setReceiptContext(payinId) {
    try {
      window.postMessage({ source: "FPM_RECEIPT_CONTEXT", payinId: String(payinId || "") }, location.origin);
    } catch (e) {}
  }

  async function autoOpenReceipt(card, payinId) {
    if (!payinId) return false;
    if (pdfCache[payinId]) {
      if (isPdfUrlDuplicated(payinId)) {
        console.warn("[FPM receipt] cached pdf for", payinId, "is duplicated, dropping");
        delete pdfCache[payinId];
        await persistPdfCache();
      } else {
        return true;
      }
    }
    if (findConfirmModal() || findRejectModal()) return false;

    const closed = await closeDialogAndWait(4000);
    if (!closed) return false;

    await sleep(1200);

    const btn = findReceiptButton(card);
    if (!btn) return false;

    const beforeImgSrcs = snapshotImages();
    const beforePdfUrls = new Set(
      performance.getEntriesByType("resource").filter(e => /\.pdf/i.test(e.name)).map(e => e.name)
    );

    setReceiptContext("");
    await sleep(300);
    setReceiptContext(payinId);
    await sleep(200);

    try { btn.click(); } catch {}

    const dlg = await waitFor(() => {
      const d = findDialog();
      if (!d) return null;
      if (d.offsetWidth < 100 || d.offsetHeight < 100) return null;
      return d;
    }, 15000, 250);

    if (!dlg) {
      setReceiptContext("");
      return false;
    }

    await sleep(2500);

    let captured = false;
    let source = "";

    const domPdf = findPdfInDialog(dlg);
    if (domPdf) {
      let conflict = false;
      for (const [otherPid, otherUrl] of Object.entries(pdfCache)) {
        if (String(otherPid) !== String(payinId) && otherUrl === domPdf) { conflict = true; break; }
      }
      if (!conflict) {
        pdfCache[payinId] = domPdf;
        captured = true;
        source = "dialog-pdf";
      }
    }

    if (!captured) {
      const lsDeadline = Date.now() + 6000;
      while (Date.now() < lsDeadline) {
        const lsPdf = pdfFromLocalStorage(payinId);
        if (lsPdf) {
          let conflict = false;
          for (const [otherPid, otherUrl] of Object.entries(pdfCache)) {
            if (String(otherPid) !== String(payinId) && otherUrl === lsPdf) { conflict = true; break; }
          }
          if (!conflict) {
            pdfCache[payinId] = lsPdf;
            captured = true;
            source = "ls-pdf";
            break;
          }
        }
        await sleep(250);
      }
    }

    if (!captured) {
      const cands = collectImageCandidates(dlg, beforeImgSrcs);
      if (cands.length) {
        captured = await captureReceiptImage(payinId, cands[0].el);
        if (captured) source = "image";
      }
    }

    if (!captured) {
      let dlBtn = null;
      const appeared = await waitFor(() => {
        dlBtn = findDialogDownloadButton(findDialog());
        return !!dlBtn;
      }, 4000, 200);
      if (dlBtn) {
        setReceiptContext(payinId);
        await sleep(150);
        try { dlBtn.click(); } catch {}
        captured = await waitFor(() => {
          const lsPdf = pdfFromLocalStorage(payinId);
          if (lsPdf) {
            let conflict = false;
            for (const [otherPid, otherUrl] of Object.entries(pdfCache)) {
              if (String(otherPid) !== String(payinId) && otherUrl === lsPdf) { conflict = true; break; }
            }
            if (!conflict) { pdfCache[payinId] = lsPdf; return true; }
          }
          return false;
        }, 8000, 250);
        if (captured) source = "download-btn";
      }
    }

    if (captured) {
      await persistPdfCache();
      console.log(`[FPM receipt] ${payinId} ← ${source}: ${(pdfCache[payinId] || "").slice(0, 120)}`);
    }

    setReceiptContext("");
    await closeDialogAndWait(4000);
    await sleep(500);

    return captured;
  }

  function parseCard(card) {
    const raw = norm(card.innerText);
    const paymentId = extractField(raw, /\bPayin\s*#\s*([A-Za-z0-9._\-…]+)/i);
    const amount = extractField(raw, /₴\s*([\d\s.,]+)/) || extractField(raw, /([\d\s.,]+)\s*₴/);
    const date = extractField(raw, /Payment\s*date\s+(\d{2}\.\d{2}\.\d{4},?\s+\d{2}:\d{2}:\d{2})/i);
    const account = extractAccountFromText(raw);
    const status = /in\s+review/i.test(raw) || /appeal/i.test(raw) ? "Требует проверки" : "Статус не распознан";

    const payinId = getPayinId(card);
    const controls = [...card.querySelectorAll("button, a, [role='button']")];
    const receiptControl = controls.find(b => /receipt|чек|pdf/i.test(buttonText(b)));

    let cachedPdf = payinId ? (pdfCache[payinId] || "") : "";
    if (!cachedPdf && payinId) {
      const lsPdf = pdfFromLocalStorage(payinId);
      if (lsPdf) {
        cachedPdf = lsPdf;
        pdfCache[payinId] = lsPdf;
        persistPdfCache();
      }
    }
    if (cachedPdf && isPdfUrlDuplicated(payinId)) {
      cachedPdf = "";
      delete pdfCache[payinId];
      persistPdfCache();
    }
    const receiptAvailable = !!receiptControl || !!cachedPdf;
    const keySource = [payinId, paymentId, amount, date, account.replace(/\D/g, "")].join("|");
    return {
      key: hash(keySource || raw),
      paymentId: paymentId ? (paymentId.startsWith("#") ? paymentId : `#${paymentId}`) : "",
      amount: amount ? `${amount.replace(/\s+/g, " ").trim()} ₴` : "",
      date, account, payinId, status, receiptAvailable,
      pdfUrl: cachedPdf,
      pageUrl: location.href
    };
  }

  function hash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(16);
  }

  function nextButton() { return document.querySelector('button[aria-label="Next Page"], .p-paginator-next'); }
  function firstButton() { return document.querySelector('button[aria-label="First Page"], .p-paginator-first'); }
  function isDisabled(el) {
    return !el || el.disabled || el.getAttribute("aria-disabled") === "true" ||
      el.classList.contains("p-disabled") || el.getAttribute("data-p-disabled") === "true";
  }

  async function waitForPage(oldPage, maxWait = 12000) {
    const start = Date.now();
    while (Date.now() - start < maxWait) {
      await sleep(250);
      if (pageNumber() !== oldPage) { await sleep(500); return true; }
    }
    return pageNumber() !== oldPage;
  }

  async function waitForCardsRender(maxWait = 2500) {
    const start = Date.now();
    while (Date.now() - start < maxWait) {
      if (findCards().length > 0) return true;
      await sleep(150);
    }
    return findCards().length > 0;
  }

  async function goToFirstPage() {
    const first = firstButton();
    if (first && !isDisabled(first) && pageNumber() !== 1) {
      const old = pageNumber();
      first.click();
      await waitForPage(old);
      await waitForCardsRender();
    }
  }

  async function findCardAnywhere(requestedId, { timeoutMs = 60000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let card = findCards().find(c => getPayinId(c) === requestedId);
    if (card) return card;
    if (!reviewIsActive()) return null;
    await goToFirstPage();
    await waitForCardsRender();
    const visited = new Set();
    for (let i = 0; i < 300 && Date.now() < deadline; i++) {
      if (!reviewIsActive()) return null;
      card = findCards().find(c => getPayinId(c) === requestedId);
      if (card) return card;
      const p = pageNumber();
      if (visited.has(p)) return null;
      visited.add(p);
      const next = nextButton();
      if (isDisabled(next)) return null;
      next.click();
      if (!(await waitForPage(p))) return null;
      await waitForCardsRender();
    }
    return null;
  }

  function sendMessagePromise(msg, timeoutMs = 120000) {
    return new Promise(resolve => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        resolve({ ok: false, reason: "timeout" });
      }, timeoutMs);
      try {
        chrome.runtime.sendMessage(msg, resp => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (chrome.runtime.lastError) resolve({ ok: false, reason: "error", error: chrome.runtime.lastError.message });
          else resolve(resp || { ok: false, reason: "empty" });
        });
      } catch (e) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ ok: false, reason: "exception", error: String(e) });
      }
    });
  }

  async function scan() {
    if (busy || !location.pathname.includes("/payins")) return;
    if (!reviewIsActive()) return;
    if (!(await acquireScanLock())) return;
    startScanLockHeartbeat();
    busy = true;
    const diag = {
      at: Date.now(), pages: 0, total: 0, matched: 0, sent: 0,
      skip_dup: 0, skip_no_match: 0, skip_no_payin: 0, skip_no_receipt: 0,
      error: ""
    };
    try {
      syncFromLocalStorage();
      await dedupPdfCache();
      cleanReceiptTried();

      const s = await chrome.storage.local.get({
        watchValues: [], receiptTriedMap: {}, notified: {}, baselineReady: false
      });
      for (const k of Object.keys(receiptTried)) delete receiptTried[k];
      for (const [k, v] of Object.entries(s.receiptTriedMap || {})) if (v) receiptTried[k] = v;

      const notifiedMap = Object.assign({}, s.notified || {});
      const watch = normalizeWatch(s.watchValues);
      if (watch.length === 0) {
        diag.error = "watch-list-empty";
        return;
      }

      await goToFirstPage();

      if (!s.baselineReady) {
        await chrome.storage.local.set({ baselineReady: true });
        diag.error = "baseline";
        return;
      }

      let processed = 0;
      const visited = new Set();
      for (let i = 0; i < 100; i++) {
        if (!reviewIsActive()) break;
        const p = pageNumber();
        if (visited.has(p)) break;
        visited.add(p);
        diag.pages++;

        const pageCards = findCards();
        const pageIds = pageCards.map(c => getPayinId(c)).filter(Boolean);

        for (let idx = 0; idx < pageIds.length; idx++) {
          const pid = pageIds[idx];
          diag.total++;

          if (findConfirmModal()) { await sleep(300); continue; }
          if (findRejectModal()) { await sleep(300); continue; }
          if (!pid) { diag.skip_no_payin++; continue; }

          const localRec = notifiedMap[`p:${pid}`];
          if (localRec && (localRec.state === "done" || (localRec.state === "inflight" && (Date.now() - localRec.at) < INFLIGHT_TTL))) {
            diag.skip_dup++;
            continue;
          }

          const stStore = await chrome.storage.local.get({ notified: {} });
          const stRec = (stStore.notified || {})[`p:${pid}`];
          if (stRec && (stRec.state === "done" || (stRec.state === "inflight" && (Date.now() - stRec.at) < INFLIGHT_TTL))) {
            notifiedMap[`p:${pid}`] = stRec;
            diag.skip_dup++;
            continue;
          }

          if (findDialog()) {
            await closeDialogAndWait(3000);
            await sleep(600);
          }

          let card = findCards().find(c => getPayinId(c) === pid);
          if (!card) { diag.skip_no_payin++; continue; }

          let matchIndex = -1;
          if (watch.length > 0) {
            const rawCard = norm(card.innerText);
            const account = extractAccountFromText(rawCard);
            matchIndex = matchWatch(account, watch);
            if (matchIndex < 0) { diag.skip_no_match++; continue; }
          }
          diag.matched++;

          const rsBefore = await chrome.storage.local.get({ receiptScreenshots: {} });
          let haveShot = !!(rsBefore.receiptScreenshots && rsBefore.receiptScreenshots[pid] && rsBefore.receiptScreenshots[pid].dataUrl);

          if (pdfCache[pid] && isPdfUrlDuplicated(pid)) {
            console.warn(`[FPM scan] ${pid} cached pdf duplicated, dropping`);
            delete pdfCache[pid];
            await persistPdfCache();
          }

          if (!pdfCache[pid]) {
            const lsPdf = pdfFromLocalStorage(pid);
            if (lsPdf) {
              let conflict = false;
              for (const [otherPid, otherUrl] of Object.entries(pdfCache)) {
                if (String(otherPid) !== String(pid) && otherUrl === lsPdf) { conflict = true; break; }
              }
              if (!conflict) {
                pdfCache[pid] = lsPdf;
                await persistPdfCache();
              }
            }
          }

          let receiptOk = !!pdfCache[pid] || haveShot;
          if (!receiptOk) {
            markReceiptTried(pid);
            receiptOk = await autoOpenReceipt(card, pid);
            await sleep(800);
          }

          if (pdfCache[pid] && isPdfUrlDuplicated(pid)) {
            console.warn(`[FPM scan] ${pid} final duplicate check: dropping pdf`);
            delete pdfCache[pid];
            await persistPdfCache();
          }

          const rsAfter = await chrome.storage.local.get({ receiptScreenshots: {} });
          haveShot = !!(rsAfter.receiptScreenshots && rsAfter.receiptScreenshots[pid] && rsAfter.receiptScreenshots[pid].dataUrl);
          receiptOk = !!pdfCache[pid] || haveShot;
          if (!receiptOk) unmarkReceiptTried(pid);

          card = findCards().find(c => getPayinId(c) === pid) || card;
          const item = parseCard(card);

          const resp = await sendMessagePromise({ type: "FOUND_ITEMS", items: [item] }, 120000);

          if (resp && resp.reason === "sent") {
            notifiedMap[`p:${pid}`] = { state: "done", at: Date.now() };
            processed++;
            diag.sent++;
            await sleep(1500);
          } else if (resp && resp.reason === "skipped") {
            notifiedMap[`p:${pid}`] = { state: "done", at: Date.now() };
            if (resp.why === "already-sent" || resp.why === "same-payment") diag.skip_dup++;
            else diag.skip_no_receipt++;
            await sleep(500);
          } else {
            await sleep(500);
          }
        }

        const next = nextButton();
        if (isDisabled(next)) break;
        const old = p; next.click();
        if (!(await waitForPage(old))) break;
        await waitForCardsRender();
      }

      await goToFirstPage();
    } catch (e) {
      diag.error = String(e.message || e);
      chrome.storage.local.set({ lastError: diag.error, lastErrorAt: Date.now() });
    } finally {
      busy = false;
      stopScanLockHeartbeat();
      await releaseScanLock();
      try { await chrome.storage.local.set({ lastScanDiag: diag }); } catch {}
      try { chrome.runtime.sendMessage({ type: "SCAN_IDLE" }); } catch {}
    }
  }

  // ---------- reject helpers ----------
  function getReasonDropdown() {
    return document.querySelector('[data-testid="rejection-reason-dropdown"]');
  }

  function reasonLabelText() {
    const dd = getReasonDropdown();
    if (!dd) return "";
    const label = dd.querySelector('.p-select-label');
    return label ? (label.textContent || "").trim() : "";
  }

  function reasonIsFilled() {
    const dd = getReasonDropdown();
    if (!dd) return false;
    if (dd.classList.contains('p-inputwrapper-filled')) return true;
    const label = dd.querySelector('.p-select-label');
    if (label && label.getAttribute('data-p-filled') === 'true') return true;
    return false;
  }

  function hasSelectedReason() {
    const txt = reasonLabelText();
    if (!txt) return false;
    if (/^select\s+a\s+reason$/i.test(txt)) return false;
    return reasonIsFilled() || txt.length > 0;
  }

  function getSelectedReasonText() {
    return hasSelectedReason() ? reasonLabelText() : "";
  }

  function visibleReasonOptions() {
    return [...document.querySelectorAll('[data-testid="rejection-reason-option"]')]
      .filter(o => {
        if (!document.contains(o)) return false;
        const r = o.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
  }

  async function openReasonDropdown(modal) {
    if (!modal) throw new Error("Модалка reject не найдена");
    const dd = getReasonDropdown();
    if (!dd) throw new Error("Дропдаун причин не найден");

    const triggerOpen = () => {
      const targets = [
        dd.querySelector('.p-select-label'),
        dd.querySelector('.p-select-dropdown'),
        dd
      ].filter(Boolean);
      for (const el of targets) {
        try { el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse', isPrimary: true })); } catch {}
        try { el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, view: window })); } catch {}
        try { el.dispatchEvent(new MouseEvent('mouseup',   { bubbles: true, cancelable: true, button: 0, view: window })); } catch {}
        try { el.dispatchEvent(new MouseEvent('click',     { bubbles: true, cancelable: true, button: 0, view: window })); } catch {}
      }
    };

    triggerOpen();
    let opts = await waitFor(() => visibleReasonOptions().length ? visibleReasonOptions() : null, 4000, 100);
    if (opts) return opts;

    triggerOpen();
    opts = await waitFor(() => visibleReasonOptions().length ? visibleReasonOptions() : null, 6000, 150);
    if (opts) return opts;

    throw new Error("Причины отклонения не появились после клика по дропдауну");
  }

  async function selectReasonOption(opt) {
    if (!opt || !document.contains(opt)) return false;
    opt.scrollIntoView({ block: 'nearest' });
    try { opt.focus?.(); } catch {}

    const fire = (type) => {
      try {
        const ev = type.startsWith('pointer')
          ? new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'mouse', isPrimary: true })
          : new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, view: window });
        opt.dispatchEvent(ev);
      } catch {}
    };

    fire('pointerdown');
    fire('mousedown');
    fire('pointerup');
    fire('mouseup');
    fire('click');

    // Ждём появления значения в дропдауне, не в опции
    return await waitFor(() => hasSelectedReason(), 3000, 100);
  }

  async function ensureOtherReasonSelected(modal) {
    if (!modal) throw new Error("Модалка reject не найдена");

    // Если уже выбрано «other» — выходим
    if (hasSelectedReason()) {
      const t = getSelectedReasonText();
      if (/other|друг|иное|иной|інше/i.test(t)) return { ok: true, text: t };
    }

    const otherRe = /other|друг|иное|иной|інше/i;
    for (let attempt = 0; attempt < 5; attempt++) {
      let opts;
      try { opts = await openReasonDropdown(modal); }
      catch {
        await sleep(400);
        continue;
      }
      if (!opts || !opts.length) { await sleep(400); continue; }

      const other =
        opts.find(o => otherRe.test(buttonText(o))) ||
        opts.find(o => otherRe.test(o.getAttribute('aria-label') || '')) ||
        opts[0];

      await selectReasonOption(other);

      if (hasSelectedReason()) {
        const t = getSelectedReasonText();
        if (otherRe.test(t) || attempt >= 2) return { ok: true, text: t };
      }
      await sleep(300);
    }

    if (hasSelectedReason()) return { ok: true, text: getSelectedReasonText() };
    throw new Error("Не удалось выбрать причину 'other reasons'");
  }

  async function closeAnyStaleModals() {
    const staleReject = findRejectModal();
    if (staleReject) {
      const closeBtn = staleReject.querySelector('button[aria-label="Close"]');
      if (closeBtn) closeBtn.click();
      await waitFor(() => !findRejectModal(), 2500, 100);
    }
    const staleConfirm = findConfirmModal();
    if (staleConfirm) {
      const cancel = staleConfirm.querySelector('[data-testid="cancel-confirmation-button"]');
      if (cancel) cancel.click();
      await waitFor(() => !findConfirmModal(), 2500, 100);
    }
    await closeDialogAndWait(3000);
  }

  async function doConfirm(requestedId) {
    await closeAnyStaleModals();
    const card = await findCardAnywhere(requestedId);
    if (!card) throw new Error("Заявка с таким Payin ID не найдена ни на одной странице");

    const controls = [...card.querySelectorAll("button, a, [role='button']")];
    const cardConfirm = controls.find(b => {
      const txt = buttonText(b).trim();
      if (b.type === "submit") return false;
      const tid = b.getAttribute("data-testid") || "";
      if (/submit-confirmation-button|cancel-confirmation-button|confirm-rejection-button/i.test(tid)) return false;
      return /^confirm$|^подтвердить$/i.test(txt) || /confirm|подтверд/i.test(txt);
    });
    if (!cardConfirm || isDisabled(cardConfirm)) throw new Error("Кнопка Confirm недоступна");

    const mutationPromise = new Promise((resolve, reject) => {
      let finished = false;
      const finish = (fn, v) => {
        if (finished) return;
        finished = true;
        window.removeEventListener("message", onResult);
        clearTimeout(timer);
        fn(v);
      };
      const onResult = event => {
        if (event.source !== window || event.origin !== location.origin) return;
        const p = event.data;
        if (!p || p.source !== "FPM_FASTPAY_MUTATION_RESULT") return;
        const r = p.result || {};
        if (String(r.clientPayinId || "") !== requestedId) return;
        finish(resolve, r);
      };
      const timer = setTimeout(() => finish(reject, new Error("FastPay не вернул результат за 30 секунд")), 30000);
      window.addEventListener("message", onResult);
    });

    cardConfirm.click();
    const modalAppeared = await waitFor(() => {
      const m = findConfirmModal();
      return !!m && m.offsetWidth > 0;
    }, 6000, 100);
    if (!modalAppeared) throw new Error("Модалка подтверждения не появилась");

    let modal = null;
    const modalReady = await waitFor(() => {
      modal = findConfirmModal();
      if (!modal) return false;
      const amount = modal.querySelector('[data-testid="received-amount-field"]');
      const submit = modal.querySelector('[data-testid="submit-confirmation-button"]');
      const pb = modal.querySelector('[role="progressbar"]');
      if (!amount) return false;
      const val = String(amount.value || "").trim();
      if (!val || !/\d/.test(val)) return false;
      if (!submit || submit.disabled) return false;
      if (pb) return false;
      return true;
    }, 9000, 150);
    if (!modalReady) throw new Error("Модалка не готова");

    modal = findConfirmModal();
    const amountValue = String(modal.querySelector('[data-testid="received-amount-field"]').value || "").trim();
    const submit = modal.querySelector('[data-testid="submit-confirmation-button"]');
    if (!submit) throw new Error("Кнопка submit не найдена");
    submit.click();

    const mutationResult = await mutationPromise;
    if (mutationResult.isUpdated !== true) {
      throw new Error(mutationResult.error || "FastPay не подтвердил изменение");
    }
    return { ok: true, payinId: requestedId, amount: amountValue, result: mutationResult };
  }
  
  async function doDecline(requestedId) {
    await closeAnyStaleModals();
    const card = await findCardAnywhere(requestedId);
    if (!card) throw new Error("Заявка с таким Payin ID не найдена ни на одной странице");

    const rejectBtn = card.querySelector('button[data-testid="reject-payin-button"]');
    if (!rejectBtn || isDisabled(rejectBtn)) throw new Error("Кнопка Reject недоступна");

    const mutationPromise = new Promise((resolve, reject) => {
      let finished = false;
      const finish = (fn, v) => {
        if (finished) return;
        finished = true;
        window.removeEventListener("message", onResult);
        clearTimeout(timer);
        fn(v);
      };
      const onResult = event => {
        if (event.source !== window || event.origin !== location.origin) return;
        const p = event.data;
        if (!p || p.source !== "FPM_FASTPAY_MUTATION_RESULT") return;
        const r = p.result || {};
        if (String(r.clientPayinId || "") !== requestedId) return;
        finish(resolve, r);
      };
      const timer = setTimeout(() => finish(reject, new Error("FastPay не вернул результат за 40 секунд")), 40000);
      window.addEventListener("message", onResult);
    });

    rejectBtn.click();
    const modalAppeared = await waitFor(() => {
      const m = findRejectModal();
      return !!m && m.offsetWidth > 0;
    }, 6000, 100);
    if (!modalAppeared) throw new Error("Модалка Reject не появилась");

    await sleep(300);
    const modal = findRejectModal();
    if (!modal) throw new Error("Модалка Reject исчезла");

    // 1) Открыть дропдаун и выбрать «other reasons»
    const picked = await ensureOtherReasonSelected(modal);
    console.log("[FPM decline] reason:", picked.text);

    // 2) Дать PrimeNG перерисовать состояние кнопки
    await sleep(400);

    // 3) Финальная проверка перед submit
    if (!hasSelectedReason()) {
      throw new Error("Причина не выбрана перед submit — отмена");
    }

    const submit = await waitFor(() => {
      const b = modal.querySelector('[data-testid="confirm-rejection-button"]')
             || document.querySelector('[data-testid="confirm-rejection-button"]');
      return b && !b.disabled ? b : null;
    }, 6000, 150);
    if (!submit) throw new Error("Кнопка Confirm rejection не активна");

    // 4) Confirm rejection
    submit.click();

    const mutationResult = await mutationPromise;
    if (mutationResult.isUpdated !== true) {
      throw new Error(mutationResult.error || "FastPay не подтвердил отклонение");
    }
    return { ok: true, payinId: requestedId, reason: getSelectedReasonText(), result: mutationResult };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === "SCAN_NOW") { scan(); return; }

    if (msg.type === "CONFIRM_PAYIN" || msg.type === "DECLINE_PAYIN") {
      (async () => {
        const requestedId = String(msg.payinId || "").trim();
        if (!requestedId) throw new Error("Не передан Payin ID");
        if (!location.pathname.includes("/payins") || !reviewIsActive()) {
          throw new Error("Открой FastPay > Payins > Review в авторизованной вкладке");
        }
        if (busy) { const e = new Error("Идёт цикл сканирования"); e.code = "BUSY_SCAN"; throw e; }

        const gotLock = await acquireScanLock();
        if (!gotLock) {
          const e = new Error("Идёт сканирование в другой вкладке");
          e.code = "BUSY_SCAN";
          throw e;
        }
        startScanLockHeartbeat();
        busy = true;
        try {
          if (msg.type === "CONFIRM_PAYIN") {
            const r = await doConfirm(requestedId);
            sendResponse(r);
          } else {
            const r = await doDecline(requestedId);
            sendResponse(r);
          }
        } finally {
          busy = false;
          stopScanLockHeartbeat();
          await releaseScanLock();
        }
      })().catch(error => sendResponse({
        ok: false,
        code: error.code || undefined,
        error: String(error.message || error)
      }));
      return true;
    }
  });

  chrome.storage.local.get({ enabled: false }, s => { if (s.enabled) setTimeout(scan, 1800); });
  setInterval(() => { chrome.storage.local.get({ enabled: false }, s => { if (s.enabled) scan(); }); }, 30000);
  setInterval(cleanReceiptTried, 60 * 60 * 1000);
})();