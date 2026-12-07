import { runScheduledNotifications } from "./_shared/notification-engine.mjs";

export default async function vastrramTelegramScheduled(request) {
  const event = await request.json().catch(() => ({}));
  console.log("VastrRam Telegram scheduled check started. Next run:", event?.next_run || "not supplied");
  const result = await runScheduledNotifications();
  console.log("VastrRam Telegram scheduled check completed:", JSON.stringify(result));
}

export const config = {
  schedule: "*/30 * * * *"
};
