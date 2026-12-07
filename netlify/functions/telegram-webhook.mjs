import { handleTelegramWebhook } from "./_shared/notification-engine.mjs";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}

export default async function telegramWebhook(request) {
  if (request.method !== "POST") return json({ ok: false, error: "Method not allowed." }, 405);
  try {
    const result = await handleTelegramWebhook(request);
    return json(result, result.status || 200);
  } catch (error) {
    console.error("Telegram webhook handler failed:", error?.message || error);
    // A 200 avoids Telegram repeatedly retrying malformed or unsupported updates.
    return json({ ok: false, error: String(error?.message || "Webhook processing failed.").slice(0, 250) }, 200);
  }
}
