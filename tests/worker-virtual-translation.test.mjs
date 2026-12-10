import assert from "node:assert/strict";
import worker from "../worker/google-translate-worker.js";

const origin = "https://mybook.example";
const env = {
  ALLOWED_ORIGIN: origin,
  GOOGLE_TRANSLATE_API_KEY: "VIRTUAL_TEST_KEY_NOT_REAL",
  TRANSLATE_RATE_LIMITER: { async limit() { return { success: true }; } }
};
const originalFetch = globalThis.fetch;
let providerCalls = 0;

globalThis.fetch = async (_url, options) => {
  providerCalls++;
  const body = JSON.parse(options.body);
  return new Response(JSON.stringify({
    data: { translations: body.q.map(text => ({ translatedText: "[ВИРТУАЛЬНО] " + text })) }
  }), { status: 200, headers: { "Content-Type": "application/json" } });
};

try {
  let response = await worker.fetch(new Request("https://worker.test/health", {
    headers: { Origin: origin }
  }), env);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ready, true);
  console.log("PASS Worker health readiness");

  response = await worker.fetch(new Request("https://worker.test/translate", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({
      source: "en", target: "ru",
      contents: ["Hello world", "Preserve document structure"]
    })
  }), env);
  assert.equal(response.status, 200);
  const translated = await response.json();
  assert.deepEqual(translated.translations.map(item => item.translatedText), [
    "[ВИРТУАЛЬНО] Hello world",
    "[ВИРТУАЛЬНО] Preserve document structure"
  ]);
  assert.equal(providerCalls, 1);
  console.log("PASS virtual translation request/response (no paid provider call)");

  response = await worker.fetch(new Request("https://worker.test/translate", {
    method: "POST",
    headers: { Origin: "https://untrusted.example", "Content-Type": "application/json" },
    body: "{}"
  }), env);
  assert.equal(response.status, 403);
  console.log("PASS rejects foreign Origin");

  response = await worker.fetch(new Request("https://worker.test/translate", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ target: "ru", contents: [] })
  }), env);
  assert.equal(response.status, 400);
  console.log("PASS rejects invalid translation batch");

  const limitedEnv = {
    ...env,
    TRANSLATE_RATE_LIMITER: { async limit() { return { success: false }; } }
  };
  response = await worker.fetch(new Request("https://worker.test/translate", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ target: "ru", contents: ["Hello"] })
  }), limitedEnv);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "60");
  console.log("PASS rate limiting");

  const unconfiguredEnv = { ...env, GOOGLE_TRANSLATE_API_KEY: "" };
  response = await worker.fetch(new Request("https://worker.test/translate", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ target: "ru", contents: ["Hello"] })
  }), unconfiguredEnv);
  assert.equal(response.status, 503);
  console.log("PASS fails closed when provider key is absent");
  console.log("ALL VIRTUAL WORKER TESTS PASSED");
} finally {
  globalThis.fetch = originalFetch;
}
