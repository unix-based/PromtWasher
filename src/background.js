const EXT = globalThis.browser ?? globalThis.chrome;

const DEFAULT_SETTINGS = {
  extensionEnabled: true,
  ollamaBaseUrl: "http://127.0.0.1:11434",
  model: "",
  minChars: 6,
  debounceMs: 500,
  enabledHosts: {
    "chat.openai.com": true,
    "chatgpt.com": true,
    "claude.ai": true,
    "grok.com": true,
    "gemini.google.com": true,
    "perplexity.ai": true,
    "copilot.microsoft.com": true
  }
};

const MODEL_LIST_TIMEOUT_MS = 45000;
const MODEL_TEST_TIMEOUT_MS = 180000;
const ANALYZE_TIMEOUT_MS = 180000;

async function getSettings() {
  const saved = await EXT.storage.sync.get(DEFAULT_SETTINGS);
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    enabledHosts: {
      ...DEFAULT_SETTINGS.enabledHosts,
      ...(saved.enabledHosts || {})
    }
  };
}

async function setSettings(next) {
  await EXT.storage.sync.set(next);
}

function trimSlash(url) {
  return (url || "").replace(/\/+$/, "");
}

function normalizeBaseUrl(url) {
  const raw = String(url || "").trim();
  if (!raw) return "http://127.0.0.1:11434";
  if (!/^https?:\/\//i.test(raw)) return `http://${raw}`;
  return raw;
}

function describeConnectionError(error, baseUrl) {
  const raw = error instanceof Error ? error.message : String(error || "Unknown error");
  const lower = raw.toLowerCase();
  const isNetworkLike =
    lower.includes("failed to fetch") ||
    lower.includes("networkerror") ||
    lower.includes("network error") ||
    lower.includes("cors") ||
    lower.includes("load failed") ||
    lower.includes("fetch");

  if (isNetworkLike) {
    return (
      `Cannot reach Ollama at ${baseUrl}. Possible CORS/network issue. ` +
      `Start Ollama with: OLLAMA_ORIGINS="*" ollama serve`
    );
  }
  return raw;
}

function withTimeout(ms, promise) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`Request timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

function extractJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}

function sanitizeFindings(payload, rawPrompt) {
  const coerceBoolean = (value) => {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      if (normalized === "true") return true;
      if (normalized === "false") return false;
    }
    return false;
  };

  const findings = Array.isArray(payload?.findings) ? payload.findings : [];
  const safeFindings = findings
    .filter((item) => item && typeof item.text === "string" && item.text.trim().length > 0)
    .map((item) => {
      const text = item.text.trim();
      const idx = rawPrompt.indexOf(text);
      const type = String(item.type || "sensitive_data");
      const providedPlaceholder = String(item.placeholder || "").trim();
      return {
        text,
        type,
        risk: String(item.risk || "medium"),
        placeholder: providedPlaceholder || "[REDACTED]",
        foundInPrompt: idx >= 0
      };
    })
    .filter((item) => item.foundInPrompt);

  const redactedPrompt = typeof payload?.redactedPrompt === "string" ? payload.redactedPrompt : "";

  return {
    hasSensitive: coerceBoolean(payload?.hasSensitive) || safeFindings.length > 0,
    findings: safeFindings,
    redactedPrompt
  };
}

function hasHighConfidenceSensitivePattern(text) {
  const input = String(text || "");
  if (!input.trim()) return false;

  const patterns = [
    /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/i,
    /\bsk-[a-z0-9]{12,}\b/i,
    /\bghp_[a-z0-9]{20,}\b/i,
    /\bxox[baprs]-[a-z0-9-]{12,}\b/i,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\b\d{3}-\d{2}-\d{4}\b/, // SSN-like
    /\b(?:\d[ -]*?){13,19}\b/, // card-like long digit sequences
    /\b(?:password|passcode|pin|otp)\b.{0,24}\b[:=]?\s*[^\s]{4,}/i
  ];

  return patterns.some((re) => re.test(input));
}

async function listOllamaModels(baseUrl) {
  const normalized = trimSlash(normalizeBaseUrl(baseUrl));
  const candidates = [normalized];
  if (normalized.includes("localhost")) {
    candidates.push(normalized.replace("localhost", "127.0.0.1"));
  } else if (normalized.includes("127.0.0.1")) {
    candidates.push(normalized.replace("127.0.0.1", "localhost"));
  }

  let lastError = "Unknown error";
  for (const candidate of candidates) {
    try {
      const response = await withTimeout(
        MODEL_LIST_TIMEOUT_MS,
        fetch(`${candidate}/api/tags`, {
          method: "GET"
        })
      );
      if (!response.ok) {
        throw new Error(`Ollama tags request failed (${response.status})`);
      }
      const json = await response.json();
      const models = (json.models || []).map((m) => m.name).filter(Boolean);
      return { models, resolvedBaseUrl: candidate };
    } catch (error) {
      lastError = describeConnectionError(error, candidate);
    }
  }

  throw new Error(
    `Cannot reach Ollama at ${normalized}. Ensure Ollama is running and accessible. Last error: ${lastError}`
  );
}

async function analyzeWithOllama({ prompt, settings }) {
  if (hasHighConfidenceSensitivePattern(prompt)) {
    return { hasSensitive: true, findings: [], redactedPrompt: "" };
  }

  const system = [
    "You are a privacy classifier for a browser extension.",
    "Return only valid JSON and nothing else.",
    "Task: binary classification only.",
    "Set hasSensitive=true only when the prompt actually contains or asks to disclose private user data or secrets.",
    "Set hasSensitive=false for normal writing, coding, summarization, brainstorming, and generic questions.",
    "Do not flag based on topic alone. Flag only concrete sensitive content.",
    "Output schema (exact keys):",
    '{"hasSensitive": boolean}'
  ].join(" ");

  const user = [
    "Classify the prompt.",
    "Output only JSON with hasSensitive.",
    "Prompt begins:",
    '"""',
    prompt,
    '"""'
  ].join("\n");

  const baseUrl = trimSlash(normalizeBaseUrl(settings.ollamaBaseUrl));
  let response;
  try {
    response = await withTimeout(
      ANALYZE_TIMEOUT_MS,
      fetch(`${baseUrl}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: settings.model,
          prompt: `${system}\n\n${user}`,
          stream: false,
          format: "json",
          options: {
            temperature: 0
          }
        })
      })
    );
  } catch (error) {
    throw new Error(describeConnectionError(error, baseUrl));
  }

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Ollama generate request failed (${response.status}): ${body.slice(0, 250)}`);
  }

  const json = await response.json();
  const parsed = extractJson(json.response);
  if (!parsed) return { hasSensitive: false, findings: [], redactedPrompt: "" };

  const llmResult = sanitizeFindings(parsed, prompt);
  const hasExplicitVerdict = Object.prototype.hasOwnProperty.call(parsed, "hasSensitive");
  if (!hasExplicitVerdict) return { hasSensitive: false, findings: [], redactedPrompt: "" };

  return {
    hasSensitive: Boolean(llmResult.hasSensitive),
    findings: [],
    redactedPrompt: ""
  };
}

async function redactWithOllama({ prompt, settings }) {
  const system = [
    "You are a strict privacy redactor for a browser extension.",
    "Return only valid JSON and nothing else.",
    "Detect sensitive information semantically, not by fixed keywords.",
    "Rewrite the prompt by replacing only sensitive spans with placeholders.",
    "Placeholders must always be wrapped in square brackets, for example: [EMAIL], [PHONE], [API_KEY], [NAME], [ADDRESS], [SECRET].",
    "Never include real sensitive values in output where a placeholder should be used.",
    "Preserve original wording, punctuation, order, and formatting of non-sensitive text.",
    "Do not remove safe text.",
    "Output schema (exact keys):",
    '{"redactedPrompt": string}'
  ].join(" ");

  const user = [
    "Redact the prompt now.",
    "If no sensitive content exists, return the original prompt unchanged.",
    "Important: when you redact, use only square-bracket placeholders and do not leak original sensitive values.",
    "Prompt begins:",
    '"""',
    prompt,
    '"""'
  ].join("\n");

  const baseUrl = trimSlash(normalizeBaseUrl(settings.ollamaBaseUrl));
  let response;
  try {
    response = await withTimeout(
      ANALYZE_TIMEOUT_MS,
      fetch(`${baseUrl}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: settings.model,
          prompt: `${system}\n\n${user}`,
          stream: false,
          format: "json",
          options: {
            temperature: 0
          }
        })
      })
    );
  } catch (error) {
    throw new Error(describeConnectionError(error, baseUrl));
  }

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Ollama redact request failed (${response.status}): ${body.slice(0, 250)}`);
  }

  const json = await response.json();
  const parsed = extractJson(json.response);
  const redactedPrompt = String(parsed?.redactedPrompt || "");
  if (!redactedPrompt) {
    throw new Error("Redaction response missing redactedPrompt.");
  }

  return { redactedPrompt };
}

async function testModelWithOllama({ model, baseUrl }) {
  const normalizedBaseUrl = trimSlash(normalizeBaseUrl(baseUrl));
  const startedAt = Date.now();
  let response;
  try {
    response = await withTimeout(
      MODEL_TEST_TIMEOUT_MS,
      fetch(`${normalizedBaseUrl}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          prompt: "Reply with exactly: OK",
          stream: false,
          options: {
            temperature: 0
          }
        })
      })
    );
  } catch (error) {
    throw new Error(describeConnectionError(error, normalizedBaseUrl));
  }

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Model test failed (${response.status}): ${body.slice(0, 250)}`);
  }

  const json = await response.json();
  const output = String(json?.response || "").trim();
  if (!output) {
    throw new Error("Model test returned empty output.");
  }

  return {
    output,
    latencyMs: Date.now() - startedAt
  };
}

EXT.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message?.type === "GET_SETTINGS") {
      sendResponse({ ok: true, settings: await getSettings() });
      return;
    }

    if (message?.type === "SAVE_SETTINGS") {
      await setSettings(message.settings || {});
      sendResponse({ ok: true });
      return;
    }

    if (message?.type === "GET_MODELS") {
      const settings = await getSettings();
      const baseUrl = message.baseUrl || settings.ollamaBaseUrl;
      const { models, resolvedBaseUrl } = await listOllamaModels(baseUrl);
      sendResponse({ ok: true, models, resolvedBaseUrl });
      return;
    }

    if (message?.type === "TEST_MODEL") {
      const model = String(message.model || "").trim();
      const baseUrl = message.baseUrl || (await getSettings()).ollamaBaseUrl;
      if (!model) {
        sendResponse({ ok: false, error: "Choose a model first." });
        return;
      }

      const result = await testModelWithOllama({ model, baseUrl });
      sendResponse({ ok: true, ...result });
      return;
    }

    if (message?.type === "ANALYZE_PROMPT") {
      const settings = await getSettings();
      if (!settings.extensionEnabled) {
        sendResponse({ ok: true, skipped: true, reason: "extension_disabled" });
        return;
      }
      const host = message.host;
      if (!settings.enabledHosts[host]) {
        sendResponse({ ok: true, skipped: true, reason: "disabled_host" });
        return;
      }

      const text = String(message.text || "");
      if (text.trim().length < settings.minChars) {
        sendResponse({ ok: true, skipped: true, reason: "too_short" });
        return;
      }
      if (!settings.model) {
        sendResponse({ ok: true, skipped: true, reason: "no_model_selected" });
        return;
      }

      const result = await analyzeWithOllama({ prompt: text, settings });
      sendResponse({ ok: true, result });
      return;
    }

    if (message?.type === "REDACT_PROMPT") {
      const settings = await getSettings();
      if (!settings.extensionEnabled) {
        sendResponse({ ok: false, error: "Protection is disabled in extension popup." });
        return;
      }
      const host = message.host;
      if (!settings.enabledHosts[host]) {
        sendResponse({ ok: false, error: "Host is disabled." });
        return;
      }

      const text = String(message.text || "");
      if (!text.trim()) {
        sendResponse({ ok: false, error: "Prompt is empty." });
        return;
      }
      if (!settings.model) {
        sendResponse({ ok: false, error: "Choose a model first." });
        return;
      }

      const result = await redactWithOllama({ prompt: text, settings });
      sendResponse({ ok: true, result });
      return;
    }

    sendResponse({ ok: false, error: "Unknown message type" });
  })().catch((err) => {
    sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
  });

  return true;
});
