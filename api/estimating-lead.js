// Forms that post here:
// - /estimating, two steps:
//   1. form = "enquiry" (name, phone, email, job type): adds the lead to the "TakeoffAI Lead CRM" Google
//      Sheet (Leads tab, same columns as the Meta lead sync, Source = "Estimating page", Stage "New – DFY"),
//      emails info@, sends the Meta Conversions API Lead, and returns the Lead ID with a signed code.
//   2. form = "details" (plans, deadline, contract value, terms...): the signed code lets it update that
//      same Leads row ("Job details received" in Notes) and send a second info@ email. No new row.
// - No form field: the original one-step job form (everything in one post). Kept for cached copies of
//   the old page and for any page still using it.
// - Client setup on /estimating/setup (form = "setup"): adds a row to the "Client setup" tab
//   (created on first use), notes it on the client's Leads row if their email matches, and emails info@.
// - Software opt-in on /sparkies (form = "software": name, email, phone, work type): a Leads row with
//   Source = "Sparkies page" and Lead ID web-sw-..., an info@ email, the Slack alert and the Meta
//   Conversions API Lead (content_category "software"). No terms box: it is only a contact enquiry.
// No dependencies: the service-account JWT is signed with node:crypto.
//
// Vercel env vars: GOOGLE_SA_EMAIL, GOOGLE_SA_PRIVATE_KEY, CRM_SHEET_ID,
// RESEND_API_KEY, LEAD_NOTIFY_EMAIL (defaults to info@takeoffai.com.au).
// Optional SLACK_WEBHOOK_URL: a new estimating lead is also posted to Slack with its ad source
// (skipped until it is set).
// Meta Conversions API (job form only; skipped until the token is set): META_CAPI_TOKEN,
// optional META_TEST_EVENT_CODE (set on Preview only, so test leads land in Events Manager → Test events),
// optional META_PIXEL_ID (default the site pixel) and META_GRAPH_VERSION.
const crypto = require('crypto');

const NOTIFY = process.env.LEAD_NOTIFY_EMAIL || 'info@takeoffai.com.au';
// Current version of /estimating/terms. Both forms make the client tick "I agree" and send the
// version they saw; bump this when the terms change (and archive the old page, see estimating-terms.html).
const TERMS_VERSION = 'v1';
const LIMITS = { name: 100, company: 150, phone: 40, email: 200, job_type: 20, job_size: 40, deadline: 20,
  plans_link: 1000, quoting_software: 150, notes: 3000, source_page: 200, utm_source: 100,
  utm_medium: 100, utm_campaign: 150, utm_content: 150, referrer: 500, utm_term: 200, gclid: 300,
  gbraid: 300, wbraid: 300, fbclid: 300, how_heard: 60, trade: 20, event_id: 80, fbp: 200, fbc: 400,
  landing_page: 500, first_touch: 300, work_type: 20 };

// Ad-tracking columns on the Leads tab. Found by header name, never by position: A–L belong to the
// Meta sync and M–X to Grokbot, so any header missing here is added after the last used column.
const EXTRA_COLS = [['UTM source', 'utm_source'], ['UTM medium', 'utm_medium'], ['UTM campaign', 'utm_campaign'],
  ['UTM term', 'utm_term'], ['UTM content', 'utm_content'], ['gclid', 'gclid'], ['gbraid', 'gbraid'],
  ['wbraid', 'wbraid'], ['fbclid', 'fbclid'], ['How heard', 'how_heard'], ['Trade', 'trade'],
  ['Landing page', 'landing_page'], ['Referrer', 'referrer'], ['First touch', 'first_touch']];
const PIXEL_ID = process.env.META_PIXEL_ID || '1881764475868036';

function clean(body) {
  const out = {};
  for (const k of Object.keys(LIMITS)) out[k] = String((body && body[k]) || '').trim().slice(0, LIMITS[k]);
  return out;
}

// Stop sheet formulas being injected through form text
const cell = (v) => (/^[=+\-@]/.test(v) ? "'" + v : v);

function melbourneNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Melbourne',
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

// When the client agreed to the terms: Melbourne time to the second, with the zone (AEDT/AEST)
function agreedStamp() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Melbourne', day: '2-digit',
    month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    timeZoneName: 'short' }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}:${p.second} ${p.timeZoneName}`;
}

// Both forms: the "I agree to the Estimating Service Terms" tick is required and recorded
function termsOf(body) {
  if (!body || body.terms_agreed !== 'yes') return null;
  const v = /^v\d{1,3}$/.test(body.terms_version || '') ? body.terms_version : TERMS_VERSION;
  return { agreed: 'yes', version: v, at: agreedStamp() };
}
const TERMS_REQUIRED = 'Please tick that you agree to the Estimating Service Terms.';

function formatDeadline(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : d;
}

// Column number (0-based) to sheet letters: 0 → A, 25 → Z, 26 → AA
function colLetter(i) {
  let s = '';
  for (i += 1; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
  return s;
}

async function googleToken() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({
    iss: process.env.GOOGLE_SA_EMAIL, scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const key = (process.env.GOOGLE_SA_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }) });
  const j = await r.json();
  if (!j.access_token) throw new Error('Google auth failed: ' + JSON.stringify(j));
  return j.access_token;
}

async function sheets() {
  const token = await googleToken();
  return { api: `https://sheets.googleapis.com/v4/spreadsheets/${process.env.CRM_SHEET_ID}`,
    auth: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } };
}

async function addToCrm(f, leadId, notes, stage = 'New', source = 'Estimating page') {
  const { api, auth } = await sheets();
  // Write at an explicit row, as tools/sync_leads_to_crm_sheet.py does: column A is hidden,
  // so the Sheets "append" API guesses the table starts at B and shifts the row right.
  // Count every used row (any column), so a row with a blank column A is never overwritten.
  const used = await (await fetch(`${api}/values/Leads?majorDimension=ROWS`, { headers: auth })).json();
  if (!used.range) throw new Error('CRM sheet not readable: ' + JSON.stringify(used));
  const next = (used.values || []).length + 1;
  // Ad-tracking columns, placed by header (best effort: if this fails the A–J row is still written)
  let extra = [];
  try { extra = await extraCells(api, auth, (used.values || [])[0] || [], f, next); }
  catch (e) { console.error('CRM tracking columns skipped', leadId, e); }
  // Lead ID, Date, Name, Email, Phone, Source, Company, Auto Email, Stage, Notes (same columns as the
  // Meta sync). USER_ENTERED so the date is a real date; apostrophes keep IDs and phones as text.
  // Auto Email = manual_contact: Grokbot's 8:05am cold emails pick rows by Stage and skip only
  // manual_contact, and estimating leads must never get the software emails (Jonah, 30 Oct 2026).
  const row = ["'" + leadId, melbourneNow(), cell(f.name), cell(f.email), f.phone ? "'" + f.phone : '',
    source, cell(f.company), 'manual_contact', stage, cell(notes)];
  const r = await fetch(`${api}/values:batchUpdate`, { method: 'POST', headers: auth, body: JSON.stringify({
    valueInputOption: 'USER_ENTERED', data: [{ range: `Leads!A${next}:J${next}`, values: [row] }, ...extra] }) });
  if (!r.ok) throw new Error(`Sheets write ${r.status}: ${await r.text()}`);
}

// Value ranges for the ad-tracking columns on row `next`, adding any missing headers (and grid
// columns) after the last used header. Only ever writes into empty header cells.
async function extraCells(api, auth, headerRow, f, next) {
  const header = headerRow.map((h) => String(h || '').trim());
  let end = Math.max(header.length, 12);
  const cells = [], heads = [];
  for (const [label, key] of EXTRA_COLS) {
    let i = header.indexOf(label);
    if (i === -1) { i = end++; heads.push({ range: `Leads!${colLetter(i)}1`, values: [[label]] }); }
    if (f[key]) cells.push({ range: `Leads!${colLetter(i)}${next}`, values: [[cell(f[key])]] });
  }
  if (heads.length) {
    const meta = await (await fetch(`${api}?fields=sheets.properties(sheetId,title,gridProperties.columnCount)`, { headers: auth })).json();
    const leads = (meta.sheets || []).map((sh) => sh.properties).find((p) => p.title === 'Leads');
    if (!leads) throw new Error('Leads tab not found');
    if (leads.gridProperties.columnCount < end) {
      const add = await fetch(`${api}:batchUpdate`, { method: 'POST', headers: auth, body: JSON.stringify({ requests: [
        { appendDimension: { sheetId: leads.sheetId, dimension: 'COLUMNS', length: end - leads.gridProperties.columnCount } }] }) });
      if (!add.ok) throw new Error(`Sheets appendDimension ${add.status}: ${await add.text()}`);
    }
  }
  return heads.concat(cells);
}

// ---- Meta Conversions API: the Lead event, deduplicated with the browser pixel by event_id ----
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');

// Australian phone to digits with country code (0412 345 678 → 61412345678), as Meta expects
function phoneDigits(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '61' + d.slice(1);
  else if (d.length === 9 && d.startsWith('4')) d = '61' + d;
  return d;
}

async function sendMetaLead(f, leadId, req, custom) {
  const token = process.env.META_CAPI_TOKEN;
  if (!token) return 'skipped (no META_CAPI_TOKEN)';
  const names = f.name.toLowerCase().split(/\s+/).filter(Boolean);
  const ud = { em: [sha256(f.email.toLowerCase())], country: [sha256('au')], external_id: [sha256(leadId)] };
  const ph = phoneDigits(f.phone);
  if (ph) ud.ph = [sha256(ph)];
  if (names[0]) ud.fn = [sha256(names[0])];
  if (names.length > 1) ud.ln = [sha256(names[names.length - 1])];
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (ip) ud.client_ip_address = ip;
  if (req.headers['user-agent']) ud.client_user_agent = String(req.headers['user-agent']);
  if (f.fbp) ud.fbp = f.fbp;
  if (f.fbc) ud.fbc = f.fbc;
  const path = /^\/[\w\/-]*$/.test(f.source_page) ? f.source_page : (custom ? custom.path : '/estimating');
  const body = { data: [{ event_name: 'Lead', event_time: Math.floor(Date.now() / 1000), action_source: 'website',
    event_id: /^[\w.-]{6,80}$/.test(f.event_id) ? f.event_id : leadId,
    event_source_url: 'https://www.takeoffai.com.au' + path, user_data: ud,
    custom_data: custom ? custom.data : { content_name: f.trade === 'HVAC' ? 'HVAC estimating enquiry' : 'Estimating enquiry',
      content_category: 'estimating', trade: f.trade } }] };
  if (process.env.META_TEST_EVENT_CODE) body.test_event_code = process.env.META_TEST_EVENT_CODE;
  // Token in the Authorization header, not the URL, so it can't end up in a logged request URL
  // (checked 2 Dec 2026: Graph reads it from the header and answers 190 for a bad one)
  const r = await fetch(`https://graph.facebook.com/${process.env.META_GRAPH_VERSION || 'v23.0'}/${PIXEL_ID}/events`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`Meta CAPI ${r.status}: ${await r.text()}`);
  return 'sent';
}

// ---- Client setup ----
const SETUP_TAB = 'Client setup';
// [label, form field, max length]; the order is the column order of the "Client setup" tab
const SETUP_FIELDS = [
  ['Business', 'business', 150], ['Name', 'name', 100], ['Phone', 'phone', 40], ['Email', 'email', 200],
  ['Work quoted', 'work_types', 200], ['Jobs a month', 'jobs_per_month', 20], ['Where they work', 'work_area', 300],
  ['Travel charge', 'travel_charge', 300], ['Tradesperson rate ($/hr ex GST)', 'trade_rate', 40],
  ['Apprentice rate ($/hr ex GST)', 'apprentice_rate', 40], ['Charge-out or cost', 'rate_type', 20],
  ['Margin / markup', 'margin', 500], ['Quotes in', 'quoting_software', 150], ['Pricing last updated', 'pricing_updated', 20],
  ['Wholesaler and branch', 'wholesaler', 200], ['Rep name', 'rep_name', 100], ['Rep email', 'rep_email', 200],
  ['OK to contact rep', 'rep_contact_ok', 10], ['Brands', 'brands', 2000], ["Won't install / always exclude", 'exclusions', 2000],
  ['Site loadings', 'loadings', 300], ['Loading amounts', 'loading_amounts', 2000], ['ABN', 'abn', 30],
  ['Licence / REC number', 'licence', 60], ['Standard inclusions and clarifications', 'inclusions', 4000],
  ['Quote validity', 'quote_validity', 60], ['Return format', 'return_format', 150], ['Files link', 'files_link', 1000],
  ['Anything else', 'other_notes', 4000],
];
const SETUP_EXTRA = { source_page: 200, utm_source: 100, utm_medium: 100, utm_campaign: 150 };

function cleanSetup(body) {
  const out = {};
  for (const [, k, max] of SETUP_FIELDS) out[k] = String((body && body[k]) || '').trim().slice(0, max);
  for (const [k, max] of Object.entries(SETUP_EXTRA)) out[k] = String((body && body[k]) || '').trim().slice(0, max);
  return out;
}

async function addSetupToCrm(f, source, terms) {
  const { api, auth } = await sheets();
  const date = melbourneNow();
  // Create the tab with a header row the first time a client fills the form in
  const meta = await (await fetch(`${api}?fields=sheets.properties.title`, { headers: auth })).json();
  if (!meta.sheets) throw new Error('CRM sheet not readable: ' + JSON.stringify(meta));
  if (!meta.sheets.some((sh) => sh.properties.title === SETUP_TAB)) {
    const add = await fetch(`${api}:batchUpdate`, { method: 'POST', headers: auth, body: JSON.stringify({ requests: [
      { addSheet: { properties: { title: SETUP_TAB, gridProperties: { frozenRowCount: 1 } } } }] }) });
    if (!add.ok && !/already exists/.test(await add.text())) throw new Error(`Sheets addSheet ${add.status}`);
    const head = ['Date', 'Lead ID', ...SETUP_FIELDS.map(([label]) => label), 'Source', 'Terms agreed', 'Terms version', 'Agreed at'];
    await fetch(`${api}/values/${encodeURIComponent(`'${SETUP_TAB}'!A1`)}?valueInputOption=RAW`, {
      method: 'PUT', headers: auth, body: JSON.stringify({ values: [head] }) });
  }

  // Their row on the Leads tab (latest one with the same email), so the two can be matched up
  let leadId = '';
  const leads = await (await fetch(`${api}/values/Leads!A:J?majorDimension=ROWS`, { headers: auth })).json();
  const rows = leads.values || [], email = f.email.toLowerCase();
  for (let i = rows.length - 1; i > 0; i--) {
    if ((rows[i][3] || '').trim().toLowerCase() !== email) continue;
    leadId = rows[i][0] || '';
    const note = `Client setup done ${date.slice(0, 10)} (see Client setup tab)`;
    const notes = rows[i][9] ? `${rows[i][9]} | ${note}` : note;
    const r = await fetch(`${api}/values/Leads!J${i + 1}?valueInputOption=RAW`, {
      method: 'PUT', headers: auth, body: JSON.stringify({ values: [[notes]] }) });
    if (!r.ok) console.error('Leads note failed', r.status, await r.text());
    break;
  }

  // Explicit row, as on the Leads tab. Phone, ABN and rates are written as text so Sheets keeps them as typed.
  const used = await (await fetch(`${api}/values/${encodeURIComponent(`'${SETUP_TAB}'!A:B`)}?majorDimension=ROWS`, { headers: auth })).json();
  const next = (used.values || []).length + 1;
  const asText = new Set(['phone', 'abn', 'licence', 'trade_rate', 'apprentice_rate']);
  const row = [date, leadId ? "'" + leadId : '', ...SETUP_FIELDS.map(([, k]) => (asText.has(k) && f[k] ? "'" + f[k] : cell(f[k]))), cell(source),
    terms.agreed, terms.version, "'" + terms.at];
  const r = await fetch(`${api}/values/${encodeURIComponent(`'${SETUP_TAB}'!A${next}`)}?valueInputOption=USER_ENTERED`, {
    method: 'PUT', headers: auth, body: JSON.stringify({ values: [row] }) });
  if (!r.ok) throw new Error(`Sheets write ${r.status}: ${await r.text()}`);
}

async function handleSetup(body, res) {
  const f = cleanSetup(body), terms = termsOf(body);
  if (!terms) return res.status(400).json({ ok: false, error: TERMS_REQUIRED });
  if (!f.business || !f.name || !f.phone || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email)) {
    return res.status(400).json({ ok: false, error: 'Business name, your name, phone and a valid email are needed.' });
  }
  const source = [f.source_page, f.utm_source && `utm_source=${f.utm_source}`, f.utm_medium && `utm_medium=${f.utm_medium}`,
    f.utm_campaign && `utm_campaign=${f.utm_campaign}`].filter(Boolean).join(' · ');
  const lines = SETUP_FIELDS.map(([label, k]) => [label, f[k]]).concat([['Source', source],
    ['Terms agreed', terms.agreed], ['Terms version', terms.version], ['Agreed at', terms.at]]);
  const [crm, mail] = await Promise.allSettled([addSetupToCrm(f, source, terms),
    sendEmail(f.email, `Client setup: ${f.business}`, lines, 'The setup is in the CRM sheet, Client setup tab.')]);
  if (crm.status === 'rejected') console.error('Client setup CRM write failed', f.email, crm.reason);
  if (mail.status === 'rejected') console.error('Client setup email failed', f.email, mail.reason);
  if (crm.status === 'rejected' && mail.status === 'rejected') return res.status(502).json({ ok: false, error: 'Could not save the setup.' });
  return res.status(200).json({ ok: true });
}

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function emailLead(f, lines) {
  const subject = `${f.trade === 'HVAC' ? 'HVAC estimating job' : 'Estimating job'}: ${f.company || f.name} ` +
    `(${f.job_type || 'job'}, ${f.deadline ? 'due ' + formatDeadline(f.deadline) : 'no deadline given'})`;
  return sendEmail(f.email, subject, lines,
    'Promised: price and turnaround confirmed the same business day. The lead is in the CRM sheet with Source = Estimating page.');
}

async function sendEmail(replyTo, subject, lines, footer) {
  const text = lines.map(([k, v]) => `${k}: ${v || '—'}`).join('\n') + '\n\n' + footer;
  const html = '<table style="font-family:Arial,sans-serif;font-size:14px;border-collapse:collapse">' +
    lines.map(([k, v]) => `<tr><td style="padding:6px 14px 6px 0;color:#5B5B5B;vertical-align:top">${esc(k)}</td>` +
      `<td style="padding:6px 0;color:#111"><b>${esc(v || '—').replace(/\n/g, '<br>')}</b></td></tr>`).join('') +
    `</table><p style="font-family:Arial,sans-serif;font-size:13px;color:#5B5B5B">${esc(footer)}</p>`;
  const r = await fetch('https://api.resend.com/emails', { method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'TakeoffAI Leads <info@takeoffai.com.au>', to: [NOTIFY],
      reply_to: replyTo || undefined, subject, text, html }) });
  if (!r.ok) throw new Error(`Resend ${r.status}: ${await r.text()}`);
}

// ---- /estimating in two steps ----
const DFY_STAGE = 'New – DFY';
const NOT_SENT = 'job details not sent yet';
const validContact = (f) => f.name && f.phone && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email);
const jobLabel = (t) => (t === 'residential' ? 'Residential' : 'Commercial');

function sourceOf(f) {
  return [f.source_page, f.utm_source && `utm_source=${f.utm_source}`, f.utm_medium && `utm_medium=${f.utm_medium}`,
    f.utm_campaign && `utm_campaign=${f.utm_campaign}`, f.utm_term && `utm_term=${f.utm_term}`,
    f.utm_content && `utm_content=${f.utm_content}`, f.referrer && `referrer=${f.referrer}`].filter(Boolean).join(' · ');
}
const adClickOf = (f) => [f.gclid && 'Google (gclid)', (f.gbraid || f.wbraid) && 'Google (iOS)', f.fbclid && 'Meta (fbclid)'].filter(Boolean).join(', ');

// Where the lead came from, as [label, value] rows: Source / Campaign / Ad / click ID, then the first
// page they landed on, the outside site that sent them and their first touch. Always has a Source row,
// so a lead with nothing recorded says so instead of showing a blank.
function attributionOf(f) {
  const source = [f.utm_source, f.utm_medium].filter(Boolean).join(' / ') ||
    (f.gclid || f.gbraid || f.wbraid ? 'Google Ads (click ID, no UTMs)' : f.fbclid ? 'Meta (click ID, no UTMs)' : '');
  return [['Ad source', source || 'Not recorded (direct or untagged visit)'], ['Campaign', f.utm_campaign],
    ['Ad', [f.utm_content, f.utm_term].filter(Boolean).join(' / ')], ['gclid', f.gclid],
    ['gbraid / wbraid', f.gbraid || f.wbraid], ['fbclid', f.fbclid], ['Landing page', f.landing_page],
    ['Referrer', f.referrer], ['First touch', f.first_touch], ['How they heard', f.how_heard]].filter(([, v]) => v);
}

// Slack alert for a new estimating lead (optional: skipped until SLACK_WEBHOOK_URL is set)
async function sendSlack(f, leadId, headline) {
  const url = process.env.SLACK_WEBHOOK_URL;
  if (!url) return 'skipped (no SLACK_WEBHOOK_URL)';
  // Slack reads <, > and & as markup: escape them so form text can't make links or mentions
  const safe = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const rows = [['Name', f.name], ['Company', f.company], ['Phone', f.phone], ['Email', f.email],
    ['Job', [f.trade, f.job_type, f.job_size].filter(Boolean).join(' · ')], ['Work type', f.work_type]].filter(([, v]) => v)
    .concat(attributionOf(f), [['Lead ID', leadId]]);
  const text = `📐 *${safe(headline)}*\n` + rows.map(([k, v]) => `${k}: ${safe(v)}`).join('\n');
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }), signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`Slack ${r.status}: ${await r.text()}`);
  return 'sent';
}

// The signed code step 1 hands back: it lets step 2 update that one Leads row and nothing else.
// Keyed off a server-only secret (STEP2_SECRET if set, otherwise derived from the service-account key).
const STEP2_DAYS = 7;
function step2Key() {
  return crypto.createHash('sha256').update('tka-estimating-step2|' +
    (process.env.STEP2_SECRET || process.env.GOOGLE_SA_PRIVATE_KEY || '')).digest();
}
function signLead(leadId) {
  const ts = Date.now().toString(36);
  return ts + '.' + crypto.createHmac('sha256', step2Key()).update(`${leadId}|${ts}`).digest('base64url');
}
function checkLead(leadId, token) {
  if (!/^web-est-[a-z0-9]{6,30}$/.test(leadId || '')) return false;
  const [ts, sig] = String(token || '').split('.');
  if (!ts || !sig || Date.now() - parseInt(ts, 36) > STEP2_DAYS * 86400000) return false;
  const want = crypto.createHmac('sha256', step2Key()).update(`${leadId}|${ts}`).digest();
  const got = Buffer.from(sig, 'base64url');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

async function handleEnquiry(body, req, res) {
  const f = clean(body);
  if (!validContact(f)) return res.status(400).json({ ok: false, error: 'Name, phone and a valid email are needed.' });
  f.trade = /^hvac$/i.test(f.trade) ? 'HVAC' : 'Electrical';
  f.job_type = f.job_type === 'residential' ? 'residential' : 'commercial';
  const leadId = 'web-est-' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
  const source = sourceOf(f), adClick = adClickOf(f);
  const notes = [`${f.trade === 'HVAC' ? 'HVAC · ' : ''}${jobLabel(f.job_type)}, ${NOT_SENT}`,
    source && `Source: ${source}`, adClick && `Ad click: ${adClick}`].filter(Boolean).join(' | ');
  const lines = [['Name', f.name], ['Phone', f.phone], ['Email', f.email], ['Trade', f.trade], ['Job type', f.job_type],
    ['Job details', 'Not sent yet. If they don\'t follow up with the plans, give them a call.'],
    ['Source', source], ['Ad click', adClick], ...attributionOf(f), ['Lead ID', leadId]];
  const subject = `${f.trade === 'HVAC' ? 'HVAC estimating job' : 'Estimating job'}: ${f.name} (${f.job_type}, details to follow)`;
  const [crm, mail, meta, slack] = await Promise.allSettled([addToCrm(f, leadId, notes, DFY_STAGE),
    sendEmail(f.email, subject, lines, 'Promised: price and turnaround confirmed the same business day. ' +
      'The lead is in the CRM sheet with Source = Estimating page and Stage = ' + DFY_STAGE + '.'),
    sendMetaLead(f, leadId, req), sendSlack(f, leadId, `New ${f.trade === 'HVAC' ? 'HVAC ' : ''}estimating lead`)]);
  if (slack.status === 'rejected') console.error('Slack alert failed', leadId, slack.reason);
  if (crm.status === 'rejected') console.error('CRM append failed', leadId, crm.reason);
  if (mail.status === 'rejected') console.error('Lead email failed', leadId, mail.reason);
  if (meta.status === 'rejected') console.error('Meta CAPI failed', leadId, meta.reason);
  if (crm.status === 'rejected' && mail.status === 'rejected') return res.status(502).json({ ok: false, error: 'Could not save the enquiry.' });
  return res.status(200).json({ ok: true, lead_id: leadId, token: signLead(leadId) });
}

// ---- /sparkies: software opt-in (the ad funnel). One step, then the browser goes to /sparkies/demo ----
const SOFTWARE_STAGE = 'New – Sparkies';
async function handleSoftware(body, req, res) {
  const f = clean(body);
  if (!validContact(f)) return res.status(400).json({ ok: false, error: 'Name, phone and a valid email are needed.' });
  f.work_type = ['Commercial', 'Residential', 'Both'].includes(f.work_type) ? f.work_type : '';
  f.trade = ''; // the Trade column is for estimating jobs
  if (!/^\/[\w\/-]*$/.test(f.source_page)) f.source_page = '/sparkies';
  const leadId = 'web-sw-' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
  const source = sourceOf(f), adClick = adClickOf(f);
  const notes = [`Software opt-in${f.work_type ? ` · ${f.work_type}` : ''}, sent to the demo page`,
    source && `Source: ${source}`, adClick && `Ad click: ${adClick}`].filter(Boolean).join(' | ');
  const lines = [['Name', f.name], ['Phone', f.phone], ['Email', f.email], ['Work type', f.work_type],
    ['Source', source], ['Ad click', adClick], ...attributionOf(f), ['Lead ID', leadId]];
  const [crm, mail, meta, slack] = await Promise.allSettled([addToCrm(f, leadId, notes, SOFTWARE_STAGE, 'Sparkies page'),
    sendEmail(f.email, `Software lead: ${f.name}${f.work_type ? ` (${f.work_type})` : ''}`, lines,
      'They opted in on ' + f.source_page + ' and were sent to the demo page, where the offer is a 10-minute walkthrough to set up their free account. ' +
      'The lead is in the CRM sheet with Source = Sparkies page and Stage = ' + SOFTWARE_STAGE + '.'),
    sendMetaLead(f, leadId, req, { path: '/sparkies', data: { content_name: 'Software demo opt-in', content_category: 'software',
      work_type: f.work_type } }),
    sendSlack(f, leadId, 'New software lead (sparkies page)')]);
  if (crm.status === 'rejected') console.error('CRM append failed', leadId, crm.reason);
  if (mail.status === 'rejected') console.error('Lead email failed', leadId, mail.reason);
  if (meta.status === 'rejected') console.error('Meta CAPI failed', leadId, meta.reason);
  if (slack.status === 'rejected') console.error('Slack alert failed', leadId, slack.reason);
  if (crm.status === 'rejected' && mail.status === 'rejected') return res.status(502).json({ ok: false, error: 'Could not save your details.' });
  return res.status(200).json({ ok: true, lead_id: leadId });
}

// Step 2: add the job details to the step 1 row (found by Lead ID in column A, never by position)
async function addDetailsToCrm(leadId, f, details) {
  const { api, auth } = await sheets();
  const used = await (await fetch(`${api}/values/Leads?majorDimension=ROWS`, { headers: auth })).json();
  if (!used.range) throw new Error('CRM sheet not readable: ' + JSON.stringify(used));
  const rows = used.values || [];
  let i = rows.length - 1;
  while (i > 0 && String(rows[i][0] || '').replace(/^'/, '') !== leadId) i--;
  if (i <= 0) {
    // The step 1 row never made it into the sheet (that write failed): add the lead now so it isn't lost
    const notes = `${jobLabel(f.job_type)}, enquiry row was missing so added at step 2 | ${details}`;
    await addToCrm(f, leadId, notes, DFY_STAGE);
    return { row: rows.length + 1, created: true, contact: f };
  }
  const n = i + 1, row = rows[i];
  const old = String(row[9] || '');
  const notes = (old.includes(', ' + NOT_SENT) ? old.replace(', ' + NOT_SENT, '') : old) + (old ? ' | ' : '') + details;
  const data = [{ range: `Leads!J${n}`, values: [[notes]] }]; // RAW: never read as a formula
  if (f.company) data.push({ range: `Leads!G${n}`, values: [[f.company]] }); // Company, now asked at step 2
  if (f.how_heard) {
    try { data.push(...(await extraCells(api, auth, rows[0] || [], { how_heard: f.how_heard }, n))); }
    catch (e) { console.error('How heard column skipped', leadId, e); }
  }
  const r = await fetch(`${api}/values:batchUpdate`, { method: 'POST', headers: auth,
    body: JSON.stringify({ valueInputOption: 'RAW', data }) });
  if (!r.ok) throw new Error(`Sheets update ${r.status}: ${await r.text()}`);
  return { row: n, created: false, contact: { name: row[2] || f.name, email: row[3] || f.email,
    phone: String(row[4] || f.phone).replace(/^'/, ''), company: f.company || row[6] || '', job_type: f.job_type } };
}

async function handleDetails(body, res) {
  const leadId = String((body && body.lead_id) || '').trim();
  if (!checkLead(leadId, body && body.token)) {
    return res.status(400).json({ ok: false, error: 'That link has expired. Please send the details again, or email them.' });
  }
  const terms = termsOf(body);
  if (!terms) return res.status(400).json({ ok: false, error: TERMS_REQUIRED });
  const f = clean(body);
  f.trade = /^hvac$/i.test(f.trade) ? 'HVAC' : 'Electrical';
  f.job_type = f.job_type === 'residential' ? 'residential' : 'commercial';
  const deadline = f.deadline ? `tender due ${formatDeadline(f.deadline)}` : 'no tender deadline given';
  const details = [`Job details received ${melbourneNow()}: ${jobLabel(f.job_type)}${f.job_size ? ` (${f.job_size})` : ''}, ${deadline}`,
    `Plans: ${f.plans_link || 'not linked (may email them, or wants a call)'}`, f.quoting_software && `Quotes in: ${f.quoting_software}`,
    f.notes && `Notes: ${f.notes}`, f.how_heard && `Heard via: ${f.how_heard}`,
    `Terms agreed: yes, ${terms.version}, ${terms.at}`].filter(Boolean).join(' | ');

  let crm;
  try { crm = await addDetailsToCrm(leadId, f, details); }
  catch (e) { console.error('CRM details update failed', leadId, e); }
  const c = (crm && crm.contact) || f;
  const lines = [['Name', c.name], ['Company', c.company], ['Phone', c.phone], ['Email', c.email], ['Trade', f.trade],
    ['Job type', f.job_type], ['Job size', f.job_size], ['Tender deadline', f.deadline ? formatDeadline(f.deadline) : 'Not given'],
    ['Plans', f.plans_link || 'No link. They may email the plans, or want a call.'], ['Quotes in', f.quoting_software],
    ['Notes', f.notes], ['How they heard', f.how_heard], ['Lead ID', leadId],
    ['CRM', crm ? (crm.created ? `Row ${crm.row} added (the enquiry row was missing)` : `Row ${crm.row} updated`) : 'Update FAILED: add these details to the lead by hand'],
    ['Terms agreed', terms.agreed], ['Terms version', terms.version], ['Agreed at', terms.at]];
  const subject = `Job details: ${c.company || c.name || 'estimating lead'} (${f.job_type}, ${f.deadline ? 'due ' + formatDeadline(f.deadline) : 'no deadline given'})`;
  let mailed = true;
  try { await sendEmail(c.email, subject, lines, 'Same lead as the earlier "Estimating job" email: the details are on that row in the CRM sheet.'); }
  catch (e) { mailed = false; console.error('Details email failed', leadId, e); }
  if (!crm && !mailed) return res.status(502).json({ ok: false, error: 'Could not save the job details.' });
  return res.status(200).json({ ok: true });
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ ok: false, error: 'POST only' }); }
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  // Honeypot: bots fill the hidden "website" field. Pretend it worked.
  if (body && body.website) return res.status(200).json({ ok: true });
  if (body && body.form === 'setup') return handleSetup(body, res);
  if (body && body.form === 'enquiry') return handleEnquiry(body, req, res);
  if (body && body.form === 'software') return handleSoftware(body, req, res);
  if (body && body.form === 'details') return handleDetails(body, res);

  const f = clean(body), terms = termsOf(body);
  if (!terms) return res.status(400).json({ ok: false, error: TERMS_REQUIRED });
  // Tender deadline and plans are optional: "No plans handy? Leave your details and we'll call you."
  if (!f.name || !f.phone || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email)) {
    return res.status(400).json({ ok: false, error: 'Name, phone and a valid email are needed.' });
  }
  f.trade = /^hvac$/i.test(f.trade) ? 'HVAC' : 'Electrical';

  const leadId = 'web-est-' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
  const source = [f.source_page, f.utm_source && `utm_source=${f.utm_source}`, f.utm_medium && `utm_medium=${f.utm_medium}`,
    f.utm_campaign && `utm_campaign=${f.utm_campaign}`, f.utm_term && `utm_term=${f.utm_term}`,
    f.utm_content && `utm_content=${f.utm_content}`, f.referrer && `referrer=${f.referrer}`].filter(Boolean).join(' · ');
  const adClick = [f.gclid && 'Google (gclid)', (f.gbraid || f.wbraid) && 'Google (iOS)', f.fbclid && 'Meta (fbclid)'].filter(Boolean).join(', ');
  const deadline = f.deadline ? `tender due ${formatDeadline(f.deadline)}` : 'no tender deadline given';
  const notes = [`${f.trade === 'HVAC' ? 'HVAC · ' : ''}${f.job_type === 'commercial' ? 'Commercial' : 'Residential'}${f.job_size ? ` (${f.job_size})` : ''}, ${deadline}`,
    `Plans: ${f.plans_link || 'not linked (may email them, or wants a call)'}`, f.quoting_software && `Quotes in: ${f.quoting_software}`,
    f.notes && `Notes: ${f.notes}`, source && `Source: ${source}`, adClick && `Ad click: ${adClick}`,
    f.how_heard && `Heard via: ${f.how_heard}`,
    `Terms agreed: yes, ${terms.version}, ${terms.at}`].filter(Boolean).join(' | ');
  const lines = [['Name', f.name], ['Company', f.company], ['Phone', f.phone], ['Email', f.email],
    ['Trade', f.trade], ['Job type', f.job_type], ['Job size', f.job_size],
    ['Tender deadline', f.deadline ? formatDeadline(f.deadline) : 'Not given'],
    ['Plans', f.plans_link || 'No link. They may email the plans, or want a call.'], ['Quotes in', f.quoting_software],
    ['Notes', f.notes], ['Source', source], ['Ad click', adClick], ...attributionOf(f), ['Lead ID', leadId],
    ['Terms agreed', terms.agreed], ['Terms version', terms.version], ['Agreed at', terms.at]];

  const [crm, mail, meta, slack] = await Promise.allSettled([addToCrm(f, leadId, notes), emailLead(f, lines), sendMetaLead(f, leadId, req),
    sendSlack(f, leadId, `New ${f.trade === 'HVAC' ? 'HVAC ' : ''}estimating lead`)]);
  if (slack.status === 'rejected') console.error('Slack alert failed', leadId, slack.reason);
  if (crm.status === 'rejected') console.error('CRM append failed', leadId, crm.reason);
  if (mail.status === 'rejected') console.error('Lead email failed', leadId, mail.reason);
  // The ad event never decides whether the lead was saved
  if (meta.status === 'rejected') console.error('Meta CAPI failed', leadId, meta.reason);
  // Either one landing is enough for Jonah to follow up; only fail if both did
  if (crm.status === 'rejected' && mail.status === 'rejected') return res.status(502).json({ ok: false, error: 'Could not save the job.' });
  return res.status(200).json({ ok: true });
};
