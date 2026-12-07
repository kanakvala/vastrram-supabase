import {
  verifyAdminIdToken,
  connectTelegramChat,
  sendTestTelegramMessage,
  configureTelegramPasswordAccess,
  disableTelegramPasswordAccess,
  listTelegramSubscribers,
  removeTelegramSubscriber,
  getNotificationPreferences,
  saveNotificationPreferences,
  runImmediateOrderNotifications
} from "./_shared/notification-engine.mjs";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}

export default async function telegramControl(request) {
  if (request.method !== "POST") return json({ ok: false, error: "Method not allowed." }, 405);
  const authHeader = request.headers.get("authorization") || "";
  const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!idToken) return json({ ok: false, error: "Admin sign-in is required." }, 401);

  try {
    await verifyAdminIdToken(idToken);
    const body = await request.json().catch(() => ({}));
    const action = String(body?.action || "").trim().toLowerCase();
    if (action === "connect") return json({ ok: true, ...(await connectTelegramChat()) });
    if (action === "test") return json({ ok: true, ...(await sendTestTelegramMessage()) });
    if (action === "configure-access") return json({ ok: true, ...(await configureTelegramPasswordAccess(body?.password)) });
    if (action === "disable-access") return json({ ok: true, ...(await disableTelegramPasswordAccess()) });
    if (action === "list-subscribers") return json({ ok: true, ...(await listTelegramSubscribers()) });
    if (action === "remove-subscriber") return json({ ok: true, ...(await removeTelegramSubscriber(body?.chatId)) });
    if (action === "get-notification-preferences") return json({ ok: true, ...(await getNotificationPreferences()) });
    if (action === "save-notification-preferences") return json({ ok: true, ...(await saveNotificationPreferences(body?.sections, body?.triggerDelayMinutes, body?.highlightDurationSeconds)) });
    if (action === "process-order-event") return json({ ok: true, ...(await runImmediateOrderNotifications(body?.orderId)) });
    return json({ ok: false, error: "Unknown Telegram control action." }, 400);
  } catch (error) {
    const message = String(error?.message || "");
    const status = Number(error?.statusCode) || (/token|sign in|admin account|id token|expired/i.test(message) ? 401 : 500);
    console.error("Telegram control request failed:", error?.message || error);
    return json({ ok: false, error: String(error?.message || "Telegram operation failed.").slice(0, 400) }, status);
  }
}
