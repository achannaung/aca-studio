// AChan AI Studio — shared Gemini helpers for the server functions.
// A user-supplied API key is used per-request only: never stored,
// never logged, never echoed back in responses or error messages.

const MODEL_NAME_RE = /^[a-z0-9][a-z0-9.\-]*$/i;

export function sanitizeModels(list, kind) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    const name = raw.trim().replace(/^models\//, "");
    if (!name || name.length > 80 || !MODEL_NAME_RE.test(name)) continue;
    if (kind === "tts" && !/tts/i.test(name)) continue;
    if (kind === "text" && /tts|live|image|embedding/i.test(name)) continue;
    if (!out.includes(name)) out.push(name);
    if (out.length >= 6) break;
  }
  return out;
}

// Rank model names newest-first. Flash-class beats lite/pro at the same
// version (speed); "hydrogen" counts as version 4 flash-class.
export function rankModels(names) {
  const score = (name) => {
    const n = name.toLowerCase();
    let version = 0;
    const m = /gemini-(\d+(?:\.\d+)?)/.exec(n);
    if (m) version = parseFloat(m[1]);
    if (n.includes("hydrogen")) version = Math.max(version, 4);
    let cls = 0;
    if (n.includes("flash") && !n.includes("lite")) cls = 3;
    else if (n.includes("hydrogen")) cls = 3;
    else if (n.includes("lite")) cls = 2;
    else if (n.includes("pro")) cls = 1;
    return version * 10 + cls;
  };
  return [...names].sort((a, b) => score(b) - score(a));
}

// Ask Google which models this key can actually use.
export async function discoverModels(apiKey, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200",
      { headers: { "x-goog-api-key": apiKey }, signal: ctrl.signal }
    );
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const detail = await googleErrorDetail(response);
    const err = new Error(
      `HTTP ${response.status}${detail ? ": " + detail.slice(0, 300) : ""}`
    );
    err.status = response.status;
    throw err;
  }
  const data = await response.json().catch(() => null);
  const all = data && Array.isArray(data.models) ? data.models : [];
  const usable = all
    .filter(
      (m) =>
        m &&
        typeof m.name === "string" &&
        Array.isArray(m.supportedGenerationMethods) &&
        m.supportedGenerationMethods.includes("generateContent")
    )
    .map((m) => m.name.replace(/^models\//, ""));
  const textModels = rankModels(
    usable.filter(
      (n) =>
        /(flash|hydrogen|pro)/i.test(n) &&
        !/tts|live|image|embedding|aqa|veo|imagen/i.test(n)
    )
  ).slice(0, 6);
  const ttsModels = rankModels(usable.filter((n) => /tts/i.test(n))).slice(0, 4);
  return { textModels, ttsModels };
}

export async function callGemini(model, payload, apiKey, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(payload),
      }
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function googleErrorDetail(response) {
  try {
    const ej = await response.json();
    return ej && ej.error && ej.error.message ? String(ej.error.message) : "";
  } catch (e) {
    try {
      return await response.text();
    } catch (e2) {
      return "";
    }
  }
}

// Ordered list of keys to try: [{ source: 'server'|'user', apiKey, models }]
// Server key comes from env; user key + its discovered models come from
// the request. Priority decides which goes first; the other is the
// quota fallback.
export function buildKeyPlan(input, builtinModels, kind) {
  const serverKey = process.env.GEMINI_API_KEY || "";
  const userKey =
    input && typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  const userModels = sanitizeModels(
    input ? (kind === "tts" ? input.ttsModels : input.models) : null,
    kind
  );
  const plan = [];
  const serverEntry = serverKey
    ? { source: "server", apiKey: serverKey, models: builtinModels }
    : null;
  // For TTS, the builtin ladder is the known-good voice/model combo
  // (server-key era sounded clean); a discovered model on the user's
  // key sounded hissy (reported 2026-12-18). Try builtin models
  // first on the user key too, discovered ones as fallback. Text
  // endpoints keep discovered-first (newer models preferred).
  const userEntryModels =
    kind === "tts"
      ? [...builtinModels, ...userModels.filter((m) => !builtinModels.includes(m))]
      : userModels.length
        ? userModels
        : builtinModels;
  const userEntry = userKey
    ? { source: "user", apiKey: userKey, models: userEntryModels }
    : null;
  const userFirst = input && input.keyPriority === "user-first";
  const ordered = userFirst
    ? [userEntry, serverEntry]
    : [serverEntry, userEntry];
  for (const entry of ordered) if (entry) plan.push(entry);
  return plan;
}

// 52s working budget inside the 60s function limit.
export function makeDeadline(ms = 52000, maxAttempt = 22000) {
  const deadline = Date.now() + ms;
  return {
    remaining: () => deadline - Date.now(),
    attemptTimeout: () =>
      Math.max(6000, Math.min(maxAttempt, deadline - Date.now() - 1500)),
  };
}

export function keyLabel(source, planLength) {
  if (planLength < 2) return "";
  return source === "user" ? " (ကိုယ့် Key)" : " (Server Key)";
}
