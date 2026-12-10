// AChan AI Studio — Microsoft Edge TTS (Vercel Function)
// POST /api/tts-edge  { text, voice }   voice: "thiha" | "nilar"
// Speaks via the Edge "read aloud" WebSocket service (speech.platform.bing.com),
// the same protocol the Python edge-tts package uses. No API key needed.
// Returns { ok: true, audioBase64 (MP3), sampleRate } — same shape as tts-gemini.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import WebSocket from "ws";

const TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const WSS_URL = "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1";
const CHROMIUM_FULL_VERSION = "130.0.2849.68";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0";

const VOICES = {
  thiha: "my-MM-ThihaNeural",
  nilar: "my-MM-NilarNeural",
};

export const config = { maxDuration: 60 };

// Sec-MS-GEC token — mirrors the edge-tts (Python) implementation exactly,
// including its float arithmetic, so the hash matches what the service expects.
function generateSecMsGec() {
  let ticks = Math.floor(Date.now() / 1000);
  ticks -= ticks % 300; // round down to the nearest 5 minutes
  ticks *= 1e7; // to 100-nanosecond intervals (Windows file time)
  ticks += 116444736000000000; // Windows epoch offset (1601 -> 1970)
  const strToHash = String(Math.floor(ticks)) + TRUSTED_CLIENT_TOKEN;
  return createHash("sha256").update(strToHash, "ascii").digest("hex").toUpperCase();
}

function xmlEscape(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function synthesize(text, voiceName) {
  return new Promise((resolve, reject) => {
    const gec = generateSecMsGec();
    const muid = randomBytes(16).toString("hex").toUpperCase();
    const url =
      `${WSS_URL}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
      `&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=1-${CHROMIUM_FULL_VERSION}`;

    const ws = new WebSocket(url, {
      headers: {
        Pragma: "no-cache",
        "Cache-Control": "no-cache",
        Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
        "Accept-Language": "en-US,en;q=0.9",
        "User-Agent": USER_AGENT,
        Cookie: `muid=${muid};`,
      },
    });

    const audioChunks = [];
    let settled = false;
    const timer = setTimeout(() => {
      finish(new Error("Edge TTS အချိန်ကြာလွန်းနေပါသည် (timeout)"));
    }, 45000);

    function finish(err, buf) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch (e) {}
      if (err) reject(err);
      else resolve(buf);
    }

    ws.on("open", () => {
      const ts = new Date().toUTCString();
      const configMsg =
        `X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
        JSON.stringify({
          context: {
            synthesis: {
              audio: {
                metadataoptions: { sentenceBoundaryEnabled: false, wordBoundaryEnabled: false },
                outputFormat: "audio-24khz-48kbitrate-mono-mp3",
              },
            },
          },
        });
      ws.send(configMsg);

      const requestId = randomUUID().replace(/-/g, "");
      const ssml =
        `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="my-MM">` +
        `<voice name="${voiceName}"><prosody pitch="+0Hz" rate="+0%">${xmlEscape(text)}</prosody></voice></speak>`;
      const ssmlMsg =
        `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}\r\nPath:ssml\r\n\r\n` +
        ssml;
      ws.send(ssmlMsg);
    });

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        // Binary frame: 2-byte big-endian header length, header text, then MP3 bytes.
        if (data.length < 2) return;
        const headerLen = data.readUInt16BE(0);
        const header = data.subarray(2, 2 + headerLen).toString("utf8");
        if (header.includes("Path:audio")) {
          audioChunks.push(data.subarray(2 + headerLen));
        }
        return;
      }
      const msg = data.toString("utf8");
      if (msg.includes("Path:turn.end")) {
        if (audioChunks.length === 0) {
          finish(new Error("Edge TTS မှ အသံ ပြန်မလာပါ"));
        } else {
          finish(null, Buffer.concat(audioChunks));
        }
      }
    });

    ws.on("error", (e) => {
      finish(new Error("Edge TTS သို့ ချိတ်ဆက်၍ မရပါ: " + (e && e.message ? e.message : e)));
    });
    ws.on("close", (code) => {
      if (!settled && audioChunks.length === 0) {
        finish(new Error(`Edge TTS connection ပိတ်သွားပါသည် (code ${code})`));
      } else if (!settled) {
        finish(null, Buffer.concat(audioChunks));
      }
    });
  });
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

  const text = (input.text || "").trim();
  const voiceName = VOICES[input.voice] || VOICES.thiha;

  if (!text) {
    return res.status(400).json({ ok: false, code: "NO_TEXT", message: "စာသား မပါပါ" });
  }
  if (text.length > 800) {
    return res.status(400).json({ ok: false, code: "TOO_LONG", message: "စာသား ရှည်လွန်းပါသည်" });
  }

  try {
    const mp3 = await synthesize(text, voiceName);
    return res.status(200).json({
      ok: true,
      voice: voiceName,
      audioBase64: mp3.toString("base64"),
      sampleRate: 24000,
    });
  } catch (e) {
    return res.status(502).json({
      ok: false,
      code: "EDGE_FAILED",
      message: e && e.message ? e.message : "Edge TTS ကျရှုံးပါသည်",
    });
  }
}
