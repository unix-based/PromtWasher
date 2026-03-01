const EXT = globalThis.browser ?? globalThis.chrome;

const dom = {
  ollamaBaseUrl: document.getElementById("ollamaBaseUrl"),
  model: document.getElementById("model"),
  minChars: document.getElementById("minChars"),
  refreshModels: document.getElementById("refreshModels"),
  save: document.getElementById("save"),
  healthDot: document.getElementById("healthDot"),
  statusPanel: document.getElementById("statusPanel"),
  status: document.getElementById("status"),
  hostChecks: [...document.querySelectorAll("input[data-host]")]
};

const STATE = {
  validatedModelKey: ""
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
  setHealth();

  const response = await EXT.runtime.sendMessage({
    type: "GET_MODELS",
    baseUrl: normalized
  });

  dom.refreshModels.disabled = false;

  if (!response?.ok) {
    writeModels([], "");
    setHealth("error");
    throw new Error(response?.error || "Failed to fetch models");
  }

  const models = response.models || [];
  const resolvedBaseUrl = response.resolvedBaseUrl || normalized;
  dom.ollamaBaseUrl.value = resolvedBaseUrl;
  writeModels(models, selected);
  STATE.validatedModelKey = "";
  setHealth("ok");
  setStatus(`Connected. ${models.length} model(s) found.`, "ok");

  if (dom.model.value) {
    await testSelectedModel();
  } else if (models.length) {
    setStatus("Choose a model and save.", "neutral");
  }
}

async function testSelectedModel() {
  const model = dom.model.value;
  if (!model) throw new Error("Choose a model first.");

  const baseUrl = normalizeBaseUrl(dom.ollamaBaseUrl.value);
  setStatus(`Testing ${model}...`, "loading");
  setHealth();
  const response = await EXT.runtime.sendMessage({
    type: "TEST_MODEL",
    model,
    baseUrl
  });

  if (!response?.ok) {
    STATE.validatedModelKey = "";
    setHealth("error");
    throw new Error(response?.error || "Model test failed");
  }

  STATE.validatedModelKey = `${baseUrl}|${model}`;
  setHealth("ok");
  setStatus(`Model ready (${response.latencyMs}ms).`, "ok");
}

async function saveSettings() {
  const model = dom.model.value;
  if (!model) {
    throw new Error("Choose a model first.");
  }

  const baseUrl = normalizeBaseUrl(dom.ollamaBaseUrl.value);
  const currentKey = `${baseUrl}|${model}`;
  if (STATE.validatedModelKey !== currentKey) {
    await testSelectedModel();
  }

  const settings = {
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
}

async function init() {
  try {
    const settings = await getSettings();
    dom.ollamaBaseUrl.value = settings.ollamaBaseUrl;
    dom.minChars.value = settings.minChars;
    writeHosts(settings.enabledHosts);
    await loadModels(settings.ollamaBaseUrl, settings.model);
  } catch (error) {
    setStatus(error.message || String(error), "error");
    setHealth("error");
  }
}

async function applySelectedModel() {
  STATE.validatedModelKey = "";
  if (!dom.model.value) {
    setStatus("Choose a model first.", "neutral");
    return;
  }

  try {
    dom.save.disabled = true;
    setStatus(`Applying ${dom.model.value}...`, "loading");
    await saveSettings();
  } catch (error) {
    setStatus(error.message || String(error), "error");
    setHealth("error");
  } finally {
    dom.save.disabled = false;
  }
}

dom.refreshModels.addEventListener("click", async () => {
  try {
    await loadModels(dom.ollamaBaseUrl.value.trim(), dom.model.value);
  } catch (error) {
    setStatus(error.message || String(error), "error");
    setHealth("error");
  }
});

dom.model.addEventListener("change", () => {
  applySelectedModel();
});

dom.save.addEventListener("click", async () => {
  try {
    await saveSettings();
    window.close();
  } catch (error) {
    setStatus(error.message || String(error), "error");
  }
});

init();
