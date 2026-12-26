# LinkedIn AI Learning Booster — Setup Guide

A Chrome extension (Manifest V3) that turns your LinkedIn feed into a
high-signal learning feed: hides low-value posts, summarizes high-value ones into
"Core Business Takeaways" with clickable study tags, injects ⚡ AI Micro-Lessons, and
opens a full-screen 🎓 Deep-Dive lesson after every 15 processed posts.

No backend, no database. The extension runs in your browser and calls the Google Gemini
API directly with your own key.

> **Privacy:** the text of feed posts (cleaned, max 1,200 characters each) is sent to
> Google Gemini to be judged. Your key, settings and stats stay in your browser's local
> storage; the key is sent only to Google with each Gemini call.

> **Unofficial:** not affiliated with or endorsed by LinkedIn or Google. LinkedIn's terms
> restrict extensions that modify its pages, so use it at your own risk.

---

## 1. Prerequisites

- Google Chrome (or any Chromium-based browser: Edge, Brave, Arc)
- A free Google Gemini API key (see step 3)

## 2. Install the extension (Load Unpacked)

1. Get the code: `git clone https://github.com/nirajNijju/linkdin_learn.git`
   (or **Code → Download ZIP** on GitHub, then unzip)
2. Open Chrome and go to `chrome://extensions`
3. Toggle **Developer mode** ON (top-right corner)
4. Click **"Load unpacked"** (top-left)
5. Select this folder (`linkdin_learn`) — the one containing `manifest.json`
6. The extension appears in the list as **"LinkedIn AI Learning Booster"**
7. (Optional) Click the puzzle-piece icon in the toolbar → pin the extension for easy access

## 3. Get a Gemini API Key

1. Go to **https://aistudio.google.com/apikey**
2. Sign in with your Google account
3. Click **"Create API key"** → choose a project (or let it create one)
4. Copy the key — it looks like: `AIzaSy.................` (starts with `AIzaSy`)
5. Keep it private; the free tier is enough for typical usage

## 4. Add the API Key in the Extension

1. Click the extension's icon in the Chrome toolbar (popup opens)
2. Paste your key into the **"Gemini API Key"** field
   - Click the 👁️ icon to check it: only the first and last 3 characters are shown (`AIz***xyz`)
   - Later, leave this field empty to keep the saved key
3. (Optional) Add a **Topic Preference** (e.g. `supply chain, pricing strategy`) —
   this steers which subjects the AI micro-lessons focus on
4. Click **"Save Configuration"**
5. You'll see: *"Saved! Changes apply to LinkedIn without a reload."*
6. (Optional) Click **"Test Connection"** to check that the key works with Gemini

**Where is the key stored?** Only in the extension's own IndexedDB inside your browser.
The script that runs on LinkedIn pages cannot read it. The background worker sends it
only to the Gemini API, in the `x-goog-api-key` header (never in the URL).

**Keep your key safe**
- The key is saved as **plain text** in your Chrome profile, so anyone with access to your
  computer account could read it. Don't use the extension on a shared computer.
- Create a separate key just for this extension, limited to the Gemini API.
- If billing is on, set a quota or budget alert in Google Cloud Console.
- If the key may have leaked, delete it in Google AI Studio and create a new one.

## 5. Use It

1. Open **https://www.linkedin.com/feed/**
2. Scroll normally. The extension will:
   - **Hide** posts Gemini rates as low-educational value (boasting, fluff, casual news)
   - **Keep + transform** high-value posts into a ✨ CORE BUSINESS TAKEAWAY card
   - Show 2–3 **📚 Study tags** under each kept post —
     clicking one opens a Google search like `<keyword> framework business skill`
   - Inject an **⚡ AI Micro-Lesson** box (dashed blue border) after every
     6th processed post, if that post was kept (Full mode only)
   - Open a **🎓 Deep-Dive** page after 15 processed posts (see below)
3. The popup shows live stats: **Processed / Kept / Skipped / Lessons**

### Text filter (regex, zero AI cost)
Before any AI call, every post's full text (including labels like *Promoted*) is
checked against a regex blacklist. Matches are hidden instantly without touching
Gemini — saving both quota and latency. Default blacklist (see `TEXT_BLACKLIST`
in `content.js`):

- `\bpromot\w*` — promoted / promote / promotes / promotion / promotional (any form)
- `\bsponsored\b`
- `\badvertisement\b`
- engagement bait ("comment YES below", …)

### Token economy (batching, caching, rate limits)

| Mechanism | Setting (in `content.js`) | Effect |
|---|---|---|
| Text diet | `AI_CHAR_LIMIT = 1200` | URLs / HTML tags / hashtags / emoji stripped, post text hard-capped before sending |
| Batched evaluation | `EVAL_BATCH_SIZE = 12`, `EVAL_CHAR_BUDGET = 12000` | up to 12 posts per Gemini call |
| Post-evaluation rate limit | `MAX_GEMINI_CALLS_PER_MINUTE = 3` | never more than 3 post-evaluation calls/min (typically ~1); queue waits for the next allowed slot. Lesson, deep-dive and retry calls are extra |
| Verdict cache | `VERDICT_CACHE_MAX = 300` | post content-hash → verdict, persisted in `chrome.storage.local`; re-rendered/scrolled-back posts cost 0 calls |
| Mode-aware prompts | — | Lite mode returns decisions only (no summaries) → minimal output tokens |
| Output caps | `maxOutputTokens` + `responseSchema` + `temperature: 0` | no rambles, no malformed-JSON retries |
| Lesson library | `FRESH_LESSONS_PER_CALL = 5`, `LESSON_LIBRARY_MAX = 25` | 5 lessons per generation call, reused (with spaced repetition) before generating more; cadence set by `LESSON_EVERY_N_POSTS = 6` |
| Retry | 429/503 → 1 retry after 5s | in `background.js` |
| Observability | popup: **Tokens today** | daily call/token counters from Gemini's `usageMetadata` |

With default settings the extension typically makes about **1 post-evaluation call
per minute**, covering up to 12 posts each.

### 🎓 Deep-Dive takeover (15-post gate, every mode)
After **15 processed posts** in a session, feed processing stops completely and
LinkedIn is covered by a full-screen dark "learning page" with a **5-minute
executive micro-read (750–900 words)** generated by a randomization &
non-duplication engine (Domain × Dilemma × Anchor × Arena × Company-size matrix, no clichés, past
titles remembered in `chrome.storage.local`). Structure: Title & Core Thesis →
The Real-World Case (~275w) → First-Principles Breakdown (~275w) → Rhetoric &
Communication Tactical Takeaway (~150w) → Mental Model & Actionable Rule.

Each deep-dive randomly uses one of two prompts (about 50/50): **business operations**
(the matrix above) or **Indian governance / UPSC interview prep**, where Gemini picks the
topic mix itself.

- **🔄 New lesson** — generate another deep-dive (1 API call)
- **✅ Done** — close the page; a floating badge keeps processing paused
- **▶ Resume feed** — start the next 15-post cycle
- If the API fails, a hardcoded fallback lesson is shown (see `FALLBACK_DEEP_DIVE`)
- Gate constant: `DEEP_DIVE_AFTER_POSTS = 15` in `content.js`

## 5b. Modes & Pause (popup controls, apply live — no reload)

| Control | Behavior |
|---|---|
| **✨ Full mode** | Hides low-value posts, replaces kept posts with ✨ Core Business Takeaway cards + 📚 study tags, injects ⚡ AI Micro-Lessons |
| **🧹 Lite mode** | **Filter only** — hides low-value posts; kept posts stay exactly as posted (no cards, tags, or lessons) |
| **⏸ Pause** | Engine goes idle and the feed is **restored to its original look** (hidden posts reappear, our cards/lessons are removed). No posts are counted while paused |
| **▶ Resume** | Re-applies the current mode to already-seen posts **instantly, using cached Gemini verdicts** (no extra API calls), then continues with new posts |

## 6. Troubleshooting

| Symptom | Fix |
|---|---|
| "No Gemini API key configured" in console | Open the popup and save a key (step 4) |
| `404 model not found` in console | Verify the model ID in `background.js` (`GEMINI_MODEL`) matches one available to your key in Google AI Studio |
| `429` errors | Free-tier rate limit — wait a minute and keep scrolling |
| `400/403` errors | Key is invalid or lacks access — regenerate the key at aistudio.google.com/apikey |
| Nothing happens on LinkedIn | Make sure you're on `linkedin.com`, then reload the page after first installing |
| Changed settings don't apply | They apply live; if not, reload the LinkedIn tab |

## 7. Uninstall / Reset

- Remove: `chrome://extensions` → **Remove** on the extension card
- The API key and stats are deleted automatically with it (they live only in
  the extension's own browser storage, which Chrome clears on removal)

---

## Files

| File | Role |
|---|---|
| `manifest.json` | MV3 manifest (permissions, LinkedIn-only content script) |
| `content.js` | Feed scanning, filtering, post transformation, lesson injection |
| `background.js` | Service worker — all Gemini API calls (CORS-safe) |
| `key-store.js` | Saves, loads and masks the Gemini API key |
| `popup.html` / `popup.js` | Settings popup: API key, topic preference, mode/pause, stats |
| `LICENSE` | MIT license text |

## License

[MIT](LICENSE) © 2026 Niraj Kumar
