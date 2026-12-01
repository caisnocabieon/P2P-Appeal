(() => {
  if (window.__fpmMainHook) return;
  window.__fpmMainHook = true;

  const BROAD_RE = /\/files\/([^\/\s"'<>`]+)\.pdf/i;
  const STORAGE_KEY = "__fpm_pdf_cache_v1";
  const CONTEXT_TTL = 10000;   // контекст живёт 10с
  const RES_FRESH = 3000;      // ресурсы старше 3с игнорируются

  let activeReceiptPayinId = "";
  let activeReceiptAt = 0;

  const clearContext = (reason) => {
    if (activeReceiptPayinId) {
      console.log("[FPM main] context cleared:", activeReceiptPayinId, "→", reason || "");
    }
    activeReceiptPayinId = "";
    activeReceiptAt = 0;
  };

  // URL уже сохранён под другим payinId? Тогда не перезаписывать.
  const isUrlUsed = (url, byPayinId) => {
    try {
      const map = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") || {};
      for (const [pid, u] of Object.entries(map)) {
        if (u === url && String(pid) !== String(byPayinId)) return true;
      }
      return false;
    } catch { return false; }
  };

  const isUrlUsedBySame = (url, payinId) => {
    try {
      const map = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") || {};
      return map[payinId] === url;
    } catch { return false; }
  };

  window.addEventListener("message", event => {
    if (event.source !== window || event.origin !== location.origin) return;
    const msg = event.data;
    if (!msg || msg.source !== "FPM_RECEIPT_CONTEXT") return;
    const id = String(msg.payinId || "").trim();
    if (!id) { clearContext("explicit"); return; }
    activeReceiptPayinId = id;
    activeReceiptAt = Date.now();
    console.log("[FPM main] context set →", id);
  });

  const savePdf = (payinId, url) => {
    if (!payinId || !url) return false;
    try {
      const map = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") || {};
      if (map[payinId] === url) return true;
      map[payinId] = url;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
      console.log("[FPM main] cached", payinId, "→", url.slice(0, 120));
      return true;
    } catch (e) {
      console.warn("[FPM main] savePdf error", e);
      return false;
    }
  };

  const grab = raw => {
    const m = String(raw || "").match(BROAD_RE);
    if (!m) return;
    if (!activeReceiptPayinId) return;
    if ((Date.now() - activeReceiptAt) > CONTEXT_TTL) {
      clearContext("expired");
      return;
    }
    const payinId = activeReceiptPayinId;
    const url = (() => { try { return new URL(raw, location.origin).href; } catch { return ""; } })();
    if (!url) return;

    // ГЛАВНЫЙ ФИКС: URL уже привязан к другой карточке — не перезаписывать
    if (isUrlUsed(url, payinId)) {
      console.log("[FPM main] url already used by other payinId, skip");
      clearContext("used-by-other");
      return;
    }

    if (isUrlUsedBySame(url, payinId)) {
      clearContext("already-saved");
      return;
    }

    if (savePdf(payinId, url)) clearContext("saved");
  };

  const scanResources = () => {
    try {
      const perfStart = performance.timeOrigin || (Date.now() - performance.now());
      const now = Date.now();
      for (const e of performance.getEntriesByType("resource")) {
        if (!BROAD_RE.test(e.name)) continue;
        const wallTime = perfStart + e.startTime;
        if ((now - wallTime) > RES_FRESH) continue; // только очень свежие
        grab(e.name);
      }
    } catch {}
  };

  const origFetch = window.fetch;
  window.fetch = function(input) {
    const url = typeof input === "string" ? input : input?.url || "";
    if (BROAD_RE.test(url)) grab(url);
    return origFetch.apply(this, arguments);
  };

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(m, url) {
    this.__fpmRequestUrl = String(url || "");
    if (BROAD_RE.test(url)) grab(url);
    return origOpen.apply(this, arguments);
  };

  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function(body) {
    let isStatusMutation = false;
    try {
      const raw = typeof body === "string" ? body : "";
      isStatusMutation = raw.includes("changeClientPayinStatus");
    } catch {}
    if (isStatusMutation) {
      this.addEventListener("load", () => {
        try {
          const parsed = JSON.parse(this.responseText);
          const result = parsed?.data?.updateClientPayinStatusBySupport;
          if (result) {
            window.postMessage({
              source: "FPM_FASTPAY_MUTATION_RESULT",
              result: {
                clientPayinId: String(result.clientPayinId || ""),
                isUpdated: result.isUpdated === true,
                error: result.error == null ? null : String(result.error)
              }
            }, location.origin);
          }
        } catch (e) {
          window.postMessage({
            source: "FPM_FASTPAY_MUTATION_RESULT",
            result: { clientPayinId: "", isUpdated: false, error: "Не удалось прочитать ответ FastPay" }
          }, location.origin);
        }
      }, { once: true });
    }
    return origSend.apply(this, arguments);
  };

  const origWindowOpen = window.open;
  window.open = function(u) {
    if (typeof u === "string" && BROAD_RE.test(u)) grab(u);
    return origWindowOpen.apply(this, arguments);
  };

  setInterval(scanResources, 2000);
  document.addEventListener("DOMContentLoaded", scanResources);
  document.addEventListener("click", () => setTimeout(scanResources, 500), true);
  document.addEventListener("click", () => setTimeout(scanResources, 2000), true);

  console.log("[FPM main] hook installed");
})();