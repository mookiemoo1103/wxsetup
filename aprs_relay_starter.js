// Cloudflare Worker: relays aprs.fi weather reports for the overlay and the map.
// Call it as  https://YOUR-WORKER.workers.dev/?name=GW1234  (name defaults to the first call sign in ALLOWED).
// Only the stations listed in ALLOWED can be asked for, so nobody else can spend your aprs.fi key.
//
// Why this version: aprs.fi rate-limits how often it can be asked. This worker asks aprs.fi for ALL stations in ONE
// request, keeps the answer for CACHE_SECONDS, and hands every overlay / map / website visitor the saved copy.
// aprs.fi is therefore asked about once a minute no matter how many pages are open.
// If aprs.fi refuses (rate limit or outage), the last good answer is served for up to STALE_MINUTES instead of an error.

const ALLOWED = ["YOURCALL"];   // <-- CHANGE: your station call sign(s) in capital letters, example: ["GW1234"]  (several: ["GW1234","GW5678"])
const FALLBACK_KEY = "PASTE-YOUR-APRS-FI-KEY-HERE";   // <-- CHANGE: your free aprs.fi API key (or leave this and add a Worker secret named APRS_KEY)
const CACHE_SECONDS = 60;   // how long one aprs.fi answer is shared
const STALE_MINUTES = 30;   // how long an old answer may be used if aprs.fi is refusing

const KEY_URL = "https://aprs-relay-cache.invalid/all";
const ERR_URL = "https://aprs-relay-cache.invalid/err";
const BACKOFF_SECONDS = 180;   // after aprs.fi refuses, leave it alone this long so the limit can clear

async function refresh(key, cache) {
  const api = `https://api.aprs.fi/api/get?name=${ALLOWED.join(",")}&what=wx&apikey=${key}&format=json`;
  const r = await fetch(api, { headers: { "User-Agent": "pearl-river-overlay (aprs.fi relay)" } });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch (e) {}
  if (r.ok && j && j.result === "ok") {
    const body = JSON.stringify({ ...j, fetched: Math.floor(Date.now() / 1000) });
    await cache.put(KEY_URL, new Response(body, { headers: { "content-type": "application/json", "cache-control": "max-age=" + STALE_MINUTES * 60 } }));
    return { j: JSON.parse(body), error: null };
  }
  return { j: null, error: j || { result: "fail", description: "aprs.fi answered HTTP " + r.status } };
}

export default {
  async fetch(request, env, ctx) {
    const cors = {
      "access-control-allow-origin": "*",
      "content-type": "application/json",
      "cache-control": "public, max-age=30",
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });

    const url = new URL(request.url);
    const call = (url.searchParams.get("name") || ALLOWED[0]).toUpperCase().replace(/[^A-Z0-9-]/g, "");
    if (!ALLOWED.includes(call)) {
      return new Response(JSON.stringify({ result: "fail", description: "station not allowed" }), { status: 403, headers: cors });
    }

    const key = (env && env.APRS_KEY) || FALLBACK_KEY;
    if (!key || key.startsWith("PASTE_YOUR")) {
      return new Response(JSON.stringify({ result: "fail", description: "worker has no aprs.fi key: paste it into FALLBACK_KEY or set the APRS_KEY secret" }), { status: 200, headers: cors });
    }

    const cache = caches.default;
    let data = null, age = 1e9;
    const hit = await cache.match(KEY_URL);
    if (hit) {
      data = await hit.json();
      age = Date.now() / 1000 - (data.fetched || 0);
    }
    let error = null;
    if (!data || age > CACHE_SECONDS) {
      const eh = await cache.match(ERR_URL);
      if (eh) {
        error = await eh.json();   // aprs.fi refused recently: do not ask again yet
      } else {
        const res = await refresh(key, cache);
        if (res.j) { data = res.j; age = 0; }
        else {
          error = res.error;
          await cache.put(ERR_URL, new Response(JSON.stringify(error), { headers: { "content-type": "application/json", "cache-control": "max-age=" + BACKOFF_SECONDS } }));
        }
      }
    }
    if (!data) return new Response(JSON.stringify(error), { status: 200, headers: cors });

    const entries = (data.entries || []).filter(e => String(e.name || "").toUpperCase() === call);
    return new Response(JSON.stringify({ command: "get", result: "ok", what: "wx", found: entries.length, entries, cached_seconds: Math.round(age), note: error ? "aprs.fi refused (" + (error.description || error.result) + "); showing saved data" : undefined }), { status: 200, headers: cors });
  },
};
