const EXT = globalThis.browser ?? globalThis.chrome;

const dom = {
  wrap: document.querySelector(".wrap"),
  protectionToggle: document.getElementById("protectionToggle"),
  protectionTitle: document.getElementById("protectionTitle"),
  protectionSubtitle: document.getElementById("protectionSubtitle"),
  protectionPill: document.getElementById("protectionPill"),
  ollamaBaseUrl: document.getElementById("ollamaBaseUrl"),
  model: document.getElementById("model"),
  minChars: document.getElementById("minChars"),
  refreshModels: document.getElementById("refreshModels"),
  save: document.getElementById("save"),
  healthDot: document.getElementById("healthDot"),
  statusPanel: document.getElementById("statusPanel"),
  status: document.getElementById("status"),
  corsHint: document.getElementById("corsHint"),
  diagProtection: document.getElementById("diagProtection"),
  diagConnection: document.getElementById("diagConnection"),
  diagModel: document.getElementById("diagModel"),
  hostChecks: [...document.querySelectorAll("input[data-host]")]
};

const STATE = {
  extensionEnabled: true,
  validatedModelKey: "",
  lastKnownModel: "",
  connectionOk: false,
  lastConnectionError: ""
};

function setStatus(text, kind = "neutral") {
  dom.status.textContent = text;
  dom.statusPanel.classList.remove("loading", "ok", "error");
  if (kind === "loading" || kind === "ok" || kind === "error") {
    dom.statusPanel.classList.add(kind);
  }
}

function setHealth(kind = "neutral") {
  dom.healthDot.classList.remove("ok", "error");
  if (kind === "ok" || kind === "error") dom.healthDot.classList.add(kind);
}

function setDiag(element, text, kind = "muted") {
  element.textContent = text;
  element.classList.remove("ok", "error", "muted");
  element.classList.add(kind);
}

function setProtectionUi(enabled) {
  dom.protectionToggle.setAttribute("aria-pressed", String(enabled));
  dom.protectionPill.textContent = enabled ? "ON" : "OFF";
  dom.protectionTitle.textContent = enabled ? "Protection is ON" : "Protection is OFF";
  dom.protectionSubtitle.textContent = enabled
    ? "Prompt checks are active before send"
    : "All checks are paused on supported sites";
}

function setControlsDisabled(disabled) {
  const controls = [dom.ollamaBaseUrl, dom.model, dom.minChars, dom.refreshModels, dom.save, ...dom.hostChecks];
  controls.forEach((el) => {
    el.disabled = disabled;
  });
  dom.wrap.classList.toggle("controls-disabled", disabled);
}

function normalizeBaseUrl(input) {
  const raw = String(input || "").trim();
  if (!raw) return "http://127.0.0.1:11434";
  if (!/^https?:\/\//i.test(raw)) return `http://${raw}`;
  return raw.replace(/\/+$/, "");
}

function readHosts() {
  return dom.hostChecks.reduce((acc, el) => {
    acc[el.dataset.host] = el.checked;
    return acc;
  }, {});
}

function writeHosts(enabledHosts) {
  dom.hostChecks.forEach((el) => {
    el.checked = Boolean(enabledHosts?.[el.dataset.host]);
  });
}

function writeModels(models, selected) {
  dom.model.innerHTML = "";
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = models.length ? "Select model" : "No models found";
  dom.model.appendChild(placeholder);

  models.forEach((name) => {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    if (name === selected) option.selected = true;
    dom.model.appendChild(option);
  });

  const hasSelected = selected && models.includes(selected);
  dom.model.value = hasSelected ? selected : "";
  STATE.lastKnownModel = dom.model.value || STATE.lastKnownModel;
}

function isCorsLikeMessage(message) {
  const lower = String(message || "").toLowerCase();
  return (
    lower.includes("cors") ||
    lower.includes("ollama_origins") ||
    lower.includes("failed to fetch") ||
    lower.includes("cannot reach ollama")
  );
}

function updateDiagnostics() {
  if (STATE.extensionEnabled) {
    setDiag(dom.diagProtection, "Protection: enabled", "ok");
  } else {
    setDiag(dom.diagProtection, "Protection: disabled", "muted");
  }

  if (!STATE.extensionEnabled) {
    setDiag(dom.diagConnection, "Connection: paused", "muted");
  } else if (STATE.connectionOk) {
    setDiag(dom.diagConnection, `Connection: OK (${normalizeBaseUrl(dom.ollamaBaseUrl.value)})`, "ok");
  } else if (STATE.lastConnectionError) {
    setDiag(dom.diagConnection, "Connection: failed", "error");
  } else {
    setDiag(dom.diagConnection, "Connection: not checked", "muted");
  }

  const model = dom.model.value;
  const key = `${normalizeBaseUrl(dom.ollamaBaseUrl.value)}|${model}`;
  if (!STATE.extensionEnabled) {
    setDiag(dom.diagModel, "Model: paused", "muted");
  } else if (!model) {
    setDiag(dom.diagModel, "Model: not selected", "error");
  } else if (STATE.validatedModelKey === key) {
    setDiag(dom.diagModel, `Model: ready (${model})`, "ok");
  } else {
    setDiag(dom.diagModel, `Model: selected but not validated (${model})`, "error");
  }

  dom.corsHint.classList.toggle("hidden", !STATE.extensionEnabled || !isCorsLikeMessage(STATE.lastConnectionError));

  if (!STATE.extensionEnabled) {
    setHealth();
    return;
  }

  if (STATE.connectionOk && STATE.validatedModelKey) {
    setHealth("ok");
  } else if (STATE.connectionOk || STATE.lastConnectionError) {
    setHealth("error");
  } else {
    setHealth();
  }
}

async function getSettings() {
  const response = await EXT.runtime.sendMessage({ type: "GET_SETTINGS" });
  if (!response?.ok) throw new Error(response?.error || "Failed to load settings");
  return response.settings;
}

async function loadModels(baseUrl, selected) {
  const normalized = normalizeBaseUrl(baseUrl);
  dom.ollamaBaseUrl.value = normalized;
  dom.refreshModels.disabled = true;
  setStatus("Connecting to Ollama...", "loading");

  const response = await EXT.runtime.sendMessage({
    type: "GET_MODELS",
    baseUrl: normalized
  });

  dom.refreshModels.disabled = false;

  if (!response?.ok) {
    STATE.connectionOk = false;
    STATE.lastConnectionError = String(response?.error || "Failed to fetch models");
    writeModels([], "");
    STATE.validatedModelKey = "";
    updateDiagnostics();
    throw new Error(STATE.lastConnectionError);
  }

  const models = response.models || [];
  const resolvedBaseUrl = response.resolvedBaseUrl || normalized;
  dom.ollamaBaseUrl.value = resolvedBaseUrl;
  writeModels(models, selected);
  STATE.connectionOk = true;
  STATE.lastConnectionError = "";
  STATE.validatedModelKey = "";
  setStatus(`Connected. ${models.length} model(s) found.`, "ok");
  updateDiagnostics();
}

async function testSelectedModel() {
  const model = dom.model.value;
  if (!model) throw new Error("Choose a model first.");

  const baseUrl = normalizeBaseUrl(dom.ollamaBaseUrl.value);
  setStatus(`Testing ${model}...`, "loading");

  const response = await EXT.runtime.sendMessage({
    type: "TEST_MODEL",
    model,
    baseUrl
  });

  if (!response?.ok) {
    STATE.validatedModelKey = "";
    STATE.connectionOk = false;
    STATE.lastConnectionError = String(response?.error || "Model test failed");
    updateDiagnostics();
    throw new Error(STATE.lastConnectionError);
  }

  STATE.validatedModelKey = `${baseUrl}|${model}`;
  STATE.connectionOk = true;
  STATE.lastConnectionError = "";
  setStatus(`Model ready (${response.latencyMs}ms).`, "ok");
  updateDiagnostics();
}

async function persistProtectionState(enabled) {
  const settings = {
    extensionEnabled: enabled,
    ollamaBaseUrl: normalizeBaseUrl(dom.ollamaBaseUrl.value),
    model: dom.model.value || STATE.lastKnownModel || "",
    minChars: Math.max(1, Number(dom.minChars.value || 1)),
    enabledHosts: readHosts()
  };

  const response = await EXT.runtime.sendMessage({
    type: "SAVE_SETTINGS",
    settings
  });

  if (!response?.ok) {
    throw new Error(response?.error || "Failed to save settings");
  }
}

async function saveSettings() {
  const extensionEnabled = STATE.extensionEnabled;
  const model = dom.model.value;
  const baseUrl = normalizeBaseUrl(dom.ollamaBaseUrl.value);

  if (extensionEnabled) {
    if (!model) {
      throw new Error("Choose a model first.");
    }

    const currentKey = `${baseUrl}|${model}`;
    if (STATE.validatedModelKey !== currentKey) {
      await testSelectedModel();
    }
  } else {
    STATE.validatedModelKey = "";
  }

  const settings = {
    extensionEnabled,
    ollamaBaseUrl: baseUrl,
    model,
    minChars: Math.max(1, Number(dom.minChars.value || 1)),
    enabledHosts: readHosts()
  };

  const response = await EXT.runtime.sendMessage({
    type: "SAVE_SETTINGS",
    settings
  });

  if (!response?.ok) {
    throw new Error(response?.error || "Failed to save settings");
  }

  setStatus("Settings saved.", "ok");
  updateDiagnostics();
}

async function applyProtectionToggle(nextEnabled) {
  const previous = STATE.extensionEnabled;
  dom.protectionToggle.disabled = true;

  STATE.extensionEnabled = nextEnabled;
  setProtectionUi(nextEnabled);
  setControlsDisabled(!nextEnabled);
  updateDiagnostics();

  try {
    await persistProtectionState(nextEnabled);
    if (nextEnabled) {
      setStatus("Protection enabled.", "ok");
      try {
        await loadModels(dom.ollamaBaseUrl.value.trim(), dom.model.value || STATE.lastKnownModel);
      } catch (error) {
        setStatus(error.message || String(error), "error");
      }
    } else {
      setStatus("Protection disabled.", "ok");
    }
  } catch (error) {
    STATE.extensionEnabled = previous;
    setProtectionUi(previous);
    setControlsDisabled(!previous);
    updateDiagnostics();
    setStatus(error.message || String(error), "error");
  } finally {
    dom.protectionToggle.disabled = false;
  }
}

async function init() {
  try {
    const settings = await getSettings();
    STATE.extensionEnabled = settings.extensionEnabled !== false;
    STATE.lastKnownModel = settings.model || "";

    dom.ollamaBaseUrl.value = settings.ollamaBaseUrl;
    dom.minChars.value = settings.minChars;
    writeHosts(settings.enabledHosts);
    setProtectionUi(STATE.extensionEnabled);
    setControlsDisabled(!STATE.extensionEnabled);

    if (STATE.extensionEnabled) {
      await loadModels(settings.ollamaBaseUrl, settings.model);
      if (settings.model) {
        setStatus("Model selected. Click Save to validate and apply.", "neutral");
      }
    } else {
      writeModels([], settings.model);
      setStatus("Protection is OFF. Use top switch to enable.", "neutral");
      updateDiagnostics();
    }
  } catch (error) {
    setStatus(error.message || String(error), "error");
    updateDiagnostics();
  }
}

dom.protectionToggle.addEventListener("click", async () => {
  await applyProtectionToggle(!STATE.extensionEnabled);
});

dom.refreshModels.addEventListener("click", async () => {
  try {
    await loadModels(dom.ollamaBaseUrl.value.trim(), dom.model.value || STATE.lastKnownModel);
    if (dom.model.value) {
      setStatus("Model selected. Click Save to validate and apply.", "neutral");
      updateDiagnostics();
    }
  } catch (error) {
    setStatus(error.message || String(error), "error");
  }
});

dom.model.addEventListener("change", () => {
  STATE.validatedModelKey = "";
  STATE.lastKnownModel = dom.model.value || STATE.lastKnownModel;
  if (dom.model.value) {
    setStatus("Model changed. Click Save to validate and apply.", "neutral");
  } else {
    setStatus("Choose a model and click Save.", "neutral");
  }
  updateDiagnostics();
});

dom.save.addEventListener("click", async () => {
  try {
    dom.save.disabled = true;
    await saveSettings();
  } catch (error) {
    setStatus(error.message || String(error), "error");
    updateDiagnostics();
  } finally {
    dom.save.disabled = false;
  }
});

init();
