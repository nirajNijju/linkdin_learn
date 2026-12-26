// content.js
// Runs on linkedin.com only. Extracts feed posts, sends them to Gemini via the
// background service worker, hides noise, transforms high-value posts into
// study cards, and injects AI micro-lessons (see LESSON_EVERY_N_POSTS).

// Tier 1: standard LinkedIn feed post markers (classic markup).
const POST_SELECTORS_PRIMARY = [
  'div[data-urn^="urn:li:activity:"]',
  'div[data-urn^="urn:li:ugcPost:"]',
  'div[data-urn^="urn:li:share:"]',
  ".feed-shared-update-v2"
];
// Tier 2: broader markers, used only when Tier 1 finds nothing.
const POST_SELECTORS_FALLBACK = [
  'div[data-urn*="urn:li:"]',
  ".scaffold-finite-scroll__content > ul > li",
  "main article",
  ".feed-shared-update-v2"
];
// Tier 3: new "SDUI" feed markup (hashed CSS classes; stable data attributes).
const SDUI_SELECTOR = '[data-sdui-anchor-id^="feed-"]';
const TEXT_SELECTORS = [
  '.feed-shared-update-v2__commentary',
  '.update-components-commentary',
  '.update-components-text',
  '.feed-shared-text__text-view',
  '.feed-shared-inline-expandable__inline-view-text',
  '[data-ad-preview="message"]',
  '.break-words'
];
const PROCESSED_FLAG = "dataAiLearnProcessed";

const LESSON_EVERY_N_POSTS = 6; // lesson cadence: 1 injected lesson per 6 processed posts
const MAX_LESSON_WORDS = 120; // FR-3: strict <120 word body
const MIN_KEYWORDS = 2;
const MAX_KEYWORDS = 3;

// Pure text pre-filter (regex only, ZERO AI calls): blacklisted posts are
// hidden before ever reaching Gemini. "promot\w*" catches promoted / promote /
// promotes / promotion / promotional ... in any form, case-insensitive.
const TEXT_BLACKLIST = [
  /\bpromot\w*/i,
  /\bsponsored\b/i,
  /\badvertisement\b/i,
  /\b(comment|type)\s+["']?(yes|agree|interested|great|done)["']?\s*(below|if)\b/i // engagement bait
];

// --- Token economy -----------------------------------------------------------
const AI_CHAR_LIMIT = 1200; // max chars of post text sent to Gemini per post
const VERDICT_CACHE_MAX = 300; // cached verdicts (skips re-evaluating re-rendered posts)
const EVAL_BATCH_SIZE = 12; // posts per Gemini call
const EVAL_CHAR_BUDGET = 12000; // max chars of post text per call
const MAX_GEMINI_CALLS_PER_MINUTE = 3; // hard rate limit; batching makes ~1/min typical
const MIN_MS_BETWEEN_CALLS = Math.ceil(60000 / MAX_GEMINI_CALLS_PER_MINUTE);
const FRESH_LESSONS_PER_CALL = 5; // lessons generated per lesson request
const DEEP_DIVE_AFTER_POSTS = 15; // posts per session before the deep-dive takeover
const DEEP_DIVE_HISTORY_MAX = 60; // remembered deep-dive titles (non-duplication)

let topicPreference = "";
let postsProcessed = 0;
let seenLessonTopics = new Set();
let stats = { processed: 0, kept: 0, skipped: 0, lessons: 0 };
let statsSaveTimer = null;
let mode = "full"; // "full" = summarize + inject lessons | "lite" = filter-only
let paused = false;
const RESULT_CACHE_KEY = "aiLearnCache"; // per-post Gemini verdict, enables instant re-apply
const processedRegistry = new Set();
let deepDiveShown = false; // session gate: DEEP_DIVE_AFTER_POSTS posts -> full-screen deep-dive page
let deepDiveHistory = []; // titles + intersection signatures of past deep-dives (non-duplication engine)

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

// chrome.* APIs throw once the extension is reloaded while this page stays
// open ("Extension context invalidated"). Detect it so we can stop quietly.
function isExtensionAlive() {
  try {
    return typeof chrome !== "undefined" && !!chrome.runtime && !!chrome.runtime.id;
  } catch (_e) {
    return false;
  }
}

try {
  chrome.storage.local.get(["geminiApiKey", "topicPreference", "aiStats", "mode", "paused", "verdictCache", "lessonLibrary", "deepDiveHistory"], (result) => {
    topicPreference = result.topicPreference || "";
    mode = result.mode === "lite" ? "lite" : "full";
    paused = result.paused === true;
    if (result.aiStats && typeof result.aiStats === "object") {
      stats = Object.assign(stats, result.aiStats);
    }
    if (result.verdictCache && typeof result.verdictCache === "object") {
      verdictCache = new Map(Object.entries(result.verdictCache));
    }
    if (Array.isArray(result.lessonLibrary)) {
      lessonLibrary = result.lessonLibrary;
    }
    if (Array.isArray(result.deepDiveHistory)) {
      deepDiveHistory = result.deepDiveHistory;
    }
    if (result.geminiApiKey) {
      startEngine();
    } else {
      console.info("[AI Learning Booster] Set your Gemini API key in the extension popup to enable filtering.");
    }
  });
} catch (_e) {
  console.warn("[AI Learning Booster] Extension was reloaded — hard-reload this LinkedIn tab (Cmd+Shift+R)." );
}

// React live to popup changes (no LinkedIn reload needed).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.topicPreference) {
    topicPreference = changes.topicPreference.newValue || "";
  }
  if (changes.mode) {
    mode = changes.mode.newValue === "lite" ? "lite" : "full";
    applyModeAndPause();
    console.info("[AI Learning Booster] Mode: " + mode);
  }
  if (changes.paused) {
    paused = changes.paused.newValue === true;
    applyModeAndPause();
    console.info("[AI Learning Booster] " + (paused ? "Paused — feed restored to original." : "Resumed."));
  }
  if (changes.geminiApiKey) {
    if (changes.geminiApiKey.newValue) startEngine();
  }
});

function startEngine() {
  if (document.body.dataset.aiLearnBooster === "on") return;
  document.body.dataset.aiLearnBooster = "on";

  // FR-1: process posts already rendered at page load.
  const initialCount = collectPosts(document).length;
  console.info("[AI Learning Booster] Feed engine started. Posts found at startup: " + initialCount);
  try {
    chrome.storage.local.set({
      aiEngineStatus: { running: true, url: location.href, postsSeen: 0, time: Date.now() }
    });
  } catch (_e) {
    /* extension context gone */
  }
  scanForPosts(document);

  // FR-1: keep watching as the user scrolls.
  const observer = new MutationObserver((mutations) => {
    try {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            scanForPosts(node);
          }
        }
      }
    } catch (err) {
      console.warn("[AI Learning Booster] Observer error (ignored):", err);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  // Self-diagnosis: if nothing matched after 6s, dump a DOM probe to the
  // console so the exact feed markup can be wired up.
  setTimeout(() => {
    if (postsProcessed === 0) {
      const probe = {
        "div[data-urn]": document.querySelectorAll("div[data-urn]").length,
        'div[data-urn^="urn:li:activity:"]': document.querySelectorAll('div[data-urn^="urn:li:activity:"]').length,
        ".feed-shared-update-v2": document.querySelectorAll(".feed-shared-update-v2").length,
        "[data-sdui-anchor-id]": document.querySelectorAll("[data-sdui-anchor-id]").length,
        '[data-sdui-anchor-id^="feed-header"]': document.querySelectorAll('[data-sdui-anchor-id^="feed-header"]').length,
        ".scaffold-finite-scroll__content": document.querySelectorAll(".scaffold-finite-scroll__content").length,
        "main li": document.querySelectorAll("main li").length,
        "main article": document.querySelectorAll("main article").length,
        "anchor samples": Array.from(document.querySelectorAll("[data-sdui-anchor-id]"))
          .slice(0, 3)
          .map((a) => {
            const chain = [];
            let cur = a;
            for (let i = 0; i < 6 && cur && cur !== document.body; i++) {
              chain.push(
                cur.tagName.toLowerCase() +
                  (cur.getAttribute("data-sdui-anchor-id")
                    ? "[" + cur.getAttribute("data-sdui-anchor-id").slice(0, 45) + "]"
                    : "")
              );
              cur = cur.parentElement;
            }
            return chain.join(" < ");
          })
      };
      console.info("[AI Learning Booster] Still 0 posts detected. DOM PROBE (paste this to support): " + JSON.stringify(probe, null, 1));
    }
  }, 6000);
}

// Batch posts through a short delay: LinkedIn's virtualized feed mutates the DOM
// heavily while scrolling, and processing mid-churn can race its own reconciler.
const pendingPosts = new Set();
let flushScheduled = false;

function queuePost(el) {
  pendingPosts.add(el);
  if (!flushScheduled) {
    flushScheduled = true;
    setTimeout(flushPostQueue, 250);
  }
}

function flushPostQueue() {
  flushScheduled = false;
  const batch = Array.from(pendingPosts);
  pendingPosts.clear();
  for (const el of batch) {
    try {
      processPost(el);
    } catch (err) {
      console.warn("[AI Learning Booster] Post processing error (ignored):", err);
    }
  }
}

function collectPosts(root) {
  const found = new Set();
  const addAll = (selector) => {
    try {
      if (root.matches && root.matches(selector)) found.add(root);
      if (root.querySelectorAll) {
        root.querySelectorAll(selector).forEach((el) => found.add(el));
      }
    } catch (_e) {
      /* invalid selector on this DOM */
    }
  };

  POST_SELECTORS_PRIMARY.forEach(addAll);
  if (found.size === 0) {
    POST_SELECTORS_FALLBACK.forEach(addAll);
  }

  // Tier 3: new SDUI feed — every text block carries a data-sdui-anchor-id.
  // Each anchor is grown upward into its full post card.
  try {
    if (root.querySelectorAll) {
      const anchors = Array.from(root.querySelectorAll(SDUI_SELECTOR));
      if (root.matches && root.matches(SDUI_SELECTOR)) anchors.unshift(root);
      for (const anchor of anchors) {
        // skip anchors already inside a detected card
        const covered = Array.from(found).some(
          (r) => r === anchor || r.contains(anchor) || anchor.contains(r)
        );
        if (covered) continue;
        const card = findCardRootFromAnchor(anchor);
        if (card) found.add(card);
      }
    }
  } catch (_e) {
    /* ignore SDUI detection errors */
  }

  // Overlapping candidates are the same post: keep the outermost card.
  const all = Array.from(found);
  return all.filter((el) => !all.some((other) => other !== el && other.contains(el)));
}

// Grows a small SDUI text anchor upward into its enclosing post card.
// 1) climb until the element holds a real chunk of text (the post body);
// 2) then grow further while the parent adds little foreign content
//    (author row / action buttons) — but never cross structural boundaries
//    (feed list, <main>, multi-post containers).
function findCardRootFromAnchor(anchor) {
  let card = anchor;
  for (let depth = 0; depth < 12 && card.parentElement && card !== document.body; depth++) {
    if ((card.innerText || "").trim().length >= 150) break;
    card = card.parentElement;
  }
  let textLen = (card.innerText || "").trim().length;
  if (textLen < 150 || textLen > 8000) return null;

  while (card.parentElement && card.parentElement !== document.body) {
    const parent = card.parentElement;
    if (isStructuralBoundary(parent)) break; // parent is the feed list / page shell
    const parentLen = (parent.innerText || "").trim().length;
    if (parentLen > textLen * 1.5 + 80) break; // reached the feed/neighbor post
    card = parent;
    textLen = parentLen;
  }
  return isSafePostCard(card) ? card : null;
}

// Elements that mark the edge of a post: never grow past these.
function isStructuralBoundary(el) {
  const tag = el.tagName;
  if (tag === "MAIN" || tag === "BODY" || tag === "SECTION" || tag === "UL" || tag === "OL") return true;
  if (el.getAttribute && el.getAttribute("role") === "feed") return true;
  try {
    // a container holding more than one post header is the feed list itself
    if (el.querySelectorAll('[data-sdui-anchor-id^="feed-header"]').length > 1) return true;
  } catch (_e) {
    /* ignore */
  }
  return false;
}

// Final validation before treating an element as a post card.
function isSafePostCard(el) {
  if (!el || el === document.body || el === document.documentElement) return false;
  const tag = el.tagName;
  if (tag === "MAIN" || tag === "BODY" || tag === "HTML" || tag === "SECTION" || tag === "UL" || tag === "OL") return false;
  if (el.getAttribute && el.getAttribute("role") === "feed") return false;
  const textLen = (el.innerText || "").trim().length;
  if (textLen < 150 || textLen > 8000) return false;
  try {
    if (el.querySelectorAll('[data-sdui-anchor-id^="feed-header"]').length > 1) return false;
  } catch (_e) {
    /* ignore */
  }
  return true;
}

function scanForPosts(root) {
  for (const el of collectPosts(root)) queuePost(el);
}

// ---------------------------------------------------------------------------
// FR-1: Ingestion + filtering
// ---------------------------------------------------------------------------

async function processPost(postElement) {
  if (paused) return; // while paused leave posts unmarked, so resume can process them
  if (deepDiveShown) return; // deep-dive takeover active: stop processing posts
  if (!postElement || postElement[PROCESSED_FLAG]) return;
  postElement[PROCESSED_FLAG] = true; // set BEFORE any await to avoid double-processing
  processedRegistry.add(postElement);

  // Count every matched post immediately: proves the content script is alive
  // even if text extraction or the API call fails.
  postsProcessed++;
  stats.processed++;
  saveStatsSoon();

  // Session gate (independent of mode): after DEEP_DIVE_AFTER_POSTS processed
  // posts, stop everything and switch to the full-screen deep-dive lesson page.
  if (postsProcessed >= DEEP_DIVE_AFTER_POSTS && !deepDiveShown) {
    startDeepDive();
    return;
  }

  // --- Text filter: regex blacklist, no AI involved ---
  const fullCardText = postElement.innerText || "";
  const blacklisted = TEXT_BLACKLIST.find((re) => re.test(fullCardText));
  if (blacklisted) {
    console.info(
      "[AI Learning Booster] SKIP (text filter " + blacklisted + "):",
      fullCardText.substring(0, 60).replace(/\n/g, " ")
    );
    stats.skipped++;
    saveStatsSoon();
    hidePost(postElement);
    return;
  }

  const textElement = findTextElement(postElement);
  if (!textElement) {
    console.info("[AI Learning Booster] Post matched but no text block found (image/video post?). Class:", postElement.className);
    return;
  }

  const rawFull = (textElement.innerText || "").trim();
  if (rawFull.length < 20) return;

  // (1) Text diet: URLs / HTML tags / hashtags / emoji stripped, hard-capped
  // before any AI work.
  const rawText = sanitizeForAI(rawFull);
  if (rawText.length < 30) return;

  // (2) Verdict cache hit -> apply instantly with zero API cost.
  const cacheKey = hashText(rawText.toLowerCase());
  const cached = getCachedVerdict(cacheKey);
  if (cached) {
    console.info("[AI Learning Booster] Cache hit (no API call):", rawText.substring(0, 50));
    applyVerdict(
      { postElement: postElement, textElement: textElement, rawText: rawText, cacheKey: cacheKey, postIndex: postsProcessed },
      cached
    );
    return;
  }

  // (3) Otherwise queue for a rate-limited batched call.
  enqueueForEvaluation(postElement, textElement, rawText, cacheKey);
}

// ---------------------------------------------------------------------------
// Token economy: text diet, verdict cache, rate-limited batched evaluation
// ---------------------------------------------------------------------------

// (1) Text diet: strip URLs / HTML tags / hashtags / emoji, hard-capped length.
function sanitizeForAI(text) {
  let t = String(text || "");
  t = t.replace(/<[^>]*>/g, " "); // HTML tags
  t = t.replace(/https?:\/\/\S+/gi, " "); // URLs
  t = t.replace(/www\.\S+/gi, " ");
  t = t.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, " "); // emails
  t = t.replace(/#[\p{L}\p{N}_]+/gu, " "); // hashtags
  t = t.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/gu, " "); // emoji/symbols
  t = t.replace(/\b(see more|read more)\b/gi, " ");
  t = t.replace(/\s+/g, " ").trim();
  return t.slice(0, AI_CHAR_LIMIT);
}

// Stable short key for a post's text -> verdict cache lookup.
function hashText(t) {
  let h = 5381;
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) >>> 0;
  return t.length + "_" + h.toString(36);
}

// (2) Verdict cache: LinkedIn's virtualized feed destroys/recreates post nodes,
// which used to trigger duplicate AI calls for the same content.
let verdictCache = new Map();
let cacheSaveTimer = null;

function getCachedVerdict(key) {
  const entry = verdictCache.get(key);
  if (!entry) return null;
  if (mode === "full" && !entry.summary) return null; // Lite verdict carries no summary
  verdictCache.delete(key);
  verdictCache.set(key, entry); // LRU touch
  return entry;
}

function setCachedVerdict(key, verdict) {
  verdictCache.delete(key);
  verdictCache.set(key, {
    decision: verdict.decision,
    summary: verdict.summary,
    keywords: Array.isArray(verdict.keywords) ? verdict.keywords : []
  });
  while (verdictCache.size > VERDICT_CACHE_MAX) {
    verdictCache.delete(verdictCache.keys().next().value);
  }
  if (cacheSaveTimer) clearTimeout(cacheSaveTimer);
  cacheSaveTimer = setTimeout(() => {
    try {
      if (!isExtensionAlive()) return;
      chrome.storage.local.set({ verdictCache: Object.fromEntries(verdictCache) });
    } catch (_e) {
      /* ignore */
    }
  }, 1000);
}

// (3) Rate-limited batching: at most MAX_GEMINI_CALLS_PER_MINUTE calls, each
// covering up to EVAL_BATCH_SIZE posts within EVAL_CHAR_BUDGET characters.
const evalQueue = [];
let evalFlushTimer = null;
let evalInFlight = false;
let lastCallAt = 0;

function enqueueForEvaluation(postElement, textElement, rawText, cacheKey) {
  if (deepDiveShown) return; // feed processing is stopped
  // postIndex is captured now: the lesson cadence must not shift while a
  // request is in flight.
  evalQueue.push({ postElement: postElement, textElement: textElement, rawText: rawText, cacheKey: cacheKey, postIndex: postsProcessed });
  scheduleEvalFlush();
}

function scheduleEvalFlush() {
  if (evalFlushTimer || evalInFlight || evalQueue.length === 0) return;
  const wait = Math.max(0, lastCallAt + MIN_MS_BETWEEN_CALLS - Date.now());
  evalFlushTimer = setTimeout(flushEvaluationQueue, wait);
}

async function flushEvaluationQueue() {
  evalFlushTimer = null;
  if (evalInFlight || evalQueue.length === 0) return;

  // Fill one call with up to EVAL_BATCH_SIZE posts within the character budget.
  const batch = [];
  let chars = 0;
  while (evalQueue.length > 0 && batch.length < EVAL_BATCH_SIZE) {
    const next = evalQueue[0];
    if (batch.length > 0 && chars + next.rawText.length > EVAL_CHAR_BUDGET) break;
    evalQueue.shift();
    batch.push(next);
    chars += next.rawText.length;
  }

  evalInFlight = true;
  lastCallAt = Date.now();
  const aiResult = await queryGemini(buildBatchPrompt(batch), evalRequestOptions(batch.length));
  evalInFlight = false;

  if (!aiResult || !Array.isArray(aiResult.results)) {
    // API failure: leave every post in the batch untouched (error surfaced in popup).
    scheduleEvalFlush();
    return;
  }

  batch.forEach((item, i) => {
    const verdict = aiResult.results.find((r) => r && r.index === i) || aiResult.results[i];
    applyVerdict(item, verdict);
  });

  scheduleEvalFlush(); // drain anything queued while the request ran
}

function evalRequestOptions(batchSize) {
  return {
    temperature: 0, // deterministic judging
    maxOutputTokens: 300 + batchSize * (mode === "lite" ? 40 : 160),
    responseSchema: mode === "lite" ? EVAL_SCHEMA_LITE : EVAL_SCHEMA_FULL
  };
}

function buildBatchPrompt(batch) {
  let prompt;
  if (mode === "lite") {
    // Lite needs decisions only -> minimal output tokens.
    prompt =
      "Judge each LinkedIn post for a professional learning business operations, leadership, execution, strategy.\n" +
      "SKIP = vanity/boasting/empty motivation/memes/hiring-promo noise with no takeaway. When unsure, KEEP.\n" +
      "KEEP = contains a real, actionable business insight.\n" +
      'JSON only: {"results":[{"index":0,"decision":"SKIP"},{"index":1,"decision":"KEEP"}]} — one entry per post, same order.\n\n';
  } else {
    prompt =
      "Judge each LinkedIn post for a professional learning business operations, leadership, execution, strategy.\n" +
      "SKIP = vanity/boasting/empty motivation/memes/hiring-promo noise with no takeaway. When unsure, KEEP.\n" +
      'KEEP = real actionable insight, plus "summary" (one punchy sentence teaching the concept) and "keywords" (' +
      MIN_KEYWORDS + "-" + MAX_KEYWORDS + ' foundational business terms).\n' +
      'JSON only: {"results":[{"index":0,"decision":"SKIP"},{"index":1,"decision":"KEEP","summary":"...","keywords":["K1","K2"]}]} — one entry per post, same order.\n\n';
  }
  batch.forEach((item, i) => {
    prompt += i + ': """' + item.rawText + '"""\n';
  });
  return prompt;
}

// Strict JSON shapes -> no malformed responses -> no costly retries.
const EVAL_SCHEMA_FULL = {
  type: "OBJECT",
  properties: {
    results: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          index: { type: "INTEGER" },
          decision: { type: "STRING" },
          summary: { type: "STRING" },
          keywords: { type: "ARRAY", items: { type: "STRING" } }
        },
        required: ["index", "decision"]
      }
    }
  },
  required: ["results"]
};

const EVAL_SCHEMA_LITE = {
  type: "OBJECT",
  properties: {
    results: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { index: { type: "INTEGER" }, decision: { type: "STRING" } },
        required: ["index", "decision"]
      }
    }
  },
  required: ["results"]
};

const LESSON_SCHEMA = {
  type: "OBJECT",
  properties: {
    lessons: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          topic: { type: "STRING" },
          lesson: { type: "STRING" },
          keywords: { type: "ARRAY", items: { type: "STRING" } }
        },
        required: ["topic", "lesson"]
      }
    }
  },
  required: ["lessons"]
};

function applyVerdict(item, verdict) {
  if (!verdict || (verdict.decision !== "SKIP" && verdict.decision !== "KEEP")) return;
  const postElement = item.postElement;
  const rawText = item.rawText;

  // Cache two ways: on the element (instant mode/pause re-apply) and by content
  // hash (survives LinkedIn re-rendering the post node).
  postElement[RESULT_CACHE_KEY] = { aiResult: verdict, rawText: rawText };
  if (item.cacheKey) setCachedVerdict(item.cacheKey, verdict);

  if (verdict.decision === "SKIP") {
    console.info("[AI Learning Booster] SKIP (low-value):", rawText.substring(0, 60).replace(/\n/g, " "));
    stats.skipped++;
    saveStatsSoon();
    hidePost(postElement); // hide noise immediately
    return;
  }

  console.info("[AI Learning Booster] KEEP (high-value):", rawText.substring(0, 60).replace(/\n/g, " "));
  stats.kept++;
  saveStatsSoon();

  if (mode === "full") {
    transformPostUI(postElement, item.textElement, verdict, rawText);

    // FR-3: inject a micro-lesson when a kept post is every LESSON_EVERY_N_POSTS-th processed post
    // (uses the post index captured at detection time).
    if (item.postIndex % LESSON_EVERY_N_POSTS === 0) {
      injectAILesson(postElement);
    }
  }
  // Lite mode: high-value posts stay 100% untouched (filter-only).
}

// ---------------------------------------------------------------------------
// FR-1 + FR-2: High-value post -> summary card + interactive study tags
// ---------------------------------------------------------------------------

function transformPostUI(postElement, textElement, aiResult, rawText) {
  const summary = escapeHTML(String(aiResult.summary || "").trim() || "High-signal business insight.");

  const card = document.createElement("div");
  card.setAttribute("data-ai-learn-card", "true");
  card.innerHTML =
    '<div style="background:#f3f6f8;padding:12px;border-left:4px solid #0a66c2;border-radius:4px;margin-bottom:8px;">' +
    '<strong style="color:#0a66c2;font-size:12px;display:block;margin-bottom:4px;">✨ CORE BUSINESS TAKEAWAY</strong>' +
    '<p style="margin:0;font-size:14px;color:#191919;font-weight:500;">' + summary + "</p></div>" +
    '<div style="font-size:12px;color:#666;font-style:italic;margin-top:8px;">Original post: ' +
    escapeHTML(rawText.substring(0, 120)) + "…</div>";

  // FR-2: interactive keyword tags under the summary.
  const tags = normalizeKeywords(aiResult.keywords);
  if (tags.length > 0) {
    card.appendChild(buildTagRow(tags));
  }

  // Non-destructive by design: never remove or replace LinkedIn's React-managed
  // nodes (innerHTML="" made LinkedIn's bundle throw on reconciliation).
  // We only hide the original commentary and insert our card as its sibling.
  textElement.style.display = "none";
  textElement.setAttribute("data-ai-learn-hidden", "true");

  if (textElement.parentNode) {
    textElement.parentNode.insertBefore(card, textElement);
  } else {
    textElement.style.display = ""; // fallback: original node detached, just append
    textElement.appendChild(card);
  }
}

// ---------------------------------------------------------------------------
// FR-3: Curated micro-lesson injection (dashed badge box + study tags)
// ---------------------------------------------------------------------------

// --- Lesson library: 5 lessons generated per call, reused across sessions ---
const LESSON_LIBRARY_MAX = 25;
let lessonLibrary = [];
let lessonLibrarySaveTimer = null;

function saveLessonLibrarySoon() {
  if (lessonLibrarySaveTimer) clearTimeout(lessonLibrarySaveTimer);
  lessonLibrarySaveTimer = setTimeout(() => {
    try {
      if (!isExtensionAlive()) return;
      chrome.storage.local.set({ lessonLibrary: lessonLibrary });
    } catch (_e) {
      /* ignore */
    }
  }, 500);
}

async function getLessonData() {
  // 1) reuse an unused lesson from the library (zero API cost)
  let pick = lessonLibrary.find((l) => l && !l.used && l.lesson);
  if (!pick && lessonLibrary.length >= LESSON_LIBRARY_MAX) {
    // 2) library full & all used: reset flags -> spaced repetition, zero cost
    lessonLibrary.forEach((l) => (l.used = false));
    pick = lessonLibrary.find((l) => l && !l.used && l.lesson);
  }
  if (pick) {
    pick.used = true;
    saveLessonLibrarySoon();
    return pick;
  }

  // 3) library low: generate FRESH_LESSONS_PER_CALL lessons in ONE call
  const avoided = Array.from(seenLessonTopics).slice(-10);
  const prompt =
    "Generate " + FRESH_LESSONS_PER_CALL + " distinct micro-lessons for a professional learning during feed scrolling. " +
    "Domains: business operations, leadership, execution frameworks, organizational strategy." +
    (topicPreference ? " Prefer topics about: " + topicPreference + "." : "") +
    (avoided.length ? " Avoid: " + avoided.join("; ") + "." : "") +
    " Each lesson body STRICTLY under " + MAX_LESSON_WORDS + " words: one concrete model or tactic, zero fluff.";

  const gen = await queryGemini(prompt, {
    temperature: 0.8,
    maxOutputTokens: 400 * FRESH_LESSONS_PER_CALL,
    responseSchema: LESSON_SCHEMA
  });
  if (!gen || !Array.isArray(gen.lessons) || gen.lessons.length === 0) return null;

  gen.lessons.forEach((l) => {
    if (l && l.lesson) {
      lessonLibrary.push({
        topic: String(l.topic || "Business Excellence"),
        lesson: String(l.lesson),
        keywords: Array.isArray(l.keywords) ? l.keywords : [],
        used: false
      });
    }
  });
  while (lessonLibrary.length > LESSON_LIBRARY_MAX) lessonLibrary.shift();

  const fresh = lessonLibrary.find((l) => l && !l.used && l.lesson);
  if (fresh) {
    fresh.used = true;
    if (fresh.topic) seenLessonTopics.add(String(fresh.topic));
  }
  saveLessonLibrarySoon();
  return fresh;
}

async function injectAILesson(anchorPostElement) {
  if (deepDiveShown) return;
  const lessonData = await getLessonData();
  if (!lessonData || !lessonData.lesson) return;

  if (lessonData.topic) seenLessonTopics.add(String(lessonData.topic));

  const topic = escapeHTML(String(lessonData.topic || "Business Excellence").trim());
  const body = escapeHTML(enforceWordLimit(String(lessonData.lesson || "").trim(), MAX_LESSON_WORDS));
  const tags = normalizeKeywords(lessonData.keywords);

  const lessonNode = document.createElement("div");
  lessonNode.setAttribute("data-ai-lesson", "true");
  lessonNode.style.cssText =
    "background:#fdfdfd;border:2px dashed #0a66c2;border-radius:8px;padding:20px;margin:15px 0;" +
    "font-family:system-ui,sans-serif;box-shadow:0 4px 12px rgba(0,0,0,0.05);";
  lessonNode.innerHTML =
    '<div style="display:flex;align-items:center;margin-bottom:12px;">' +
    '<span style="background:#0a66c2;color:#fff;padding:4px 8px;border-radius:4px;font-size:11px;font-weight:bold;text-transform:uppercase;margin-right:10px;">⚡ AI Micro-Lesson</span>' +
    '<strong style="color:#191919;font-size:15px;">' + topic + "</strong></div>" +
    '<p style="color:#333;font-size:14px;line-height:1.5;margin:0 0 12px 0;">' + body + "</p>";

  if (tags.length > 0) {
    const tagRow = buildTagRow(tags);
    tagRow.style.borderTop = "1px solid #eee";
    lessonNode.appendChild(tagRow);
  }

  if (anchorPostElement.parentNode) {
    try {
      anchorPostElement.parentNode.insertBefore(lessonNode, anchorPostElement.nextSibling);
      stats.lessons++;
      saveStatsSoon();
    } catch (err) {
      console.warn("[AI Learning Booster] Lesson insert error (ignored):", err);
    }
  }
}

// ---------------------------------------------------------------------------
// Shared UI helpers (FR-2: click tag -> optimized Google study search)
// ---------------------------------------------------------------------------

function buildTagRow(keywords) {
  const row = document.createElement("div");
  row.style.cssText =
    "display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:10px;padding-top:8px;border-top:1px solid #ebebeb;";

  const label = document.createElement("span");
  label.style.cssText = "font-size:11px;color:#777;font-weight:600;text-transform:uppercase;";
  label.textContent = "📚 Study:";
  row.appendChild(label);

  keywords.forEach((keyword) => {
    const tag = document.createElement("button");
    tag.type = "button";
    tag.style.cssText =
      "background:#eef3f8;color:#0a66c2;padding:3px 8px;border:none;border-radius:12px;" +
      "font-size:12px;font-weight:600;cursor:pointer;";
    tag.textContent = "🔍 " + keyword;
    tag.addEventListener("click", () => {
      // FR-2: optimized query with technical terms appended.
      const query = keyword + " framework business skill";
      window.open("https://www.google.com/search?q=" + encodeURIComponent(query), "_blank", "noopener");
    });
    row.appendChild(tag);
  });

  return row;
}

function normalizeKeywords(keywords) {
  if (!Array.isArray(keywords)) return [];
  return keywords
    .map((k) => String(k || "").trim())
    .filter((k) => k.length > 0 && k.length < 40)
    .slice(0, MAX_KEYWORDS);
}

function enforceWordLimit(text, limit) {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length <= limit) return text;
  return words.slice(0, limit - 1).join(" ") + "…";
}

function escapeHTML(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function saveStatsSoon() {
  if (statsSaveTimer) clearTimeout(statsSaveTimer);
  statsSaveTimer = setTimeout(() => {
    try {
      if (!isExtensionAlive()) return;
      chrome.storage.local.set({
        aiStats: stats,
        aiEngineStatus: { running: true, url: location.href, postsSeen: stats.processed, time: Date.now() }
      });
    } catch (_e) {
      /* never let diagnostics throw */
    }
  }, 500);
}

function findTextElement(postElement) {
  for (const selector of TEXT_SELECTORS) {
    const el = postElement.querySelector(selector);
    if (el && (el.innerText || "").trim().length >= 20) return el;
  }
  // Heuristic fallback: pick the longest text-bearing span/p inside the post.
  // Works even when LinkedIn renames its CSS classes.
  let best = null;
  let bestLen = 0;
  postElement.querySelectorAll('span[dir="ltr"], p, span').forEach((el) => {
    const len = (el.innerText || "").trim().length;
    if (len > bestLen && len < 8000) {
      best = el;
      bestLen = len;
    }
  });
  return bestLen >= 20 ? best : null;
}

// ---------------------------------------------------------------------------
// Lite mode + Pause: hide/restore without extra API calls
// ---------------------------------------------------------------------------

function hidePost(postElement) {
  // Absolute safety net: NEVER hide a page-level or oversized container
  // (that would blank the whole feed). A real post card is well under this size.
  try {
    const tag = postElement.tagName;
    const textLen = (postElement.innerText || "").trim().length;
    if (
      tag === "BODY" || tag === "HTML" || tag === "MAIN" || tag === "SECTION" ||
      tag === "UL" || tag === "OL" || textLen > 8000 ||
      (postElement.getAttribute && postElement.getAttribute("role") === "feed")
    ) {
      console.warn("[AI Learning Booster] Refused to hide oversized/structural container (" + tag + ", " + textLen + " chars).");
      return;
    }
  } catch (_e) {
    return;
  }
  postElement.style.display = "none";
  postElement.setAttribute("data-ai-learn-skip", "true");
}

// Brings one post back to its original LinkedIn look.
function restorePost(postElement) {
  postElement.style.display = "";
  postElement.removeAttribute("data-ai-learn-skip");
  postElement.querySelectorAll("[data-ai-learn-card]").forEach((n) => n.remove());
  postElement.querySelectorAll("[data-ai-learn-hidden]").forEach((el) => {
    el.style.display = "";
    el.removeAttribute("data-ai-learn-hidden");
  });
}

// Applies the current mode/pause state to everything already processed.
function applyModeAndPause() {
  if (paused) {
    // Full pause: restore the original LinkedIn experience.
    processedRegistry.forEach(restorePost);
    document.querySelectorAll('[data-ai-lesson="true"]').forEach((n) => n.remove());
    return;
  }

  processedRegistry.forEach((post) => {
    restorePost(post);
    const entry = post[RESULT_CACHE_KEY];
    if (entry && entry.aiResult) {
      if (entry.aiResult.decision === "SKIP") {
        hidePost(post);
      } else if (mode === "full") {
        const textElement = findTextElement(post);
        if (textElement) {
          transformPostUI(post, textElement, entry.aiResult, entry.rawText || "");
        }
      }
    }
  });

  // Pick up any posts that appeared while paused.
  scanForPosts(document);
}

// ---------------------------------------------------------------------------
// Gemini transport: all network calls happen in background.js (MV3 CORS rules)
// ---------------------------------------------------------------------------

function reportError(message) {
  try {
    console.warn("[AI Learning Booster]", message);
    if (!isExtensionAlive()) return;
    chrome.storage.local.set({
      aiLastError: { message: String(message), time: new Date().toLocaleTimeString() }
    });
  } catch (_e) {
    /* never let diagnostics throw */
  }
}

function clearError() {
  try {
    if (!isExtensionAlive()) return;
    chrome.storage.local.set({ aiLastError: null });
  } catch (_e) {
    /* ignore */
  }
}

function queryGemini(prompt, opts) {
  return new Promise((resolve) => {
    if (!isExtensionAlive()) {
      console.warn("[AI Learning Booster] Extension was reloaded — hard-reload this LinkedIn tab (Cmd+Shift+R) to run the new version.");
      resolve(null);
      return;
    }
    try {
      chrome.runtime.sendMessage({ type: "GEMINI_QUERY", prompt: prompt, opts: opts || {} }, (response) => {
        try {
          if (chrome.runtime.lastError) {
            reportError(chrome.runtime.lastError.message);
            resolve(null);
            return;
          }
          if (response && response.ok) {
            clearError();
            resolve(response.data);
          } else {
            reportError((response && response.error) || "Unknown Gemini error");
            resolve(null);
          }
        } catch (_e) {
          resolve(null);
        }
      });
    } catch (err) {
      reportError("Messaging error: " + (err && err.message ? err.message : err));
      resolve(null);
    }
  });
}

// ---------------------------------------------------------------------------
// Deep-Dive takeover: after DEEP_DIVE_AFTER_POSTS processed posts (any mode) the feed is covered
// by a full-screen 5-minute executive micro-read generated with the
// randomization & non-duplication engine below.
// ---------------------------------------------------------------------------

const DEEP_DIVE_SCHEMA = {
  type: "OBJECT",
  properties: {
    title: { type: "STRING" },
    thesis: { type: "STRING" },
    case_study: { type: "STRING" },
    breakdown: { type: "STRING" },
    rhetoric_tactic: { type: "STRING" },
    mental_model: { type: "STRING" },
    checklist: { type: "ARRAY", items: { type: "STRING" } }
  },
  required: ["title", "thesis", "case_study", "breakdown", "rhetoric_tactic", "mental_model", "checklist"]
};


const MATRIX = {
  domains: [
    { id: "working-capital", label: "Working Capital & Margin Mechanics", cue: "DSO/DIO/DPO, cash conversion cycles, gross-to-net leakage" },
    { id: "gtm-pricing", label: "Go-To-Market & Pricing Power", cue: "discounting authority, packaging, renewal elasticity" },
    { id: "supply-chain", label: "Supply Chain & Fulfilment Bottlenecks", cue: "MOQs, expedite spend, dock-to-stock variance" },
    { id: "org-design", label: "Org Design & Middle-Management Layers", cue: "span of control, approval hops, shadow escalation" },
    { id: "ma-integration", label: "M&A / Post-Merger Integration", cue: "ERP cutovers, comp harmonization, duplicate G&A" },
    { id: "crisis-turnaround", label: "Crisis & Turnaround Execution", cue: "13-week cash flow, covenant waivers, triage cadence" },
  ],
  dilemmas: [
    { id: "cash-vs-moat", label: "Short-Term Cash vs. Long-Term Moat" },
    { id: "speed-vs-controls", label: "Speed to Market vs. Operational Controls" },
    { id: "std-vs-custom", label: "Standardization vs. Key-Account Customization" },
    { id: "vision-vs-autonomy", label: "Founder/CEO Vision vs. Operating Autonomy" },
    { id: "growth-vs-unit-econ", label: "Growth Velocity vs. Unit Economics" },
  ],
  anchors: [
    { id: "case", label: "A real mid-market operating case or turnaround" },
    { id: "inflection", label: "A pivotal company inflection point (scaling from Series B/mid-market to scale)" },
    { id: "memo", label: "A board memo, post-mortem, or operating review friction point" },
    { id: "toc", label: "Theory of Constraints (The Goal) bottleneck lens" },
    { id: "hom", label: "High Output Management throughput/leverage lens" },
    { id: "rumelt", label: "Good Strategy Bad Strategy kernel/proximate-objective lens" },
    { id: "antifragile", label: "Antifragile convex/optionality lens" },
    { id: "systems", label: "Thinking in Systems feedback-loop/delay lens" },
  ],
  arenas: [
    { id: "board-room", label: "Board meeting defense", tone: "terse, fiduciary, numbers-first" },
    { id: "all-hands", label: "All-hands operational reset", tone: "candid, unsentimental, action-bound" },
    { id: "key-account", label: "Tough key-account renegotiation", tone: "firm, margin-protective, transactional" },
    { id: "vp-staff", label: "VP staff-meeting intervention", tone: "diagnostic, accountability-heavy" },
  ],
  scales: [
    "~140 employees, flat cash buffer",
    "~380 employees, multi-site fulfilment",
    "~720 employees, post-acquisition drag",
    "~950 employees, decelerating NRR",
  ],
};

function createSeededRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createRng(seed) {
  if (typeof seed === "number") {
    return createSeededRng(seed);
  }
  const webCrypto = globalThis.crypto;
  if (webCrypto && typeof webCrypto.getRandomValues === "function") {
    const buf = new Uint32Array(1);
    return () => {
      webCrypto.getRandomValues(buf);
      return buf[0] / 4294967296;
    };
  }
  return Math.random;
}

function pickIndex(length, rng) {
  const webCrypto = globalThis.crypto;
  if (rng === Math.random && webCrypto && typeof webCrypto.getRandomValues === "function") {
    const maxUnbiased = Math.floor(0x100000000 / length) * length;
    const buf = new Uint32Array(1);
    let value = maxUnbiased;
    while (value >= maxUnbiased) {
      webCrypto.getRandomValues(buf);
      value = buf[0];
    }
    return value % length;
  }
  return Math.floor(rng() * length);
}

function pick(list, rng) {
  return list[pickIndex(list.length, rng)];
}

function getMatrixCardinality(matrix = MATRIX) {
  return (
    matrix.domains.length *
    matrix.dilemmas.length *
    matrix.anchors.length *
    matrix.arenas.length *
    matrix.scales.length
  );
}

function buildExecutiveDeepDivePrompt(deepDiveHistory = [], options = {}) {
  const { seed, maxAttempts = 64 } = options;
  const rng = createRng(seed);
  const recentSet = new Set(deepDiveHistory.slice(-40).map((entry) => entry.toLowerCase()));

  let selection;
  let signature = "";

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const domain = pick(MATRIX.domains, rng);
    const dilemma = pick(MATRIX.dilemmas, rng);
    const anchor = pick(MATRIX.anchors, rng);
    const arena = pick(MATRIX.arenas, rng);
    const scale = pick(MATRIX.scales, rng);

    signature = `${domain.id}::${dilemma.id}::${anchor.id}::${arena.id}::${scale}`;
    const alreadyUsed = recentSet.has(signature.toLowerCase());

    selection = { domain, dilemma, anchor, arena, scale };
    if (!alreadyUsed) break;
  }

  const { domain, dilemma, anchor, arena, scale } = selection;
  const totalSpace = getMatrixCardinality();

  let prompt =
    "You are a seasoned turnaround COO and board advisor who has scaled and rescued mid-size companies, cutting through MBA clichés and consultant decks to expose the messy operational reality of running a growing business.\n" +
    "Your reader is a VP of Operations, COO, or CEO of a mid-size company (roughly 100–1,000 employees) building sharp judgment around capital allocation, execution cadence, organizational bottlenecks, and leadership trade-offs.\n\n" +
    "Generate a high-density, 5-minute micro-read (750–900 words) that dissects ONE concrete operating mechanism, executive decision, or organizational bottleneck.\n\n" +
    "ASSIGNED INTERSECTION (pre-sampled locally from a " + totalSpace + "-cell 5D matrix; do NOT substitute another):\n" +
    `- DOMAIN: ${domain.label} (focus mechanics: ${domain.cue})\n` +
    `- DILEMMA AXIS: ${dilemma.label}\n` +
    `- ANCHOR LENS: ${anchor.label}\n` +
    `- PERSUASION ARENA: ${arena.label} (register: ${arena.tone})\n` +
    `- COMPANY PROFILE: ${scale}\n` +
    `- INTERSECTION_KEY: ${signature}\n\n` +
    "STRICT CONTENT & STYLE RULES:\n" +
    "- Start in the middle of the operating tension or decision—no throat-clearing or generic context setting.\n" +
    "- Ground every claim in concrete mechanisms (cash conversion cycles, SLA trade-offs, incentive structures, approval bottlenecks, headcount ratios, or customer churn mechanics)—never broad summaries.\n" +
    "- Explicitly analyze second-order consequences and why well-intentioned initiatives backfire on the floor or in the field.\n" +
    "- Write in crisp, direct prose. Ban corporate/MBA buzzwords (e.g., 'synergy', 'north star', 'align stakeholders', 'circle back', 'unlock value', 'holistic', 'paradigm shift').\n\n" +
    "OUTPUT FORMAT:\n" +
    "Return ONLY a raw, valid JSON object with no markdown formatting, code fences, or extra commentary. Fill these exact fields (high clarity, authority, zero fluff; concrete numbers, metrics, and real mechanics):\n" +
    '- "title": a punchy, specific operating title\n' +
    '- "thesis": the core executive lesson in exactly 2 crisp sentences\n' +
    '- "case_study": ~275 words — the exact operating situation/event, commercial or operational stakes, cash/capacity/talent constraints, and the specific executive action taken\n' +
    '- "breakdown": ~275 words — first-principles analysis of WHY it worked or failed (resource/throughput mechanics, comp/KPI incentives, second-order effects)\n' +
    '- "rhetoric_tactic": ~150 words — ONE specific framing or persuasion move usable in the assigned arena, including a short example phrasing in quotes\n' +
    '- "mental_model": the takeaway as one named mental model with a single-sentence definition\n' +
    '- "checklist": exactly ONE actionable executive decision rule as a single sentence\n\n' +
    "Total across all fields: 750–900 words.\n";

  if (deepDiveHistory.length > 0) {
    prompt +=
      "\nPreviously covered signatures/topics — do NOT reuse or paraphrase: " +
      deepDiveHistory.slice(-20).join("; ") +
      ".";
  }

  return { prompt, selection, signature };
}


// function buildExecutiveDeepDivePrompt() {
//   let prompt =
//     "You are a seasoned turnaround COO and board advisor who has scaled and rescued mid-size companies, cutting through MBA clichés and consultant decks to expose the messy operational reality of running a growing business.\n" +
//     "Your reader is a VP of Operations, COO, or CEO of a mid-size company (roughly 100–1,000 employees) building sharp judgment around capital allocation, execution cadence, organizational bottlenecks, and leadership trade-offs.\n\n" +
//     "Generate a high-density, 5-minute micro-read (750–900 words) that dissects ONE concrete operating mechanism, executive decision, or organizational bottleneck.\n\n" +
//     "MANDATORY 3D MATRIX (Silently select ONE unique intersection before writing; never repeat generic business clichés):\n" +
//     "1. DOMAIN: Working Capital & Margin Mechanics | Go-To-Market & Pricing Power | Supply Chain & Fulfilment Bottlenecks | Org Design & Middle-Management Layers | M&A / Post-Merger Integration | Crisis & Turnaround Execution\n" +
//     "2. DILEMMA AXIS: Short-Term Cash vs. Long-Term Moat | Speed to Market vs. Operational Controls | Standardization vs. Key-Account Customization | Founder/CEO Vision vs. Operating Autonomy | Growth Velocity vs. Unit Economics\n" +
//     "3. ANCHOR LENS: A real mid-market operating case or turnaround | A pivotal company inflection point (scaling from Series B/mid-market to scale) | A board memo, post-mortem, or operating review friction point | A mental model from (The Goal / Theory of Constraints, High Output Management, Good Strategy Bad Strategy, Antifragile, Thinking in Systems)\n\n" +
//     "STRICT CONTENT & STYLE RULES:\n" +
//     "- Start in the middle of the operating tension or decision—no throat-clearing or generic context setting.\n" +
//     "- Ground every claim in concrete mechanisms (cash conversion cycles, SLA trade-offs, incentive structures, approval bottlenecks, headcount ratios, or customer churn mechanics)—never broad summaries.\n" +
//     "- Explicitly analyze second-order consequences and why well-intentioned initiatives backfire on the floor or in the field.\n" +
//     "- Write in crisp, direct prose. Ban corporate/MBA buzzwords (e.g., 'synergy', 'north star', 'align stakeholders', 'circle back', 'unlock value', 'holistic', 'paradigm shift').\n\n" +
//     "OUTPUT FORMAT:\n" +
//     "Return ONLY a raw, valid JSON object with no markdown formatting, code fences, or extra commentary. Fill these exact fields (high clarity, authority, zero fluff; concrete numbers, metrics, and real mechanics):\n" +
//     '- "title": a punchy, specific operating title\n' +
//     '- "thesis": the core executive lesson in exactly 2 crisp sentences\n' +
//     '- "case_study": ~275 words — the exact operating situation/event, commercial or operational stakes, cash/capacity/talent constraints, and the specific executive action taken\n' +
//     '- "breakdown": ~275 words — first-principles analysis of WHY it worked or failed (resource/throughput mechanics, comp/KPI incentives, second-order effects)\n' +
//     '- "rhetoric_tactic": ~150 words — ONE specific framing or persuasion move usable in a board meeting, all-hands, or tough negotiation with a VP/key customer, including a short example phrasing in quotes\n' +
//     '- "mental_model": the takeaway as one named mental model with a single-sentence definition\n' +
//     '- "checklist": exactly ONE actionable executive decision rule as a single sentence\n\n' +
//     "Total across all fields: 750–900 words.\n";

//   if (deepDiveHistory.length > 0) {
//     prompt += "\nPreviously covered — do NOT reuse these topics or anchors: " + deepDiveHistory.slice(-20).join("; ") + ".";
//   }

//   return prompt;
// }

function buildDeepDivePrompt() {
  let prompt =
  "You are a retired Cabinet Secretary and seasoned civil services mentor known for piercing through coaching-institute clichés and teaching the messy, unvarnished reality of Indian governance.\n" +
  "Your reader is a UPSC Civil Services Mains-qualified candidate preparing for the Personality Test (Interview), whose long-term goal is to become a sharp, ethical, and practical decision-maker in public office.\n\n" +
  "Generate a high-density, 5-minute micro-read (750–900 words) that dissects ONE concrete governance mechanism, administrative decision, or behavioral bottleneck.\n\n" +
  "MANDATORY 3D MATRIX (Silently select ONE unique intersection before writing; never repeat standard GS tropes):\n" +
  "1. DOMAIN: Public Finance & Fiscal Trade-offs | Welfare & Last-Mile Leakage | Crowd Psychology & Law-and-Order | Crisis Communication & Rumor Control | Mega-Infrastructure & Land Acquisition | Bureaucratic Politics & Institutional Reform\n" +
  "2. DILEMMA AXIS: Rule of Law vs. Ground Compassion | Speed vs. Procedural Accountability | Central Standardization vs. Local Context | Political Executive vs. Civil Service Neutrality | Short-Term Relief vs. Long-Term Moral Hazard\n" +
  "3. ANCHOR LENS: An Indian district/state administrative case study (2000–2025) | A pivotal post-1947 policy/economic turning point | A lesser-known committee dissent note or civil servant memoir | A mental model from (Seeing Like a State, Thinking in Systems, The Arthashastra, The True Believer, Influence)\n\n" +
  "STRICT CONTENT & STYLE RULES:\n" +
  "- Start in the middle of the action or problem—no philosophical intro or throat-clearing.\n" +
  "- Ground every claim in concrete mechanisms (specific incentives, statutory powers, human psychology, or operational bottlenecks)—never broad summaries.\n" +
  "- Explicitly analyze second-order consequences and why well-intentioned policies fail on the ground.\n" +
  "- Write in crisp, direct prose. Ban corporate/coaching buzzwords (e.g., 'holistic', 'paradigm shift', 'synergy', 'multifaceted').\n\n" +
  "OUTPUT FORMAT:\n" +
  "Return ONLY a raw, valid JSON object with no markdown formatting, code fences, or extra commentary. Fill these exact fields (high clarity, authority, zero fluff; concrete numbers, names, and real mechanics):\n" +
  '- "title": a punchy, specific title\n' +
  '- "thesis": the core administrative lesson in exactly 2 crisp sentences\n' +
  '- "case_study": ~275 words — the exact situation/event, the administrative stakes, resource or crowd-mood constraints, and the specific action taken\n' +
  '- "breakdown": ~275 words — first-principles analysis of WHY it worked or failed (resource distribution mechanics, incentive alignment, second-order effects)\n' +
  '- "rhetoric_tactic": ~150 words — ONE specific framing or persuasion technique from the case, usable before an Interview Board, hostile crowd, or political executive, including a short example phrasing in quotes\n' +
  '- "mental_model": the takeaway as one named mental model with a single-sentence definition\n' +
  '- "checklist": exactly ONE actionable decision-making rule as a single sentence\n\n' +
  "Total across all fields: 750–900 words.\n";

  if (deepDiveHistory.length > 0) {
    prompt += "\nPreviously covered — do NOT reuse these topics or anchors: " + deepDiveHistory.slice(-20).join("; ") + ".";
  }
  return prompt;
}


function randomDeepDivePrompt({
  governanceHistory = [],
  execHistory = [],
  builders = [
    // { fn: buildDeepDivePrompt, history: governanceHistory },
    { fn: buildExecutiveDeepDivePrompt, history: execHistory },
  ],
} = {}) {
  if (!Array.isArray(builders) || builders.length === 0) {
    throw new Error("builders must be a non-empty array of prompt builder entries.");
  }

  const index = Math.floor(Math.random() * builders.length);
  const selected = builders[index];

  const built = typeof selected === "function" ? selected() : selected.fn(selected.history);

  // Builders may return either a prompt string or { prompt, selection, signature }.
  // Normalize to { prompt, signature } so callers always send a STRING to Gemini.
  if (typeof built === "string") {
    return { prompt: built, signature: "" };
  }
  if (built && typeof built.prompt === "string") {
    return { prompt: built.prompt, signature: String(built.signature || "") };
  }
  throw new Error("Prompt builder returned an unusable value (expected a string or { prompt }).");
}

async function generateDeepDive() {
  // Pass the real history so the matrix non-repeat check can do its job.
  const { prompt, signature } = randomDeepDivePrompt({ execHistory: deepDiveHistory });
  const gen = await queryGemini(prompt, {
    temperature: 0.9,
    maxOutputTokens: 2200,
    responseSchema: DEEP_DIVE_SCHEMA
  });
  if (gen && gen.title && gen.case_study) {
    deepDiveHistory.push(String(gen.title));
    if (signature) deepDiveHistory.push(signature); // intersection key for the non-repeat check
    while (deepDiveHistory.length > DEEP_DIVE_HISTORY_MAX) deepDiveHistory.shift();
    try {
      if (isExtensionAlive()) chrome.storage.local.set({ deepDiveHistory: deepDiveHistory });
    } catch (_e) {
      /* ignore */
    }
    return gen;
  }
  return null;
}

let deepDiveRoot = null;
let deepDiveBadge = null;
let lastDeepDive = null;

function showDeepDiveOverlay() {
  if (!deepDiveRoot) {
    deepDiveRoot = document.createElement("div");
    deepDiveRoot.setAttribute("data-ai-deep-dive", "true");
    deepDiveRoot.style.cssText =
      "position:fixed;inset:0;z-index:2147483647;overflow-y:auto;" +
      "background:linear-gradient(160deg,#0b1f33 0%,#12263f 55%,#0e2a47 100%);" +
      "color:#eef3f8;font-family:-apple-system,system-ui,sans-serif;padding:44px 22px 80px 22px;";
    document.body.appendChild(deepDiveRoot);
  }
  deepDiveRoot.style.display = "block";
  return deepDiveRoot;
}

function renderDeepDiveLoading() {
  const root = showDeepDiveOverlay();
  root.innerHTML =
    '<div style="max-width:760px;margin:80px auto;text-align:center;">' +
    '<div style="font-size:12px;letter-spacing:2px;color:#7fb3ff;text-transform:uppercase;">⚡ Daily Deep-Dive</div>' +
    '<h1 style="font-size:28px;margin:18px 0 10px;">Composing your 5-minute executive read…</h1>' +
    '<p style="color:#9fb6cb;font-size:15px;">' + DEEP_DIVE_AFTER_POSTS + " posts processed — the feed is paused while your lesson is generated.</p></div>";
}

function renderDeepDive(lesson) {
  lastDeepDive = lesson;
  const root = showDeepDiveOverlay();
  const allText = [lesson.thesis, lesson.case_study, lesson.breakdown, lesson.rhetoric_tactic, lesson.mental_model]
    .concat(Array.isArray(lesson.checklist) ? lesson.checklist : [])
    .join(" ");
  const words = allText.split(/\s+/).filter(Boolean).length;
  const minutes = Math.max(1, Math.round(words / 180));
  const checklistItems = (Array.isArray(lesson.checklist) ? lesson.checklist : [])
    .map((item) => '<li style="margin:8px 0;">✅ ' + escapeHTML(String(item)) + "</li>")
    .join("");
  const section = (heading, body) =>
    '<h2 style="font-size:15px;letter-spacing:1.5px;text-transform:uppercase;color:#7fb3ff;margin:34px 0 10px;">' +
    heading +
    '</h2><p style="font-size:16.5px;line-height:1.85;color:#cfe0ef;margin:0 0 4px 0;white-space:pre-wrap;">' +
    escapeHTML(String(body || "")) +
    "</p>";
  const btn = (id, label, bg) =>
    '<button id="' + id + '" style="background:' + bg + ';color:#0b1f33;border:none;border-radius:6px;padding:11px 18px;font-size:13px;font-weight:700;cursor:pointer;">' +
    label + "</button>";

  root.innerHTML =
    '<div style="max-width:820px;margin:0 auto;">' +
    '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">' +
    '<div style="font-size:12px;letter-spacing:2px;color:#7fb3ff;text-transform:uppercase;">⚡ Daily Deep-Dive · ' +
    words + " words · ~" + minutes + ' min read</div><div style="display:flex;gap:8px;">' +
    btn("ddNew", "🔄 New lesson", "#7fb3ff") +
    btn("ddDone", "✅ Done", "#2f6f4f") +
    "</div></div>" +
    '<h1 style="font-size:31px;line-height:1.3;margin:26px 0 14px;color:#ffffff;">' + escapeHTML(String(lesson.title || "Deep Dive")) + "</h1>" +
    '<div style="background:rgba(127,179,255,0.13);border-left:4px solid #7fb3ff;padding:15px 18px;border-radius:6px;margin-bottom:10px;font-size:16px;line-height:1.7;color:#dceafc;white-space:pre-wrap;">' +
    escapeHTML(String(lesson.thesis || "")) +
    "</div>" +
    section("The Real-World Case", lesson.case_study) +
    section("First-Principles Breakdown", lesson.breakdown) +
    section("Rhetoric &amp; Communication Tactical Takeaway", lesson.rhetoric_tactic) +
    section("Mental Model &amp; Actionable Rule", lesson.mental_model) +
    '<ul style="list-style:none;padding:0;margin:14px 0 0 0;font-size:16.5px;line-height:1.8;color:#cfe0ef;">' + checklistItems + "</ul>" +
    '<div style="margin:44px 0 20px;display:flex;gap:10px;flex-wrap:wrap;">' +
    btn("ddDone2", "✅ Done — back to feed", "#2f6f4f") +
    btn("ddResume", "▶ Resume feed processing", "#7fb3ff") +
    "</div></div>";

  root.querySelectorAll("#ddDone, #ddDone2").forEach((b) => b.addEventListener("click", closeDeepDiveOverlay));
  root.querySelector("#ddResume").addEventListener("click", resumeFeedAfterDeepDive);
  root.querySelector("#ddNew").addEventListener("click", async () => {
    renderDeepDiveLoading();
    const fresh = await generateDeepDive();
    renderDeepDive(fresh || FALLBACK_DEEP_DIVE);
  });
}

function closeDeepDiveOverlay() {
  if (deepDiveRoot) deepDiveRoot.style.display = "none";
  showDeepDiveBadge();
}

function showDeepDiveBadge() {
  if (!deepDiveBadge) {
    deepDiveBadge = document.createElement("div");
    deepDiveBadge.setAttribute("data-ai-deep-dive-badge", "true");
    deepDiveBadge.style.cssText =
      "position:fixed;right:20px;bottom:20px;z-index:2147483647;background:#0b1f33;color:#eef3f8;" +
      "border:1px solid #7fb3ff;border-radius:10px;padding:12px 14px;font-family:system-ui,sans-serif;" +
      "font-size:12px;box-shadow:0 8px 24px rgba(0,0,0,0.35);";
    deepDiveBadge.innerHTML =
      '<div style="margin-bottom:8px;">🎓 Deep-dive done — feed processing paused.</div>' +
      '<button id="ddReopen" style="background:#7fb3ff;color:#0b1f33;border:none;border-radius:5px;padding:7px 10px;font-size:11px;font-weight:700;cursor:pointer;margin-right:6px;">Reopen lesson</button>' +
      '<button id="ddResume2" style="background:#2f6f4f;color:#fff;border:none;border-radius:5px;padding:7px 10px;font-size:11px;font-weight:700;cursor:pointer;">▶ Resume feed</button>';
    document.body.appendChild(deepDiveBadge);
    deepDiveBadge.querySelector("#ddReopen").addEventListener("click", () => {
      if (lastDeepDive) renderDeepDive(lastDeepDive);
    });
    deepDiveBadge.querySelector("#ddResume2").addEventListener("click", resumeFeedAfterDeepDive);
  }
  deepDiveBadge.style.display = "block";
}

function resumeFeedAfterDeepDive() {
  deepDiveShown = false;
  postsProcessed = 0; // next DEEP_DIVE_AFTER_POSTS cycle starts now
  if (deepDiveRoot) deepDiveRoot.style.display = "none";
  if (deepDiveBadge) deepDiveBadge.style.display = "none";
  console.info("[AI Learning Booster] Feed resumed — next deep-dive after " + DEEP_DIVE_AFTER_POSTS + " posts.");
  scanForPosts(document);
}

async function startDeepDive() {
  deepDiveShown = true; // stop processing further posts in every mode
  console.info("[AI Learning Booster] " + DEEP_DIVE_AFTER_POSTS + " posts processed — switching to the deep-dive learning page.");
  renderDeepDiveLoading();
  const lesson = await generateDeepDive();
  renderDeepDive(lesson || FALLBACK_DEEP_DIVE);
}

// Offline fallback: a full sample deep-dive, shown if the API call fails.
const FALLBACK_DEEP_DIVE = {
  title: `The 90-Second Cadence: How the Berlin Airlift Turned a Blockade Into a Scheduling Problem`,
  thesis: `When a crisis outruns your stock of resources, victory goes to whoever converts the problem from "how much do we have?" into "how reliably can we move it?" The Berlin Airlift broke a superpower blockade with ruthless standardization and a published daily rhythm — not with more planes.`,
  case_study: `On 24 June 1948, Soviet forces sealed every road, rail line, and canal into West Berlin: roughly 2.3 million people stranded more than 100 miles inside hostile territory with little more than a month of food and six weeks of coal. Western leaders rejected both war and surrender and chose an improvised airlift. The constraints were brutal — cargo could move only by air, the city had three usable airfields (Tempelhof, Gatow, and Tegel, the last built in 90 days), and winter would demand about 5,400 tons a day while the first weeks averaged barely 2,500. Early operations were chaos: pilots invented their own routes, aircraft stacked in endless holding patterns, crews unloaded whatever sat nearest the cargo door. Then Maj. Gen. William Tunner — the architect of the WWII "Hump" airlift over the Himalayas — imposed a doctrine of "maximum tonnage in minimum time": one altitude per cargo type, one unloading method, zero pilot discretion. Weather stopped being a decision. Aircraft entered fixed 300-foot "block" stacks, descended on ground-controlled approach, and touched down at Tempelhof every 90 seconds. A pilot who missed one approach flew home with his load. On 15–16 April 1949 the system was stress-tested in the "Easter Parade": 1,383 flights landed in 24 hours and delivered 12,941 tons — more than the city had received in the airlift's entire first month. The blockade was lifted on 12 May 1949, with 278,000+ flights and about 2.3 million tons flown.`,
  breakdown: `Three mechanics did the work. First, stock was replaced by flow. Nobody could beat the blockade by accumulating reserves; the only question was the daily rate at which tons crossed a narrow aerial corridor. Tunner converted an existential crisis into one number — tons per day — and made every process serve it. Second, variance reduction beat capacity addition. The fleet barely grew; utilization exploded. Standard altitudes, standard unloads, and the "one approach only" rule removed queueing waste that had been eating the schedule. In queueing terms, the 90-second landing cadence bought throughput by shrinking service-time variance, not by adding servers. Third, the incentive structure flipped. Stalin's blockade was a bet that the West's resolve was a depreciating asset: every week of shortage taxed Berlin's morale and Western patience. The airlift made continuation of the bluff cost the Soviets political capital daily while costing the West only fuel and discipline — an asymmetric commitment device. Berliners' civil discipline — stretched rations, improvised "coal brigades," orderly queues — functioned as infrastructure: mass psychology held because the visible rhythm of landings replaced uncertainty with proof.`,
  rhetoric_tactic: `The tactical move is "externalize the audience." On 9 September 1948, Mayor Ernst Reuter stood before several hundred thousand people at Rathaus Schöneberg and did not plead with the Western ambassadors present. He looked past them: "Ihr Völker der Welt — schaut auf diese Stadt!" — "You peoples of the world — look upon this city!" He reframed a local supply crisis as a global referendum, converting distant observers into stakeholders who would feel shame for inaction. In a boardroom the same move sounds like: "I am not asking this room to approve a budget — I am asking you to decide what standard every market will judge us by after today." Name the audience beyond the room, and the decision stops being an internal favor and becomes a public commitment.`,
  mental_model: `The Conveyor-Belt Doctrine: a crisis is never solved by stock, only by rhythm. Convert the emergency into one published daily rate, delete every discretionary choice from the process, and let cadence compound on the worst day, not the best.`,
  checklist: [`Name your crisis as a single number (tons/day, tickets/day, cash-days), publish it where every contributor sees it daily, and redesign one workflow step this week that protects that number on your worst-weather day.`]
};
