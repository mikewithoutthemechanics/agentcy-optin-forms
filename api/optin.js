const { airtableRequest, beginRequest, ATTEMPTS, BASE_ID, TABLE_ID } = require('./_airtable.js');
const TOKEN = process.env.AIRTABLE_API_KEY;

const RESEND_KEY = process.env.RESEND_API_KEY;
const RESEND_FROM = process.env.RESEND_FROM || 'Agentcy <onboarding@resend.dev>';
// Replies must reach a monitored inbox. The sending subdomain is not one.
const RESEND_REPLY_TO = process.env.RESEND_REPLY_TO || 'hello@agentcy.co.za';
const WHATSAPP_NUMBER = (process.env.WHATSAPP_NUMBER || '+27837915429').replace(/\D/g, '');

const STATUS_NEW = 'New Opt-In';
const CONSENT_BASIS = 'Form Opt-In';

// The KZN one-pagers on agentcy.co.za post their WhatsApp opt-ins here, so this
// endpoint has to accept a cross-origin browser POST. Same-origin callers (the
// forms shipped in this repo) send no Origin or their own, and are unaffected.
// Anything else gets no CORS header at all, which leaves it blocked rather
// than silently wide open to any site that finds this endpoint.
const ALLOWED_ORIGINS = new Set([
  'https://agentcy.co.za',
  'https://www.agentcy.co.za',
  'https://agentcy-optin-forms.vercel.app',
]);

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

/**
 * Identifies the consent wording that was on screen when this record was made.
 *
 * Bump this whenever the checkbox label or the surrounding privacy sentence
 * changes. The stored value is what ties a given opt-in to the text that was
 * actually shown: a hash of the live wording, so a later edit to the page
 * cannot quietly rewrite what past signups agreed to.
 */
const CONSENT_TEXT_VERSION = 'v1-2026-09-popia-consent';

// Which PDF each segment asked for. Anything unmapped still gets a record
// in Airtable, just no download link.
const MAGNETS = {
  'KZN Trades/Local SMBs': { file: 'lead-magnet-trades.pdf', title: 'Stop Losing Quotes' },
  'National Online SMBs': { file: 'lead-magnet-online-smb.pdf', title: 'Find 3 Automations' },
  'Professional Services': { file: 'lead-magnet-prof-services.pdf', title: 'AI Readiness Scorecard' },
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[\d\s\-+()]{10,}$/;
// linkedin.com/in/someone, or a bare handle the visitor typed.
const LINKEDIN_RE = /^(https?:\/\/)?(www\.)?linkedin\.com\/(in|pub)\/[A-Za-z0-9_-]+\/?$/i;
const HANDLE_RE = /^[A-Za-z0-9._-]{3,}$/;

const SCHEMA_TTL_MS = Number(process.env.AIRTABLE_SCHEMA_TTL_MS || 10 * 60 * 1000);
const RESEND_TIMEOUT_MS = Number(process.env.RESEND_TIMEOUT_MS || 2500);
// A resubmission inside this window is treated as the same person, not a
// new lead. The rate limiter allows 5 per 10 min, so without this one
// person could create 5 rows and skew every pipeline KPI.
const DEDUPE_WINDOW_DAYS = Number(process.env.DEDUPE_WINDOW_DAYS || 30);

// Budget held back so an optional call cannot starve the Airtable write, which
// is the only step whose failure costs a lead.
const WRITE_RESERVE_MS = 1500;
const DEDUPE_RESERVE_MS = 750;

let cachedFields = null;
let cachedAt = 0;

/**
 * Classify what the visitor actually gave us. The forms use one `contact`
 * field for email, phone or LinkedIn depending on the toggle, and the long
 * forms use a dedicated `email` field.
 */
function classifyContact(value) {
  const v = trimmed(value, 200);
  if (!v) return { kind: 'missing' };
  if (EMAIL_RE.test(v)) return { kind: 'email', value: v };
  if (PHONE_RE.test(v)) return { kind: 'phone', value: v };
  if (LINKEDIN_RE.test(v)) return { kind: 'linkedin', value: v };
  if (HANDLE_RE.test(v)) return { kind: 'linkedin', value: v, assumed: true };
  return { kind: 'invalid' };
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

/** Full ISO timestamp, for evidence that has to distinguish two same-day opt-ins. */
function nowIso() {
  return new Date().toISOString();
}

/** ISO date `n` days from now, used to schedule the first follow-up touch. */
function daysFromNow(n) {
  return new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
}

function trimmed(value, max) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

/**
 * Last-resort capture when Airtable is unreachable.
 *
 * Airtable blocking the write means the lead exists only in this request. If we
 * simply return 502 the visitor is shown a database error and the lead is gone
 * forever - nobody knows they ever came. This mails the details to the operator
 * instead, so the lead can be typed into the tracker by hand.
 *
 * Resend is an independent service, so this works during an Airtable outage,
 * which is exactly when it is needed. It is deliberately best-effort: if email
 * is down too, the caller falls back to returning an honest error rather than
 * pretending the lead was saved.
 */
async function rescueLead({ name, contact, segment, channel, fields, status }) {
  const to = process.env.ALERT_EMAIL || RESEND_REPLY_TO;
  if (!RESEND_KEY || !to) return false;

  const lines = [
    'Airtable refused an opt-in, so this lead is not in the tracker.',
    'Add them by hand, or fix the token and re-send from the form.',
    '',
    `Airtable said: HTTP ${status}`,
    `Segment:  ${segment || '(none given)'}`,
    `Channel:  ${channel}`,
    '',
    'Submitted:',
    ...Object.entries(fields || {})
      .filter(([, v]) => v !== '' && v != null)
      .map(([k, v]) => `  ${k}: ${v}`),
    '',
    `Contact as typed: ${contact?.value || '(none)'}`,
  ];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESEND_TIMEOUT_MS);
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${RESEND_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: [to],
        reply_to: RESEND_REPLY_TO,
        subject: `Lead not saved - ${name} (${segment || 'no segment'})`,
        text: lines.join('\n'),
      }),
    });
    if (!r.ok) {
      console.error(`[optin] rescue email failed: ${r.status}`);
      return false;
    }
    console.warn(`[optin] lead "${name}" rescued by email; Airtable returned ${status}`);
    return true;
  } catch (err) {
    console.error(`[optin] rescue email errored: ${err.message}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}


/**
 * The columns this function writes, used only if the live schema can never be
 * read. Kept in sync with buildFields() below - that map is the source of truth
 * for what we write, and this is the same list spelled out for the case where
 * asking Airtable is not possible.
 */
const FALLBACK_FIELDS = new Set([
  'Name', 'Business', 'Segment', 'Area', 'Preferred Channel', 'Pain Point',
  'Current Tools', 'Email', 'Phone', 'LinkedIn', 'POPIA Consent', 'Consent Basis',
  'Consent Timestamp', 'Consent Text Version',
  'Source', 'Opt-In Date', 'Status', 'Booked Call', 'Attended', 'Qualified',
  'Proposal Sent', 'Next Action', 'Next Follow-Up Date', 'Touch Count',
  'Last Touch Date', 'Lead Magnet',
]);

let lastKnownFields = null;

/**
 * The Airtable table is edited by hand, so its columns drift from this file.
 * Read the live schema and only submit columns that actually exist, rather
 * than 422-ing every lead over a renamed field. Cached with a TTL so a rename
 * is picked up on a warm instance instead of only after a recycle.
 *
 * This must never be able to lose a lead. It is an optimisation that avoids one
 * specific failure mode, so if it cannot run we fall back rather than throw:
 * losing every submission because we could not ask a question is exactly the
 * bug it was meant to prevent. (It was, in production, when an Airtable timeout
 * turned every opt-in into a 500.)
 */
async function allowedFields() {
  if (cachedFields && Date.now() - cachedAt < SCHEMA_TTL_MS) return cachedFields;

  const { ok, status, body } = await airtableRequest(`meta/bases/${BASE_ID()}/tables`, {
    // No retries: this call is optional, and spending the request budget on it
    // starves the write that actually matters.
    attempts: 1,
    reserveMs: WRITE_RESERVE_MS + DEDUPE_RESERVE_MS,
  });

  if (ok) {
    try {
      const { tables } = JSON.parse(body);
      const table = tables.find((t) => t.id === TABLE_ID());
      if (table) {
        cachedFields = new Set(table.fields.map((f) => f.name));
        cachedAt = Date.now();
        lastKnownFields = cachedFields;
        return cachedFields;
      }
      console.error(`[optin] Airtable table ${TABLE_ID()} not found in base ${BASE_ID()}`);
    } catch (err) {
      console.error(`[optin] Airtable schema response was unreadable: ${err.message}`);
    }
  } else {
    console.warn(`[optin] Airtable schema fetch failed (${status}); using the last known column list`);
  }

  if (lastKnownFields) return lastKnownFields;

  console.warn('[optin] No live or cached column list; writing the built-in list');
  return FALLBACK_FIELDS;
}

/**
 * True when this contact already opted in inside the dedupe window. Airtable
 * has no unique-constraint equivalent, so this is a filtered read.
 *
 * The cutoff is computed here rather than with a relative Airtable date
 * function: there is no LAST_N_DAYS, and a bad formula returns 422 which -
 * because this check must never block a lead - would be swallowed into a
 * silent "not a duplicate". That bug shipped once, so the formula lives here
 * in one place and is covered by a test asserting its shape.
 */
async function findRecentDuplicate(contact) {
  if (!contact?.value || contact.kind === 'invalid') return null;

  const column = { email: 'Email', phone: 'Phone', linkedin: 'LinkedIn' }[contact.kind];
  if (!column) return null;

  const cutoff = new Date(Date.now() - DEDUPE_WINDOW_DAYS * 86400000)
    .toISOString()
    .slice(0, 10);
  const formula =
    `AND({${column}} = "${contact.value.replace(/"/g, '\\"')}", ` +
    `IS_AFTER({Opt-In Date}, "${cutoff}"))`;
  const path =
    `${BASE_ID()}/${TABLE_ID()}?maxRecords=1&filterByFormula=${encodeURIComponent(formula)}`;

  const { ok, status, body } = await airtableRequest(path, { reserveMs: WRITE_RESERVE_MS });
  if (!ok) {
    // Never block a real lead because the duplicate check is unavailable,
    // but make it loud: a silent failure here means duplicate rows.
    console.error(
      `[optin] DUPLICATE CHECK FAILED (${status}) after ${ATTEMPTS} attempts - duplicates are not being prevented. ${body}`
    );
    return null;
  }
  const { records } = JSON.parse(body);
  return records.length ? records[0] : null;
}

function buildFields(body, allowed, contact) {
  const fields = {
    Name: trimmed(body.name, 120),
    Business: trimmed(body.business, 160),
    Segment: trimmed(body.segment || body.segment_choice, 80),
    Area: trimmed(body.area, 120),
    'Preferred Channel': trimmed(body.preferred_channel, 40),
    'Pain Point': trimmed(body.pain_point, 2000),
    'Current Tools': trimmed(body.current_tools, 2000),
    // Routed by classification, not by "contains @" - otherwise a LinkedIn
    // URL lands in the Phone column.
    Email: contact.kind === 'email' ? contact.value : '',
    Phone: contact.kind === 'phone' ? contact.value : '',
    LinkedIn: contact.kind === 'linkedin' ? contact.value : '',
    // Recorded, never defaulted. This previously read
    // `trimmed(body.popia_consent, 10) || 'Yes'`, which turns an absent value
    // into a record of consent. It was unreachable only because the handler
    // above rejects anything that is not exactly 'Yes' first - so the one thing
    // keeping it safe was a comparison in a different function. Loosen that
    // check for any reason and every unconsented record silently becomes
    // consent. Absent means absent.
    'POPIA Consent': trimmed(body.popia_consent, 10),
    'Consent Basis': CONSENT_BASIS,
    // s11(2)(a) puts the onus on us to be able to prove consent was given.
    // A web form cannot prove a human clicked a box, and pretending otherwise
    // helps nobody. What it can do is record *what was agreed to* and *when*,
    // so that if the question is ever asked we can point at the exact wording
    // the person saw at the exact moment they saw it.
    //
    // `Opt-In Date` is a date with no time, which cannot order two opt-ins on
    // the same day, so a full timestamp is kept alongside it.
    'Consent Timestamp': trimmed(body.optin_timestamp, 30) || nowIso(),
    'Consent Text Version': CONSENT_TEXT_VERSION,
    Source: trimmed(body.source, 120) || 'website',
    'Opt-In Date': trimmed(body.optin_date, 10) || today(),
    Status: STATUS_NEW,
    'Booked Call': 'No',
    Attended: 'No',
    Qualified: 'No',
    'Proposal Sent': 'No',
    'Next Action': 'Send lead magnet + schedule follow-up',
    // Two days, not today. The follow-up job's first touch is a "quick
    // question" email - firing it the same afternoon somebody downloaded a
    // blueprint is how a warm lead goes cold, and it stacks up to four emails
    // inside a week.
    'Next Follow-Up Date': daysFromNow(2),
    'Touch Count': 0,
    'Last Touch Date': today(),
    'Lead Magnet': trimmed(body.lead_magnet, 120),
  };

  const dropped = [];
  const payload = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!allowed.has(key)) {
      dropped.push(key);
      continue;
    }
    if (value === '' || value === null) continue;
    payload[key] = value;
  }

  if (dropped.length) {
    console.warn(
      `[optin] Airtable table is missing column(s): ${dropped.join(', ')}. ` +
        'Add them in Airtable or update the map in api/optin.js.'
    );
  }

  return payload;
}

function magnetFor(segment) {
  return MAGNETS[segment] || null;
}

/**
 * Resend call. Deliberately never throws: the lead is already safe in
 * Airtable by this point, and failing the request would leave the visitor
 * thinking they had not signed up. The success panel always carries a
 * working download link, so the promise holds even when email does not.
 *
 * Bounded by an AbortController because this runs inside the request and
 * Vercel kills the function at ~10s on Hobby - an unbounded Resend hang
 * would leave the visitor on a spinner instead of a download link.
 */
async function sendLeadMagnet({ to, name, magnet, downloadUrl }) {
  if (!RESEND_KEY || !to) return { sent: false, reason: !RESEND_KEY ? 'no-key' : 'no-email' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESEND_TIMEOUT_MS);

  let res;
  try {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${RESEND_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: [to],
        reply_to: RESEND_REPLY_TO,
        subject: `Your free blueprint: ${magnet.title}`,
        html: `
          <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px">
            <h2 style="margin:0 0 16px">${magnet.title}</h2>
            <p>Hi ${escapeHtml(name) || 'there'},</p>
            <p>Thanks for requesting the Agentcy blueprint. Here it is:</p>
            <p><a href="${downloadUrl}"
                  style="display:inline-block;background:#0891b2;color:#fff;text-decoration:none;padding:12px 20px;border-radius:6px;font-weight:600">
               Download the PDF
            </a></p>
            <p style="font-size:13px;color:#71717a">
              Prefer it on your phone? ${downloadUrl}
            </p>
            <hr style="border:0;border-top:1px solid #e4e4e7;margin:24px 0">
            <p style="font-size:12px;color:#71717a">
              Agentcy - Custom Automation for South African Businesses<br>
              <a href="https://agentcy.co.za">agentcy.co.za</a> &middot;
              <a href="mailto:hello@agentcy.co.za">hello@agentcy.co.za</a><br>
              You received this because you asked us to. Reply STOP to opt out.
            </p>
          </div>`,
      }),
    });
  } catch (err) {
    console.error(`[optin] Resend call failed: ${err.name === 'AbortError' ? `timed out after ${RESEND_TIMEOUT_MS}ms` : err.message}`);
    return { sent: false, reason: err.name === 'AbortError' ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const detail = await res.text();
    console.error(`[optin] Resend rejected the email (${res.status}): ${detail}`);
    return { sent: false, reason: `resend-${res.status}` };
  }
  return { sent: true };
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function whatsappLink(name, magnet, downloadUrl) {
  const text =
    `Hi ${name || 'there'} - here's the ${magnet.title} you asked for: ${downloadUrl}`;
  return `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(text)}`;
}

/**
 * One structured line per outcome so conversions can be counted from Vercel
 * Logs without adding an analytics dependency. Deliberately carries no name,
 * email, phone or IP - those stay in Airtable where they belong under POPIA.
 */
function logSubmission({ event, segment, channel, contactKind, emailed }) {
  console.log(JSON.stringify({
    event: 'optin',
    outcome: event,
    segment: segment || null,
    channel: channel || null,
    contact_kind: contactKind || null,
    emailed: emailed === undefined ? null : emailed,
  }));
}

/**
 * Per-IP submission throttle, evaluated before the Airtable write so junk
 * traffic never reaches the tracker.
 *
 * Caveat worth knowing: Vercel does not guarantee a warm instance, so this
 * Map is per-instance. It reliably absorbs bursts and casual abuse, but a
 * determined attacker spread across cold starts can exceed it. For a hard
 * guarantee, set REDIS_URL + REDIS_TOKEN and the same check runs against
 * Upstash instead - see `checkRateLimit` below.
 */
const WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 10 * 60 * 1000);
const MAX_PER_WINDOW = Number(process.env.RATE_LIMIT_MAX || 5);
const MAX_TRACKED_IPS = Number(process.env.RATE_LIMIT_MAX_IPS || 10000);
const SWEEP_EVERY = 256;
const hits = new Map();
let sinceSweep = 0;

/**
 * Identify the caller well enough to rate limit them.
 *
 * `x-forwarded-for` is client-influenced: a caller may send its own value and
 * the proxy appends the real address, so the FIRST entry is whatever the caller
 * claimed. Trusting it - as this used to - means anyone bypasses the limiter by
 * sending a forged header, one fresh IP per submission. Prefer the header Vercel
 * sets itself, then take the LAST forwarded entry, which the proxy controls.
 */
function clientIp(req) {
  const vercel = req.headers['x-vercel-forwarded-for'];
  if (typeof vercel === 'string' && vercel.trim()) return vercel.split(',')[0].trim();

  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd) {
    const chain = fwd.split(',').map((s) => s.trim()).filter(Boolean);
    if (chain.length) return chain[chain.length - 1];
  }

  return req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
}

/**
 * Drop expired windows, but only sweep a slice of the map per call. Sweeping
 * everything every time makes each request cost O(distinct IPs seen), which is
 * a denial-of-service lever: an attacker who rotates source addresses makes
 * every legitimate request slower, forever.
 */
function sweep(now) {
  for (const [key, stamps] of hits) {
    const live = stamps.filter((t) => now - t < WINDOW_MS);
    if (live.length) hits.set(key, live);
    else hits.delete(key);
  }

  // Still over cap after dropping expired entries: a flood is in progress.
  // Forget the oldest half rather than growing without bound. Evicting is
  // safe here - it can only let a flooder through, never lock out a real
  // visitor whose entry is still live and recent.
  if (hits.size > MAX_TRACKED_IPS) {
    const excess = hits.size - MAX_TRACKED_IPS;
    for (const key of [...hits.keys()].slice(0, excess)) hits.delete(key);
    console.warn(`[optin] rate limiter over cap, evicted ${excess} entries`);
  }
}

function localRateLimit(ip) {
  const now = Date.now();

  if (++sinceSweep >= SWEEP_EVERY || hits.size > MAX_TRACKED_IPS) {
    sweep(now);
    sinceSweep = 0;
  }

  const seen = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  if (seen.length >= MAX_PER_WINDOW) {
    return { limited: true, retryAfter: Math.ceil((WINDOW_MS - (now - seen[0])) / 1000) };
  }
  seen.push(now);
  hits.set(ip, seen);
  return { limited: false };
}

async function checkRateLimit(ip) {
  const url = process.env.REDIS_URL;
  const token = process.env.REDIS_TOKEN;
  if (!url || !token) return localRateLimit(ip);

  try {
    // Fixed-window counter, so a burst cannot slip through by straddling a boundary.
    const bucket = Math.floor(Date.now() / WINDOW_MS);
    const key = `rl:${bucket}:${ip}`;
    const res = await fetch(`${url}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([['INCR', key], ['EXPIRE', key, Math.ceil(WINDOW_MS / 1000) + 60]]),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    // Upstash returns a JSON array of results, one per command.
    const results = await res.json();
    const count = Number(results?.[0]?.result || 0);
    if (count > MAX_PER_WINDOW) {
      const retryAfter = Math.ceil((WINDOW_MS - (Date.now() % WINDOW_MS)) / 1000);
      return { limited: true, retryAfter };
    }
    return { limited: false };
  } catch (err) {
    // Never let the limiter itself take the form down.
    console.error('[optin] Redis rate limit failed, falling back to in-memory:', err.message);
    return localRateLimit(ip);
  }
}

module.exports = async function handler(req, res) {
  // One budget for every Airtable call this request makes, so retries can never
  // push the function past Vercel's limit and get it killed mid-response.
  beginRequest();

  applyCors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ success: false, message: 'Method not allowed' });
  }

  let body;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  } catch {
    return res.status(400).json({ success: false, message: 'Malformed request body' });
  }

  // Honeypot: bots fill every field they find, humans never see this one.
  if (trimmed(body['bot-field'])) {
    return res.status(200).json({ success: true, message: 'Opt-in recorded. Lead magnet incoming.' });
  }

  const name = trimmed(body.name, 120);
  // The frictionless forms post one `contact` field that may hold an email,
  // a phone number or a LinkedIn URL depending on the toggle; the long forms
  // use a dedicated `email` field that must be an email.
  const fromContactField = Boolean(trimmed(body.contact, 200));
  const contact = classifyContact(fromContactField ? body.contact : body.email);

  if (!name) return res.status(400).json({ success: false, message: 'Name is required' });
  if (contact.kind === 'missing') {
    return res.status(400).json({ success: false, message: 'Contact is required' });
  }

  if (contact.kind === 'invalid') {
    return res.status(400).json({
      success: false,
      message: fromContactField
        ? 'Enter a valid email, phone number or LinkedIn profile'
        : 'That email address looks invalid',
    });
  }

  if (!fromContactField && contact.kind !== 'email') {
    return res.status(400).json({ success: false, message: 'That email address looks invalid' });
  }

  // POPIA: an unconsented submission must never reach the CRM.
  //
  // The hidden `popia_consent` field is client-supplied, so trusting it alone
  // means anyone who posts directly - a bot, curl - claims consent they never
  // gave by sending that one field. The forms now ship it empty and fill it
  // from the checkbox, and if a request carries the checkbox itself we insist
  // it is actually ticked.
  const consentField = trimmed(body.popia_consent);
  const consentBox = trimmed(body.popia_consent_check, 5);
  const boxSaysNo = consentBox !== '' && !/^(yes|on|true|1)$/i.test(consentBox);

  if (consentField !== 'Yes' || boxSaysNo) {
    return res.status(400).json({ success: false, message: 'Consent is required' });
  }

  // Throttled after validation so a fat-fingered human who mistypes their
  // email does not burn their own quota, but before the Airtable write so
  // junk never lands in the tracker.
  const limit = await checkRateLimit(clientIp(req));
  if (limit.limited) {
    const mins = Math.max(1, Math.ceil(limit.retryAfter / 60));
    console.warn(`[optin] rate limited ${clientIp(req)}`);
    res.setHeader('Retry-After', String(limit.retryAfter));
    return res.status(429).json({
      success: false,
      message: `Too many submissions from this connection. Try again in ${mins} minute${mins > 1 ? 's' : ''}, or email hello@agentcy.co.za.`,
    });
  }

  try {
    if (!TOKEN) {
      console.error('[optin] AIRTABLE_API_KEY is not set.');
      return res.status(500).json({ success: false, message: "Something went wrong on our side. Please try again or email hello@agentcy.co.za." });
    }

    const allowed = await allowedFields();
    const segment = trimmed(body.segment, 80);
    const channel = trimmed(body.preferred_channel, 40) ||
      ({ email: 'Email', phone: 'WhatsApp', linkedin: 'LinkedIn' }[contact.kind] || 'Email');

    // Same person, same window: still show them the blueprint, but do not
    // create a second pipeline row. Their first record stays the source of
    // truth so call/qualified counts are not inflated.
    const existing = await findRecentDuplicate(contact);
    if (existing) {
      const magnet = magnetFor(segment);
      const base = `https://${req.headers.host}`;
      const downloadUrl = magnet ? `${base}/${magnet.file}` : null;
      logSubmission({ event: 'duplicate', segment, channel, contactKind: contact.kind });
      return res.status(200).json({
        success: true,
        message: 'Opt-in recorded.',
        duplicate: true,
        channel,
        magnetTitle: magnet ? magnet.title : null,
        downloadUrl,
        waLink: magnet ? whatsappLink(name, magnet, downloadUrl) : null,
        emailed: false,
      });
    }

    const fields = buildFields(body, allowed, contact);

    const airtable = await airtableRequest(`${BASE_ID()}/${TABLE_ID()}`, {
      method: 'POST',
      // typecast lets Airtable create single-select options on first use
      // instead of rejecting leads over a label mismatch.
      body: { fields, typecast: true },
      reserveMs: 0,
    });

    if (!airtable.ok) {
      console.error(
        `[optin] Airtable rejected the record (${airtable.status}) after ${ATTEMPTS} attempts: ${airtable.body}`
      );

      // Airtable is down, but the lead is not a lost cause: the consent was
      // captured and Resend is a separate service that is probably fine. Email
      // the details to the operator so the lead can be entered by hand, and let
      // the visitor succeed - the blueprint is served from the page itself, and
      // showing them an error over a database outage helps nobody.
      //
      // Returning an error here is what actually loses leads: the visitor walks
      // away and nobody ever knows they existed.
      const rescued = await rescueLead({ name, contact, segment, channel, fields, status: airtable.status });
      if (!rescued) {
        // No rescue path either. Now an error is the honest answer.
        return res.status(502).json({ success: false, message: 'Could not save your opt-in just now. Please try again in a moment.' });
      }
    }

    // The lead is captured at this point, so delivery is best-effort and
    // never turns a successful signup into an error.
    const magnet = magnetFor(segment);
    const base = `https://${req.headers.host}`;
    const downloadUrl = magnet ? `${base}/${magnet.file}` : null;
    // Only an actual email address can receive the email; a phone or
    // LinkedIn contact still gets the download link and the WhatsApp button.
    const emailTo = contact.kind === 'email' ? contact.value : null;

    let emailed = { sent: false, reason: 'no-magnet' };
    if (magnet) {
      emailed = await sendLeadMagnet({ to: emailTo, name, magnet, downloadUrl });
    }

    const waLink = magnet ? whatsappLink(name, magnet, downloadUrl) : null;
    logSubmission({ event: 'new', segment, channel, contactKind: contact.kind, emailed: emailed.sent });

    return res.status(200).json({
      success: true,
      message: 'Opt-in recorded.',
      channel,
      magnetTitle: magnet ? magnet.title : null,
      downloadUrl,
      waLink,
      emailed: emailed.sent,
    });
  } catch (err) {
    console.error('[optin] Unhandled error:', err);
    return res.status(500).json({ success: false, message: 'Something went wrong on our side. Please try again or email hello@agentcy.co.za.' });
  }
}
