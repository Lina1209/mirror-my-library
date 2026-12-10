const GOOGLE_TRANSLATE_URL = "https://translation.googleapis.com/language/translate/v2";

function corsHeaders(origin, allowedOrigin) {
  const allowed = allowedOrigin === "*" ? "*" : allowedOrigin;
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  };
}
function json(data, status, origin, allowedOrigin, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(origin, allowedOrigin), ...extraHeaders }
  });
}
export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowedOrigin = env.ALLOWED_ORIGIN || "";
    if (!allowedOrigin) return json({ error: "Configure the ALLOWED_ORIGIN variable in your Worker." }, 503, origin || "*", "*");
    if (allowedOrigin !== "*" && origin !== allowedOrigin) {
      return json({ error: "Origin is not allowed." }, 403, origin, allowedOrigin);
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin, allowedOrigin) });
    }
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      const ready = Boolean(env.GOOGLE_TRANSLATE_API_KEY && env.TRANSLATE_RATE_LIMITER);
      return json({ ok: true, service: "document-translation", ready }, ready ? 200 : 503, origin, allowedOrigin);
    }
    if (!env.GOOGLE_TRANSLATE_API_KEY) return json({ error: "Translation service is not configured." }, 503, origin, allowedOrigin);
    if (!env.TRANSLATE_RATE_LIMITER) return json({ error: "Configure the TRANSLATE_RATE_LIMITER binding before enabling paid translation." }, 503, origin, allowedOrigin);
    const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
    const rateKey = origin + "|" + clientIp;
    const rate = await env.TRANSLATE_RATE_LIMITER.limit({ key: rateKey });
    if (!rate.success) {
      return json({ error: "Слишком много запросов перевода. Подождите немного и повторите." }, 429, origin, allowedOrigin, { "Retry-After": "60" });
    }
    if (url.pathname === "/languages" && request.method === "GET") {
      const target = url.searchParams.get("target") || "en";
      if (!/^[a-zA-Z-]{2,12}$/.test(target)) return json({ error: "Invalid target language." }, 400, origin, allowedOrigin);
      const google = new URL(GOOGLE_TRANSLATE_URL + "/languages");
      google.searchParams.set("key", env.GOOGLE_TRANSLATE_API_KEY);
      google.searchParams.set("target", target);
      let response;
      try { response = await fetch(google); }
      catch { return json({ error: "Google Cloud Translation is temporarily unavailable." }, 502, origin, allowedOrigin); }
      let data;
      try { data = await response.json(); }
      catch { return json({ error: "Google Cloud Translation returned an unreadable response." }, 502, origin, allowedOrigin); }
      if (!response.ok) return json({ error: data.error?.message || "Google Cloud Translation could not return languages." }, response.status, origin, allowedOrigin);
      return json({ languages: (data.data?.languages || []).map(item => ({ code: item.language, name: item.name })) }, 200, origin, allowedOrigin);
    }
    if (url.pathname !== "/translate" || request.method !== "POST") {
      return json({ error: "Not found." }, 404, origin, allowedOrigin);
    }
    const contentLength = Number(request.headers.get("Content-Length") || 0);
    if (contentLength > 250000) return json({ error: "Translation request is too large." }, 413, origin, allowedOrigin);
    let rawBody;
    try { rawBody = await request.text(); }
    catch { return json({ error: "Could not read request body." }, 400, origin, allowedOrigin); }
    if (rawBody.length > 250000) return json({ error: "Translation request is too large." }, 413, origin, allowedOrigin);
    let body;
    try { body = JSON.parse(rawBody); }
    catch { return json({ error: "Invalid JSON body." }, 400, origin, allowedOrigin); }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: "Invalid translation request." }, 400, origin, allowedOrigin);
    }
    const target = String(body.target || "");
    const source = body.source ? String(body.source) : "";
    const contents = body.contents;
    if (!/^[a-zA-Z-]{2,12}$/.test(target) || (source && !/^[a-zA-Z-]{2,12}$/.test(source)) || !Array.isArray(contents) || contents.length < 1 || contents.length > 80 ||
        contents.some(value => typeof value !== "string" || value.length > 5000) ||
        contents.reduce((sum, value) => sum + value.length, 0) > 30000) {
      return json({ error: "Invalid translation request or text batch is too large." }, 400, origin, allowedOrigin);
    }
    let response;
    try {
      response = await fetch(GOOGLE_TRANSLATE_URL + "?key=" + encodeURIComponent(env.GOOGLE_TRANSLATE_API_KEY), {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ q: contents, target, ...(source ? { source } : {}), format: "text" })
      });
    } catch {
      return json({ error: "Google Cloud Translation is temporarily unavailable." }, 502, origin, allowedOrigin);
    }
    let data;
    try { data = await response.json(); }
    catch { return json({ error: "Google Cloud Translation returned an unreadable response." }, 502, origin, allowedOrigin); }
    if (!response.ok) {
      return json({ error: data.error?.message || "Google Cloud Translation request failed." }, response.status, origin, allowedOrigin);
    }
    return json({ translations: (data.data?.translations || []).map(item => ({ translatedText: item.translatedText })) }, 200, origin, allowedOrigin);
  }
};
