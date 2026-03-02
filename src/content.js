const EXT = globalThis.browser ?? globalThis.chrome;

const STATE = {
  activeElement: null,
  panel: null,
  badge: null,
  debugPanel: null,
  debugLines: [],
  busy: false,
  bypassClick: false,
  bypassEnter: false,
  bypassSubmit: false,
  networkGuardInstalled: false,
  sendIntentUntil: 0,
  allowProgrammaticInputWrite: false,
  pendingRecheckText: "",
  lastSafeText: "",
  uiApprovedBypassUntil: 0,
  uiApprovedBypassRemaining: 0
};

const HIGHLIGHT_KEY = "ppg-sensitive-highlight";
const NETWORK_CHECK_REQUEST_EVENT = "ppg-network-check-request";
const NETWORK_CHECK_RESPONSE_EVENT = "ppg-network-check-response";
const NETWORK_DEBUG_EVENT = "ppg-network-debug";
const DEBUG_MAX_LINES = 14;
const DEBUG_ENABLED = false;
const ENABLE_NETWORK_GUARD = true;
const UI_APPROVED_BYPASS_WINDOW_MS = 12000;
const UI_APPROVED_BYPASS_MAX_REQUESTS = 3;
const MODEL_REQUIRED_TITLE = "Choose model first";
const MODEL_REQUIRED_MESSAGE = "Select and test a model in extension popup.";

function armSendIntent(windowMs = 8000) {
  STATE.sendIntentUntil = Date.now() + windowMs;
}

function isCandidateInput(el) {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement && el.type === "text") return true;
  if (el.isContentEditable) return true;
  if (el.getAttribute?.("role") === "textbox") return true;
  return false;
}

function resolveCandidateInput(target) {
  if (!target) return null;
  const node = target instanceof Node ? target : null;
  const element = node instanceof Element ? node : node?.parentElement;
  if (!element) return null;
  if (isCandidateInput(element)) return element;
  const closest = element.closest("textarea,input[type='text'],[contenteditable],[role='textbox']");
  return isCandidateInput(closest) ? closest : null;
}

function getDeepActiveElement(root = document) {
  let active = root?.activeElement || null;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

function listCandidateInputs(scope = document) {
  const nodes = scope.querySelectorAll("textarea,input[type='text'],[contenteditable],[role='textbox']");
  return [...nodes].filter((el) => isCandidateInput(el));
}

function isVisibleElement(el) {
  if (!(el instanceof Element)) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function findLikelyPromptInput() {
  const candidates = listCandidateInputs();
  return rankInputCandidates(candidates) || null;
}

function resolveTextCarrier(el) {
  if (!el) return null;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement || el.isContentEditable) {
    return el;
  }
  if (el.getAttribute?.("role") === "textbox") {
    const nested = el.querySelector?.("textarea,input[type='text'],[contenteditable],[role='textbox']");
    if (nested && nested !== el) {
      return resolveTextCarrier(nested) || nested;
    }
    return el;
  }
  return null;
}

function getDistanceScore(anchor, candidate) {
  if (!(anchor instanceof Element) || !(candidate instanceof Element)) return 0;
  const a = anchor.getBoundingClientRect();
  const b = candidate.getBoundingClientRect();
  const ax = a.left + a.width / 2;
  const ay = a.top + a.height / 2;
  const bx = b.left + b.width / 2;
  const by = b.top + b.height / 2;
  const dist = Math.hypot(ax - bx, ay - by);
  return Math.max(0, 450 - Math.min(450, dist));
}

function rankInputCandidates(candidates, anchor = null) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  const unique = [...new Set(candidates.filter(Boolean))];
  if (!unique.length) return null;
  const deepActive = resolveCandidateInput(getDeepActiveElement());

  const ranked = unique
    .map((el) => {
      const textLen = readText(el).trim().length;
      const visible = isVisibleElement(el) ? 200 : -200;
      const activeBoost = el === STATE.activeElement ? 700 : 0;
      const deepActiveBoost = el === deepActive ? 500 : 0;
      const nonEmptyBoost = textLen > 0 ? Math.min(400, textLen * 2) : 0;
      const distanceBoost = getDistanceScore(anchor, el);
      return { el, score: visible + activeBoost + deepActiveBoost + nonEmptyBoost + distanceBoost };
    })
    .sort((a, b) => b.score - a.score);

  return ranked[0]?.el || null;
}

function readText(el) {
  const carrier = resolveTextCarrier(el);
  if (!carrier) return "";
  if (carrier instanceof HTMLTextAreaElement || carrier instanceof HTMLInputElement) return carrier.value || "";
  if (carrier.isContentEditable) return carrier.textContent || "";
  if (carrier.getAttribute?.("role") === "textbox") return carrier.textContent || carrier.innerText || "";
  return "";
}

function writeText(el, text) {
  if (!STATE.allowProgrammaticInputWrite) return;
  const carrier = resolveTextCarrier(el) || el;
  if (carrier instanceof HTMLTextAreaElement || carrier instanceof HTMLInputElement) {
    carrier.value = text;
  } else if (carrier?.isContentEditable || carrier?.getAttribute?.("role") === "textbox") {
    carrier.textContent = text;
  }
  carrier.dispatchEvent(new Event("input", { bubbles: true }));
}

function escapeHtml(text) {
  return String(text || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function ensurePanel() {
  if (STATE.panel && document.contains(STATE.panel)) return STATE.panel;
  const root = document.body || document.documentElement;
  if (!root) return null;
  const panel = document.createElement("div");
  panel.className = "ppg-action-panel hidden";
  root.appendChild(panel);
  STATE.panel = panel;
  return panel;
}

function hidePanel() {
  const panel = ensurePanel();
  if (panel) panel.classList.add("hidden");
}

function approveUiBypass() {
  STATE.uiApprovedBypassUntil = Date.now() + UI_APPROVED_BYPASS_WINDOW_MS;
  STATE.uiApprovedBypassRemaining = UI_APPROVED_BYPASS_MAX_REQUESTS;
}

function approveUiBypassOnce() {
  STATE.uiApprovedBypassUntil = Date.now() + UI_APPROVED_BYPASS_WINDOW_MS;
  STATE.uiApprovedBypassRemaining = 1;
}

function consumeUiBypassOnce() {
  STATE.uiApprovedBypassRemaining = Math.max(0, STATE.uiApprovedBypassRemaining - 1);
  if (STATE.uiApprovedBypassRemaining === 0) STATE.uiApprovedBypassUntil = 0;
}

function emitNetworkDecision(id, allow) {
  window.dispatchEvent(
    new CustomEvent(NETWORK_CHECK_RESPONSE_EVENT, {
      detail: { id, allow: Boolean(allow) }
    })
  );
}

function positionNear(el, node) {
  const rect = el.getBoundingClientRect();
  node.style.top = `${window.scrollY + rect.bottom + 8}px`;
  node.style.left = `${window.scrollX + rect.left}px`;
  node.style.width = `${Math.min(420, Math.max(280, Math.round(rect.width * 0.6)))}px`;
}

function ensureBadge() {
  if (STATE.badge && document.contains(STATE.badge)) return STATE.badge;
  const root = document.body || document.documentElement;
  if (!root) return null;
  const badge = document.createElement("div");
  badge.className = "ppg-check-badge hidden";
  badge.innerHTML = `
    <span class="ppg-check-dot" aria-hidden="true"></span>
    <span>Running local privacy check</span>
  `;
  root.appendChild(badge);
  STATE.badge = badge;
  return badge;
}

function ensureDebugPanel() {
  if (!DEBUG_ENABLED) return null;
  if (STATE.debugPanel && document.contains(STATE.debugPanel)) return STATE.debugPanel;
  const root = document.body || document.documentElement;
  if (!root) return null;
  const panel = document.createElement("div");
  panel.className = "ppg-debug-panel";
  panel.innerHTML = `<div class="ppg-debug-title">PromtWasher Debug</div><pre class="ppg-debug-log"></pre>`;
  root.appendChild(panel);
  STATE.debugPanel = panel;
  return panel;
}

function addDebugLine(message) {
  if (!DEBUG_ENABLED) return;
  const panel = ensureDebugPanel();
  if (!panel) return;
  const log = panel.querySelector(".ppg-debug-log");
  if (!log) return;
  const stamp = new Date().toLocaleTimeString();
  STATE.debugLines.push(`[${stamp}] ${message}`);
  if (STATE.debugLines.length > DEBUG_MAX_LINES) {
    STATE.debugLines = STATE.debugLines.slice(-DEBUG_MAX_LINES);
  }
  log.textContent = STATE.debugLines.join("\n");
}

function removeDebugPanels() {
  const panels = document.querySelectorAll(".ppg-debug-panel");
  for (const panel of panels) panel.remove();
  STATE.debugPanel = null;
}

function setBusy(el, busy, sendButton) {
  STATE.busy = busy;
  const badge = ensureBadge();
  if (!badge) return;
  if (busy) {
    badge.classList.remove("hidden");
    positionNear(el, badge);
    if (sendButton && !sendButton.disabled) {
      sendButton.dataset.ppgDisabled = "1";
      sendButton.disabled = true;
      sendButton.classList.add("ppg-send-busy");
    }
    el.classList.add("ppg-send-busy-input");
  } else {
    badge.classList.add("hidden");
    if (sendButton && sendButton.dataset.ppgDisabled === "1") {
      sendButton.disabled = false;
      delete sendButton.dataset.ppgDisabled;
    }
    if (sendButton) sendButton.classList.remove("ppg-send-busy");
    el.classList.remove("ppg-send-busy-input");
  }
}

function findSendButtonForInput(inputEl) {
  const root = inputEl.closest("form") || inputEl.parentElement;
  if (!root) return null;
  const candidates = [...root.querySelectorAll("button,[role='button']")];
  return candidates.find(isSendButton) || null;
}

function isSendButton(el) {
  if (!(el instanceof Element)) return false;
  const text =
    `${el.getAttribute("aria-label") || ""} ${el.getAttribute("data-testid") || ""} ` +
    `${el.getAttribute("name") || ""} ${el.textContent || ""}`.toLowerCase();
  if (el.matches("button[type='submit']")) return true;
  if (
    text.includes("send") ||
    text.includes("submit") ||
    text.includes("up-arrow") ||
    text.includes("arrow-up") ||
    text.includes("paper-plane")
  ) {
    return true;
  }
  return false;
}

async function requestRedaction(text) {
  const response = await EXT.runtime.sendMessage({
    type: "REDACT_PROMPT",
    text,
    host: location.hostname
  });
  if (!response?.ok) {
    throw new Error(response?.error || "Redaction failed.");
  }
  const redacted = String(response?.result?.redactedPrompt || "");
  if (!redacted) {
    throw new Error("Redaction returned empty prompt.");
  }
  return redacted;
}

function clearSensitiveHighlight() {
  if (window.CSS?.highlights) {
    window.CSS.highlights.delete(HIGHLIGHT_KEY);
  }
}

function collectTextNodes(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let total = 0;
  let n;
  while ((n = walker.nextNode())) {
    const text = n.nodeValue || "";
    if (!text) continue;
    nodes.push({ node: n, start: total, end: total + text.length, text });
    total += text.length;
  }
  return { nodes, fullText: nodes.map((x) => x.text).join("") };
}

function highlightSensitiveInInput(el, findings) {
  clearSensitiveHighlight();
  if (!el?.isContentEditable || !window.CSS?.highlights || typeof window.Highlight !== "function") return;

  const snippets = [...new Set((findings || []).map((f) => String(f?.text || "").trim()).filter(Boolean))];
  if (!snippets.length) return;

  const { nodes, fullText } = collectTextNodes(el);
  if (!nodes.length || !fullText) return;

  const ranges = [];
  for (const snippet of snippets) {
    let startFrom = 0;
    while (true) {
      const idx = fullText.indexOf(snippet, startFrom);
      if (idx < 0) break;
      const end = idx + snippet.length;

      let startNodeInfo = null;
      let endNodeInfo = null;
      for (const info of nodes) {
        if (!startNodeInfo && idx >= info.start && idx < info.end) startNodeInfo = info;
        if (!endNodeInfo && end > info.start && end <= info.end) endNodeInfo = info;
        if (startNodeInfo && endNodeInfo) break;
      }

      if (startNodeInfo && endNodeInfo) {
        const range = new Range();
        range.setStart(startNodeInfo.node, idx - startNodeInfo.start);
        range.setEnd(endNodeInfo.node, end - endNodeInfo.start);
        ranges.push(range);
      }

      startFrom = idx + snippet.length;
    }
  }

  if (ranges.length) {
    const highlight = new Highlight(...ranges);
    window.CSS.highlights.set(HIGHLIGHT_KEY, highlight);
  }
}

function renderSensitiveWarning(el, findings, redactedPrompt, sendButton = null) {
  const panel = ensurePanel();
  if (!panel) return;
  const note = "Sensitive data detected";

  panel.innerHTML = `
    <div class="ppg-warning-row">
      <span class="ppg-warning-text">${escapeHtml(note)}</span>
      <div class="ppg-warning-actions">
        <button type="button" class="ppg-btn ppg-btn-tiny" data-ppg-action="send-once">Send once</button>
        <button type="button" class="ppg-btn ppg-btn-primary ppg-btn-tiny" data-ppg-action="replace">Replace</button>
      </div>
    </div>
  `;

  panel.classList.remove("hidden");
  positionNear(el, panel);

  const runRedaction = async (button) => {
    if (!(button instanceof HTMLButtonElement)) return;
    const originalLabel = button.textContent || "Replace";
    const actionButtons = panel.querySelectorAll("[data-ppg-action]");
    panel.classList.add("ppg-replacing");
    button.classList.add("ppg-btn-loading");
    button.disabled = true;
    actionButtons.forEach((node) => {
      if (node !== button && node instanceof HTMLButtonElement) node.disabled = true;
    });
    button.textContent = "Replacing...";

    try {
      const sourceText = readText(el);
      const updated =
        typeof redactedPrompt === "string" && redactedPrompt && redactedPrompt !== sourceText
          ? redactedPrompt
          : await requestRedaction(sourceText);
      STATE.allowProgrammaticInputWrite = true;
      writeText(el, updated);
      STATE.pendingRecheckText = String(updated || "").trim();
      clearSensitiveHighlight();
      el.classList.remove("ppg-sensitive-input");
      addDebugLine("redaction applied (pending recheck)");
      hidePanel();
    } catch (error) {
      addDebugLine(`redaction failed: ${error instanceof Error ? error.message : String(error)}`);
      button.disabled = false;
      button.textContent = originalLabel;
      button.classList.remove("ppg-btn-loading");
      panel.classList.remove("ppg-replacing");
      actionButtons.forEach((node) => {
        if (node instanceof HTMLButtonElement) node.disabled = false;
      });
    } finally {
      STATE.allowProgrammaticInputWrite = false;
    }
  };

  panel.querySelector("[data-ppg-action='replace']")?.addEventListener("click", async (event) => {
    const button = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null;
    await runRedaction(button);
  });

  panel.querySelector("[data-ppg-action='send-once']")?.addEventListener("click", () => {
    const currentText = readText(el).trim();
    if (currentText) {
      STATE.lastSafeText = currentText;
    }
    approveUiBypassOnce();
    clearSensitiveHighlight();
    el.classList.remove("ppg-sensitive-input");
    performNativeSend(el, sendButton || findSendButtonForInput(el));
  });
}

function renderInfoPopup(el, title, message) {
  const panel = ensurePanel();
  panel.innerHTML = `
    <div class="ppg-action-title">${escapeHtml(title)}</div>
    <div class="ppg-action-note">${escapeHtml(message)}</div>
    <div class="ppg-action-row">
      <button type="button" class="ppg-btn" data-ppg-action="close">Close</button>
    </div>
  `;
  panel.classList.remove("hidden");
  positionNear(el, panel);
  panel.querySelector("[data-ppg-action='close']")?.addEventListener("click", () => hidePanel());
}

function findBestInputForButton(button) {
  const form = button.closest("form");
  const localCandidates = [];
  if (form) {
    localCandidates.push(...listCandidateInputs(form));
  }

  const nearbyRoot = button.closest("main,section,article,div");
  if (nearbyRoot) {
    localCandidates.push(...listCandidateInputs(nearbyRoot));
  }

  const bestLocal = rankInputCandidates(localCandidates, button);
  if (isCandidateInput(bestLocal)) return bestLocal;

  if (isCandidateInput(STATE.activeElement) && readText(STATE.activeElement).trim()) return STATE.activeElement;

  const deepActive = resolveCandidateInput(getDeepActiveElement());
  if (isCandidateInput(deepActive)) return deepActive;

  return findLikelyPromptInput();
}

function findBestInputForForm(formEl) {
  if (!(formEl instanceof Element)) return null;
  const local = rankInputCandidates(listCandidateInputs(formEl), formEl);
  if (isCandidateInput(local)) return local;
  return findBestInputForButton(formEl);
}

function performNativeSend(inputEl, sendButton) {
  hidePanel();
  clearSensitiveHighlight();

  if (sendButton) {
    STATE.bypassClick = true;
    STATE.bypassSubmit = true;
    sendButton.click();
    setTimeout(() => {
      STATE.bypassClick = false;
      STATE.bypassSubmit = false;
    }, 0);
    return;
  }

  const fallback = findSendButtonForInput(inputEl);
  if (fallback) {
    STATE.bypassClick = true;
    STATE.bypassSubmit = true;
    fallback.click();
    setTimeout(() => {
      STATE.bypassClick = false;
      STATE.bypassSubmit = false;
    }, 0);
  }
}

async function runSendGuard(inputEl, sendButton) {
  if (STATE.busy || !isCandidateInput(inputEl)) return;
  const text = readText(inputEl).trim();
  addDebugLine(`ui-check start len=${text.length}`);
  if (text && STATE.pendingRecheckText && text === STATE.pendingRecheckText) {
    addDebugLine("ui-check skipped (post-replace immediate send)");
    STATE.pendingRecheckText = "";
    STATE.lastSafeText = text;
    approveUiBypass();
    inputEl.classList.remove("ppg-sensitive-input");
    performNativeSend(inputEl, sendButton);
    return;
  }
  if (text && !STATE.pendingRecheckText && STATE.lastSafeText && text === STATE.lastSafeText) {
    addDebugLine("ui-check cached allow");
    performNativeSend(inputEl, sendButton);
    return;
  }
  if (!text) {
    addDebugLine("ui-check empty -> allow");
    performNativeSend(inputEl, sendButton);
    return;
  }

  setBusy(inputEl, true, sendButton);

  let response;
  try {
    response = await EXT.runtime.sendMessage({
      type: "ANALYZE_PROMPT",
      text,
      host: location.hostname
    });
  } catch {
    addDebugLine("ui-check runtime message failed");
    setBusy(inputEl, false, sendButton);
    return;
  }

  setBusy(inputEl, false, sendButton);

  if (!response?.ok) {
    addDebugLine(`ui-check failed: ${response?.error || "unknown_error"}`);
    return;
  }
  if (response?.skipped) {
    addDebugLine(`ui-check skipped: ${response.reason}`);
    if (response.reason === "no_model_selected") {
      renderInfoPopup(inputEl, MODEL_REQUIRED_TITLE, MODEL_REQUIRED_MESSAGE);
      return;
    }
    if (
      response.reason === "too_short" ||
      response.reason === "disabled_host" ||
      response.reason === "extension_disabled"
    ) {
      STATE.lastSafeText = text;
      performNativeSend(inputEl, sendButton);
    }
    return;
  }

  const result = response.result || { hasSensitive: false, findings: [], redactedPrompt: "" };
  if (result.hasSensitive) {
    addDebugLine(`ui-check blocked findings=${Array.isArray(result.findings) ? result.findings.length : 0}`);
    if (STATE.lastSafeText === text) STATE.lastSafeText = "";
    const findings = Array.isArray(result.findings) ? result.findings : [];
    if (STATE.pendingRecheckText && STATE.pendingRecheckText === text && findings.length === 0) {
      addDebugLine("ui-check override allow (post-redaction, no findings)");
      STATE.pendingRecheckText = "";
      STATE.lastSafeText = text;
      approveUiBypass();
      inputEl.classList.remove("ppg-sensitive-input");
      performNativeSend(inputEl, sendButton);
      return;
    }
    if (findings.length) highlightSensitiveInInput(inputEl, findings);
    renderSensitiveWarning(inputEl, findings, result.redactedPrompt, sendButton);
    inputEl.classList.add("ppg-sensitive-input");
    return;
  }

  addDebugLine("ui-check allow");
  STATE.lastSafeText = text;
  approveUiBypass();
  addDebugLine(`ui-bypass armed requests=${STATE.uiApprovedBypassRemaining}`);
  if (STATE.pendingRecheckText && STATE.pendingRecheckText === text) {
    addDebugLine("pending recheck completed");
  }
  STATE.pendingRecheckText = "";
  inputEl.classList.remove("ppg-sensitive-input");
  performNativeSend(inputEl, sendButton);
}

async function analyzeText(text) {
  try {
    const response = await EXT.runtime.sendMessage({
      type: "ANALYZE_PROMPT",
      text,
      host: location.hostname
    });
    if (!response?.ok) {
      addDebugLine(`network-check analyze_error: ${response?.error || "unknown_error"}`);
      return { allow: false, reason: "analyze_error" };
    }
    if (response?.skipped) {
      addDebugLine(`network-check skipped: ${response.reason}`);
      if (response.reason === "no_model_selected") return { allow: false, reason: "no_model_selected" };
      if (response.reason === "extension_disabled") return { allow: true, reason: "extension_disabled" };
      return { allow: true, reason: response.reason || "skipped" };
    }
    const result = response.result || { hasSensitive: false, findings: [], redactedPrompt: "" };
    if (result.hasSensitive) {
      addDebugLine(`network-check blocked findings=${Array.isArray(result.findings) ? result.findings.length : 0}`);
      return { allow: false, reason: "sensitive", result };
    }
    addDebugLine("network-check allow");
    return { allow: true, reason: "clean", result };
  } catch {
    addDebugLine("network-check extension_error");
    return { allow: false, reason: "extension_error" };
  }
}

function collectTextFragments(value, out, depth = 0) {
  if (depth > 6 || value == null) return;

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) collectTextFragments(item, out, depth + 1);
    return;
  }

  if (typeof value !== "object") return;

  if (typeof value.text === "string") collectTextFragments(value.text, out, depth + 1);
  if (typeof value.prompt === "string") collectTextFragments(value.prompt, out, depth + 1);
  if (typeof value.input === "string") collectTextFragments(value.input, out, depth + 1);
  if (typeof value.content === "string") collectTextFragments(value.content, out, depth + 1);
  if (Array.isArray(value.content)) collectTextFragments(value.content, out, depth + 1);
  if (Array.isArray(value.parts)) collectTextFragments(value.parts, out, depth + 1);
  if (Array.isArray(value.input)) collectTextFragments(value.input, out, depth + 1);
}

function extractPromptFromPayload(payload) {
  if (!payload || typeof payload !== "object") return "";

  if (typeof payload.prompt === "string") return payload.prompt;
  if (typeof payload.input === "string") return payload.input;
  if (Array.isArray(payload.input)) {
    const texts = [];
    collectTextFragments(payload.input, texts);
    if (texts.length) return texts.join("\n");
  }

  if (Array.isArray(payload.messages) && payload.messages.length) {
    const lastUser = [...payload.messages].reverse().find((m) => {
      const role = String(m?.author?.role || m?.role || "").toLowerCase();
      return role === "user";
    });
    if (!lastUser) return "";

    const texts = [];
    collectTextFragments(lastUser?.content, texts);
    if (!texts.length) collectTextFragments(lastUser, texts);
    if (texts.length) return texts.join("\n");
  }

  const fallbackTexts = [];
  collectTextFragments(payload, fallbackTexts);
  if (fallbackTexts.length) return fallbackTexts.join("\n");

  return "";
}

function installPageNetworkGuard() {
  if (!ENABLE_NETWORK_GUARD) return;
  if (STATE.networkGuardInstalled) {
    return;
  }
  STATE.networkGuardInstalled = true;

  const script = document.createElement("script");
  script.dataset.ppgInjected = "1";
  script.src = EXT.runtime.getURL("src/page-guard.js");
  script.async = false;

  const mount = () => document.documentElement || document.head || document.body;
  const target = mount();
  if (target) {
    target.appendChild(script);
    script.addEventListener("load", () => script.remove(), { once: true });
    script.addEventListener("error", () => script.remove(), { once: true });
    addDebugLine("page-guard injected");
    return;
  }

  let tries = 0;
  const timer = setInterval(() => {
    const lateTarget = mount();
    tries += 1;
    if (!lateTarget) {
      if (tries > 40) clearInterval(timer);
      return;
    }
    lateTarget.appendChild(script);
    script.addEventListener("load", () => script.remove(), { once: true });
    script.addEventListener("error", () => script.remove(), { once: true });
    addDebugLine("page-guard injected (delayed)");
    clearInterval(timer);
  }, 25);
}

if (ENABLE_NETWORK_GUARD) {
  window.addEventListener(
    NETWORK_CHECK_REQUEST_EVENT,
    async (event) => {
      const detail = event?.detail || {};
      const id = detail.id;
      if (!id) return;
      if (Date.now() > STATE.sendIntentUntil) {
        emitNetworkDecision(id, true);
        return;
      }
      addDebugLine(`network event received method=${detail.method || "?"}`);

      let rawText = "";
      if (typeof detail.text === "string") {
        try {
          const payload = JSON.parse(detail.text);
          rawText = extractPromptFromPayload(payload);
        } catch {
          rawText = detail.text;
        }
      }

      const fallback =
        readText(STATE.activeElement) ||
        readText(resolveCandidateInput(getDeepActiveElement())) ||
        readText(findLikelyPromptInput());
      const textToCheck = (rawText || fallback || "").trim();
      if (
        STATE.uiApprovedBypassRemaining > 0 &&
        Date.now() <= STATE.uiApprovedBypassUntil
      ) {
        addDebugLine("network skip (already ui-approved)");
        consumeUiBypassOnce();
        addDebugLine(`ui-bypass remaining=${STATE.uiApprovedBypassRemaining}`);
        emitNetworkDecision(id, true);
        return;
      }
      addDebugLine(`network text len=${textToCheck.length}`);
      const verdict = textToCheck ? await analyzeText(textToCheck) : { allow: true, reason: "empty_payload" };
      addDebugLine(`network verdict allow=${Boolean(verdict.allow)} reason=${verdict.reason || "-"}`);

      if (!verdict.allow) {
        if (verdict.reason === "no_model_selected" && STATE.activeElement) {
          renderInfoPopup(STATE.activeElement, MODEL_REQUIRED_TITLE, MODEL_REQUIRED_MESSAGE);
        }
        if (verdict.reason === "sensitive" && STATE.activeElement) {
          const findings = Array.isArray(verdict?.result?.findings) ? verdict.result.findings : [];
          if (findings.length) highlightSensitiveInInput(STATE.activeElement, findings);
          renderSensitiveWarning(STATE.activeElement, findings, verdict?.result?.redactedPrompt);
          STATE.activeElement.classList.add("ppg-sensitive-input");
        }
      }

      emitNetworkDecision(id, verdict.allow);
    },
    true
  );

  window.addEventListener(
    NETWORK_DEBUG_EVENT,
    (event) => {
      const detail = event?.detail || {};
      const stage = detail.stage || "unknown";
      const method = detail.method ? String(detail.method).toUpperCase() : "?";
      const url = detail.url ? String(detail.url) : "";
      if (url) {
        addDebugLine(`${stage} ${method} ${url.slice(0, 110)}`);
        return;
      }
      addDebugLine(stage);
    },
    true
  );
}

function onFocusIn(event) {
  const el = resolveCandidateInput(event.target);
  if (el) STATE.activeElement = el;
}

function onInputLike(event) {
  const el = resolveCandidateInput(event.target) || resolveCandidateInput(getDeepActiveElement());
  if (el) STATE.activeElement = el;
  if (!STATE.allowProgrammaticInputWrite) {
    STATE.pendingRecheckText = "";
  }
  STATE.lastSafeText = "";
  STATE.uiApprovedBypassUntil = 0;
  STATE.uiApprovedBypassRemaining = 0;
}

function onKeyDown(event) {
  if (event.defaultPrevented || STATE.bypassEnter) return;
  const el = resolveCandidateInput(event.target);
  if (!isCandidateInput(el)) return;

  if (event.key === "Escape") {
    hidePanel();
    clearSensitiveHighlight();
    return;
  }

  if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;

  const sendButton = findSendButtonForInput(el);
  armSendIntent();
  event.preventDefault();
  event.stopImmediatePropagation();
  runSendGuard(el, sendButton);
}

function onClick(event) {
  if (event.defaultPrevented || STATE.bypassClick) return;
  const target = event.target instanceof Element ? event.target : null;
  const button = target?.closest("button,[role='button']");
  if (button?.closest(".ppg-action-panel")) return;
  if (!button || !isSendButton(button)) return;

  const inputEl = findBestInputForButton(button);
  if (!isCandidateInput(inputEl)) return;

  armSendIntent();
  event.preventDefault();
  event.stopImmediatePropagation();
  runSendGuard(inputEl, button);
}

function onSubmit(event) {
  if (event.defaultPrevented || STATE.bypassSubmit) return;
  const form = event.target instanceof Element ? event.target : null;
  if (!form) return;
  const inputEl = findBestInputForForm(form);
  if (!isCandidateInput(inputEl)) return;
  armSendIntent();
  event.preventDefault();
  event.stopImmediatePropagation();
  runSendGuard(inputEl, null);
}

for (const target of [window, document]) {
  target.addEventListener("focusin", onFocusIn, true);
  target.addEventListener("input", onInputLike, true);
  target.addEventListener("keydown", onKeyDown, true);
  target.addEventListener("click", onClick, true);
  target.addEventListener("submit", onSubmit, true);
}

removeDebugPanels();
installPageNetworkGuard();
addDebugLine(`content loaded host=${location.hostname}`);

function repositionFloatingUi() {
  if (STATE.panel && !STATE.panel.classList.contains("hidden") && STATE.activeElement) {
    positionNear(STATE.activeElement, STATE.panel);
  }
  if (STATE.badge && !STATE.badge.classList.contains("hidden") && STATE.activeElement) {
    positionNear(STATE.activeElement, STATE.badge);
  }
}

window.addEventListener("scroll", () => {
  repositionFloatingUi();
});

window.addEventListener("resize", () => {
  repositionFloatingUi();
});
