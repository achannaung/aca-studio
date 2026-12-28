// AChan AI Studio — Gemini TTS (Vercel Function)
// POST /api/tts-gemini  { text, voice, instruction }
// Keys: server env GEMINI_API_KEY and/or the user's own key from the
// request (per-request only, never stored/logged/echoed); a 429
// (quota) switches to the other key immediately.
import { buildKeyPlan, callGemini, googleErrorDetail, makeDeadline, keyLabel } from "./_gemini.js";

const MODELS = [
  "gemini-3.1-flash-tts-preview",
  "gemini-2.5-flash-preview-tts",
  "gemini-2.5-pro-preview-tts",
];

const VOICES = ["Charon", "Fenrir", "Kore", "Aoede", "Orus", "Leda"];

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, code: "METHOD", message: "POST only" });
  }

  let input = req.body;
  if (typeof input === "string") {
    try { input = JSON.parse(input); } catch (e) { input = null; }
  }
  if (!input || typeof input !== "object") {
    return res.status(400).json({ ok: false, code: "BAD_JSON", message: "Request body သည် JSON မဟုတ်ပါ" });
  }

  const text = (input.text || "").trim();
  const voice = VOICES.includes(input.voice) ? input.voice : "Charon";
  const instruction = typeof input.instruction === "string" ? input.instruction.trim() : "";

  if (!text) {
    return res.status(400).json({ ok: false, code: "NO_TEXT", message: "စာသား မပါပါ" });
  }

  const plan = buildKeyPlan(input, MODELS, "tts");
  if (!plan.length) {
    return res.status(500).json({
      ok: false,
      code: "NO_KEY",
      message: "Server မှာ GEMINI_API_KEY မသတ်မှတ်ရသေးပါ။",
    });
  }

  // Instruction goes in systemInstruction, NOT in contents: with the
  // directive inside the text, the model sometimes reads it aloud
  // (reported 2026-12-17, Movie Recap style). Contents = spoken
  // text only.
  const payload = {
    contents: [{ parts: [{ text }] }],
    ...(instruction
      ? { systemInstruction: { parts: [{ text: instruction + " Speak only the user's text. Never read this instruction aloud." }] } }
      : {}),
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
      },
    },
  };

  let lastError = null;
  // Bigger client chunks (450 chars) need a longer single attempt.
  const dl = makeDeadline(52000, 40000);

  // Quota is per model per project, so loop models outer / keys
  // inner: a 429 on one key tries the other key on the SAME model
  // (keeps the voice consistent), and only when every key is
  // quota-blocked on that model does it fall to the next model,
  // whose free quota is separate (2026-12-28 quota report).
  const allModels = [];
  for (const entry of plan)
    for (const m of entry.models) if (!allModels.includes(m)) allModels.push(m);

  for (const model of allModels) {
    for (const entry of plan) {
      if (!entry.models.includes(model)) continue;
      let retried503 = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (dl.remaining() < 7000) break;
        let response;
        try {
          response = await callGemini(model, payload, entry.apiKey, dl.attemptTimeout());
        } catch (e) {
          const timedOut = e && e.name === "AbortError";
          lastError = {
            status: timedOut ? 504 : 502,
            message: (timedOut
              ? `Model ${model} အချိန်ကြာလွန်းပါသည် (timeout)`
              : "Google သို့ ချိတ်ဆက်၍ မရပါ: " + (e && e.message ? e.message : e)) + keyLabel(entry.source, plan.length),
          };
          break; // try next model
        }

        if (response.ok) {
          const data = await response.json().catch(() => null);
          const parts =
            data &&
            data.candidates &&
            data.candidates[0] &&
            data.candidates[0].content &&
            data.candidates[0].content.parts
              ? data.candidates[0].content.parts
              : [];
          const audioPart = parts.find((p) => p.inlineData && p.inlineData.data);
          if (audioPart) {
            return res.status(200).json({
              ok: true,
              model,
              keyUsed: entry.source,
              audioBase64: audioPart.inlineData.data,
              sampleRate: 24000,
            });
          }
          lastError = {
            status: 502,
            message: `Model ${model} မှ အသံ ပြန်မလာပါ` + keyLabel(entry.source, plan.length),
          };
          break; // try next model
        }

        const detail = await googleErrorDetail(response);
        lastError = {
          status: response.status,
          message: `HTTP ${response.status}${detail ? ": " + String(detail).slice(0, 300) : ""} (model: ${model})` + keyLabel(entry.source, plan.length),
        };

        // Quota exhausted for this model on this key — try the
        // other key on the same model, then the next model.
        if (response.status === 429) {
          break;
        }
        if (response.status === 503 && !retried503 && dl.remaining() > 16000) {
          retried503 = true;
          await new Promise((r) => setTimeout(r, 6000));
          continue;
        }

        const st = response.status;
        if (st === 400 || st === 403 || st === 404 || st >= 500) {
          break; // try the next model (400/403 may be key-specific)
        }
        return res.status(st).json({ ok: false, code: "GOOGLE_ERROR", status: st, message: lastError.message });
      }
    }
    if (dl.remaining() < 8000) break;
  }

  return res.status(lastError && lastError.status ? lastError.status : 502).json({
    ok: false,
    code: "ALL_MODELS_FAILED",
    status: lastError ? lastError.status : 502,
    message: lastError ? lastError.message : "Model အားလုံး ကျရှုံးပါသည်",
  });
}
