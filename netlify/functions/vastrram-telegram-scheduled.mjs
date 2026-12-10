import { runScheduledNotifications, runClearedNotificationRetention } from "./_shared/notification-engine.mjs";

export default async function vastrramTelegramScheduled(request) {
  const event = await request.json().catch(() => ({}));
  console.log("VastrRam Telegram scheduled check started. Next run:", event?.next_run || "not supplied");

  // Retention is independent of Telegram delivery: it still runs if bot
  // credentials are temporarily unavailable. It only removes cleared alerts
  // older than 90 days from settings/notifications/history.
  try {
    const retention = await runClearedNotificationRetention();
    console.log("VastrRam notification retention result:", JSON.stringify(retention));
  } catch (error) {
    console.error("VastrRam cleared-notification retention failed:", error?.message || error);
  }

  const result = await runScheduledNotifications();
  console.log("VastrRam Telegram scheduled check completed:", JSON.stringify(result));
}

export const config = {
  schedule: "*/30 * * * *"
};
