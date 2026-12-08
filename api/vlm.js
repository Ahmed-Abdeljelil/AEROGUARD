// Vercel serverless function: forwards one simulated gimbal frame to a VLM and returns the parsed JSON.
// Uses env GEMINI_API_KEY (free tier) or ANTHROPIC_API_KEY (paid). Keys stay on the server, never in index.html.
const PROMPT = `You are the vision-language model (VLM) of a night security drone. The attached image is a gimbal-camera frame rendered from a 3D simulation (not real footage). Describe only what is visible. Never identify people by face or name. If the image is dark or unclear, say so.
Output JSON only (no prose, no code fences). Format:
{"summary":"one-sentence scene description in English","subjects":[{"type":"human|animal|vehicle|other","detail":"short English description","box":[x0,y0,x1,y1],"conf":0.0}],"credential_visible":true|false|null,"fence_damage":{"present":true|false,"detail":"short English description"}}
box is normalized 0 to 1 from the image's top-left (x0,y0,x1,y1). conf is your own estimate of confidence. credential_visible says whether a badge or high-visibility vest is visible on a person (null if there is no person). If nothing is present, subjects is an empty array.`;

let cached;
async function pickModels(gkey) { // ask Google which models this key can use, newest Flash first
  if (process.env.GEMINI_MODEL) return [process.env.GEMINI_MODEL];
  if (cached && Date.now() - cached.t < 3600000) return cached.l;
  let l = ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash'];
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': gkey } });
    if (r.ok) {
      const d = await r.json();
      const names = (d.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m) => m.name.replace('models/', ''))
        .filter((n) => /^gemini-\d/.test(n) && /flash/.test(n) && !/image|tts|live|audio|embed|thinking|exp|preview/.test(n));
      const v = (x) => Number((x.match(/gemini-(\d+(?:\.\d+)?)/) || [0, 0])[1]);
      names.sort((a, b) => v(b) - v(a) || (/lite/.test(a) ? 1 : 0) - (/lite/.test(b) ? 1 : 0));
      if (names.length) l = names.slice(0, 5);
    }
  } catch (e) {}
  l.push('gemini-flash-latest');
  cached = { t: Date.now(), l };
  return l;
}

const hits = new Map(); // best-effort per-instance rate limit: 20 requests / 10 min / IP

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', process.env.ALLOWED_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  const akey = process.env.ANTHROPIC_API_KEY, gkey = process.env.GEMINI_API_KEY;
  if (req.method === 'GET') return res.status(200).json({ version: 'v3-autodetect', provider: akey ? 'anthropic' : gkey ? 'gemini' : 'none', models: gkey && !akey ? await pickModels(gkey) : undefined });
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!akey && !gkey) return res.status(500).json({ error: 'server not configured' });

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 600000);
  if (recent.length >= 20) return res.status(429).json({ error: 'rate limited' });
  recent.push(now);
  hits.set(ip, recent);

  const img = req.body && req.body.image;
  if (typeof img !== 'string' || img.length < 100 || img.length > 1500000) {
    return res.status(400).json({ error: 'send {image: <base64 jpeg>} under ~1 MB' });
  }
  try {
    let text, model;
    if (akey) { // paid: Claude
      model = process.env.VLM_MODEL || 'claude-haiku-5-5';
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': akey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model, max_tokens: 600, messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img } },
          { type: 'text', text: PROMPT } ] }] }),
      });
      if (!r.ok) return res.status(502).json({ error: 'upstream ' + r.status });
      const d = await r.json();
      model = d.model || model;
      text = (d.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    } else { // free: Gemini API free tier (key from aistudio.google.com/apikey)
      const list = await pickModels(gkey);
      let last = 0;
      for (const m of list) { // try the next model if one is retired or unavailable (404)
        const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + m + ':generateContent', {
          method: 'POST',
          headers: { 'x-goog-api-key': gkey, 'content-type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ inline_data: { mime_type: 'image/jpeg', data: img } }, { text: PROMPT }] }],
            generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 2000 },
          }),
        });
        last = r.status;
        if (r.status === 404) continue;
        if (!r.ok) return res.status(502).json({ error: 'upstream ' + r.status });
        const d = await r.json();
        const parts = (((d.candidates || [])[0] || {}).content || {}).parts || [];
        text = parts.map((x) => x.text || '').join('');
        model = m;
        break;
      }
      if (!model) return res.status(502).json({ error: 'upstream ' + last + ' (tried: ' + list.join(', ') + ')' });
    }
    const a = text.indexOf('{'), b = text.lastIndexOf('}');
    const result = JSON.parse(text.slice(a, b + 1));
    return res.status(200).json({ result, model });
  } catch (e) {
    return res.status(502).json({ error: 'could not get a valid VLM answer' });
  }
};
