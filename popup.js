document.addEventListener("DOMContentLoaded", () => {
  const apiKeyInput = document.getElementById("apiKey");
  const keyPreview = document.getElementById("keyPreview");
  const topicInput = document.getElementById("topicPreference");
  const toggleKeyBtn = document.getElementById("toggleKey");
  const saveBtn = document.getElementById("saveBtn");
  const testBtn = document.getElementById("testBtn");
  const modeFullBtn = document.getElementById("modeFull");
  const modeLiteBtn = document.getElementById("modeLite");
  const pauseBtn = document.getElementById("pauseBtn");
  let currentMode = "full";
  let isPaused = false;
  let savedKey = ""; // never written into the page; only its masked form is shown
  let previewVisible = false;

  function renderKeyUI() {
    const key = apiKeyInput.value.trim() || savedKey;
    apiKeyInput.placeholder = savedKey ? "Saved — paste a new key to replace" : "AIzaSy...";
    keyPreview.style.display = previewVisible ? "block" : "none";
    keyPreview.textContent = key ? maskKey(key) : "No key saved";
    toggleKeyBtn.textContent = previewVisible ? "🙈" : "👁️";
  }

  loadGeminiKey()
    .then((key) => {
      savedKey = key;
      renderKeyUI();
    })
    .catch((err) => showStatus("Could not read the saved key: " + err, false));

  function renderModeUI() {
    modeFullBtn.classList.toggle("active", currentMode === "full");
    modeLiteBtn.classList.toggle("active", currentMode === "lite");
    pauseBtn.textContent = isPaused ? "▶ Resume filtering" : "⏸ Pause filtering";
    pauseBtn.style.background = isPaused ? "#1e7e34" : "#b06000";
  }
  const status = document.getElementById("status");

  // Load existing configuration + stats.
  chrome.storage.local.get(["topicPreference", "aiStats", "aiLastError", "aiEngineStatus", "mode", "paused", "tokenUsage"], (result) => {
    if (result.topicPreference) topicInput.value = result.topicPreference;
    currentMode = result.mode === "lite" ? "lite" : "full";
    isPaused = result.paused === true;
    renderModeUI();

    const s = result.aiStats || {};
    document.getElementById("statProcessed").textContent = s.processed || 0;
    document.getElementById("statKept").textContent = s.kept || 0;
    document.getElementById("statSkipped").textContent = s.skipped || 0;
    document.getElementById("statLessons").textContent = s.lessons || 0;

    const u = result.tokenUsage;
    document.getElementById("tokenUsage").textContent =
      "Tokens today: " + ((u && u.totalTokens) || 0).toLocaleString() +
      " (in " + ((u && u.inputTokens) || 0).toLocaleString() +
      " / out " + ((u && u.outputTokens) || 0).toLocaleString() +
      ") · " + ((u && u.calls) || 0) + " call(s)";

    const errorBox = document.getElementById("errorBox");
    if (result.aiLastError && result.aiLastError.message) {
      errorBox.style.display = "block";
      errorBox.textContent = "⚠ Last engine error (" + result.aiLastError.time + "): " + result.aiLastError.message;
    }

    // Engine heartbeat: distinguishes "content script never ran" from
    // "script ran but found no matching posts".
    const engineEl = document.getElementById("engineStatus");
    const st = result.aiEngineStatus;
    if (st && st.running && Date.now() - st.time < 90000) {
      engineEl.style.background = "#e6f4ea";
      engineEl.style.color = "#1e7e34";
      engineEl.textContent =
        "🟢 Feed engine ACTIVE on " + (st.url || "linkedin.com") +
        " — " + (st.postsSeen || 0) + " post(s) detected";
    } else if (st && st.running) {
      engineEl.style.background = "#fff4e5";
      engineEl.style.color = "#b06000";
      engineEl.textContent =
        "🟠 Engine last active " + new Date(st.time).toLocaleTimeString() +
        " — scroll the LinkedIn feed to refresh";
    } else {
      engineEl.style.background = "#fdecea";
      engineEl.style.color = "#b00020";
      engineEl.textContent =
        "🔴 Engine NOT detected on this page. Open linkedin.com/feed and hard-reload (Cmd+Shift+R), then scroll.";
    }
  });

  // FR-4: toggle the masked preview (first + last 3 characters only).
  toggleKeyBtn.addEventListener("click", () => {
    previewVisible = !previewVisible;
    renderKeyUI();
  });
  apiKeyInput.addEventListener("input", renderKeyUI);

  saveBtn.addEventListener("click", async () => {
    const newKey = apiKeyInput.value.trim();
    const key = newKey || savedKey; // empty field keeps the saved key
    const topic = topicInput.value.trim();

    if (!key) {
      showStatus("Please paste your Gemini API key first.", false);
      return;
    }
    // Basic sanity check on Google API key format: AIzaSy... (~39 chars)
    if (!/^AIza[A-Za-z0-9_\-]{20,}$/.test(key)) {
      showStatus("Key format looks invalid. It should start with 'AIzaSy'.", false);
      return;
    }

    try {
      await chrome.storage.local.set({ topicPreference: topic });
      if (newKey) await saveGeminiKey(newKey);
      savedKey = key;
      apiKeyInput.value = "";
      renderKeyUI();
      showStatus("Saved! Changes apply to LinkedIn without a reload.", true);
    } catch (err) {
      showStatus("Save failed: " + (err && err.message ? err.message : err), false);
    }
  });

  // Mode + Pause: saved instantly (not gated behind Save Configuration).
  modeFullBtn.addEventListener("click", () => {
    currentMode = "full";
    chrome.storage.local.set({ mode: "full" }, renderModeUI);
  });
  modeLiteBtn.addEventListener("click", () => {
    currentMode = "lite";
    chrome.storage.local.set({ mode: "lite" }, renderModeUI);
  });
  pauseBtn.addEventListener("click", () => {
    isPaused = !isPaused;
    chrome.storage.local.set({ paused: isPaused }, renderModeUI);
  });

  // Diagnostics: verify key -> Gemini end-to-end without touching LinkedIn.
  testBtn.addEventListener("click", () => {
    testBtn.disabled = true;
    showStatus("Testing connection to Gemini…", true);
    chrome.runtime.sendMessage(
      { type: "GEMINI_QUERY", prompt: 'Return ONLY this JSON: {"status":"ok","model":"gemini-3.1-flash-lite"}' },
      (response) => {
        testBtn.disabled = false;
        if (chrome.runtime.lastError) {
          showStatus("Extension error: " + chrome.runtime.lastError.message, false);
        } else if (response && response.ok) {
          showStatus("✅ Connected to Gemini successfully!", true);
        } else {
          showStatus("❌ " + ((response && response.error) || "Unknown error"), false);
        }
      }
    );
  });

  function showStatus(message, isOk) {
    status.textContent = message;
    status.className = "status " + (isOk ? "ok" : "err");
    setTimeout(() => {
      status.className = "status";
    }, 3000);
  }
});
