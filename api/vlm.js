
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const VERSION = "v5-aeroguard";

const DEFAULT_MODEL = "gemini-2.5-flash";
const FALLBACK_MODELS = [
  "gemini-2.5-flash-lite",
  "gemini-3.1-flash-lite"
];

const SYSTEM_PROMPT = `
You are the visual analysis component of AEROGUARD,
a prototype drone-based property observation system.

Analyze only what is visibly present in the supplied image.

Return valid JSON only, using this exact structure:

{
  "summary": "Short description of the visible scene",
  "subjects": [
    {
      "type": "person, animal, or vehicle",
      "description": "Brief visible description",
      "confidence": 0.0
    }
  ],
  "credential_visible": null,
  "fence_damage": {
    "present": false,
    "detail": "Description of visible fence condition"
  }
}

Rules:
- Do not invent people, animals, vehicles, or objects.
- If the scene is empty, return an empty subjects array.
- Do not infer that an unseen subject is present.
- Do not identify people or infer their identity.
- Do not use facial recognition.
- Do not determine whether someone is authorized or unauthorized.
- Do not infer criminal intent or suspicious intent.
- Describe only visible evidence.
- If an object is unclear, say so.
- Confidence must be a number between 0 and 1.
- Only include subjects with confidence of at least 0.65.
- If fence damage is not clearly visible, set present to false.
- Set credential_visible to null unless a credential is clearly visible.
- Never claim that an observation is a verified security event.
- Return JSON only. No Markdown or explanations outside the JSON.
`;

function send(res, status, data) {
  res.status(status).json(data);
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

  const dataUrlMatch = value.match(
    /^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/is
  );

  if (dataUrlMatch) {
    mimeType = dataUrlMatch[1] === "image/jpg"
      ? "image/jpeg"
      : dataUrlMatch[1];
    value = dataUrlMatch[2];
  }

  value = value.replace(/\s/g, "");

  if (!value || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new Error("Invalid Base64 image data.");
  }

  const estimatedBytes = Math.floor(value.length * 0.75);

  if (estimatedBytes > MAX_IMAGE_BYTES) {
    throw new Error("Image is too large. Please use an image under 3 MB.");
  }

  return { data: value, mimeType };
}

function extractJson(text) {
  if (!text || typeof text !== "string") {
    throw new Error("The AI returned an empty response.");
  }

  let cleaned = text.trim();

  cleaned = cleaned
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");

    if (start === -1 || end === -1 || end <= start) {
      throw new Error("The AI response was not valid JSON.");
    }

    return JSON.parse(cleaned.slice(start, end + 1));
  }
}

function normalizeResult(raw) {
  const subjects = Array.isArray(raw.subjects)
    ? raw.subjects
        .filter((subject) => subject && typeof subject === "object")
        .map((subject) => ({
          type: String(subject.type || "unknown").slice(0, 40),
          description: String(subject.description || "No description available.")
            .slice(0, 300),
          confidence: Math.max(
            0,
            Math.min(1, Number(subject.confidence) || 0)
          )
        }))
        .filter((subject) => subject.confidence >= 0.65)
        .slice(0, 15)
    : [];

  const fence = raw.fence_damage &&
    typeof raw.fence_damage === "object"
      ? raw.fence_damage
      : {};

  return {
    summary: String(
      raw.summary || "No clear description available."
    ).slice(0, 500),

    subjects,

    credential_visible:
      raw.credential_visible === true
        ? true
        : raw.credential_visible === false
          ? false
          : null,

    fence_damage: {
      present: fence.present === true,
      detail: String(
        fence.detail || "No clear fence damage was identified."
      ).slice(0, 300)
    }
  };
}

async function callGemini(model, apiKey, image) {
  const endpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/` +
    `${encodeURIComponent(model)}:generateContent`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            { text: SYSTEM_PROMPT },
            {
              inline_data: {
                mime_type: image.mimeType,
                data: image.data
              }
            }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
        maxOutputTokens: 1000
      }
    })
  });

  const responseText = await response.text();

  let data;
  try {
    data = JSON.parse(responseText);
  } catch (_) {
    throw new Error(
      `Gemini returned an unreadable response (HTTP ${response.status}).`
    );
  }

  if (!response.ok) {
    const message =
      data?.error?.message || `Gemini HTTP ${response.status}`;

    const error = new Error(message);
    error.status = response.status;
    throw error;
  }

  const generatedText =
    data?.candidates?.[0]?.content?.parts
      ?.map((part) => part.text || "")
      .join("");

  if (!generatedText) {
    throw new Error("Gemini did not return image analysis.");
  }

  return extractJson(generatedText);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function analyzeWithGemini(apiKey, image) {
  const configuredModel = process.env.GEMINI_MODEL;
  const models = [
    configuredModel || DEFAULT_MODEL,
    ...FALLBACK_MODELS
  ];

  const uniqueModels = [...new Set(models)];
  let lastError;

  for (const model of uniqueModels) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await callGemini(model, apiKey, image);
        return { result, model };
      } catch (error) {
        lastError = error;

        const status = error.status;

        // Retry temporary rate-limit and server errors.
        if (
          (status === 429 || status === 500 ||
            status === 502 || status === 503 || status === 504) &&
          attempt === 0
        ) {
          await wait(1200);
          continue;
        }

        // Try the next model if this model is unavailable.
        if (
          status === 400 || status === 404 ||
          status === 429 || status === 500 ||
          status === 502 || status === 503 ||
          status === 504
        ) {
          break;
        }

        throw error;
      }
    }
  }

  throw lastError || new Error("All Gemini models failed.");
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "GET") {
    return send(res, 200, {
      version: VERSION,
      provider: "gemini",
      configured: Boolean(getApiKey()),
      model: process.env.GEMINI_MODEL || DEFAULT_MODEL,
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
        error: "GEMINI_API_KEY is missing from Vercel Environment Variables."
      });
    }

    let body = req.body;

    // Support environments where the request body arrives as text.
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

    const imageInput = body.image || body.imageBase64;

    if (!imageInput) {
      return send(res, 400, {
        error: "Missing image. Send it in the 'image' field."
      });
    }

    const image = cleanImage(imageInput);

    const analysis = await analyzeWithGemini(apiKey, image);
    const result = normalizeResult(analysis.result);

    return send(res, 200, {
      result,
      provider: "gemini",
      model: analysis.model,
      version: VERSION,
      note:
        "Visual descriptions are estimates, not validated detections. " +
        "Human review is required before any action."
    });

  } catch (error) {
    console.error("[AEROGUARD VLM ERROR]", {
      message: error?.message || "Unknown error",
      status: error?.status || null,
      version: VERSION
    });

    const status = error.status || 500;

    return send(res, status >= 400 && status < 600 ? status : 500, {
      error: "VLM analysis failed.",
      details: error?.message || "Unknown server error.",
      version: VERSION
    });
  }
};
