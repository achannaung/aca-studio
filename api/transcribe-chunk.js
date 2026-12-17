// AChan AI Studio — Transcribe chunk (Vercel Function)
// POST /api/transcribe-chunk  { audioBase64, mimeType, durationSec }
// Transcribes ONE audio chunk (client sends 5-minute MP3 chunks, or
// 1-minute WAV chunks when MP3 encoding is unavailable) with Gemini and
// returns the raw [HH:MM:SS] timestamped Burmese transcript text.
// Ported from AChan's Burmese Audio Transcriber (achannaung/transcribe),
// but the Gemini key stays server-side — no key entry for the user.

const MODELS = ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.6-flash"];

export const config = { maxDuration: 60 };

const TRANSCRIBE_PROMPT =
  "You are a professional transcriptionist specializing in Burmese. Transcribe this audio (a Burmese Dhamma talk) into Burmese text. Output ONLY timestamped lines, each line formatted EXACTLY as [HH:MM:SS] followed by a space and the spoken text. Start a NEW line every 5 seconds of audio: timestamps MUST fall on exact 5-second marks — [00:00:00], [00:00:05], [00:00:10], [00:00:15], and so on — and each line must contain ONLY the words spoken within that 5-second window. If nobody speaks during a 5-second window, skip that window (no empty lines). Do NOT add titles, speaker labels, notes, commentary, or markdown. Do not omit any part of the talk.";

function secToTime(s) {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return [h, m, sec].map((n) => String(n).padStart(2, "0")).join(":");
}

export function buildPrompt(durationSec) {
  let p = TRANSCRIBE_PROMPT;
  if (durationSec && durationSec > 0) {
    const total = secToTime(durationSec);
    p +=
      "\n\nCRITICAL: The audio is exactly " + total + " long. Every timestamp MUST be between [00:00:00] and [" +
      total + "]. The final segment must start before " + total +
      ". Never invent timestamps beyond the audio length. Every timestamp must be an exact multiple of 5 seconds.";
  }
  return p;
}

async function callModel(model, parts, apiKey, thinkingOff, timeoutMs) {
  const generationConfig = { temperature: 0, maxOutputTokens: 65535 };
  // Transcription needs no reasoning — thinking off is noticeably faster.
  // (Newer Flash models reject thinkingBudget:0 with HTTP 400; the caller
  // retries the same model without it, mirroring the original app.)
  if (thinkingOff) generationConfig.thinkingConfig = { thinkingBudget: 0 };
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
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig,
        // Transcription of the user's own audio: don't let safety filters
        // false-block religious speech (Dhamma talks).
        safetySettings: [
          { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" },
        ],
      }),
    }
    );
  } finally {
    clearTimeout(timer);
  }
}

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

  const audioBase64 = typeof input.audioBase64 === "string" ? input.audioBase64 : "";
  const mimeType = typeof input.mimeType === "string" && input.mimeType ? input.mimeType : "audio/mp3";
  const durationSec = Number(input.durationSec) > 0 ? Number(input.durationSec) : 0;

  if (!audioBase64) {
    return res.status(400).json({ ok: false, code: "NO_AUDIO", message: "Audio data မပါပါ" });
  }
  // 5-min MP3 chunk ≈ 2.4MB base64; 1-min WAV chunk ≈ 2.6MB base64.
  // Anything far beyond that would also break the platform body limit.
  if (audioBase64.length > 3.6 * 1024 * 1024) {
    return res.status(413).json({ ok: false, code: "TOO_BIG", message: "Audio chunk ကြီးလွန်းပါသည်" });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      ok: false,
      code: "NO_KEY",
      message: "Server မှာ GEMINI_API_KEY မသတ်မှတ်ရသေးပါ။",
    });
  }

  const parts = [
    { text: buildPrompt(durationSec) },
    { inlineData: { mimeType, data: audioBase64 } },
  ];

  let lastError = null;
  // Stay inside the 60s function budget: a hung model must not eat the
  // whole window (that produced gateway 504s). Each attempt gets a
  // bounded timeout; when time runs low we return the last error and
  // the client retries the chunk.
  const deadline = Date.now() + 52000;
  const remaining = () => deadline - Date.now();

  for (const model of MODELS) {
    let thinkingOff = true;
    let retried503 = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (remaining() < 7000) break;
      let response;
      try {
        const timeoutMs = Math.max(6000, Math.min(22000, remaining() - 1500));
        response = await callModel(model, parts, apiKey, thinkingOff, timeoutMs);
      } catch (e) {
        const timedOut = e && e.name === "AbortError";
        lastError = {
          status: timedOut ? 504 : 502,
          message: timedOut
            ? `Model ${model} အချိန်ကြာလွန်းပါသည် (timeout)`
            : "Google သို့ ချိတ်ဆက်၍ မရပါ: " + (e && e.message ? e.message : e),
        };
        break; // network error / timeout — try next model
      }

      if (response.ok) {
        const data = await response.json().catch(() => null);
        const cand = data && data.candidates && data.candidates[0];
        const text =
          cand && cand.content && Array.isArray(cand.content.parts)
            ? cand.content.parts.map((p) => p.text || "").join("")
            : "";
        if (text.trim()) {
          return res.status(200).json({ ok: true, model, text });
        }
        const reason =
          (data && data.promptFeedback && data.promptFeedback.blockReason) ||
          (cand && cand.finishReason) ||
          "unknown";
        lastError = { status: 502, message: `Model ${model} မှ စာသား မရပါ (reason: ${reason})` };
        break; // try next model
      }

      let detail = "";
      try {
        const ej = await response.json();
        detail = ej && ej.error && ej.error.message ? ej.error.message : "";
      } catch (e) {
        try { detail = await response.text(); } catch (e2) {}
      }
      lastError = {
        status: response.status,
        message: `HTTP ${response.status}${detail ? ": " + String(detail).slice(0, 300) : ""} (model: ${model})`,
      };

      // A 400 with thinking off is usually the thinking setting being
      // rejected — retry the same model once without it.
      if (response.status === 400 && thinkingOff) {
        thinkingOff = false;
        continue;
      }
      // A 503 (Google high demand) is usually a brief spike: wait 6s and
      // retry the SAME model once before falling through (original app's
      // pattern), as long as the time budget allows.
      if (response.status === 503 && !retried503 && remaining() > 16000) {
        retried503 = true;
        await new Promise((r) => setTimeout(r, 6000));
        continue;
      }

      const s = response.status;
      if (s === 400 || s === 404 || s === 429 || s >= 500) {
        break; // model-specific or transient — try next model
      }
      return res.status(s).json({ ok: false, code: "GOOGLE_ERROR", status: s, message: lastError.message });
    }
  }

  return res.status(lastError && lastError.status ? lastError.status : 502).json({
    ok: false,
    code: "ALL_MODELS_FAILED",
    status: lastError ? lastError.status : 502,
    message: lastError ? lastError.message : "Model အားလုံး ကျရှုံးပါသည်",
  });
}
