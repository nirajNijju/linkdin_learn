// background.js
// MV3 service worker: owns all Gemini network calls.
// (A content script cannot cross-origin fetch from the linkedin.com page origin,
// so every AI request is routed through this worker via chrome.runtime messaging.)
//
// Token economy: requests are batched on the content-script side (up to 12
// posts per prompt, hard-capped at 3 calls/min), this worker retries once on
// rate limits (429/503) with backoff, and records token usage per day.

importScripts("key-store.js");

// Move a key saved by an older version as soon as the worker starts.
migrateLegacyKey().catch((err) => console.warn("[AI Learning Booster] Key migration failed:", err));

const GEMINI_MODEL = "gemini-3.1-flash-lite"; // "Gemini 3.1 Flash Lite"
const GEMINI_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/models/" +
  GEMINI_MODEL +
  ":generateContent";

const RETRYABLE_STATUSES = [429, 503];
const RETRY_DELAY_MS = 5000;
const MAX_ATTEMPTS = 2;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message && message.type === "GEMINI_QUERY") {
    queryGemini(message.prompt, message.opts || {})
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) =>
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) })
      );
    return true; // keep the message channel open for the async response
  }
  return false;
});

async function queryGemini(prompt, opts) {
  // `contents[].parts[].text` is a scalar string field — sending an object here
  // yields a 400 "Starting an object on a scalar field". Unwrap/validate first.
  let promptText = prompt;
  if (promptText && typeof promptText === "object" && typeof promptText.prompt === "string") {
    promptText = promptText.prompt;
  }
  if (typeof promptText !== "string" || !promptText.trim()) {
    throw new Error(
      "Invalid prompt for Gemini: expected a non-empty string, received " +
        (promptText === null ? "null" : typeof promptText) +
        "."
    );
  }

  const geminiApiKey = await loadGeminiKey();
  if (!geminiApiKey) {
    throw new Error("No Gemini API key configured. Open the extension popup and save your key.");
  }

  // Per-request generation options (sent by the content script).
  const generationConfig = {
    responseMimeType: "application/json",
    temperature: typeof opts.temperature === "number" ? opts.temperature : 0.7
  };
  if (opts.maxOutputTokens) generationConfig.maxOutputTokens = opts.maxOutputTokens;
  if (opts.responseSchema) generationConfig.responseSchema = opts.responseSchema;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const response = await fetch(GEMINI_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": geminiApiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text: promptText }] }],
        generationConfig: generationConfig
      })
    });

    // Rate limit / transient error: wait, then retry once.
    if (RETRYABLE_STATUSES.includes(response.status) && attempt < MAX_ATTEMPTS - 1) {
      console.warn("[AI Learning Booster] Gemini HTTP " + response.status + ", retrying in " + RETRY_DELAY_MS + "ms…");
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      continue;
    }

    if (!response.ok) {
      let detail = "";
      try {
        const errBody = await response.json();
        detail = errBody && errBody.error && errBody.error.message ? errBody.error.message : "";
      } catch (_e) {
        /* ignore body parse errors */
      }
      if (response.status === 429) {
        throw new Error(
          "Gemini rate limit reached (429) even after retry. Posts are batched and rate-limited now — wait a minute and keep scrolling." +
            (detail ? " " + detail : "")
        );
      }
      if (response.status === 400 || response.status === 403) {
        throw new Error(
          "Gemini rejected the request (" + response.status + "). Check that your API key is valid." + (detail ? " " + detail : "")
        );
      }
      throw new Error("Gemini request failed (HTTP " + response.status + ")." + (detail ? " " + detail : ""));
    }

    const data = await response.json();
    await recordUsage(data.usageMetadata);

    const rawText =
      data && data.candidates && data.candidates[0] &&
      data.candidates[0].content && data.candidates[0].content.parts &&
      data.candidates[0].content.parts[0]
        ? data.candidates[0].content.parts[0].text
        : null;

    if (!rawText) {
      throw new Error("Gemini returned an empty response.");
    }

    try {
      return JSON.parse(rawText);
    } catch (_e) {
      throw new Error("Gemini returned malformed JSON.");
    }
  }

  throw new Error("Gemini request failed after retry.");
}

// Daily token accounting (shown in the popup) so optimizations are verifiable.
async function recordUsage(usageMetadata) {
  try {
    const { tokenUsage } = await chrome.storage.local.get("tokenUsage");
    const today = new Date().toISOString().slice(0, 10);
    const u =
      tokenUsage && tokenUsage.date === today
        ? tokenUsage
        : { date: today, calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };

    u.calls += 1;
    u.inputTokens += (usageMetadata && usageMetadata.promptTokenCount) || 0;
    u.outputTokens += (usageMetadata && usageMetadata.candidatesTokenCount) || 0;
    u.totalTokens += (usageMetadata && usageMetadata.totalTokenCount) || 0;

    await chrome.storage.local.set({ tokenUsage: u });
  } catch (_e) {
    /* usage tracking must never break the pipeline */
  }
}
