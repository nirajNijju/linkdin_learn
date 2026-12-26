// key-store.js
// Keeps the Gemini API key in the extension's own IndexedDB. Only extension
// pages and the service worker can open it; content scripts (which run inside
// LinkedIn tabs) cannot. The key is stored as plain text in the Chrome profile.
// chrome.storage.local only holds a yes/no flag: hasGeminiKey.

const KEY_DB = "aiLearnSecrets";
const KEY_STORE = "secrets";
const KEY_ID = "geminiApiKey";

function withKeyStore(txMode, action) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(KEY_DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(KEY_STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(KEY_STORE, txMode);
      const request = action(tx.objectStore(KEY_STORE));
      tx.oncomplete = () => {
        db.close();
        resolve(request.result);
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

async function saveGeminiKey(key) {
  await withKeyStore("readwrite", (store) => store.put(key, KEY_ID));
  await chrome.storage.local.set({ hasGeminiKey: true });
}

async function loadGeminiKey() {
  await migrateLegacyKey();
  return (await withKeyStore("readonly", (store) => store.get(KEY_ID))) || "";
}

// Versions up to 1.1.0 kept the key in chrome.storage.local: move it once.
async function migrateLegacyKey() {
  const { geminiApiKey } = await chrome.storage.local.get("geminiApiKey");
  if (!geminiApiKey) return;
  await saveGeminiKey(geminiApiKey);
  await chrome.storage.local.remove("geminiApiKey");
}

// "AIzaSy...xyz" -> "AIz***xyz"; the full key is never displayed.
function maskKey(key) {
  if (!key) return "";
  return key.length < 12 ? "***" : key.slice(0, 3) + "***" + key.slice(-3);
}
