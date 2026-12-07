import { FieldValue } from "./_shared/supabase-firestore-compat.mjs";
import { getAdminDb, verifyAdminIdToken } from "./_shared/notification-engine.mjs";
import { normalizeGeminiPaymentExtraction } from "./_shared/gemini-payment-extraction.mjs";

const MAX_IMAGE_BYTES = 2_800_000;
const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const DEFAULT_MONTHLY_LIMIT = 850;
const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const GEMINI_SCHEMA = {
  type: "OBJECT",
  properties: {
    payment_note: { type: "STRING", description: "Exact payment note/message/remarks visible on the receipt. Empty string if absent." },
    amount: { type: "STRING", description: "Only the primary paid/received amount, numeric only with decimal if shown, e.g. 30.00. Extract this independently of payment_note, customer_id and order_ids; the presence of VastrRam IDs must never cause you to omit the amount. Empty only when the currency-marked amount is genuinely unclear." },
    amount_evidence: { type: "STRING", description: "Short exact quote from the image containing the currency symbol/code and the amount, e.g. ₹30.00. Empty if not visible." },
    payment_date: { type: "STRING", description: "Payment date as YYYY-MM-DD. Empty if not clearly visible." },
    payment_date_evidence: { type: "STRING", description: "Exact short date text as printed on receipt, e.g. 27th Nov 26. Empty if absent." },
    payment_time: { type: "STRING", description: "Payment time in 12-hour format with AM/PM, e.g. 7:10 PM. Empty if not clearly visible." },
    payment_time_evidence: { type: "STRING", description: "Exact short time text as printed on receipt, including AM/PM if shown. Empty if absent." },
    upi_transaction_id: { type: "STRING", description: "UPI transaction ID / UTR / UPI reference only when exactly 12 numeric digits. Do not return Google/CRED internal transaction IDs. Empty otherwise." },
    upi_transaction_id_evidence: { type: "STRING", description: "Exact visible 12-digit UPI ID / UTR quote. Empty if not found." },
    customer_id: { type: "STRING", description: "VastrRam customer ID in exact format C- plus six valid characters, or empty." },
    order_ids: { type: "ARRAY", maxItems: 20, items: { type: "STRING" }, description: "All VastrRam order IDs in exact format O- plus six valid characters." },
    payment_status: { type: "STRING", description: "Visible payment status such as paid, successful, pending, failed, or unknown. Report independently; do not use a missing status to suppress a clear currency-marked amount." },
    notes: { type: "STRING", description: "Brief uncertainty notes, never guess missing values." }
  },
  required: ["payment_note", "amount", "amount_evidence", "payment_date", "payment_date_evidence", "payment_time", "payment_time_evidence", "upi_transaction_id", "upi_transaction_id_evidence", "customer_id", "order_ids", "payment_status", "notes"]
};

const PAYMENT_PROMPT = `You are a careful payment receipt data extraction system for an Indian UPI payment CRM. Inspect the ENTIRE screenshot visually, including all columns, headers, footers and small print. Do not use outside knowledge or infer hidden values.

Return the payment information in the exact JSON schema supplied by the API. Follow these rules:
1. payment_note: copy the actual payment note, remarks, message or description exactly when it is visible. Also inspect the entire screenshot for VastrRam IDs.
2. amount: identify ONLY the primary amount that was paid/received successfully. Prefer the amount visually emphasized with the Paid/Successful state. Do not confuse it with cashback, balance, available balance, account balance, fees, bill amount, due amount, status-bar digits, date digits, time digits, battery percentage, mobile number, or UPI ID. Do not infer an amount from an unlabelled number. amount_evidence must quote the visible currency marker and amount together (₹, INR, or Rs with the number). If no unambiguous paid amount with currency evidence is visible, return amount as an empty string.
3. payment_date: the transaction/payment date shown on the receipt, normalized to YYYY-MM-DD. Do not use the phone status-bar date or today's date. payment_date_evidence must quote the printed date.
4. payment_time: the transaction/payment time shown on the receipt in h:mm AM/PM. Do not use the phone status-bar time. payment_time_evidence must quote the printed time.
5. upi_transaction_id: return ONLY the UPI Transaction ID, UPI Reference Number, UTR or RRN belonging to the payment. It must be exactly 12 numeric digits. Never return Google Pay transaction IDs, CRED UUIDs, order IDs, phone numbers, bank account numbers or concatenated date/time text. Evidence must show the same 12 digits. If not certain, return empty string.
6. customer_id: exact VastrRam customer ID C-XXXXXX if visible. order_ids: every exact VastrRam order ID O-XXXXXX visible. Do not invent IDs or correct uncertain characters.
7. Report the visible payment status independently. Do not assume success when status is absent. However, do NOT suppress or omit a clear currency-marked amount just because the status label is absent or because payment_note/customer_id/order_ids were also found. Explicit failed, declined, pending or reversed states must be reported accurately and will be blocked by server-side validation.
8. If multiple candidate amounts, dates or IDs are plausible, leave only the corresponding ambiguous field empty and explain uncertainty in notes. Never guess. Extract each field independently; the fields may appear anywhere in the image. Finding O-XXXXXX or C-XXXXXX must never change the extraction of amount, date, time or UTR.
9. The phone's Android status bar and navigation bar are not part of the receipt and must be ignored.
10. Output JSON only as constrained by the provided schema.`;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store, max-age=0",
      "pragma": "no-cache",
      "x-content-type-options": "nosniff"
    }
  });
}

function httpError(message, statusCode = 400, code = "PAYMENT_AI_ERROR") {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function utcMonthKey() {
  return new Date().toISOString().slice(0, 7);
}

function monthlyLimit() {
  const configured = Number(process.env.VASTRRAM_PAYMENT_OCR_MONTHLY_LIMIT || DEFAULT_MONTHLY_LIMIT);
  if (!Number.isInteger(configured) || configured < 1 || configured > 950) return DEFAULT_MONTHLY_LIMIT;
  return configured;
}

async function reserveMonthlyAiUnit() {
  const db = getAdminDb();
  const month = utcMonthKey();
  const limit = monthlyLimit();
  const ref = db.collection("settings").doc(`paymentAiUsage-${month}`);
  const used = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    const current = Number(snapshot.data()?.used || 0);
    if (current >= limit) {
      throw httpError(`The VastrRam Gemini AI limit for ${month} has been reached (${limit} images). Enter this payment manually; no AI request was sent.`, 429, "AI_MONTHLY_LIMIT");
    }
    const next = current + 1;
    transaction.set(ref, {
      month,
      used: next,
      limit,
      service: `gemini-developer-api-${process.env.GEMINI_MODEL || DEFAULT_MODEL}`,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return next;
  });
  return { ref, month, limit, used };
}

async function releaseMonthlyAiUnit(reservation) {
  if (!reservation?.ref) return;
  const db = getAdminDb();
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(reservation.ref);
    if (!snapshot.exists) return;
    const current = Math.max(0, Number(snapshot.data()?.used || 0));
    transaction.set(reservation.ref, {
      used: Math.max(0, current - 1),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  });
}

function extractCandidateText(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts || [];
  return parts.map(part => typeof part?.text === "string" ? part.text : "").join("\n").trim();
}

function parseModelJson(text) {
  const raw = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(raw); } catch { throw httpError("Gemini returned an unreadable response. No payment data was filled.", 502, "AI_BAD_RESPONSE"); }
}

export default async function paymentReceiptOcr(request) {
  if (request.method !== "POST") return json({ ok: false, code: "METHOD_NOT_ALLOWED", error: "Method not allowed." }, 405);
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 4_100_000) return json({ ok: false, error: "The screenshot is too large. Please choose a smaller screenshot." }, 413);

  const authHeader = request.headers.get("authorization") || "";
  const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!idToken) return json({ ok: false, code: "ADMIN_AUTH_REQUIRED", error: "Admin sign-in is required for secure payment image reading." }, 401);

  let reservation = null;
  let geminiProcessed = false;
  try {
    await verifyAdminIdToken(idToken);

    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) {
      return json({
        ok: false,
        code: "GEMINI_NOT_CONFIGURED",
        error: "Gemini payment reading is not configured. Add GEMINI_API_KEY to Netlify Environment Variables and redeploy."
      }, 503);
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") throw httpError("The AI request body is invalid.", 400, "INVALID_REQUEST");
    const mimeType = String(body.mimeType || "").toLowerCase();
    if (!ALLOWED_TYPES.has(mimeType)) throw httpError("Only JPEG, PNG or WebP payment screenshots are supported.", 415, "UNSUPPORTED_IMAGE");
    const base64 = String(body.image || "").replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").replace(/\s+/g, "");
    if (!base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw httpError("The screenshot data is not valid base64.", 400, "INVALID_IMAGE");
    const imageBytes = Buffer.from(base64, "base64");
    if (!imageBytes.length || imageBytes.length > MAX_IMAGE_BYTES) throw httpError("The compressed screenshot is too large. Please choose a smaller screenshot.", 413, "IMAGE_TOO_LARGE");

    reservation = await reserveMonthlyAiUnit();
    const model = String(process.env.GEMINI_MODEL || DEFAULT_MODEL).trim();
    if (!/^[a-zA-Z0-9.-]{3,80}$/.test(model)) throw httpError("The configured Gemini model name is invalid.", 500, "INVALID_MODEL");
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const geminiRequestBody = JSON.stringify({
      systemInstruction: { parts: [{ text: PAYMENT_PROMPT }] },
      contents: [{
        role: "user",
        parts: [
          { text: "Inspect this payment screenshot. Return only the structured fields in the schema. Include every visible VastrRam order ID, up to 20. Extract each field independently." },
          { inlineData: { mimeType, data: imageBytes.toString("base64") } }
        ]
      }],
      generationConfig: {
        candidateCount: 1,
        maxOutputTokens: 1000,
        responseMimeType: "application/json",
        responseSchema: GEMINI_SCHEMA
      }
    });
    const geminiStartedAt = Date.now();
    let geminiResponse = null;
    // A fast retry handles Google's transient overload response without making
    // a slow receipt wait through multiple long model calls. Never retry quota,
    // permission, invalid-request, or timeout errors.
    for (let attempt = 0; attempt < 2; attempt++) {
      geminiResponse = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: geminiRequestBody,
        signal: AbortSignal.timeout(40_000)
      });
      if (attempt === 0 && [502, 503].includes(geminiResponse.status)) {
        await new Promise(resolve => setTimeout(resolve, 450));
        continue;
      }
      break;
    }
    const geminiProviderMs = Date.now() - geminiStartedAt;
    const geminiPayload = await geminiResponse.json().catch(() => ({}));
    if (!geminiResponse.ok) {
      const apiMessage = String(geminiPayload?.error?.message || `Gemini API returned HTTP ${geminiResponse.status}.`).slice(0, 300);
      let status = 502, code = "GEMINI_REQUEST_FAILED", message = `Gemini could not read this screenshot. ${apiMessage}`;
      if (geminiResponse.status === 429) {
        status = 429; code = "GEMINI_QUOTA_EXCEEDED";
        message = `The Gemini free-tier request limit has been reached or is temporarily busy. Please wait for the quota to reset or enter the payment manually. ${apiMessage}`;
      } else if (geminiResponse.status === 401 || geminiResponse.status === 403) {
        status = 502; code = "GEMINI_ACCESS_DENIED";
        message = `Google Gemini denied this request. Check that GEMINI_API_KEY belongs to the AI Studio project with free-tier access and that this model is enabled for that project. ${apiMessage}`;
      } else if (geminiResponse.status === 400) {
        status = 422; code = "GEMINI_INVALID_REQUEST";
      }
      throw httpError(message, status, code);
    }

    // A successful HTTP 200 consumes a provider request even if the model's
    // response is empty or malformed, so keep this monthly counter reserved.
    geminiProcessed = true;
    const responseText = extractCandidateText(geminiPayload);
    if (!responseText) {
      const finishReason = String(geminiPayload?.candidates?.[0]?.finishReason || "unknown");
      throw httpError(`Gemini did not return payment data (finish reason: ${finishReason}). No payment was filled.`, 422, "GEMINI_EMPTY_RESPONSE");
    }
    const rawExtraction = parseModelJson(responseText);
    const extraction = normalizeGeminiPaymentExtraction(rawExtraction);

    const hasAnyField = !!(extraction.payment_note || extraction.amount !== null || extraction.payment_date || extraction.payment_time || extraction.upi_transaction_id || extraction.customer_id || extraction.order_ids.length);
    if (!hasAnyField) throw httpError("Gemini inspected the screenshot but could not identify reliable payment information. Enter the payment manually.", 422, "NO_PAYMENT_FIELDS");

    return json({
      ok: true,
      provider: "google-gemini-vision",
      model,
      extraction,
      usage: {
        month: reservation.month,
        used: reservation.used,
        limit: reservation.limit,
        promptTokens: Number(geminiPayload?.usageMetadata?.promptTokenCount || 0),
        responseTokens: Number(geminiPayload?.usageMetadata?.candidatesTokenCount || 0),
        providerMs: geminiProviderMs
      }
    });
  } catch (error) {
    if (reservation && !geminiProcessed) await releaseMonthlyAiUnit(reservation).catch(() => {});
    const message = String(error?.message || "Secure payment image reading failed.");
    const status = Number(error?.statusCode) || (/token|sign in|admin account|id token|expired/i.test(message) ? 401 : 500);
    console.error("Gemini payment image extraction failed:", String(error?.code || "ERROR"), message.slice(0, 260));
    return json({ ok: false, code: String(error?.code || "PAYMENT_AI_ERROR"), error: message.slice(0, 520) }, status);
  }
}
