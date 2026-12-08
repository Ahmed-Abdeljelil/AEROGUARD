# AEROGUARD: deploy so judges can use the real VLM

Files: `index.html` (the simulation), `api/vlm.js` (server function that holds your API key), `recorded.json` (fallback replays, empty until you record).

## 1. Deploy (Vercel, free tier is enough)
1. Put this folder in a GitHub repo and import it at vercel.com (framework: Other).
2. In Project > Settings > Environment Variables add:
   - `ANTHROPIC_API_KEY` = your key from console.anthropic.com (required)
   - `VLM_MODEL` = optional; default is `claude-haiku-5-5`. If your account rejects that name, set a model you have access to.
   - `ALLOWED_ORIGIN` = optional; your site URL, e.g. `https://aeroguard.vercel.app`
3. Deploy, open the URL, press Begin, then **Live operation** and **Analyze current frame**.
4. In the Anthropic console set a monthly spend limit. Never commit the key. Rotate it after the competition.

Local test: `npx vercel dev` with a `.env` file containing `ANTHROPIC_API_KEY=...`.

## 2. Record real outputs for the offline fallback
1. In Live operation, aim at the deer (north-west), the person in Zone B (east yard) and the fence gap (east fence). Press Analyze 2-3 times for each. Aim at empty ground once or twice too.
2. Click **Export recordings**. A `recorded.json` downloads. Replace the one in this folder and redeploy.
3. If the server or internet fails during judging, the page replays these real outputs. It labels them "RECORDED REPLAY" and says they are not a new analysis. Keep that label; do not present replays as live.

## 3. For your slides
Say: the drone, world and camera frames are simulated; the VLM is a real Claude call on the rendered frame; the YOLO detector and real notifications are not implemented in this demo. Record a screen video of live mode as a second backup.
