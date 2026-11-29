/* Blessings Home — Ledger (read-only)
   Reads one Google Sheet via the Sheets API and renders it as a small tabbed
   web app. No secrets live here: access is controlled by (a) who the Sheet is
   shared with and (b) the Testing-mode test-user allowlist on the consent
   screen. Scope is spreadsheets.readonly, so nothing here can alter the data. */

const CFG = window.ADMIN_CONFIG;
let TOKEN = null;
let DATA = null;          // {bookings, payments, expenses, meters, inventory}
let VIEW = 'summary';
let PERIOD = 'month';     // month | year | all
let DETAIL = null;        // booking_id when one booking is open, else null

const PERIODS = [{id:'month',label:'This month'},{id:'year',label:'This year'},{id:'all',label:'All time'}];
function inPeriod(d){
  if (!d) return false;
  if (PERIOD === 'all') return true;
  const t = today();
  if (PERIOD === 'year') return d.getFullYear() === t.getFullYear();
  return d.getMonth() === t.getMonth() && d.getFullYear() === t.getFullYear();
}
const periodWord = () => PERIOD === 'month' ? 'this month' : PERIOD === 'year' ? 'this year' : 'all time';
const periodSub  = () => PERIOD === 'month' ? monthName(today())
                       : PERIOD === 'year'  ? String(today().getFullYear()) : 'Everything on record';
const segHTML = () => `<div class="seg">${PERIODS.map(p =>
  `<button data-p="${p.id}" class="${p.id===PERIOD?'on':''}">${p.label}</button>`).join('')}</div>`;

/* ---------- helpers ---------- */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const money = (n) => '₹' + Math.round(n || 0).toLocaleString('en-IN');
const num = (v) => { const n = parseFloat(String(v ?? '').replace(/[₹,\s]/g,'')); return isNaN(n) ? 0 : n; };
const today = () => { const d = new Date(); d.setHours(0,0,0,0); return d; };

function parseDate(v){
  if (!v) return null;
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return new Date(+m[1], +m[2]-1, +m[3]);
  m = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})/);        // day-first
  if (m) return new Date(+m[3], +m[2]-1, +m[1]);
  const d = new Date(s);
  return isNaN(d) ? null : d;
}
const fmtDate = (d) => d ? d.toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'numeric'}) : '';
const shortDate = (d) => d ? d.toLocaleDateString('en-IN',{day:'numeric',month:'short'}) : '—';
const daysAgo = (d) => Math.floor((today() - d)/86400000);
const monthName = (d) => d.toLocaleDateString('en-IN',{month:'long',year:'numeric'});

function toObjects(values){
  if (!values || values.length < 2) return [];
  const keys = values[0].map(h => String(h).trim().toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_|_$/g,''));
  return values.slice(1)
    .filter(r => r.some(c => String(c ?? '').trim() !== ''))
    .map(r => Object.fromEntries(keys.map((k,i) => [k, r[i] ?? ''])));
}

const RENT = ['advance','balance','extra'];
const isRent = (t) => RENT.includes(String(t).trim().toLowerCase());

/* ---------- auth ----------
   The token is cached in sessionStorage so a page refresh does not force a new
   sign-in. sessionStorage is per-tab and is wiped when the tab closes, and the
   token is short-lived and scoped to read one spreadsheet — a reasonable trade
   for not re-authenticating on every reload. On boot we also try a SILENT token
   request first, so returning users usually skip the button entirely. */
const KEY = 'bh_ledger_token';

function saveToken(tok, expiresIn){
  TOKEN = tok;
  try { sessionStorage.setItem(KEY, JSON.stringify({
    t: tok, exp: Date.now() + (Number(expiresIn || 3600) - 60) * 1000   // 60s safety margin
  })); } catch(e) {}
}
function cachedToken(){
  try {
    const c = JSON.parse(sessionStorage.getItem(KEY) || 'null');
    return (c && c.exp > Date.now()) ? c.t : null;
  } catch(e) { return null; }
}
function clearToken(){ TOKEN = null; try { sessionStorage.removeItem(KEY); } catch(e) {} }

function enter(){
  $('gate').hidden = true;
  $('shell').hidden = false;
  buildNav();
  load();
}

let CLIENT = null;
function tokenClient(){
  if (!CLIENT) CLIENT = google.accounts.oauth2.initTokenClient({
    client_id: CFG.CLIENT_ID,
    scope: CFG.SCOPE,
    callback: (r) => {
      if (r.error) {
        if (!SILENT) $('gate-note').textContent = 'Sign-in failed: ' + r.error;
        SILENT = false;
        return;
      }
      SILENT = false;
      saveToken(r.access_token, r.expires_in);
      enter();
    },
    error_callback: () => { SILENT = false; }   // silent attempt failed — leave the gate up
  });
  return CLIENT;
}

let SILENT = false;
function signIn(){ SILENT = false; tokenClient().requestAccessToken({prompt: 'consent'}); }
function signInSilently(){ SILENT = true; tokenClient().requestAccessToken({prompt: ''}); }

/* Access tokens expire after about an hour. Rather than showing a bare 401,
   drop back to the gate and let the user sign in again in one click. */
function expired(){
  clearToken();
  $('shell').hidden = true;
  $('gate').hidden = false;
  $('gate-note').textContent = 'Your session timed out — sign in again to reload the ledger.';
}

/* ---------- data ---------- */
async function load(){
  $('view').innerHTML = '<p class="empty">Loading…</p>';
  const ranges = Object.values(CFG.TABS).map(r => 'ranges=' + encodeURIComponent(r)).join('&');
  try {
    const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${CFG.SHEET_ID}/values:batchGet?${ranges}`,
                            { headers:{ Authorization:'Bearer ' + TOKEN } });
    if (res.status === 401) return expired();   // token lasts ~1 hour
    if (!res.ok) throw new Error(res.status === 403
      ? 'Google refused the request (403). The signed-in account may not have access to this Sheet.'
      : `Sheets API ${res.status}`);
    const j = await res.json();
    const keys = Object.keys(CFG.TABS);
    DATA = {};
    keys.forEach((k,i) => DATA[k] = toObjects(j.valueRanges[i]?.values));
    await loadOptional();
    enrich();
    buildNav();
    DETAIL = hashId();
    render();
  } catch(e){
    $('view').innerHTML = `<div class="err">${esc(e.message)}</div>`;
  }
}

/* Optional tabs go in their own request: a range that names a sheet which does
   not exist fails the WHOLE batchGet, and a missing Conversations tab must not
   take the ledger down with it. */
async function loadOptional(){
  const opt = CFG.OPTIONAL_TABS || {};
  const keys = Object.keys(opt);
  keys.forEach(k => DATA[k] = []);
  if (!keys.length) return;
  const ranges = keys.map(k => 'ranges=' + encodeURIComponent(opt[k])).join('&');
  try {
    const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${CFG.SHEET_ID}/values:batchGet?${ranges}`,
                            { headers:{ Authorization:'Bearer ' + TOKEN } });
    if (!res.ok) return;                       // tab not created yet — carry on without it
    const j = await res.json();
    keys.forEach((k,i) => DATA[k] = toObjects(j.valueRanges[i]?.values));
  } catch(e){ /* optional by definition */ }
}

function enrich(){
  const paid = {};
  DATA.payments.forEach(p => {
    if (!isRent(p.type)) return;
    paid[p.booking_id] = (paid[p.booking_id] || 0) + num(p.amount);
  });
  DATA.bookings.forEach(b => {
    b._total = num(b.total_agreed);
    b._paid  = paid[b.booking_id] || 0;
    b._due   = b._total - b._paid;
    b._in    = parseDate(b.planned_in);
    b._out   = parseDate(b.planned_out);
    b._status= String(b.status || '').trim();
  });
  DATA.bookingById = Object.fromEntries(DATA.bookings.map(b => [b.booking_id, b]));
  enrichEnquiries();
}

/* ---------- enquiries ----------
   An enquiry is the step before a booking: someone asked, and either it became a
   booking or it did not. The Outcome column is free text in the sheet, so it is
   folded down to four states here. "Merged" means the enquiry turned out to be the
   same party as another one and was folded into a single booking - it converted,
   but it is not an independent win, so it is kept out of the conversion rate. */
const enqState = (e) => {
  const s = String(e.outcome || '').trim().toLowerCase();
  if (s.startsWith('won'))    return 'won';
  if (s.startsWith('merged')) return 'merged';
  if (s.startsWith('lost'))   return 'lost';
  return 'open';
};

function enrichEnquiries(){
  (DATA.enquiries || []).forEach(e => {
    e._in     = parseDate(e.date_in);
    e._last   = parseDate(e.last_contact);
    e._state  = enqState(e);
    e._open   = e._state === 'open';
    // days silent is recomputed rather than read from the sheet's formula, so the
    // number is right even if the sheet has not recalculated
    e._silent = (e._open && e._last) ? daysAgo(e._last) : null;
    // the guest spoke last, so a reply is owed
    e._ourMove = e._open && /^guest/i.test(String(e.who_spoke_last || '').trim());
    // we spoke last but it has gone quiet - nobody owes a reply, yet it is dying
    e._stale   = e._open && !e._ourMove && e._silent !== null && e._silent >= 7;
    e._todo    = e._ourMove || e._stale;
    e._quoted = num(e.quoted);
    const b = DATA.bookingById[String(e.booking_id || '').trim()];
    e._booking = b || null;
    e._value   = b && b._total ? b._total : e._quoted;
  });
}
const enqNeedingReply = () => (DATA?.enquiries || []).filter(e => e._todo).length;

/* ---------- shared bits ---------- */
const srcTag = (s) => {
  const k = String(s).toLowerCase();
  const cls = k === 'airbnb' ? 't-airbnb' : k === 'direct' ? 't-direct' : 't-agent';
  return s ? `<span class="tag ${cls}">${esc(s)}</span>` : '';
};
const waLink = (b) => {
  const phone = String(b.phone || '').replace(/\D/g,'');
  if (!phone) return '';
  const n = phone.length === 10 ? '91' + phone : phone;
  const msg = `Hello ${b.guest_name}, a gentle reminder about the pending balance of ${money(b._due)} for your booking at Blessings Home (${fmtDate(b._in)}). Thank you! 🙏`;
  return `<a class="wa" href="https://wa.me/${n}?text=${encodeURIComponent(msg)}" target="_blank" rel="noopener">WhatsApp reminder →</a>`;
};
const list = (arr, fn, msg) => `<div class="card">${arr.length ? arr.map(fn).join('') : `<div class="empty">${msg}</div>`}</div>`;

function bookingRow(b, showDue){
  const late = showDue && b._in && b._in < today();
  return `<div class="row ${showDue && b._due > 0 ? 'owed' : ''}" data-bid="${esc(b.booking_id)}">
    <div>
      <div class="who">${esc(b.guest_name)}${srcTag(b.source)}${b._status.toLowerCase()==='bad debt'?'<span class="tag t-bad">bad debt</span>':''}</div>
      <div class="meta">${esc(b.booking_id)} · ${esc(b.unit)} · ${fmtDate(b._in)}${b._out?' → '+fmtDate(b._out):''}
        ${late?` · <strong style="color:var(--danger)">${daysAgo(b._in)} days ago</strong>`:''}${b.city?' · '+esc(b.city):''}${b.location?' · '+esc(b.location):''}</div>
      ${showDue ? `<div class="meta">${waLink(b)}</div>` : ''}
    </div>
    <div class="amt">${showDue ? money(b._due) : (b._total ? money(b._total) : '—')}</div>
  </div>`;
}

/* ---------- views ---------- */
function viewSummary(){
  const t = today();
  const owed = DATA.bookings.filter(b => b._due > 0 && b._total > 0).sort((a,b)=>(a._in||0)-(b._in||0));
  const totalOwed = owed.reduce((s,b)=>s+b._due,0);
  const rev = DATA.payments.filter(p=>inPeriod(parseDate(p.date)) && isRent(p.type)).reduce((s,p)=>s+num(p.amount),0);
  const exp = DATA.expenses.filter(e=>inPeriod(parseDate(e.date))).reduce((s,e)=>s+num(e.amount),0);
  const bookingsIn = DATA.bookings.filter(b=>inPeriod(b._in)).length;
  const current  = DATA.bookings.filter(b=>b._in&&b._out&&b._in<=t&&b._out>=t);
  const upcoming = DATA.bookings.filter(b=>b._in&&b._in>t).sort((a,b)=>a._in-b._in);
  const missing  = DATA.bookings.filter(b=>!b._total).length;

  return `
    <div class="head"><h1>Summary</h1>
      <div class="rt">${segHTML()}<button id="refresh">↻ Refresh</button></div></div>
    <div class="tiles">
      <div class="tile ${totalOwed>0?'alert':'good'}"><div class="k">Outstanding now</div><div class="v">${money(totalOwed)}</div><div class="s">${owed.length} booking${owed.length===1?'':'s'} · not period-filtered</div></div>
      <div class="tile"><div class="k">Received</div><div class="v">${money(rev)}</div><div class="s">${periodSub()}</div></div>
      <div class="tile"><div class="k">Spent</div><div class="v">${money(exp)}</div><div class="s">${periodSub()}</div></div>
      <div class="tile ${rev-exp>=0?'good':'alert'}"><div class="k">Net</div><div class="v">${money(rev-exp)}</div><div class="s">${bookingsIn} booking${bookingsIn===1?'':'s'} ${periodWord()}</div></div>
    </div>
    <div class="cols wide-left">
      <section><h2>Money due <span class="count">${owed.length}</span></h2>
        ${list(owed, b=>bookingRow(b,true), 'Nothing outstanding. 🎉')}</section>
      <div>
        <section><h2>Staying now <span class="count">${current.length}</span></h2>
          ${list(current, b=>bookingRow(b,false), 'Nobody in the house today.')}</section>
        <section><h2>Upcoming <span class="count">${upcoming.length}</span></h2>
          ${list(upcoming.slice(0,6), b=>bookingRow(b,false), 'No bookings on the calendar yet.')}</section>
      </div>
    </div>
    ${missing?`<p class="note">⚠️ ${missing} booking${missing>1?'s have':' has'} no agreed total yet — excluded from the outstanding figure.</p>`:''}`;
}

function viewBookings(){
  const rows = DATA.bookings.slice().sort((a,b)=>(b._in||0)-(a._in||0));
  return `
    <div class="head"><h1>Bookings</h1>
      <div class="rt"><span class="sub">${rows.length} in total</span><button id="refresh">↻ Refresh</button></div></div>
    <div class="filters">
      <input id="q" placeholder="Search guest, ID, city, country, unit…">
      <select id="fsrc"><option value="">All sources</option><option>Direct</option><option>Airbnb</option><option>Agent</option></select>
      <select id="fst"><option value="">All statuses</option><option>Confirmed</option><option>Completed</option><option>Staying</option><option>Bad debt</option><option>Cancelled</option><option>Enquiry</option></select>
    </div>
    <div class="card tblwrap">
      <table><thead><tr>
        <th>ID</th><th>Guest</th><th>From</th><th>Unit</th><th>In</th><th>Out</th><th>Source</th>
        <th class="num">Total</th><th class="num">Paid</th><th class="num">Due</th><th>Status</th>
      </tr></thead><tbody id="btbody">${rows.map(bookingTr).join('')}</tbody></table>
    </div>`;
}
const bookingTr = (b) => `<tr data-s="${esc((b.guest_name+' '+b.booking_id+' '+b.city+' '+(b.location||'')+' '+b.unit).toLowerCase())}"
    data-src="${esc(b.source)}" data-st="${esc(b._status)}" data-bid="${esc(b.booking_id)}">
  <td>${esc(b.booking_id)}</td><td>${esc(b.guest_name)}</td>
  <td>${esc([b.city, b.location].filter(Boolean).join(' · ')) || '—'}</td><td>${esc(b.unit)}</td>
  <td>${shortDate(b._in)}</td><td>${shortDate(b._out)}</td><td>${esc(b.source)}</td>
  <td class="num">${b._total?money(b._total):'—'}</td>
  <td class="num">${b._paid?money(b._paid):'—'}</td>
  <td class="num" ${b._due>0?'style="color:var(--danger);font-weight:700"':''}>${b._total?money(b._due):'—'}</td>
  <td>${esc(b._status)}</td></tr>`;

/* ---------- one booking, in full ----------
   The sheet row is the skeleton; the Notes column is where the whole story of a
   booking actually lives (how the enquiry came in, what was agreed on the phone,
   what was discounted and why). Nothing rendered that narrative until now, so it
   gets the most room here. */

const nightsOf = (b) => (b._in && b._out) ? Math.max(0, Math.round((b._out - b._in) / 86400000)) : 0;
const waNumber = (b) => { const d = String(b.phone || '').replace(/\D/g,''); return d ? (d.length === 10 ? '91' + d : d) : ''; };

/* The notes use capitals to flag what matters - NOTE, TO DO, CALENDAR, LESSON,
   SAME PARTY. Four letters or more, so PM / UPI / GST stay as they are. */
const emphasise = (t) => t.replace(/\b(?:TO DO|DO NOT|[A-Z]{4,}(?:\s+[A-Z]{2,})*)\b/g, m => `<b>${m}</b>`);

const CHANNEL = {
  direct: 'Booked directly - no platform fee, money comes to us, and we hold the cancellation terms ourselves.',
  airbnb: 'Booked through Airbnb - 15.5% host fee, payout follows check-in, and Airbnb terms apply.',
  agent:  'Came through an agent or a referral.'
};

function payLine(p){
  const counts = isRent(p.type);
  const amt = num(p.amount);
  return `<div class="pay-row ${counts ? '' : 'off'}">
    <div>
      <div><strong>${esc(p.type || 'Payment')}</strong>
        ${counts ? '' : '<span class="tag t-agent">not in balance</span>'}</div>
      <div class="meta">${shortDate(parseDate(p.date))}${p.mode_of_pay ? ' &middot; ' + esc(p.mode_of_pay) : ''}${p.received_by ? ' &middot; to ' + esc(p.received_by) : ''}${p.payment_id ? ' &middot; ' + esc(p.payment_id) : ''}</div>
      ${p.notes ? `<div class="meta">${esc(p.notes)}</div>` : ''}
    </div>
    <div class="amt">${amt < 0 ? '-' : ''}${money(Math.abs(amt))}</div>
  </div>`;
}

/* ---------- foldable panels ----------
   The thread can run to dozens of messages, so the long panels fold. Which ones
   are folded is remembered per browser, not per booking: the preference is
   "I want to see conversations" rather than "I want to see this one". */
const FOLD_KEY = 'bh_fold';
const foldAll = () => { try { return JSON.parse(localStorage.getItem(FOLD_KEY) || '{}'); } catch(e){ return {}; } };
const isOpen  = (id, dflt) => { const f = foldAll(); return id in f ? !!f[id] : dflt; };
function setFold(id, open){
  try { const f = foldAll(); f[id] = open; localStorage.setItem(FOLD_KEY, JSON.stringify(f)); } catch(e){}
}
const foldHead = (title, count) =>
  `<summary><h3>${title}${count != null ? ` <span class="count">${count}</span>` : ''}</h3><span class="caret">▸</span></summary>`;

/* ---------- the conversation, as it happened ----------
   Rows come from the Conversations tab: Booking ID | When | Who | Side | Channel | Message.
   Side decides which way a bubble faces; "system" is for the things that are not
   messages at all - a voice call, a payment screenshot, a calendar block. */

function parseWhen(c){
  const raw = [c.when, c.time].filter(Boolean).join(' ').trim();
  const d = parseDate(raw);
  if (!d) return null;
  const m = raw.match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  if (m){
    let h = +m[1]; const ap = (m[3] || '').toLowerCase();
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    d.setHours(h, +m[2], 0, 0);
  }
  return d;
}
const clockOf = (d) => (d && (d.getHours() || d.getMinutes()))
  ? d.toLocaleTimeString('en-IN', {hour:'numeric', minute:'2-digit'}) : '';

const OURS = /^(us|me|owner|shibu|saju|vandana|jose|elizabeth)\b/i;
function sideOf(c){
  const s = String(c.side || '').trim().toLowerCase();
  if (s.startsWith('sys') || s === 'event' || s === 'note') return 'sys';
  if (s === 'us' || s === 'me' || s === 'owner' || s === 'host') return 'us';
  if (s) return 'them';
  return OURS.test(String(c.who || '')) ? 'us' : 'them';   // fall back to the name
}

function chatHTML(rows){
  let day = '';
  return rows.map(c => {
    const d = parseWhen(c);
    const side = sideOf(c);
    const stamp = [clockOf(d), c.channel ? esc(c.channel) : ''].filter(Boolean).join(' · ');
    let sep = '';
    const label = d ? fmtDate(d) : '';
    if (label && label !== day){ day = label; sep = `<div class="daysep">${esc(label)}</div>`; }
    if (side === 'sys')
      return `${sep}<div class="msg sys">${esc(c.message)}${stamp ? ` <span class="chan">${stamp}</span>` : ''}</div>`;
    return `${sep}<div class="msg ${side}">
      ${c.who ? `<div class="mh">${esc(c.who)}</div>` : ''}
      <div>${esc(c.message)}</div>
      ${stamp ? `<div class="mt">${stamp}</div>` : ''}
    </div>`;
  }).join('');
}

function viewBookingDetail(b){
  const n     = nightsOf(b);
  const rate  = num(b.rate);
  const exp   = rate * (n || 1);                 // a same-day function still bills one unit
  const adj   = (b._total && exp) ? b._total - exp : 0;
  const pays  = DATA.payments.filter(p => p.booking_id === b.booking_id)
                             .sort((x,y) => (parseDate(x.date)||0) - (parseDate(y.date)||0));
  const costs = DATA.expenses.filter(e => e.booking_id === b.booking_id);
  const costT = costs.reduce((s,e) => s + num(e.amount), 0);
  const wa    = waNumber(b);
  const dnh   = /^(y|yes|true|1)$/i.test(String(b.do_not_host || '').trim());
  const chan  = CHANNEL[String(b.source || '').toLowerCase()] || '';
  const chat  = (DATA.conversations || []).filter(c => c.booking_id === b.booking_id && String(c.message || '').trim())
                  .sort((x,y) => (parseWhen(x) || 0) - (parseWhen(y) || 0));
  const rem   = `Hello ${b.guest_name}, a gentle reminder about the pending balance of ${money(b._due)} for your booking at Blessings Home (${fmtDate(b._in)}). Thank you! 🙏`;

  const dl = (pairs) => `<dl class="dl">${pairs.filter(x => x && x[1])
      .map(([k,v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;

  return `
    <div class="head">
      <div class="head-l">
        <button class="back" id="back">&larr; Back</button>
        <div class="head-t">
          <h1>${esc(b.guest_name)}</h1>
          <div class="sub">${esc(b.booking_id)}${b.unit ? ' &middot; ' + esc(b.unit) : ''}${b.purpose ? ' &middot; ' + esc(b.purpose) : ''}
            ${srcTag(b.source)}${b._status ? `<span class="tag t-agent">${esc(b._status)}</span>` : ''}</div>
        </div>
      </div>
      <div class="rt"><button id="refresh">&#8635; Refresh</button></div>
    </div>

    ${dnh ? '<div class="warn">&#9888;&#65039; Marked DO NOT HOST &mdash; check the notes below before taking anything from this guest again.</div>' : ''}

    <div class="tiles">
      <div class="tile"><div class="k">Agreed total</div><div class="v">${b._total ? money(b._total) : '—'}</div>
        <div class="s">${rate ? money(rate) + ' × ' + (n || 1) + (n === 1 || !n ? ' night' : ' nights') : 'no rate recorded'}</div></div>
      <div class="tile good"><div class="k">Received</div><div class="v">${money(b._paid)}</div>
        <div class="s">${pays.filter(p => isRent(p.type)).length} payment${pays.filter(p => isRent(p.type)).length === 1 ? '' : 's'}</div></div>
      <div class="tile ${b._due > 0 ? 'alert' : 'good'}"><div class="k">${b._due > 0 ? 'Balance due' : 'Settled'}</div>
        <div class="v">${b._total ? money(b._due) : '—'}</div>
        <div class="s">${b._due > 0 && b._in ? 'by ' + fmtDate(b._in) : 'nothing outstanding'}</div></div>
      <div class="tile"><div class="k">Guests</div><div class="v">${esc(b.guests || '—')}</div>
        <div class="s">${n ? n + (n === 1 ? ' night' : ' nights') : 'day booking'}</div></div>
    </div>

    <div class="cols wide-left">
      <div>
        <section class="panel">
          <h3>Money</h3>
          ${dl([
            ['Rate', rate ? money(rate) + ' per night' : ''],
            ['Rate × nights', exp ? money(exp) : ''],
            ['Agreed total', b._total ? money(b._total) : ''],
            ['Adjustment', Math.abs(adj) >= 1
               ? `<span style="color:${adj < 0 ? 'var(--palm)' : 'var(--danger)'}">${adj < 0 ? '−' : '+'}${money(Math.abs(adj))}</span>
                  <span style="font-weight:400;color:var(--mut)">(${adj < 0 ? 'discount or waiver' : 'added above the nightly rate'} — reason in the notes)</span>` : '']
          ])}
          <h3 style="margin-top:18px">Payments <span class="count">${pays.length}</span></h3>
          ${pays.length ? pays.map(payLine).join('') : '<div class="empty" style="padding:4px 0">Nothing received yet.</div>'}
          ${b._total ? `<div class="sum-row ${b._due > 0 ? 'due' : ''}">
            <span>${b._due > 0 ? 'Still to collect' : 'Fully settled'}</span><span>${money(b._due)}</span></div>` : ''}
          ${b._due > 0 && wa ? `<div class="acts"><a href="https://wa.me/${wa}?text=${encodeURIComponent(rem)}" target="_blank" rel="noopener">Send a balance reminder →</a></div>` : ''}
        </section>

        ${costs.length ? `<section class="panel">
          <h3>Costs charged to this booking <span class="count">${costs.length}</span></h3>
          ${costs.map(e => `<div class="pay-row"><div>
            <div><strong>${esc(e.item || e.category || 'Expense')}</strong></div>
            <div class="meta">${shortDate(parseDate(e.date))}${e.category ? ' &middot; ' + esc(e.category) : ''}${e.person_responsible ? ' &middot; ' + esc(e.person_responsible) : ''}${String(e.bill_present).toLowerCase() === 'yes' ? ' &middot; 🧾 bill' : ''}</div>
          </div><div class="amt">${money(num(e.amount))}</div></div>`).join('')}
          <div class="sum-row"><span>Total spent on this booking</span><span>${money(costT)}</span></div>
          ${b._total ? `<div class="meta" style="margin-top:8px;color:var(--mut)">Net of these costs: <strong>${money(b._total - costT)}</strong></div>` : ''}
        </section>` : ''}
      </div>

      <div>
        <section class="panel">
          <h3>The stay</h3>
          ${dl([
            ['Unit', esc(b.unit)],
            ['Purpose', esc(b.purpose)],
            ['Planned', b._in ? fmtDate(b._in) + (b._out ? ' → ' + fmtDate(b._out) : '') : ''],
            ['Actual', [parseDate(b.actual_check_in), parseDate(b.actual_checkout)].some(Boolean)
                ? [fmtDate(parseDate(b.actual_check_in)) || '—', fmtDate(parseDate(b.actual_checkout)) || '—'].join(' → ') : ''],
            ['Guests', esc(b.guests)],
            ['Status', esc(b._status)]
          ])}
        </section>

        <section class="panel">
          <h3>The guest</h3>
          ${dl([
            ['Name', esc(b.guest_name)],
            ['From', esc([b.city, b.location].filter(Boolean).join(' · '))],
            ['Phone', esc(b.phone)],
            ['Channel', b.source ? `${esc(b.source)}${chan ? `<div style="font-weight:400;color:var(--mut);font-size:.8rem;margin-top:3px">${chan}</div>` : ''}` : '']
          ])}
          ${wa ? `<div class="acts">
            <a href="https://wa.me/${wa}" target="_blank" rel="noopener">Open the WhatsApp chat →</a>
            <a href="tel:+${wa}">Call</a>
          </div>` : ''}
        </section>
      </div>
    </div>

    ${b.notes ? `<details class="panel" id="fold-notes" ${isOpen('fold-notes', true) ? 'open' : ''}>
      ${foldHead('Ledger notes')}
      <div class="story">${emphasise(esc(b.notes))}</div>
    </details>` : ''}

    <details class="panel chatwrap" id="fold-chat" ${isOpen('fold-chat', true) ? 'open' : ''}>
      ${foldHead('How this booking happened', chat.length)}
      ${chat.length
        ? `<div class="chat">${chatHTML(chat)}</div>`
        : `<div class="empty" style="padding:4px 0">No messages logged for this booking yet — add rows to the
             <strong>Conversations</strong> tab of the sheet (Booking ID · When · Who · Side · Channel · Message)
             and the whole exchange appears here.</div>`}
      ${wa ? `<p class="note">Logged by hand from the chat — WhatsApp itself cannot be read from here.
         <strong>Open the WhatsApp chat</strong> above goes to the live conversation.</p>` : ''}
    </details>`;
}

/* ---------- the average month ----------
   This exists for one comparison: what the house earns let out by the night
   against what it would earn let to a single tenant by the year. The
   denominator is the part that decides the answer, so it is deliberate.

     · It counts EVERY calendar month from the first rent received to the end
       of the last finished month — the months no guest came included, because
       a year-round tenant would have paid for those too. Averaging only the
       months that happened to earn would flatter short letting badly.
     · The month in progress is left out. It is only part spent, so it would
       always drag the average down. It still shows in the table, tagged.
     · Spending before the first rent arrived is setup cost, not the cost of
       running a let, so it sits outside the window as well.

   Returns null until at least one month has both earned and finished. */
const mkey = (d) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
const monthSpan = (a, b) => {                      // inclusive count of calendar months
  const [ay, am] = a.split('-').map(Number), [by, bm] = b.split('-').map(Number);
  return (by - ay) * 12 + (bm - am) + 1;
};

function monthlyAverage(byMonth, t){
  const earners = Object.keys(byMonth).filter(k => byMonth[k].in > 0).sort();
  if (!earners.length) return null;
  const firstKey = earners[0];
  const nowKey   = mkey(t);
  if (firstKey >= nowKey) return null;             // first income is this month; nothing has finished
  const prev    = new Date(t.getFullYear(), t.getMonth() - 1, 1);
  const lastKey = mkey(prev);
  const window  = Object.keys(byMonth).filter(k => k >= firstKey && k <= lastKey);
  const n     = monthSpan(firstKey, lastKey);      // elapsed months, empty ones counted
  const sIn   = window.reduce((s,k) => s + byMonth[k].in,  0);
  const sOut  = window.reduce((s,k) => s + byMonth[k].out, 0);
  const earned = window.filter(k => byMonth[k].in > 0);
  const best   = earned.reduce((a,k) => (!a || byMonth[k].in > byMonth[a].in) ? k : a, null);
  return {
    n, in: sIn / n, out: sOut / n, net: (sIn - sOut) / n, sIn, sOut,
    earned: earned.length, dry: n - earned.length,
    best: best ? {label: byMonth[best].label, in: byMonth[best].in} : null,
    from: byMonth[firstKey].label, to: monthName(prev), now: monthName(t), nowKey
  };
}

function viewMoney(){
  const t = today();
  const byMonth = {};
  const add = (d, key, amt) => {
    if (!d) return;
    const k = mkey(d);
    (byMonth[k] = byMonth[k] || {in:0,out:0,label:monthName(d)})[key] += amt;
  };
  DATA.payments.forEach(p => { if (isRent(p.type)) add(parseDate(p.date),'in',num(p.amount)); });
  DATA.expenses.forEach(e => add(parseDate(e.date),'out',num(e.amount)));
  const months = Object.keys(byMonth).sort().reverse();
  const totIn  = DATA.payments.filter(p=>isRent(p.type)).reduce((s,p)=>s+num(p.amount),0);
  const totOut = DATA.expenses.reduce((s,e)=>s+num(e.amount),0);
  const avg    = monthlyAverage(byMonth, t);
  const nowKey = mkey(t);

  const pay = DATA.payments.slice().sort((a,b)=>(parseDate(b.date)||0)-(parseDate(a.date)||0));
  const exp = DATA.expenses.slice().sort((a,b)=>(parseDate(b.date)||0)-(parseDate(a.date)||0));

  return `
    <div class="head"><h1>Income &amp; expenses</h1>
      <div class="rt"><span class="sub">all time</span><button id="refresh">↻ Refresh</button></div></div>
    <div class="tiles">
      <div class="tile good"><div class="k">Total received</div><div class="v">${money(totIn)}</div><div class="s">${DATA.payments.length} payments</div></div>
      <div class="tile"><div class="k">Total spent</div><div class="v">${money(totOut)}</div><div class="s">${DATA.expenses.length} expenses</div></div>
      <div class="tile ${totIn-totOut>=0?'good':'alert'}"><div class="k">Net</div><div class="v">${money(totIn-totOut)}</div></div>
      ${avg ? `
      <div class="tile"><div class="k">Average month in</div><div class="v">${money(avg.in)}</div>
        <div class="s">over ${avg.n} finished month${avg.n===1?'':'s'}${avg.dry?` · ${avg.dry} earned nothing`:''}</div></div>
      <div class="tile ${avg.net>=0?'good':'alert'}"><div class="k">Average month net</div><div class="v">${money(avg.net)}</div>
        <div class="s">after ${money(avg.out)} a month of costs</div></div>` : ''}
    </div>

    <div class="cols">
    <section><h2>By month</h2>
      <div class="card tblwrap"><table><thead><tr>
        <th>Month</th><th class="num">In</th><th class="num">Out</th><th class="num">Net</th>
      </tr></thead><tbody>
        ${months.map(k=>{const m=byMonth[k];const n=m.in-m.out;return `<tr><td>${esc(m.label)}${
            k===nowKey?'<span class="tag t-agent">still running</span>':''}</td>
          <td class="num">${m.in?money(m.in):'—'}</td><td class="num">${m.out?money(m.out):'—'}</td>
          <td class="num" style="font-weight:700;color:${n>=0?'var(--palm)':'var(--danger)'}">${money(n)}</td></tr>`}).join('')}
      </tbody>${avg ? `<tfoot><tr>
        <td>Average month<div class="s">${esc(avg.from)} to ${esc(avg.to)} · ${avg.n} month${avg.n===1?'':'s'}, empty ones counted</div></td>
        <td class="num">${money(avg.in)}</td><td class="num">${money(avg.out)}</td>
        <td class="num" style="color:${avg.net>=0?'var(--palm)':'var(--danger)'}">${money(avg.net)}</td>
      </tr></tfoot>` : ''}</table></div>
      ${avg ? `<p class="note">The average divides by <strong>every</strong> calendar month from the first rent received to the
        end of ${esc(avg.to)} — ${avg.n} month${avg.n===1?'':'s'}${avg.dry?`, the ${avg.dry} that earned nothing
        included, because a tenant on a yearly agreement would have paid for those too`:`, every one of which earned`}. ${esc(avg.now)} is still running, so it is listed above
        but kept out of the average.${avg.best?` Best single month so far: ${esc(avg.best.label)}, ${money(avg.best.in)}.`:''}
        <br>To weigh this against a long-term let, compare the <strong>net</strong> figure — a yearly tenant pays rent and
        carries their own cleaning, power and consumables, which is most of what the Out column is. And months are counted by
        the day money arrived, not the day of the stay, so advances land well ahead of the visit: the average is the figure
        that holds, a single month is not.</p>` : ''}
    </section>

    <section><h2>Payments in <span class="count">${pay.length}</span></h2>
      ${list(pay, p => {
        const b = DATA.bookingById?.[p.booking_id];
        return `<div class="row"><div>
          <div class="who">${b?esc(b.guest_name):esc(p.booking_id||'—')}
            <span class="tag ${isRent(p.type)?'t-direct':'t-agent'}">${esc(p.type||'—')}</span></div>
          <div class="meta">${shortDate(parseDate(p.date))}${p.mode_of_pay?' · '+esc(p.mode_of_pay):''}${p.booking_id?' · '+esc(p.booking_id):''}</div>
        </div><div class="amt">${money(num(p.amount))}</div></div>`;
      }, 'No payments recorded yet.')}</section>
    </div>

    <section><h2>Expenses out <span class="count">${exp.length}</span></h2>
      <div class="filters">
        <input id="qe" placeholder="Search expense, person, booking…">
        <select id="fecat"><option value="">All categories</option>${
          [...new Set(exp.map(e=>e.category).filter(Boolean))].sort().map(c=>`<option>${esc(c)}</option>`).join('')}</select>
        <span class="ftot" id="etot"></span>
      </div>
      <div class="card" id="elist">${exp.length ? exp.map(e => `<div class="row"
        data-s="${esc((e.item+' '+e.category+' '+e.person_responsible+' '+e.booking_id).toLowerCase())}"
        data-cat="${esc(e.category)}" data-amt="${num(e.amount)}"><div>
        <div class="who">${esc(e.item || e.category || 'Expense')}
          ${e.category?`<span class="tag ${String(e.category).toLowerCase()==='inventory'?'t-inv':'t-agent'}">${esc(e.category)}</span>`:''}</div>
        <div class="meta">${shortDate(parseDate(e.date))}${e.person_responsible?' · '+esc(e.person_responsible):''}${e.booking_id?' · charged to '+esc(e.booking_id):''}${String(e.bill_present).toLowerCase()==='yes'?' · 🧾 bill':''}</div>
      </div><div class="amt">${money(num(e.amount))}</div></div>`).join('') : '<div class="empty">No expenses recorded yet.</div>'}</div>
    </section>`;
}

function viewInventory(){
  const inv = DATA.inventory || [];
  const cats = [...new Set(inv.map(i=>i.category).filter(Boolean))];
  const value = inv.reduce((s,i)=>s+num(i.cost_rs),0);
  return `
    <div class="head"><h1>Inventory</h1>
      <div class="rt"><span class="sub">${inv.length} line${inv.length===1?'':'s'}</span><button id="refresh">↻ Refresh</button></div></div>
    <div class="tiles">
      <div class="tile"><div class="k">Recorded lines</div><div class="v">${inv.length}</div></div>
      <div class="tile"><div class="k">Categories</div><div class="v">${cats.length}</div></div>
      <div class="tile"><div class="k">Cost recorded</div><div class="v">${money(value)}</div><div class="s">where known</div></div>
    </div>
    <div class="filters">
      <input id="qi" placeholder="Search item, location, details…">
      <select id="fcat"><option value="">All categories</option>${cats.map(c=>`<option>${esc(c)}</option>`).join('')}</select>
    </div>
    <div class="card tblwrap">
      <table><thead><tr>
        <th>Item</th><th>Category</th><th class="num">Qty</th><th>Location</th><th>Details</th><th class="num">Cost</th>
      </tr></thead><tbody id="itbody">
        ${inv.map(i=>`<tr data-s="${esc((i.item+' '+i.location+' '+i.details).toLowerCase())}" data-cat="${esc(i.category)}">
          <td><strong>${esc(i.item)}</strong>${i.notes?`<div class="meta" style="font-size:.72rem">${esc(i.notes)}</div>`:''}</td>
          <td>${esc(i.category)}</td><td class="num">${esc(i.qty)}</td>
          <td>${esc(i.location)}</td><td>${esc(i.details)}</td>
          <td class="num">${num(i.cost_rs)?money(num(i.cost_rs)):'—'}</td></tr>`).join('')}
      </tbody></table>
    </div>
    ${inv.length?'':'<p class="note">The Inventory tab in the sheet is still being filled in.</p>'}`;
}

/* ---------- enquiries, as a picture ----------
   Three questions this screen answers at a glance: what is still open and whose
   move is it, how many enquiries actually turn into bookings, and how that has
   moved month by month. */

const enqTag = (st) => {
  const cls = st === 'won' ? 't-won' : st === 'lost' ? 't-lost' : st === 'merged' ? 't-agent' : 't-open';
  return `<span class="tag ${cls}">${st}</span>`;
};

/* one open enquiry: a row that folds open to the full note */
function enqCard(e){
  const d = e._silent;
  // red once a reply is owed and days have passed, or once a live lead has gone quiet
  const heat = (e._ourMove && d !== null && d >= 3) || (e._stale && d >= 14) ? 'hot'
             : e._todo ? 'warm' : '';
  return `<details class="enq ${heat}" id="enqf-${esc(e.enquiry_id)}" ${isOpen('enqf-'+e.enquiry_id,false)?'open':''}>
    <summary>
      <div>
        <div class="who">${esc(e.name) || '(no name given)'}
          ${srcTag(e.channel)}
          ${e._ourMove ? '<span class="ball you">reply owed</span>'
            : e._stale ? '<span class="ball you">gone quiet</span>'
            : '<span class="ball them">waiting on guest</span>'}</div>
        <div class="meta">${esc(e.enquiry_id)} · ${esc(e.dates_asked) || 'no dates given'}${e.unit?' · '+esc(e.unit):''}${e.members?' · '+esc(e.members)+' pax':''}</div>
        <div class="meta">${esc(e.outcome)}${e._quoted?' · quoted '+money(e._quoted):' · never quoted'}</div>
      </div>
      <div class="silent ${d !== null && d >= 3 ? 'bad' : ''}">
        ${d === null ? '—' : d === 0 ? 'today' : d + ' day' + (d===1?'':'s')}
        <small>${d === null ? 'no last contact' : 'since last word'}</small>
      </div>
    </summary>
    <div class="body"><div class="story">${emphasise(esc(e.notes)) || '<span class="empty">No notes.</span>'}</div></div>
  </details>`;
}

/* a won enquiry points at the booking it became, and clicking opens it */
const enqWonRow = (e) => `<div class="row" ${e._booking?`data-bid="${esc(e._booking.booking_id)}"`:''}>
  <div>
    <div class="who">${esc(e.name) || '(no name given)'}${srcTag(e.channel)}${enqTag(e._state)}</div>
    <div class="meta">${esc(e.enquiry_id)}${e.booking_id?' → <strong>'+esc(e.booking_id)+'</strong>':''} · ${esc(e.dates_asked)}</div>
    <div class="meta">asked ${fmtDate(e._in)}${e._last?' · closed '+fmtDate(e._last):''}</div>
  </div>
  <div class="amt">${e._value ? money(e._value) : '—'}</div>
</div>`;

function viewEnquiries(){
  const all = (DATA.enquiries || []).slice();
  const head = (sub) => `<div class="head"><h1>Enquiries</h1>
      <div class="rt"><span class="sub">${sub}</span><button id="refresh">↻ Refresh</button></div></div>`;

  if (!all.length) return head('not loaded') + `<div class="card"><div class="empty">
    No Enquiries tab found in the sheet, or it is empty. Once rows are added there,
    this screen fills in by itself.</div></div>`;

  const of = (st) => all.filter(e => e._state === st);
  const open = of('open'), won = of('won'), lost = of('lost'), merged = of('merged');
  const n = all.length;
  const closed = won.length + lost.length;
  const rate = closed ? Math.round(won.length / closed * 100) : 0;

  // one booking can come from several enquiries (merged), so count booking ids once
  const wonIds = [...new Set(won.concat(merged).map(e => String(e.booking_id||'').trim()).filter(Boolean))];
  const wonValue = wonIds.reduce((s,id) => s + (DATA.bookingById[id]?._total || 0), 0);
  const lostValue = lost.reduce((s,e) => s + e._quoted, 0);
  const openValue = open.reduce((s,e) => s + e._quoted, 0);
  const mine   = open.filter(e =>  e._todo).sort((a,b) => (b._silent??-1) - (a._silent??-1));
  const theirs = open.filter(e => !e._todo).sort((a,b) => (b._silent??-1) - (a._silent??-1));

  // pipeline bar: each segment is as wide as its share of all enquiries
  const pct = (c) => n ? (c / n * 100) : 0;
  const seg = (cls, c, label) => c ? `<div class="${cls}" style="flex:0 0 ${pct(c).toFixed(2)}%" title="${label}: ${c}">${pct(c) > 7 ? c : ''}</div>` : '';

  // month by month, newest last, only months that actually have enquiries
  const months = {};
  all.forEach(e => {
    if (!e._in) return;
    const k = e._in.getFullYear() + '-' + String(e._in.getMonth()+1).padStart(2,'0');
    (months[k] = months[k] || {won:0, lost:0, open:0, label:e._in.toLocaleDateString('en-IN',{month:'short'})});
    const b = e._state === 'merged' ? 'won' : e._state;
    months[k][b]++;
  });
  const keys = Object.keys(months).sort().slice(-8);
  const peak = Math.max(1, ...keys.map(k => months[k].won + months[k].lost + months[k].open));
  const bars = keys.map(k => {
    const m = months[k], tot = m.won + m.lost + m.open;
    const h = (c) => c ? `<div class="sg s-${c[0]}" style="flex:0 0 ${(c[1]/peak*100).toFixed(2)}%"></div>` : '';
    return `<div class="b" title="${m.label}: ${tot} enquiries, ${m.won} won">
      <div class="tot">${tot}</div>
      <div class="stack">${h(['open',m.open])}${h(['lost',m.lost])}${h(['won',m.won])}</div>
      <div class="lab">${m.label}</div></div>`;
  }).join('');

  return head(`${n} in total`) + `
    <div class="tiles">
      <div class="tile ${mine.length?'alert':'good'}"><div class="k">Needs action</div><div class="v">${mine.length}</div>
        <div class="s">${open.filter(e=>e._ourMove).length} reply owed · ${open.filter(e=>e._stale).length} gone quiet</div></div>
      <div class="tile"><div class="k">Still open</div><div class="v">${open.length}</div>
        <div class="s">${openValue?money(openValue)+' quoted':'nothing quoted yet'}</div></div>
      <div class="tile good"><div class="k">Converted</div><div class="v">${rate}%</div>
        <div class="s">${won.length} won of ${closed} closed${merged.length?' · '+merged.length+' merged':''}</div></div>
      <div class="tile"><div class="k">Value won</div><div class="v">${money(wonValue)}</div>
        <div class="s">${wonIds.length} booking${wonIds.length===1?'':'s'} · ${money(lostValue)} lost</div></div>
    </div>

    <section>
      <h2>The pipeline <span class="count">${n}</span></h2>
      <div class="pipe">
        ${seg('p-open',   open.length,   'Open')}
        ${seg('p-won',    won.length,    'Won')}
        ${seg('p-merged', merged.length, 'Merged')}
        ${seg('p-lost',   lost.length,   'Lost')}
      </div>
      <div class="legend">
        <span><i class="p-open"></i>Open <b>${open.length}</b></span>
        <span><i class="p-won"></i>Won <b>${won.length}</b></span>
        ${merged.length?`<span><i class="p-merged"></i>Merged into another booking <b>${merged.length}</b></span>`:''}
        <span><i class="p-lost"></i>Lost <b>${lost.length}</b></span>
      </div>
    </section>

    <div class="cols wide-left">
      <section>
        <h2>Needs action <span class="count">${mine.length}</span></h2>
        ${mine.length ? mine.map(enqCard).join('')
          : '<div class="card"><div class="empty">Nothing owing a reply or gone quiet. 🎉</div></div>'}
        ${theirs.length ? `<h2 style="margin-top:18px">Open, ball with the guest <span class="count">${theirs.length}</span></h2>
          ${theirs.map(enqCard).join('')}` : ''}
      </section>
      <div>
        <section>
          <h2>Enquiries by month</h2>
          <div class="card" style="padding:14px 16px">
            <div class="bars">${bars || '<div class="empty">No dated enquiries yet.</div>'}</div>
            <div class="legend" style="margin-top:4px">
              <span><i class="s-won"></i>Won</span><span><i class="s-lost"></i>Lost</span><span><i class="s-open"></i>Still open</span>
            </div>
          </div>
        </section>
        <section>
          <h2>Won <span class="count">${won.length + merged.length}</span></h2>
          ${list(won.concat(merged).sort((a,b)=>(b._in||0)-(a._in||0)), enqWonRow, 'Nothing won yet.')}
        </section>
        ${lost.length?`<section><h2>Lost <span class="count">${lost.length}</span></h2>
          ${list(lost.sort((a,b)=>(b._in||0)-(a._in||0)), enqWonRow, '')}</section>`:''}
      </div>
    </div>

    <section>
      <h2>Every enquiry <span class="count">${n}</span></h2>
      <div class="filters">
        <input id="qn" placeholder="Search name, ID, dates, unit, notes…">
        <select id="fout"><option value="">All outcomes</option>
          <option value="open">Open</option><option value="won">Won</option>
          <option value="merged">Merged</option><option value="lost">Lost</option></select>
        <select id="fch"><option value="">All channels</option>
          ${[...new Set(all.map(e=>e.channel).filter(Boolean))].map(c=>`<option>${esc(c)}</option>`).join('')}</select>
      </div>
      <div class="card tblwrap">
        <table><thead><tr>
          <th>ID</th><th>Asked</th><th>Name</th><th>Channel</th><th>Dates</th><th>Unit</th>
          <th class="num">Pax</th><th class="num">Quoted</th><th>Outcome</th><th>Booking</th><th class="num">Silent</th>
        </tr></thead><tbody id="ntbody">${all.slice().sort((a,b)=>(b._in||0)-(a._in||0)).map(e=>`
          <tr data-s="${esc(((e.name||'')+' '+e.enquiry_id+' '+(e.dates_asked||'')+' '+(e.unit||'')+' '+(e.contact||'')+' '+(e.notes||'')).toLowerCase())}"
              data-out="${e._state}" data-ch="${esc(e.channel)}" ${e._booking?`data-bid="${esc(e._booking.booking_id)}"`:''}>
            <td>${esc(e.enquiry_id)}</td><td>${shortDate(e._in)}</td>
            <td>${esc(e.name)||'—'}</td><td>${esc(e.channel)}</td>
            <td>${esc(e.dates_asked)||'—'}</td><td>${esc(e.unit)||'—'}</td>
            <td class="num">${esc(e.members)||'—'}</td>
            <td class="num">${e._quoted?money(e._quoted):'—'}</td>
            <td>${enqTag(e._state)}</td><td>${esc(e.booking_id)||'—'}</td>
            <td class="num" ${e._silent!==null&&e._silent>=3?'style="color:var(--danger);font-weight:700"':''}>${e._silent===null?'—':e._silent}</td>
          </tr>`).join('')}
        </tbody></table>
      </div>
    </section>`;
}

/* ---------- occupancy ----------
   How much of the time is the house actually let, and what does an empty house
   still cost? The calendar is one square per day; the electricity table sets each
   bi-monthly bill against the nights that were occupied inside it. */

const UNIT_CLASS = (u) => {
  const k = String(u || '').toLowerCase();
  if (k.includes('villa')) return 'u-villa';
  if (k.includes('ground')) return 'u-ground';
  if (k.includes('upper') || k.includes('first')) return 'u-upper';
  return 'u-multi';
};
const dayKey = (d) => d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
const isLive = (b) => !/^(cancelled|enquiry)/i.test(b._status);

/* every day the house was (or will be) occupied -> the units let that day.
   A day booking has in === out: no nights, but the house is still in use, so the
   day itself counts as occupied. */
function occupiedDays(){
  const map = {};
  DATA.bookings.filter(b => isLive(b) && b._in).forEach(b => {
    const nights = nightsOf(b);
    const last = nights > 0 ? nights : 1;          // day booking -> the one day
    for (let i = 0; i < last; i++){
      const d = new Date(b._in); d.setDate(d.getDate() + i);
      (map[dayKey(d)] = map[dayKey(d)] || []).push(b);
    }
  });
  return map;
}

function viewOccupancy(){
  const t = today();
  const live = DATA.bookings.filter(isLive);
  const days = occupiedDays();
  const keys = Object.keys(days);
  if (!keys.length) return `<div class="head"><h1>Occupancy</h1></div>
    <div class="card"><div class="empty">No bookings with dates yet.</div></div>`;

  /* period tiles */
  const inP = live.filter(b => inPeriod(b._in));
  const nightsP = Object.entries(days).filter(([k]) => inPeriod(parseDate(k))).length;
  const guestNights = inP.reduce((s,b) => s + num(b.guests) * Math.max(1, nightsOf(b)), 0);
  const revP = inP.reduce((s,b) => s + b._total, 0);
  const span = PERIOD === 'month' ? new Date(t.getFullYear(), t.getMonth()+1, 0).getDate()
             : PERIOD === 'year'  ? 365
             : Math.max(1, Math.round((Math.max(...keys.map(k=>+parseDate(k))) - Math.min(...keys.map(k=>+parseDate(k))))/86400000) + 1);
  const occPct = Math.round(nightsP / span * 100);

  /* calendar: every month between the first and last occupied day */
  const all = keys.map(parseDate).sort((a,b)=>a-b);
  const first = new Date(all[0].getFullYear(), all[0].getMonth(), 1);
  const lastD = all[all.length-1];
  const rows = [];
  for (let m = new Date(first); m <= lastD; m.setMonth(m.getMonth()+1)){
    const y = m.getFullYear(), mo = m.getMonth();
    const dim = new Date(y, mo+1, 0).getDate();
    let count = 0;
    let cells = '';
    for (let d = 1; d <= dim; d++){
      const dt = new Date(y, mo, d);
      const bs = days[dayKey(dt)];
      if (bs) count++;
      const cls = !bs ? '' : bs.length > 1 ? 'u-multi' : UNIT_CLASS(bs[0].unit);
      const title = bs ? `${d} ${m.toLocaleDateString('en-IN',{month:'short'})} — ${bs.map(b=>b.guest_name+' ('+b.unit+')').join(', ')}`
                       : `${d} ${m.toLocaleDateString('en-IN',{month:'short'})} — empty`;
      cells += `<i class="${cls} ${dt < t ? 'pastday':''}" title="${esc(title)}"></i>`;
    }
    rows.push(`<div class="mrow"><span class="mlab">${m.toLocaleDateString('en-IN',{month:'short',year:'2-digit'})}</span>
      <div class="days">${cells}</div><span class="mct ${count?'':'zero'}">${count||'·'}</span></div>`);
  }

  /* electricity: each bi-monthly bill against the nights inside its window */
  const bills = (DATA.expenses || [])
    .filter(e => /electric|kseb/i.test(String(e.category) + ' ' + String(e.item)))
    .map(e => ({ d: parseDate(e.date), amt: num(e.amount), item: e.item }))
    .filter(b => b.d && b.amt).sort((a,b) => a.d - b.d);
  const BI = 61;                                   // KSEB reads roughly every two months
  /* Each bill covers the stretch since the one before it. That beats assuming a
     fixed 61 days, because the gap between bills is real data; only the very
     first bill has to fall back to the nominal two months. */
  const billRows = bills.map((b, i) => {
    const prev = bills[i-1];
    let from;
    if (prev) from = new Date(prev.d);
    else { from = new Date(b.d); from.setDate(from.getDate() - BI); }
    const nights = Object.entries(days).filter(([k]) => { const d = parseDate(k); return d >= from && d < b.d; });
    const gn = [...new Set(nights.flatMap(([,bs]) => bs))]
      .reduce((s,x) => s + num(x.guests) * Math.max(1, nightsOf(x)), 0);
    return { ...b, from, n: nights.length, gn };
  });
  const base = billRows.length ? Math.min(...billRows.map(r => r.amt)) : 0;   // the quietest bill ~ the empty-house load

  /* ---------- the average month ----------
     The twin of the figure on Money, and the half that explains it: income
     says what the house earned, this says how much of the time it was earning.
     A long-term tenancy sits at 100% by definition, so the gap here is the
     gap short letting has to make up on rate.

     Same window rule as Money — every calendar month from the first occupied
     day to the end of the last finished month, empty months included, the
     month in progress left out. Future months are excluded outright: January
     is half sold today and would drag an average it has not finished earning.

     Nights and guest-nights are counted on the day they fell, so a stay across
     a month end splits between the two months. The rows above group a whole
     booking under its check-in month, so a straddling booking makes the
     average differ from the column — that is the average being right. */
  let occAvg = null;
  {
    const nightsIn = {}, gnIn = {};
    Object.entries(days).forEach(([k, bs]) => {
      const m = k.slice(0, 7);
      nightsIn[m] = (nightsIn[m] || 0) + 1;
      gnIn[m] = (gnIn[m] || 0) + bs.reduce((x, b) => x + num(b.guests), 0);
    });
    const firstKey = Object.keys(nightsIn).sort()[0];
    const prev     = new Date(t.getFullYear(), t.getMonth() - 1, 1);
    const lastKey  = mkey(prev);
    if (firstKey && firstKey <= lastKey){
      const n  = monthSpan(firstKey, lastKey);
      const fy = +firstKey.slice(0, 4), fmi = +firstKey.slice(5, 7) - 1;
      let winDays = 0;
      for (let i = 0; i < n; i++) winDays += new Date(fy, fmi + i + 1, 0).getDate();
      const keep   = (k) => k >= firstKey && k <= lastKey;
      const nights = Object.keys(nightsIn).filter(keep).reduce((x, k) => x + nightsIn[k], 0);
      const gn     = Object.keys(gnIn).filter(keep).reduce((x, k) => x + gnIn[k], 0);
      const inWin  = live.filter(b => b._in && keep(mkey(b._in)));
      const rev    = inWin.reduce((x, b) => x + b._total, 0);
      const dry    = n - Object.keys(nightsIn).filter(keep).length;
      occAvg = {
        n, winDays, dry,
        nights: nights / n, gn: gn / n, bk: inWin.length / n, rev: rev / n,
        pct: Math.round(nights / winDays * 100),
        from: monthName(new Date(fy, fmi, 1)), to: monthName(prev), now: monthName(t)
      };
    }
  }

  return `
    <div class="head"><h1>Occupancy</h1>
      <div class="rt">${segHTML()}<button id="refresh">↻ Refresh</button></div></div>
    <div class="tiles">
      <div class="tile"><div class="k">Nights occupied</div><div class="v">${nightsP}</div><div class="s">${periodSub()}</div></div>
      <div class="tile ${occPct<20?'alert':'good'}"><div class="k">Occupancy</div><div class="v">${occPct}%</div><div class="s">of ${span} day${span===1?'':'s'}</div></div>
      <div class="tile"><div class="k">Guest-nights</div><div class="v">${guestNights}</div><div class="s">${inP.length} booking${inP.length===1?'':'s'}</div></div>
      <div class="tile"><div class="k">Per occupied night</div><div class="v">${nightsP?money(revP/nightsP):'—'}</div><div class="s">${money(revP)} agreed ${periodWord()}</div></div>
    </div>

    <section>
      <h2>Every day of the year</h2>
      <div class="card" style="padding:14px 16px">
        <div class="calwrap"><div class="cal">${rows.join('')}</div></div>
        <div class="legend">
          <span><i class="u-villa"></i>Full villa</span>
          <span><i class="u-ground"></i>Ground floor</span>
          <span><i class="u-upper"></i>Upper Castle</span>
          <span><i class="u-multi"></i>More than one unit</span>
          <span style="color:var(--mut)">pale = empty · faded = already past</span>
        </div>
      </div>
    </section>

    <section>
      <h2>What the empty house costs <span class="count">${billRows.length} bill${billRows.length===1?'':'s'}</span></h2>
      <div class="card tblwrap">
        <table><thead><tr>
          <th>Bill paid</th><th>Period assumed</th><th class="num">Amount</th>
          <th class="num">Nights occupied</th><th class="num">Guest-nights</th>
          <th class="num">Above baseline</th><th class="num">Per occupied night</th>
        </tr></thead><tbody>
        ${billRows.length ? billRows.slice().reverse().map(r => {
          const over = r.amt - base;
          return `<tr>
            <td>${fmtDate(r.d)}</td>
            <td>${shortDate(r.from)} → ${shortDate(r.d)}</td>
            <td class="num">${money(r.amt)}</td>
            <td class="num" ${r.n?'':'style="color:var(--danger);font-weight:700"'}>${r.n}</td>
            <td class="num">${r.gn || '—'}</td>
            <td class="num">${over > 0 ? money(over) : '—'}</td>
            <td class="num">${r.n && over > 0 ? money(over / r.n) : '—'}</td>
          </tr>`; }).join('')
        : '<tr><td colspan="7" class="empty">No electricity bills recorded in Expenses yet.</td></tr>'}
        </tbody></table>
      </div>
      ${billRows.length ? `<p class="note">⚠️ Estimates, not measurements. Each period runs from the previous bill to
        this one (the first falls back to ${BI} days), and bills are dated when they were paid — KSEB's actual meter
        read dates may differ by a few days, which moves a booking in or out of a period.
        "Baseline" is the cheapest bill on record (${money(base)}), taken as what the house draws standing empty;
        everything above it is treated as the guests' share. The Meter Readings tab is empty, so none of this is
        measured. Two readings per booking would replace this whole table with fact.</p>` : ''}
    </section>

    <section>
      <h2>Booked nights, month by month</h2>
      <div class="card tblwrap">
        <table><thead><tr><th>Month</th><th class="num">Nights</th><th class="num">Bookings</th>
          <th class="num">Guest-nights</th><th class="num">Agreed</th></tr></thead><tbody>
        ${(() => {
          const byM = {};
          live.filter(b=>b._in).forEach(b => {
            const k = b._in.getFullYear()+'-'+String(b._in.getMonth()+1).padStart(2,'0');
            (byM[k] = byM[k] || {n:0,gn:0,rev:0,d:b._in});
            byM[k].n += Math.max(1, nightsOf(b));
            byM[k].gn += num(b.guests) * Math.max(1, nightsOf(b));
            byM[k].rev += b._total;
          });
          return Object.keys(byM).sort().reverse().map(k => {
            const m = byM[k];
            return `<tr><td>${monthName(m.d)}</td><td class="num">${m.n}</td>
              <td class="num">${live.filter(b=>b._in&&dayKey(b._in).startsWith(k)).length}</td>
              <td class="num">${m.gn||'—'}</td><td class="num">${m.rev?money(m.rev):'—'}</td></tr>`;
          }).join('');
        })()}
        </tbody>${occAvg ? `<tfoot><tr>
          <td>Average month<div class="s">${esc(occAvg.from)} to ${esc(occAvg.to)} · ${occAvg.n} month${occAvg.n===1?'':'s'}, empty ones counted</div></td>
          <td class="num">${occAvg.nights.toFixed(1)}<div class="s">${occAvg.pct}% full</div></td>
          <td class="num">${occAvg.bk.toFixed(1)}</td>
          <td class="num">${occAvg.gn ? occAvg.gn.toFixed(1) : '—'}</td>
          <td class="num">${occAvg.rev ? money(occAvg.rev) : '—'}</td>
        </tr></tfoot>` : ''}</table>
      </div>
      <p class="note">Cancelled bookings are left out. A day booking counts as one occupied day and no nights.</p>
      ${occAvg ? `<p class="note">The average runs over <strong>every</strong> calendar month from the first occupied day to the
        end of ${esc(occAvg.to)} — ${occAvg.n} month${occAvg.n===1?'':'s'}, ${occAvg.winDays} days${occAvg.dry?`, the ${occAvg.dry} month${occAvg.dry===1?'':'s'} with nobody in the house included`:''}.
        ${esc(occAvg.now)} is still running and anything later is still selling, so both are left out — they are listed above but
        not averaged.
        <br><strong>${occAvg.pct}% full is the number to hold against a long-term let</strong>, which is 100% by definition. Short letting
        has to win that gap back on rate: at ${occAvg.pct}% occupancy the nightly rate has to beat a tenant's rate by roughly
        ${(100/Math.max(1,occAvg.pct)).toFixed(1)}× just to draw level, before any of the cleaning, power and consumables on the Money tab.
        <br>Nights and guest-nights are counted on the day they fell; the rows above put a whole booking under its check-in
        month. Inside the window that only shifts nights between months, but a stay running past the end of ${esc(occAvg.to)}
        counts only as far as that date, so the average can read lower than adding the column up. Bookings and agreed are
        counted in the check-in month, exactly as the rows are.</p>` : ''}
    </section>`;
}

/* ---------- nav + wiring ---------- */
const VIEWS = [
  {id:'summary',   ic:'📊', label:'Summary',  fn:viewSummary},
  {id:'bookings',  ic:'📅', label:'Bookings', fn:viewBookings},
  {id:'enquiries', ic:'📨', label:'Enquiries',fn:viewEnquiries},
  {id:'occupancy', ic:'🏠', label:'Occupancy',fn:viewOccupancy},
  {id:'money',     ic:'💰', label:'Money',    fn:viewMoney},
  {id:'inventory', ic:'📦', label:'Inventory',fn:viewInventory}
];

function buildNav(){
  const due = DATA ? DATA.bookings.filter(b=>b._due>0&&b._total>0).length : 0;
  const ask = enqNeedingReply();
  const pillFor = (id) => id==='summary' ? due : id==='enquiries' ? ask : 0;
  $('nav').innerHTML = VIEWS.map(v => `<button data-v="${v.id}" class="${v.id===VIEW?'on':''}">
      <span class="ic">${v.ic}</span><span>${v.label}</span>
      ${pillFor(v.id)?`<span class="pill">${pillFor(v.id)}</span>`:''}</button>`).join('');
  $('nav').querySelectorAll('button').forEach(b => b.onclick = () => goView(b.dataset.v));
}

function render(){
  if (!DATA) return;
  if (DETAIL){
    const b = DATA.bookingById[DETAIL];
    if (b){ $('view').innerHTML = viewBookingDetail(b); return; }
    DETAIL = null;                       // id in the URL no longer exists
  }
  $('view').innerHTML = (VIEWS.find(v=>v.id===VIEW) || VIEWS[0]).fn();
  wireFilters();
}

/* ---------- one booking at a time, addressable ----------
   The open booking lives in the hash, so the browser back button works, a
   booking can be bookmarked, and a refresh comes back to the same place. */
const hashId = () => { const m = location.hash.match(/^#booking\/(.+)$/); return m ? decodeURIComponent(m[1]) : null; };

function openBooking(id){
  if (!DATA?.bookingById?.[id]) return;
  DETAIL = id;
  location.hash = '#booking/' + encodeURIComponent(id);   // hashchange then sees no change
  render();
  window.scrollTo(0,0);
}
/* Leaving a booking, by the Back button or by picking anything in the nav.
   render() hands the screen to the detail view whenever DETAIL is set, so a nav
   click that only changed VIEW used to appear to do nothing at all. */
function goView(id){
  VIEW = id;
  DETAIL = null;
  // replace rather than back(): a booking opened from a bookmark has nothing behind it
  if (location.hash) history.replaceState('', '', location.pathname + location.search);
  buildNav();
  render();
  window.scrollTo(0,0);
}
const closeBooking = () => goView(VIEW);
addEventListener('hashchange', () => {
  const id = hashId();
  if (id === DETAIL) return;
  DETAIL = id;
  render();
  window.scrollTo(0,0);
});

function wireFilters(){
  const filter = (inputId, bodyId, selIds) => {
    const inp = $(inputId); if (!inp) return;
    const apply = () => {
      const q = inp.value.trim().toLowerCase();
      const sels = selIds.map(s => [s.attr, ($(s.id)?.value || '').toLowerCase()]);
      $(bodyId).querySelectorAll('tr').forEach(tr => {
        const okQ = !q || tr.dataset.s.includes(q);
        const okS = sels.every(([attr,val]) => !val || (tr.dataset[attr]||'').toLowerCase() === val);
        tr.style.display = (okQ && okS) ? '' : 'none';
      });
    };
    inp.oninput = apply;
    selIds.forEach(s => { const el = $(s.id); if (el) el.onchange = apply; });
  };
  // card lists (expenses): search + category, with a live total of what is shown
  (function(){
    const inp=$('qe'), sel=$('fecat'), listEl=$('elist'), tot=$('etot');
    if (!listEl) return;
    const apply = () => {
      const q=(inp?.value||'').trim().toLowerCase(), c=(sel?.value||'').toLowerCase();
      let n=0, sum=0;
      listEl.querySelectorAll('.row').forEach(r => {
        const ok = (!q || (r.dataset.s||'').includes(q)) &&
                   (!c || (r.dataset.cat||'').toLowerCase() === c);
        r.style.display = ok ? '' : 'none';
        if (ok) { n++; sum += Number(r.dataset.amt||0); }
      });
      if (tot) tot.innerHTML = `${money(sum)} <span>across ${n} item${n===1?'':'s'}</span>`;
    };
    if (inp) inp.oninput = apply;
    if (sel) sel.onchange = apply;
    apply();
  })();

  document.querySelectorAll('.seg button').forEach(b => b.onclick = () => {
    PERIOD = b.dataset.p; render();
  });
  filter('q','btbody',[{id:'fsrc',attr:'src'},{id:'fst',attr:'st'}]);
  filter('qi','itbody',[{id:'fcat',attr:'cat'}]);
  filter('qn','ntbody',[{id:'fout',attr:'out'},{id:'fch',attr:'ch'}]);
}

/* ---------- boot ---------- */
$('signin').onclick = () => {
  if (!window.google?.accounts?.oauth2) { $('gate-note').textContent = 'Google sign-in is still loading — try again in a moment.'; return; }
  signIn();
};

(function boot(){
  const cached = cachedToken();
  if (cached) { TOKEN = cached; enter(); return; }       // refresh: straight back in
  // otherwise wait for the Google library, then try without showing a popup
  let tries = 0;
  const t = setInterval(() => {
    if (window.google?.accounts?.oauth2) { clearInterval(t); signInSilently(); }
    else if (++tries > 40) clearInterval(t);             // ~8s, give up quietly
  }, 200);
})();
document.addEventListener('toggle', e => {
  if (e.target.tagName === 'DETAILS' && e.target.id) setFold(e.target.id, e.target.open);
}, true);

document.addEventListener('click', e => {
  if (e.target.id === 'refresh') return load();
  if (e.target.id === 'back')    return closeBooking();
  // a row opens its booking - unless the click was on a link inside it
  if (e.target.closest('a')) return;
  const el = e.target.closest('[data-bid]');
  if (el) openBooking(el.dataset.bid);
});
