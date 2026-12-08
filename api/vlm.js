
// AEROGUARD VLM API — Vercel Serverless Function
// Version: v4-conservative
//
// Environment variables:
// GEMINI_API_KEY (recommended)
// ANTHROPIC_API_KEY (optional alternative)
//
// Never put API keys in frontend JavaScript or GitHub.

const PROMPT = `
You are analyzing one still image from a simulated security-drone camera.

Your task is visual description only. You are NOT an identity,
authorization, threat, or intent assessment system.

STRICT DETECTION RULES:

1. Inspect the actual image pixels.
2. Never invent people, animals, vehicles, or fence damage.
3. Empty ground, shadows, trees, reflections, fence posts,
   compression artifacts, and vague shapes are NOT people or animals.
4. Only report a person or animal when its visible shape is
   clearly distinguishable.
5. If no clearly distinguishable subject is visible,
   subjects MUST be an empty array.
6. If the image is dark, blurry, obstructed, or ambiguous,
   explain this in the summary. Do not guess.
7. Do not infer movement from a single still image.
8. Do not identify people or determine whether they are authorized.
9. Do not infer intent or suspicious behavior.
10. Do not claim fence damage unless a specific visible break
    or deformation is clearly present.
11. Confidence is an estimate, not a verified detector score.
12. Coordinates must be normalized between 0 and 1.

Return JSON ONLY, using exactly this structure:

{
  "summary": "Short visual description",
  "subjects": [
    {
      "type": "human",
      "detail": "Short visible description",
      "box": [0.1, 0.2, 0.4, 0.8],
      "conf": 0.85
    }
  ],
  "credential_visible": null,
  "fence_damage": {
    "present": false,
    "detail": "No clearly visible fence damage."
  }
}

If the scene is empty, return:

{
  "summary": "No clearly distinguishable person or animal is visible.",
  "subjects": [],
  "credential_visible": null,
  "fence_damage": {
    "present": false,
    "detail": "No clearly visible fence damage."
  }
}

Never fill the subjects array just to provide an answer.
`;

const FALLBACK_MODELS = [
  "gemini-2.5-flash",
  "gemini-2.0-flash"
];

const MIN_CONFIDENCE = 0.65;

let modelCache = {
  at: 0,
  models: []
};

const requestTimes = new Map();

function sendJson(res, status, payload) {
  return res.status(status).json(payload);
}

function cleanImage(value) {
  if (typeof value !== "string") return "";

  return value
    .replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "")
    .trim();
}

function getClientIp(req) {
  return String(req.headers["x-forwarded-for"] || "unknown")
    .split(",")[0]
    .trim()
    .slice(0, 80);
}

function rateLimited(ip) {
  const now = Date.now();

  const recent = (requestTimes.get(ip) || [])
    .filter(time => now - time < 600000);

  if (recent.length >= 20) return true;

  recent.push(now);
  requestTimes.set(ip, recent);

  return false;
}

function safeProviderError(status, bodyText) {
  let message = "";

  try {
    const parsed = JSON.parse(bodyText);

    message =
      parsed?.error?.message ||
      parsed?.message ||
      "";
  } catch (_) {
    message = String(bodyText || "").slice(0, 300);
  }

  message = String(message)
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[redacted]")
    .slice(0, 350);

  return { status, message };
}

async function listGeminiModels(apiKey) {
  if (process.env.GEMINI_MODEL) {
    return [process.env.GEMINI_MODEL];
  }

  if (
    modelCache.models.length &&
    Date.now() - modelCache.at < 600000
  ) {
    return modelCache.models;
  }

  try {
    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200",
      {
        headers: {
          "x-goog-api-key": apiKey
        }
      }
    );

    if (response.ok) {
      const data = await response.json();

      const available = (data.models || [])
        .filter(model =>
          (model.supportedGenerationMethods || [])
            .includes("generateContent") &&
          /gemini/i.test(model.name || "") &&
          /flash/i.test(model.name || "") &&
          !/(audio|tts|embedding|image-generation|live|thinking|exp|preview)/i
            .test(model.name || "")
        )
        .map(model =>
          String(model.name).replace(/^models\//, "")
        );

      const stable = available.filter(name =>
        !/(preview|experimental)/i.test(name)
      );

      if (stable.length) {
        const unique = [...new Set(stable)];

        modelCache = {
          at: Date.now(),
          models: unique.slice(0, 6)
        };

        return modelCache.models;
      }
    }
  } catch (_) {
    // Use fallback models if model discovery fails.
  }

  modelCache = {
    at: Date.now(),
    models: FALLBACK_MODELS.slice()
  };

  return modelCache.models;
}

function normalizeResult(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("Model returned an invalid JSON object.");
  }

  const sourceSubjects = Array.isArray(raw.subjects)
    ? raw.subjects
    : [];

  const subjects = sourceSubjects
    .map(subject => {
      const type = [
        "human",
        "animal",
        "vehicle",
        "other"
      ].includes(subject?.type)
        ? subject.type
        : "other";

      const confidence = Number(subject?.conf);

      const box =
        Array.isArray(subject?.box) &&
        subject.box.length === 4
          ? subject.box.map(Number)
          : null;

      if (
        !Number.isFinite(confidence) ||
        confidence < MIN_CONFIDENCE
      ) {
        return null;
      }

      if (
        !box ||
        box.some(value =>
          !Number.isFinite(value) ||
          value < 0 ||
          value > 1
        )
      ) {
        return null;
      }

      if (box[2] <= box[0] || box[3] <= box[1]) {
        return null;
      }

      return {
        type,
        detail: String(
          subject?.detail || "Visible subject"
        ).slice(0, 160),
        box,
        conf: Math.min(1, Math.max(0, confidence))
      };
    })
    .filter(Boolean);

  const fence = raw.fence_damage &&
    typeof raw.fence_damage === "object"
      ? raw.fence_damage
      : {};

  return {
    summary: String(
      raw.summary ||
      "No reliable visual description was returned."
    ).slice(0, 500),

    subjects,

    // Identity and authorization are not assessed.
    credential_visible: null,

    fence_damage: {
      present: fence.present === true,
      detail: String(
        fence.detail ||
        (fence.present === true
          ? "Possible visible fence issue; human review required."
          : "No clearly visible fence damage.")
      ).slice(0, 250)
    }
  };
}

function extractJson(text) {
  const value = String(text || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");

  const start = value.indexOf("{");
  const end = value.lastIndexOf("}");

  if (start < 0 || end <= start) {
    throw new Error("Model response did not contain JSON.");
  }

  return JSON.parse(value.slice(start, end + 1));
}

async function callGemini(apiKey, image, prompt) {
  const models = await listGeminiModels(apiKey);

  let lastError = {
    status: 503,
    message: "No Gemini model could be reached."
  };

  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      let response;

      try {
        response = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/" +
            encodeURIComponent(model) +
            ":generateContent",
          {
            method: "POST",

            headers: {
              "x-goog-api-key": apiKey,
              "content-type": "application/json"
            },

            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    {
                      inline_data: {
                        mime_type: "image/jpeg",
                        data: image
                      }
                    },
                    {
                      text: prompt
                    }
                  ]
                }
              ],

              generationConfig: {
                responseMimeType: "application/json",
                temperature: 0.1,
                maxOutputTokens: 1200
              }
            })
          }
        );
      } catch (_) {
        lastError = {
          status: 502,
          message: "Network error connecting to Gemini."
        };

        if (attempt === 0) {
          await new Promise(resolve =>
            setTimeout(resolve, 700)
          );
          continue;
        }

        break;
      }

      if (response.ok) {
        const data = await response.json();

        const parts =
          data?.candidates?.[0]?.content?.parts || [];

        const output = parts
          .map(part => part.text || "")
          .join("");

        if (!output) {
          throw new Error("Gemini returned an empty response.");
        }

        return {
          text: output,
          model
        };
      }

      const bodyText = await response.text();

      lastError = safeProviderError(
        response.status,
        bodyText
      );

      if (response.status === 404) break;

      if (
        [500, 502, 503].includes(response.status) &&
        attempt === 0
      ) {
        await new Promise(resolve =>
          setTimeout(resolve, 900)
        );

        continue;
      }

      break;
    }
  }

  const error = new Error(
    "Gemini could not complete the image analysis."
  );

  error.provider = "gemini";
  error.upstream = lastError;

  throw error;
}

async function callAnthropic(apiKey, image, prompt) {
  const model =
    process.env.VLM_MODEL ||
    "claude-3-5-haiku-latest";

  const response = await fetch(
    "https://api.anthropic.com/v1/messages",
    {
      method: "POST",

      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json"
      },

      body: JSON.stringify({
        model,
        max_tokens: 1200,
        temperature: 0.1,

        messages: [
          {
            role: "user",

            content: [
              {
                type: "image",

                source: {
                  type: "base64",
                  media_type: "image/jpeg",
                  data: image
                }
              },

              {
                type: "text",
                text: prompt
              }
            ]
          }
        ]
      })
    }
  );

  if (!response.ok) {
    const details = safeProviderError(
      response.status,
      await response.text()
    );

    const error = new Error(
      "Anthropic could not complete the image analysis."
    );

    error.provider = "anthropic";
    error.upstream = details;

    throw error;
  }

  const data = await response.json();

  const output = (data.content || [])
    .filter(item => item.type === "text")
    .map(item => item.text)
    .join("");

  if (!output) {
    throw new Error("Anthropic returned an empty response.");
  }

  return {
    text: output,
    model: data.model || model
  };
}

module.exports = async (req, res) => {
  const allowedOrigin =
    process.env.ALLOWED_ORIGIN || "*";

  res.setHeader(
    "Access-Control-Allow-Origin",
    allowedOrigin
  );

  res.setHeader("Vary", "Origin");

  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET,POST,OPTIONS"
  );

  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type"
  );

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  const anthropicKey =
    process.env.ANTHROPIC_API_KEY;

  const geminiKey =
    process.env.GEMINI_API_KEY;

  if (req.method === "GET") {
    const provider = anthropicKey
      ? "anthropic"
      : geminiKey
        ? "gemini"
        : "none";

    const models = provider === "gemini"
      ? await listGeminiModels(geminiKey)
      : undefined;

    return sendJson(res, 200, {
      version: "v4-conservative",
      provider,
      configured: provider !== "none",
      models
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST, OPTIONS");

    return sendJson(res, 405, {
      error: "Use POST with a JSON body containing image."
    });
  }

  if (!anthropicKey && !geminiKey) {
    return sendJson(res, 500, {
      error:
        "Server not configured: add GEMINI_API_KEY or ANTHROPIC_API_KEY in Vercel."
    });
  }

  const ip = getClientIp(req);

  if (rateLimited(ip)) {
    return sendJson(res, 429, {
      error: "Rate limited. Wait before trying again."
    });
  }

  const image = cleanImage(
    req.body && req.body.image
  );

  if (
    !image ||
    image.length < 100 ||
    image.length > 1500000
  ) {
    return sendJson(res, 400, {
      error:
        "Invalid image. Send { image: '<base64 JPEG>' } under about 1 MB."
    });
  }

  try {
    const output = anthropicKey
      ? await callAnthropic(
          anthropicKey,
          image,
          PROMPT
        )
      : await callGemini(
          geminiKey,
          image,
          PROMPT
        );

    const parsed = extractJson(output.text);
    const result = normalizeResult(parsed);

    return sendJson(res, 200, {
      result,
      model: output.model,

      provider: anthropicKey
        ? "anthropic"
        : "gemini",

      version: "v4-conservative",

      note:
        "VLM descriptions are estimates, not validated object detections. Human review is required."
    });

  } catch (error) {
    const status =
      error.upstream?.status || 502;

    return sendJson(res, 502, {
      error:
        error.message || "VLM analysis failed.",

      provider:
        error.provider ||
        (anthropicKey ? "anthropic" : "gemini"),

      upstream_status: status,

      upstream_message:
        error.upstream?.message || undefined
    });
  }
};
