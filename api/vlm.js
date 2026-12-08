
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_CONTEXT_CHARS = 12000;
const VERSION = "v6-context-aware";

const DEFAULT_MODEL = "gemini-3.1-flash-lite";
const FALLBACK_MODELS = [
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite"
];

const BASE_PROMPT = `
You are AEROGUARD's visual context analysis component for a simulated property-monitoring prototype.

Analyze the supplied image together with the site map, camera pose, and recent observation history.

Return JSON only, using this schema:
{
  "summary": "What is visibly present in this frame",
  "subjects": [
    {
      "type": "person, animal, vehicle, or other",
      "description": "Brief description based only on visible evidence",
      "confidence": 0.0
    }
  ],
  "fence_damage": {
    "present": false,
    "detail": "Visible fence condition or uncertainty"
  },
  "temporal_assessment": "Careful comparison with recent observations",
  "visible_zone_clues": ["Only zones or landmarks clearly supported by visible evidence"],
  "uncertainties": ["Important limitations or unclear details"]
}

Rules:
- Describe only visible evidence. Never invent objects, people, animals, damage, events, or continuity.
- If no subject is clearly visible, return an empty subjects array.
- Use subject type "person" for a human; do not use "human".
- Confidence must be between 0 and 1. Include only confidence >= 0.65.
- Do not identify people, recognize faces, infer identity, infer intent, or decide whether a person is authorized.
- Do not infer that a person is an intruder, criminal, or threat.
- Do not infer a subject's exact world position or assign it to a map zone solely from the drone/camera position.
- A visible landmark may support a cautious zone clue, but if the image does not clearly establish the zone, return no zone clues and explain uncertainty.
- Compare against previous observations only when relevant history exists.
- Distinguish "not seen in this frame" from "has left the area".
- Do not claim an object is the same object across frames unless the evidence is strong; otherwise say continuity is uncertain.
- Do not claim fence damage merely because a fence is visible. Set present=true only when visible damage is clear.
- If there is no prior observation, say this is the first observation in the available history.
- Do not treat the site map as proof that a location or event is visible in the image.
- credential_visible must always be null; this prototype does not make credential or access-control decisions.
- Human review is required. This is an observation aid, not a verified security system.
- Return valid JSON only, with no Markdown.
`;

function send(res, status, data) {
  return res.status(status).json(data);
}

function getApiKey() {
  return process.env.GEMINI_API_KEY || "";
}

function cleanImage(input) {
  if (typeof input !== "string") {
    throw new Error("The image field must be a Base64 string.");
  }

  let value = input.trim();
  let mimeType = "image/jpeg";
  const match = value.match(
    /^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/is
  );

  if (match) {
    mimeType = match[1] === "image/jpg" ? "image/jpeg" : match[1];
    value = match[2];
  }

  value = value.replace(/\s/g, "");

  if (!value || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new Error("Invalid Base64 image data.");
  }

  if (Math.floor(value.length * 0.75) > MAX_IMAGE_BYTES) {
    throw new Error("Image is too large. Please use an image under 3 MB.");
  }

  return { data: value, mimeType };
}

function cleanContext(context) {
  if (!context || typeof context !== "object" || Array.isArray(context)) {
    return {
      site_map: null,
      current_observation: null,
      recent_observations: []
    };
  }

  const recent = Array.isArray(context.recent_observations)
    ? context.recent_observations.slice(-8)
    : [];

  const safe = {
    site_map: context.site_map || null,
    current_observation: context.current_observation || null,
    recent_observations: recent
  };

  let serialized = JSON.stringify(safe);

  if (serialized.length > MAX_CONTEXT_CHARS) {
    safe.recent_observations = recent.slice(-3);
    serialized = JSON.stringify(safe);
  }

  if (serialized.length > MAX_CONTEXT_CHARS) {
    throw new Error("Context payload is too large.");
  }

  return safe;
}

function extractJson(text) {
  if (!text || typeof text !== "string") {
    throw new Error("The AI returned an empty response.");
  }

  const cleaned = text.trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");

    if (start < 0 || end <= start) {
      throw new Error("The AI response was not valid JSON.");
    }

    return JSON.parse(cleaned.slice(start, end + 1));
  }
}

function normalizeType(value) {
  const type = String(value || "other").toLowerCase();

  if (["person", "human", "people", "pedestrian"].includes(type)) {
    return "person";
  }

  if (["animal", "deer", "dog", "cat", "bird"].includes(type)) {
    return "animal";
  }

  if (["vehicle", "car", "truck", "motorcycle", "bicycle"].includes(type)) {
    return "vehicle";
  }

  return "other";
}

function shortList(value, max = 5) {
  return Array.isArray(value)
    ? value.slice(0, max).map((x) => String(x).slice(0, 240))
    : [];
}

function normalizeResult(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("The AI response did not contain a result object.");
  }

  const subjects = Array.isArray(raw.subjects)
    ? raw.subjects
        .filter((s) => s && typeof s === "object")
        .map((s) => ({
          type: normalizeType(s.type),
          description: String(
            s.description || "No clear description available."
          ).slice(0, 300),
          confidence: Math.max(
            0,
            Math.min(1, Number(s.confidence) || 0)
          )
        }))
        .filter((s) => s.confidence >= 0.65)
        .slice(0, 12)
    : [];

  const fence =
    raw.fence_damage && typeof raw.fence_damage === "object"
      ? raw.fence_damage
      : {};

  return {
    summary: String(
      raw.summary || "No clear scene description available."
    ).slice(0, 600),

    subjects,

    credential_visible: null,

    fence_damage: {
      present: fence.present === true,
      detail: String(
        fence.detail || "Fence condition is unclear from this frame."
      ).slice(0, 300)
    },

    temporal_assessment: String(
      raw.temporal_assessment ||
      "Insufficient information for a reliable comparison."
    ).slice(0, 600),

    visible_zone_clues: shortList(raw.visible_zone_clues, 6),

    uncertainties: shortList(raw.uncertainties, 6)
  };
}

async function callGemini(model, apiKey, image, context) {
  const endpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/` +
    `${encodeURIComponent(model)}:generateContent`;

  const contextText =
    "AEROGUARD SITE AND HISTORY CONTEXT " +
    "(treat as reference metadata, not proof of what is visible):\n" +
    JSON.stringify(context);

  const response = await fetch(endpoint, {
    method: "POST",

    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },

    body: JSON.stringify({
      contents: [{
        role: "user",

        parts: [
          {
            text: BASE_PROMPT + "\n\n" + contextText
          },

          {
            inline_data: {
              mime_type: image.mimeType,
              data: image.data
            }
          }
        ]
      }],

      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
        maxOutputTokens: 1400
      }
    })
  });

  const responseText = await response.text();
  let data;

  try {
    data = JSON.parse(responseText);
  } catch (_) {
    const error = new Error(
      `Gemini returned unreadable data (HTTP ${response.status}).`
    );
    error.status = response.status;
    throw error;
  }

  if (!response.ok) {
    const error = new Error(
      data?.error?.message || `Gemini HTTP ${response.status}`
    );
    error.status = response.status;
    throw error;
  }

  const text = data?.candidates?.[0]?.content?.parts
    ?.map((part) => part.text || "")
    .join("");

  if (!text) {
    throw new Error("Gemini did not return image analysis.");
  }

  return extractJson(text);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function analyzeWithGemini(apiKey, image, context) {
  const models = [
    process.env.GEMINI_MODEL || DEFAULT_MODEL,
    ...FALLBACK_MODELS
  ];

  let lastError;

  for (const model of [...new Set(models)]) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const raw = await callGemini(
          model,
          apiKey,
          image,
          context
        );

        return {
          result: normalizeResult(raw),
          model
        };

      } catch (error) {
        lastError = error;
        const status = error.status;

        if (
          [429, 500, 502, 503, 504].includes(status) &&
          attempt === 0
        ) {
          await wait(1000);
          continue;
        }

        if (
          [400, 404, 429, 500, 502, 503, 504].includes(status)
        ) {
          break;
        }

        throw error;
      }
    }
  }

  throw lastError || new Error(
    "All configured Gemini models failed."
  );
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "GET") {
    return send(res, 200, {
      version: VERSION,
      provider: "gemini",
      configured: Boolean(getApiKey()),
      model: process.env.GEMINI_MODEL || DEFAULT_MODEL,
      features: [
        "image-analysis",
        "site-map-context",
        "temporal-observation-memory"
      ],
      status: "ready"
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");

    return send(res, 405, {
      error: "Method not allowed."
    });
  }

  try {
    const apiKey = getApiKey();

    if (!apiKey) {
      return send(res, 500, {
        error:
          "GEMINI_API_KEY is missing from Vercel Environment Variables."
      });
    }

    let body = req.body;

    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch (_) {
        return send(res, 400, {
          error: "Request body must be valid JSON."
        });
      }
    }

    if (!body || typeof body !== "object") {
      return send(res, 400, {
        error: "Request body is missing."
      });
    }

    if (!body.image && !body.imageBase64) {
      return send(res, 400, {
        error: "Missing image. Send it in the image field."
      });
    }

    const image = cleanImage(
      body.image || body.imageBase64
    );

    const context = cleanContext(body.context);

    const analysis = await analyzeWithGemini(
      apiKey,
      image,
      context
    );

    return send(res, 200, {
      result: analysis.result,

      provider: "gemini",
      model: analysis.model,
      version: VERSION,

      context_received: {
        site_map: Boolean(context.site_map),
        current_observation: Boolean(context.current_observation),
        previous_observations:
          context.recent_observations.length
      },

      note:
        "Context-aware visual observations are estimates, " +
        "not validated detections. The browser stores recent " +
        "observations locally. Human review is required."
    });

  } catch (error) {
    console.error("[AEROGUARD VLM ERROR]", {
      message: error?.message || "Unknown error",
      status: error?.status || null,
      version: VERSION
    });

    const status = Number(error?.status);

    return send(
      res,
      status >= 400 && status < 600 ? status : 500,
      {
        error: "VLM analysis failed.",
        details: error?.message || "Unknown server error.",
        version: VERSION
      }
    );
  }
};
