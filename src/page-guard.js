(() => {
  if (window.__ppgNetworkGuardInstalled) return;
  window.__ppgNetworkGuardInstalled = true;

  const REQ = "ppg-network-check-request";
  const RES = "ppg-network-check-response";
  const DBG = "ppg-network-debug";
  const NETWORK_CHECK_TIMEOUT_MS = 190000;

  function emitDebug(stage, detail) {
    window.dispatchEvent(
      new CustomEvent(DBG, {
        detail: {
          stage,
          ...(detail || {})
        }
      })
    );
  }

  function parseBody(rawBody) {
    if (!rawBody || typeof rawBody !== "string") return null;
    const trimmed = rawBody.trim();
    if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  function hasPromptShape(value, depth = 0) {
    if (!value || depth > 5) return false;

    if (typeof value === "string") return false;

    if (Array.isArray(value)) {
      return value.some((item) => hasPromptShape(item, depth + 1));
    }

    if (typeof value !== "object") return false;

    const keys = Object.keys(value).map((k) => k.toLowerCase());
    const directKeys = ["prompt", "messages", "message", "input", "contents", "query", "text"];
    if (keys.some((k) => directKeys.includes(k))) return true;

    for (const nested of Object.values(value)) {
      if (hasPromptShape(nested, depth + 1)) return true;
    }
    return false;
  }

  function bodyLooksLikePromptPayload(rawBody) {
    const parsed = parseBody(rawBody);
    if (parsed) return hasPromptShape(parsed);
    return /"?(prompt|messages?|input|content|query|text)"?\s*[:=]/i.test(String(rawBody));
  }

  function shouldCheck(url, method, rawBody) {
    if (method !== "POST") return false;
    if (!rawBody || !bodyLooksLikePromptPayload(rawBody)) return false;
    if (!url) return true;

    let parsedUrl = null;
    try {
      parsedUrl = new URL(url, window.location.origin);
    } catch {}
    const pathname = (parsedUrl?.pathname || String(url)).toLowerCase();

    const strongPathSignal =
      pathname.includes("/backend-api/") ||
      pathname.includes("/backend-anon/") ||
      pathname.includes("/v1/responses") ||
      pathname.includes("/v1/chat/completions") ||
      pathname.includes("/conversation") ||
      pathname.includes("/messages") ||
      pathname.includes("/completions");
    if (strongPathSignal) return true;

    return pathname.includes("/api/");
  }

  function requestCheck(text, meta) {
    return new Promise((resolve) => {
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
      let done = false;
      const timeout = setTimeout(() => {
        if (done) return;
        done = true;
        window.removeEventListener(RES, onResponse, true);
        emitDebug("network-timeout", { id, ...meta });
        resolve(false);
      }, NETWORK_CHECK_TIMEOUT_MS);

      function onResponse(event) {
        if (event?.detail?.id !== id) return;
        if (done) return;
        done = true;
        clearTimeout(timeout);
        window.removeEventListener(RES, onResponse, true);
        resolve(Boolean(event?.detail?.allow));
      }

      window.addEventListener(RES, onResponse, true);
      window.dispatchEvent(new CustomEvent(REQ, { detail: { id, text, ...meta } }));
    });
  }

  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const input = args[0];
    const init = args[1];
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const requestObj = input && typeof input === "object" && typeof input.clone === "function" ? input : null;
    const method =
      String((init && init.method) || (requestObj && requestObj.method) || "GET").trim().toUpperCase();

    let rawBody = "";
    if (init && typeof init.body === "string") {
      rawBody = init.body;
    } else if (requestObj) {
      try {
        rawBody = await requestObj.clone().text();
      } catch {}
    }

    const candidate = shouldCheck(url, method, rawBody);
    if (candidate) {
      emitDebug("network-candidate", { method, url });
      const allow = await requestCheck(rawBody, { method, url });
      if (!allow) throw new Error("Blocked by PromtWasher");
      emitDebug("network-allowed", { method, url });
    } else if (method === "POST") {
      emitDebug("network-skipped", { method, url });
    }

    return originalFetch.apply(this, args);
  };
})();
