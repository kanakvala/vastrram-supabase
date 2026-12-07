const MONEY_RE = /(?:₹|\bINR\b|\bRs\.?\s*)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i;
const MONEY_RE_TRAILING = /([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(?:\bINR\b|\bRs\.?\b)/i;

function cleanString(value, max = 500) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function parseMoney(value) {
  const raw = cleanString(value, 40).replace(/^(?:₹|INR|Rs\.?\s*)/i, "").replace(/\s*(?:INR|Rs\.?)$/i, "").trim();
  if (!/^(?:\d{1,3}(?:,\d{3})+|\d{1,7})(?:\.\d{1,2})?$/.test(raw)) return null;
  const amount = Number(raw.replace(/,/g, ""));
  return Number.isFinite(amount) && amount > 0 && amount < 10_000_000 ? Number(amount.toFixed(2)) : null;
}

function parseDateEvidence(evidence) {
  const text = cleanString(evidence, 120).replace(/[’']/g, " ");
  let match = text.match(/\b(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})\b/);
  if (match) {
    let day = Number(match[1]), month = Number(match[2]), year = Number(match[3]);
    if (year < 100) year += 2000;
    return isoDate(year, month, day);
  }
  match = text.match(/\b(\d{4})[\/.-](\d{1,2})[\/.-](\d{1,2})\b/);
  if (match) return isoDate(Number(match[1]), Number(match[2]), Number(match[3]));
  const months = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  match = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,})\s*,?\s*(\d{2,4})\b/i)
    || text.match(/\b([A-Za-z]{3,})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{2,4})\b/i);
  if (!match) return "";
  let day, month, year;
  if (/^\d+$/.test(match[1])) {
    day = Number(match[1]); month = months[match[2].slice(0, 3).toLowerCase()]; year = Number(match[3]);
  } else {
    month = months[match[1].slice(0, 3).toLowerCase()]; day = Number(match[2]); year = Number(match[3]);
  }
  if (year < 100) year += 2000;
  return isoDate(year, month, day);
}

function isoDate(year, month, day) {
  if (![year, month, day].every(Number.isInteger)) return "";
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return "";
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function normalizeTime(value, evidence) {
  const source = cleanString(evidence, 120);
  const time = cleanString(value, 30).toUpperCase();
  const direct = time.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/);
  if (!direct) return "";
  const hour = Number(direct[1]), minute = Number(direct[2]);
  if (hour < 1 || hour > 12 || minute > 59) return "";
  const evidenceMatch = source.match(/\b(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)\b/i);
  if (!evidenceMatch) return "";
  const evidenceHour = Number(evidenceMatch[1]) % 12;
  const outputHour = hour % 12;
  if (evidenceHour !== outputHour || Number(evidenceMatch[2]) !== minute || evidenceMatch[3].toUpperCase() !== direct[3]) return "";
  return `${hour}:${String(minute).padStart(2, "0")} ${direct[3]}`;
}

function normalizeGeminiPaymentExtraction(raw = {}) {
  const paymentNote = cleanString(raw.payment_note, 220);
  const amountEvidence = cleanString(raw.amount_evidence, 140);
  const amountEvidenceMatch = amountEvidence.match(MONEY_RE) || amountEvidence.match(MONEY_RE_TRAILING);
  const evidenceAmount = amountEvidenceMatch ? parseMoney(amountEvidenceMatch[1]) : null;
  const requestedAmount = parseMoney(raw.amount);
  const paymentStatus = cleanString(raw.payment_status, 32).toLowerCase();
  // Amount and VastrRam IDs are independent fields. Some UPI layouts put the
  // customer/order note in the strongest text region, causing Gemini to omit
  // a separate status label even though the currency-marked paid amount is
  // clear. Keep a hard block for explicit unsuccessful states, but don't
  // discard a value solely because the status word is absent/unknown. Admin
  // review remains mandatory before the receipt can be saved.
  const statusExplicitlyUnsuccessful = /\b(?:failed|failure|declined|cancelled|canceled|reversed|pending|processing|initiated)\b/i.test(paymentStatus);
  const amount = !statusExplicitlyUnsuccessful && evidenceAmount !== null && requestedAmount !== null && evidenceAmount === requestedAmount ? requestedAmount : null;

  const utrCandidate = cleanString(raw.upi_transaction_id, 40).replace(/\s+/g, "");
  const utrEvidence = cleanString(raw.upi_transaction_id_evidence, 120);
  const evidenceUtrTokens = utrEvidence.match(/\b\d{12}\b/g) || [];
  const transactionId = /^\d{12}$/.test(utrCandidate) && evidenceUtrTokens.includes(utrCandidate) ? utrCandidate : "";

  const dateEvidence = cleanString(raw.payment_date_evidence, 120);
  const dateCandidate = cleanString(raw.payment_date, 20);
  const evidenceDate = parseDateEvidence(dateEvidence);
  const paymentDate = /^\d{4}-\d{2}-\d{2}$/.test(dateCandidate) && evidenceDate === dateCandidate ? dateCandidate : "";

  const timeEvidence = cleanString(raw.payment_time_evidence, 120);
  const paymentTime = normalizeTime(raw.payment_time, timeEvidence);

  const customerCandidate = cleanString(raw.customer_id, 20).toUpperCase().replace(/\s+/g, "");
  const customerId = /^C-[A-HJ-NP-Z2-9]{6}$/.test(customerCandidate) ? customerCandidate : "";
  const orderIds = [...new Set((Array.isArray(raw.order_ids) ? raw.order_ids : [])
    .map(value => cleanString(value, 20).toUpperCase().replace(/\s+/g, ""))
    .filter(value => /^O-[A-HJ-NP-Z2-9]{6}$/.test(value)))].slice(0, 20);

  return {
    payment_note: paymentNote,
    amount,
    amount_evidence: amountEvidence,
    amount_uncertain: requestedAmount !== null && amount === null,
    payment_status: paymentStatus,
    payment_date: paymentDate,
    payment_date_evidence: dateEvidence,
    payment_time: paymentTime,
    payment_time_evidence: timeEvidence,
    upi_transaction_id: transactionId,
    upi_transaction_id_evidence: utrEvidence,
    customer_id: customerId,
    order_ids: orderIds,
    notes: cleanString(raw.notes, 260)
  };
}

export { normalizeGeminiPaymentExtraction };
