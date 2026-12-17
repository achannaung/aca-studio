// AChan AI Studio — Gemini key check (Vercel Function)
// POST /api/gemini-key-check  { apiKey }
// Validates the user's own Gemini key, discovers the models it can
// actually use, and live-tests the top text model with a tiny request
// so "working models" means proven, not just listed.
// The key is used for this request only — never stored or logged.

import { discoverModels, callGemini } from "./_gemini.js";

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, code: "METHOD", message: "POST only" });
  }

  let input = req.body;
  if (typeof input === "string") {
    try { input = JSON.parse(input); } catch (e) { input = null; }
  }
  const apiKey =
    input && typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (!apiKey || apiKey.length < 20 || apiKey.length > 200) {
    return res.status(400).json({
      ok: false,
      code: "BAD_KEY",
      message: "Key ပုံစံ မမှန်ပါ — AI Studio က ထုတ်တဲ့ Gemini API key ကို paste လုပ်ပါ",
    });
  }

  let discovered;
  try {
    discovered = await discoverModels(apiKey, 15000);
  } catch (e) {
    const status = e && e.status ? e.status : 502;
    return res.status(status === 400 || status === 403 ? 400 : 502).json({
      ok: false,
      code: "KEY_INVALID",
      status,
      message:
        status === 400 || status === 403
          ? "Key အလုပ်မလုပ်ပါ — မှန်ကန်တဲ့ Gemini API key ဟုတ်မဟုတ် စစ်ပါ (" + (e.message || "") + ")"
          : "Key စစ်လို့ မရပါ: " + (e && e.message ? e.message : e),
    });
  }

  const { textModels, ttsModels } = discovered;
  if (!textModels.length) {
    return res.status(400).json({
      ok: false,
      code: "NO_MODELS",
      message: "ဒီ Key နဲ့ သုံးလို့ရတဲ့ Flash model မတွေ့ပါ",
    });
  }

  // Live-test the top models (tiny request) until one answers.
  let testedModel = null;
  let quotaFull = false;
  let lastStatus = 0;
  for (const model of textModels.slice(0, 3)) {
    let response;
    try {
      response = await callGemini(
        model,
        {
          contents: [{ parts: [{ text: "Reply with exactly: OK" }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 64 },
        },
        apiKey,
        15000
      );
    } catch (e) {
      lastStatus = 502;
      continue;
    }
    if (response.ok) {
      testedModel = model;
      break;
    }
    lastStatus = response.status;
    if (response.status === 429) {
      // Key is valid but its quota is exhausted right now.
      quotaFull = true;
      break;
    }
    // 404/503/etc — try the next model.
  }

  return res.status(200).json({
    ok: true,
    models: textModels,
    ttsModels,
    testedModel,
    quotaFull,
    lastStatus,
  });
}
