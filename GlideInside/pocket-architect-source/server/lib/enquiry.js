// "Send to JCE for engineering and DA plans" (docs/PORTAL_API.md 9). POST /api/enquiry/jce.
// Validates the request, keeps a copy in the store (D1 table jce_enquiries) so nothing is lost if email fails, then emails
// JCE Infrastructure through the Resend REST API with the PDF plan set attached. Sent only when the person clicks Send.
// Web-standard fetch only, no SDK.

import { HttpError } from './http.js';
import { migrate, validate } from '../../src/model/schema.js';

export const FREE_IP_PER_HOUR = 60;
export const NEEDS = ['engineering', 'da', 'both', 'callback', 'planset']; // CONCIERGE: 'callback' added (call back request from the website assistant)
const NEED_TEXT = { engineering: 'Engineering', da: 'DA plans', both: 'Engineering and DA plans', callback: 'Call back request', planset: 'Free plan set' };
const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0, 1, I or O: easy to read out
const randomRef = () => `GI-${Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) => REF_ALPHABET[b % REF_ALPHABET.length]).join('')}`;
// Single line fields lose control characters and line breaks, so a name or project name cannot break the email subject or
// the summary lines. Notes keep their line breaks.
const text = (v, name, { max = 200, required = false, multiline = false } = {}) => {
  const raw = typeof v === 'string' ? v : '';
  const s = (multiline ? raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '') : raw.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')).trim();
  if (required && !s) throw new HttpError('BAD_REQUEST', `${name} is required.`);
  if (s.length > max) throw new HttpError('BAD_REQUEST', `${name} is too long.`);
  return s;
};

/** Checks and cleans the request body. Throws HttpError BAD_REQUEST. Returns the enquiry without the PDF bytes. */
export function parseEnquiry(body, { maxProjectBytes = 2_000_000, maxPdfBytes = 6_000_000 } = {}) {
  if (body.consent !== true) throw new HttpError('BAD_REQUEST', body.source === 'planset-free' ? 'Please tick the box so we can contact you about this design.' : 'Please tick the box to agree to your plans and details being sent to JCE Infrastructure.');
  const name = text(body.name, 'Name', { required: true, max: 120 });
  const phone = text(body.phone, 'Phone', { required: body.need !== 'planset', max: 40 });
  const email = text(body.email, 'Email', { required: true, max: 200 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError('BAD_REQUEST', 'That email address does not look right.');
  const need = NEEDS.includes(body.need) ? body.need : null;
  // The free plan set form (source planset-free) asks for name, email and suburb only, so its phone is optional; a phone that is given must still look right.
  if ((need !== 'planset' || phone) && !/[0-9]{6,}/.test(phone.replace(/[\s()+-]/g, ''))) throw new HttpError('BAD_REQUEST', 'That phone number does not look right.');
  if (!need) throw new HttpError('BAD_REQUEST', `need must be one of: ${NEEDS.join(', ')}.`);
  const lot = {};
  for (const k of ['address', 'lot', 'dp', 'lga', 'zone']) lot[k] = text(body.lot?.[k], `Lot ${k}`, { max: 200 });
  let project = null;
  if (body.project != null) {
    try {
      project = migrate(body.project);
    } catch (e) {
      throw new HttpError('BAD_REQUEST', `The project could not be read: ${e.message}`);
    }
    if (validate(project).length) throw new HttpError('BAD_REQUEST', 'The project has problems and cannot be sent.');
    if (JSON.stringify(project).length > maxProjectBytes) throw new HttpError('PAYLOAD_TOO_LARGE', 'This project is too large to send.');
  }
  let pdfBase64 = null;
  if (body.pdfBase64 != null) {
    pdfBase64 = String(body.pdfBase64).replace(/^data:application\/pdf;base64,/, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(pdfBase64)) throw new HttpError('BAD_REQUEST', 'The plan set is not valid.');
    if (Math.floor((pdfBase64.length * 3) / 4) > maxPdfBytes) throw new HttpError('PAYLOAD_TOO_LARGE', 'The plan set is too large to send.');
    if (!pdfBase64.startsWith('JVBERi0')) throw new HttpError('BAD_REQUEST', 'The plan set is not a PDF.'); // "%PDF-"
  }
  // CONCIERGE: call back requests carry a type label and a few call details (kept in notes too, so the saved row has everything).
  let callback = null;
  if (need === 'callback') {
    const c = body.callback && typeof body.callback === 'object' ? body.callback : {};
    callback = {
      type: text(c.type, 'Type', { max: 40 }), bestTime: text(c.bestTime, 'Best time', { max: 200 }),
      page: text(c.page, 'Page', { max: 80 }), campaign: text(c.campaign, 'Campaign', { max: 60 }), marketing: c.marketing === true,
    };
  }
  return {
    callback, name, phone, email, need, notes: text(body.notes, 'Notes', { max: 4000, multiline: true }), userNotes: text(body.userNotes, 'Notes', { max: 1000, multiline: true }), lot,
    consentText: text(body.consentText, 'Consent text', { max: 600 }), // the wording the visitor actually saw, stored with the lead
    source: ['public', 'builder', 'client', 'planset-free'].includes(body.source) ? body.source : 'public',
    orgName: body.source === 'planset-free' ? '' : text(body.orgName, 'Builder', { max: 120 }), // the owner copy of a free plan set lead carries no builder name; the builder who holds the area gets its own copy in their Leads tab (routeLead)
    projectName: text(project?.name || body.projectName, 'Project name', { max: 120 }),
    suburb: text(body.suburb, 'Suburb', { max: 80 }), postcode: text(body.postcode, 'Postcode', { max: 8 }), designType: text(body.designType, 'Design type', { max: 60 }), // used to find the builder who holds the area (free plan set leads)
    project, pdfBase64,
  };
}

export function summaryText(e, reference) {
  const lot = e.lot || {};
  if (e.need === 'callback') { // CONCIERGE: plain, everything needed to call back. Nothing has been booked.
    const c = e.callback || {};
    return [
      `Call back request from the Glide Inside website assistant (${c.type || 'type not given'})`,
      `Reference: ${reference}`, '',
      `Name: ${e.name}`, `Phone: ${e.phone}`, `Email: ${e.email}`,
      `Type: ${c.type || 'not given'}`, `Best time to call: ${c.bestTime || 'not given'}`,
      `Notes: ${e.userNotes || 'none'}`,
      `Page: ${c.page || 'not given'}`, `Campaign: ${c.campaign || 'none'}`,
      `Marketing updates: ${c.marketing ? 'yes, opted in' : 'no'}`, '',
      'No time has been promised and nothing has been booked. The person was told you will call, usually within one business day.',
      'Consent ticked: "I agree to Glide Inside calling me back about my request using these details".',
      'This email goes to you only. Nothing was sent to the visitor.',
    ].join('\n');
  }
  if (e.need === 'planset') { // a free plan set download: a lead only, nothing was promised and nothing is sent to the person
    return [
      'New free plan set lead from Glide Inside (source: planset-free)',
      `Reference: ${reference}`, '',
      `Name: ${e.name}`, `Email: ${e.email}`, e.phone ? `Phone: ${e.phone}` : null,
      e.notes ? `Notes: ${e.notes}` : null,
      `Design: ${e.projectName || '(unnamed)'}`,
      `Lot address: ${lot.address || 'not given'}`, `LGA: ${lot.lga || 'not given'}`, `Zone: ${lot.zone || 'not given'}`, '',
      `The person ticked: "${e.consentText || 'consent wording not recorded'}"`,
      'They downloaded the plan set in their browser. This email goes to you only. Nothing was sent to the visitor.',
    ].filter((l) => l !== null).join('\n');
  }
  return [
    `New engineering / DA enquiry from Glide Inside`,
    `Reference: ${reference}`,
    '',
    `Name: ${e.name}`, `Phone: ${e.phone}`, `Email: ${e.email}`,
    `Needs: ${NEED_TEXT[e.need]}`,
    e.notes ? `Notes: ${e.notes}` : null,
    '',
    `Project: ${e.projectName || '(unnamed)'}`,
    `Lot address: ${lot.address || 'not given'}`, `Lot / DP: ${[lot.lot, lot.dp].filter(Boolean).join(' / ') || 'not given'}`,
    `LGA: ${lot.lga || 'not given'}`, `Zone: ${lot.zone || 'not given'}`,
    e.orgName ? `Sent from the builder portal of: ${e.orgName} (${e.source})` : `Sent by: ${e.source === 'public' ? 'an AI design assistant user' : e.source}`,
    '',
    'The person ticked: "I agree to my plans and details being sent to JCE Infrastructure to prepare a quote".',
    'Attached: the PDF plan set and the design file (.json, opens in Glide Inside).',
  ].filter((l) => l !== null).join('\n');
}

/** Sends the email through Resend. Resolves { id }. Throws HttpError (EMAIL_FAILED 502). */
export async function sendViaResend({ config, fetchImpl, enquiry, reference }) {
  const attachments = [];
  const safe = (enquiry.projectName || 'design').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60) || 'design';
  if (enquiry.pdfBase64) attachments.push({ filename: `${safe}-plans.pdf`, content: enquiry.pdfBase64 });
  if (enquiry.project) {
    const bytes = new TextEncoder().encode(JSON.stringify(enquiry.project));
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    attachments.push({ filename: `${safe}.glideinside.json`, content: btoa(bin) });
  }
  let res;
  try {
    res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${config.resendApiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: config.enquiryFrom,
        to: [config.enquiryTo],
        reply_to: enquiry.email,
        subject: enquiry.need === 'callback' ? `[${reference}] Call back request (${enquiry.callback?.type || 'Website'}): ${enquiry.name}, ${enquiry.phone}` : `[${reference}] ${NEED_TEXT[enquiry.need]} enquiry: ${enquiry.projectName || enquiry.lot.address || enquiry.name}`,
        text: summaryText(enquiry, reference),
        attachments,
      }),
    });
  } catch {
    throw new HttpError('EMAIL_FAILED', 'We could not reach the email service.', { saved: true, reference }, 502);
  }
  if (!res.ok) throw new HttpError('EMAIL_FAILED', 'The email service refused the message.', { saved: true, reference, upstreamStatus: res.status }, 502);
  const data = await res.json().catch(() => ({}));
  return { id: data?.id || null };
}

/**
 * The endpoint. Order: validate -> rate limit -> SAVE -> email (only when RESEND_API_KEY is set) -> mark.
 * A request is never refused because email is not set up: it is saved first, so the owner can read it from the admin route.
 * Returns { ok: true, reference, emailed }. If saving fails the error is returned. If the email fails the enquiry is already
 * saved and EMAIL_FAILED carries the reference (the person is still told it was saved).
 */
export async function handleEnquiry({ body, request, store, config, fetchImpl, now, clientIp, reference: fixedRef, routeLead = null }) {
  const enquiry = parseEnquiry(body, { maxProjectBytes: config.exportMaxProjectBytes, maxPdfBytes: config.enquiryMaxPdfBytes });
  const t = now();
  const byIp = await store.hitRate(`enquiry:ip:${clientIp(request)}`, 3600, t);
  const free = enquiry.need === 'planset' && enquiry.source === 'planset-free';
  // A free plan set lead is never refused for the per email daily limit: the same email and design within a day is recorded once instead.
  const byEmail = free ? 0 : await store.hitRate(`enquiry:email:${enquiry.email}`, 86400, t);
  // The dedupe counter is only READ here (amount 0) and only counted once the row is saved below, so a request that failed before or during the
  // save (D1 error, Worker cancelled by a client timeout) is not taken for a duplicate when the browser retries or flushes its queue.
  const dupKey = free ? `enquiry:dup:${enquiry.email}:${String(enquiry.projectName).toLowerCase().slice(0, 80)}` : null;
  if (free && (await store.hitRate(dupKey, 86400, t, 0)) > 0) return { ok: true, reference: /^GI-[A-Z2-9]{5}$/.test(fixedRef || '') ? fixedRef : randomRef(), emailed: false, duplicate: true };
  // Phones on a mobile carrier share one public IP (carrier grade NAT), so ad traffic could hit 5 an hour and lose real leads: a free plan set lead gets a much higher per IP allowance.
  if (byIp > (free ? FREE_IP_PER_HOUR : 5) || byEmail > 3) throw new HttpError('RATE_LIMITED', 'You have sent several requests already. Please wait before sending another.', { retryAfter: 3600 });
  const reference = /^GI-[A-Z2-9]{5}$/.test(fixedRef || '') ? fixedRef : randomRef(); // CONCIERGE: a fixed reference makes a replayed submit idempotent
  const projectJson = enquiry.project ? JSON.stringify({ ...enquiry.project, site: { ...enquiry.project.site, underlay: null } }) : null;
  const emailOn = !!config.resendApiKey;
  // A free plan set lead is also given to the one builder who holds the area, for the lead's type. No email goes to the builder or the visitor. The owner copy below is always kept.
  let routedTo = null;
  if (free && typeof routeLead === 'function') {
    try { routedTo = await routeLead({ enquiry, reference, at: new Date(t).toISOString() }); } catch { routedTo = null; } // routing never loses the lead
  }
  if (routedTo) enquiry.notes = [enquiry.notes, `Shared with builder: ${routedTo.orgName}`].filter(Boolean).join('\n');
  await store.saveEnquiry({
    id: reference, reference, createdAt: new Date(t).toISOString(), name: enquiry.name, phone: enquiry.phone, email: enquiry.email, need: enquiry.need,
    notes: enquiry.notes, consentText: enquiry.consentText || null, lot: enquiry.lot, source: enquiry.source, orgName: enquiry.orgName, projectName: enquiry.projectName,
    projectJson: projectJson && projectJson.length <= 1_800_000 ? projectJson : null, pdfBytes: enquiry.pdfBase64 ? Math.floor((enquiry.pdfBase64.length * 3) / 4) : 0,
    consent: true, emailStatus: emailOn ? 'pending' : 'not_configured',
  });
  if (dupKey) { try { await store.hitRate(dupKey, 86400, t); } catch { /* the lead is saved; a repeat may be saved twice */ } }
  if (enquiry.pdfBase64) {
    try {
      await store.saveEnquiryPdf(reference, enquiry.pdfBase64);
    } catch {
      // The request itself is saved. The PDF is also in the email when email is on; the person can resend it otherwise.
    }
  }
  if (!emailOn) return { ok: true, reference, emailed: false };
  try {
    const sent = await sendViaResend({ config, fetchImpl, enquiry, reference });
    await store.markEnquiry(reference, { emailStatus: 'sent', emailId: sent.id, emailedAt: new Date(now()).toISOString() });
  } catch (e) {
    await store.markEnquiry(reference, { emailStatus: 'failed', emailError: `${e.message}${e.extra?.upstreamStatus ? ` (${e.extra.upstreamStatus})` : ''}` });
    throw e;
  }
  return { ok: true, reference, emailed: true };
}
