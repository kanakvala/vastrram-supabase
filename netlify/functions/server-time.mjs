export default async function serverTime(request) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(JSON.stringify({ ok: false, error: "Method not allowed." }), {
      status: 405,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", allow: "GET, HEAD" }
    });
  }

  const now = new Date();
  const payload = {
    ok: true,
    serverNow: now.toISOString(),
    epochMillis: now.getTime(),
    timeZone: "Asia/Kolkata",
    timeZoneOffsetMinutes: 330,
    source: "netlify-function-runtime"
  };

  return new Response(request.method === "HEAD" ? null : JSON.stringify(payload), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
      pragma: "no-cache",
      expires: "0"
    }
  });
}
