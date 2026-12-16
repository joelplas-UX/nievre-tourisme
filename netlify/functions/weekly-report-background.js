/**
 * weekly-report-background.js
 * Wekelijks rapport per e-mail: hoeveel evenementen en activiteiten er zijn
 * geïmporteerd, per bron, en een alarm voor bronnen die vastlopen.
 *
 * Alarmen:
 *  - ❌ geen run in de afgelopen 8 dagen (functie start niet / crasht vóór loggen)
 *  - ❌ laatste run eindigde met een fout
 *  - ⚠️ fouten tijdens de run
 *  - ⚠️ 3 weken op rij 0 nieuwe items (bron levert niets meer op)
 *
 * Env: RESEND_API_KEY, REPORT_EMAIL (valt terug op VITE_ADMIN_EMAIL)
 * Trigger: cron donderdag 08:30 UTC (na alle syncs) of handmatig met
 *          x-admin-trigger: 1. Met ?dryRun=1 wordt niets verstuurd en komt
 *          de HTML terug.
 */

import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';

if (!getApps().length) {
  initializeApp({
    credential: cert({
      projectId:   process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey:  process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    }),
  });
}
const db = getFirestore();
const data = db.collection('morvan').doc('data');

const FROM = 'Nièvre & Morvan rapport <nieuwsbrief@nievremorvan.com>';
const DAY = 86400000;

// Geplande bronnen die elke week moeten draaien.
// match: welke scrape_runs.source-waarden bij deze bron horen.
const EVENT_SOURCES = [
  { key: 'scraper',     label: 'Algemene scraper (scrape_sources)', match: s => !s || s.startsWith('scraper') },
  { key: 'fas',         label: 'FAS-toerismesites',  match: s => s === 'fas' },
  { key: 'koikispass',  label: 'Koikispass',         match: s => s === 'koikispass' },
  { key: 'bourgondie',  label: 'Bourgondië Toerist', match: s => s === 'bourgondie' },
  { key: 'lacharite',   label: 'La Charité-sur-Loire', match: s => s === 'lacharite' },
  { key: 'culturenevers', label: 'Culture Nevers',   match: s => s === 'culture_nevers' },
  { key: 'openagenda',  label: 'OpenAgenda',         match: s => s === 'openagenda' },
];
// Events per bron tellen op basis van het event-document
const EVENT_SOURCE_OF_DOC = (id, e) => {
  if (id.startsWith('fas_') || (e.source || '').startsWith('fas_')) return 'fas';
  if (id.startsWith('koiki_')) return 'koikispass';
  if (id.startsWith('oag_') || e.source === 'openagenda') return 'openagenda';
  if (e.source === 'bourgondie') return 'bourgondie';
  if (e.source === 'lacharite') return 'lacharite';
  if (e.source === 'culture_nevers') return 'culturenevers';
  if (e.source === 'lejdc' || e.sourceName === 'Le Journal du Centre') return 'lejdc';
  if (e.sourceName === 'Handmatige import') return 'handmatig';
  return 'scraper';
};

// ── Run-documenten normaliseren (functies loggen verschillende velden) ──
function toDate(v) {
  if (!v) return null;
  if (v.toDate) return v.toDate();
  const d = new Date(v);
  return isNaN(d) ? null : d;
}
function normalizeRun(x) {
  const errs = Array.isArray(x.errors) ? x.errors.length : (typeof x.errors === 'number' ? x.errors : 0);
  return {
    source: x.source || null,
    at: toDate(x.createdAt) || toDate(x.timestamp),
    saved: x.savedCount ?? x.eventsAdded ?? x.added ?? 0,
    errorCount: (x.errorCount ?? errs) + (x.error ? 1 : 0),
    fatal: x.error || null,
    firstError: x.error || (Array.isArray(x.errors) ? x.errors[0] : null) || null,
  };
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function fmtDate(d) {
  return d ? d.toLocaleString('nl-NL', { timeZone: 'Europe/Paris', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '–';
}

export async function buildReport(now = new Date()) {
  const weekAgo = new Date(now - 7 * DAY);
  const since = new Date(now - 22 * DAY);

  // Runs van de afgelopen 3 weken
  const [scrapeSnap, actSnap, nlSnap] = await Promise.all([
    data.collection('scrape_runs').orderBy('createdAt', 'desc').limit(300).get(),
    data.collection('activity_syncs').orderBy('timestamp', 'desc').limit(100).get(),
    data.collection('newsletter_runs').orderBy('timestamp', 'desc').limit(5).get(),
  ]);
  // Oudere functies loggen alleen 'timestamp' (geen createdAt) → apart ophalen
  const legacySnap = await data.collection('scrape_runs')
    .where('timestamp', '>=', Timestamp.fromDate(since)).get();
  const runsById = new Map();
  for (const d of [...scrapeSnap.docs, ...legacySnap.docs]) runsById.set(d.id, normalizeRun(d.data()));
  const runs = [...runsById.values()].filter(r => r.at && r.at >= since);

  // Bronstatus
  const alerts = [];
  const rows = EVENT_SOURCES.map(src => {
    const mine = runs.filter(r => src.match(r.source)).sort((a, b) => b.at - a.at);
    const thisWeek = mine.filter(r => r.at >= weekAgo);
    const last = mine[0];
    const savedWeek = thisWeek.reduce((n, r) => n + r.saved, 0);
    const errorsWeek = thisWeek.reduce((n, r) => n + r.errorCount, 0);

    let status = '✅';
    let note = '';
    if (!last || last.at < new Date(now - 8 * DAY)) {
      status = '❌';
      note = last ? `geen run sinds ${fmtDate(last.at)}` : 'geen enkele run in 3 weken';
    } else if (last.fatal) {
      status = '❌';
      note = `laatste run mislukt: ${last.fatal}`;
    } else if (errorsWeek > 0) {
      status = '⚠️';
      note = `${errorsWeek} fout(en)${thisWeek.find(r => r.firstError) ? ` — bv. ${thisWeek.find(r => r.firstError).firstError}` : ''}`;
    } else {
      const weeks = [0, 1, 2].map(i => mine.filter(r => r.at >= new Date(now - (i + 1) * 7 * DAY) && r.at < new Date(now - i * 7 * DAY)));
      if (weeks.every(w => w.length > 0) && weeks.every(w => w.reduce((n, r) => n + r.saved, 0) === 0)) {
        status = '⚠️';
        note = '3 weken op rij 0 nieuwe items';
      }
    }
    if (status !== '✅') alerts.push(`${status} ${src.label}: ${note}`);
    return { ...src, status, note, runs: thisWeek.length, savedWeek, errorsWeek, lastAt: last?.at };
  });

  // Events in de database
  const evSnap = await data.collection('events').get();
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const perSource = {};
  let upcoming = 0, newThisWeek = 0, undated = 0;
  for (const d of evSnap.docs) {
    const e = d.data();
    if (e.hidden) continue;
    const rel = toDate(e.endDate) || toDate(e.date);
    if (!rel) { undated++; continue; }
    if (rel < today) continue;
    upcoming++;
    const key = EVENT_SOURCE_OF_DOC(d.id, e);
    perSource[key] = perSource[key] || { upcoming: 0, newWeek: 0 };
    perSource[key].upcoming++;
    const created = toDate(e.createdAt);
    if (created && created >= weekAgo) { newThisWeek++; perSource[key].newWeek++; }
  }
  for (const r of rows) r.upcoming = perSource[r.key]?.upcoming ?? 0;
  if (upcoming < 50) alerts.push(`⚠️ Maar ${upcoming} komende evenementen op de site`);

  // Activiteiten
  const actCount = (await data.collection('activities').count().get()).data().count;
  const actRuns = actSnap.docs.map(d => d.data())
    .map(x => ({ source: x.source, at: toDate(x.timestamp), added: x.added || 0, updated: x.updated || 0, errors: Array.isArray(x.errors) ? x.errors.length : 0 }))
    .filter(r => r.at && r.at >= weekAgo);
  const actAdded = actRuns.reduce((n, r) => n + r.added, 0);
  const actUpdated = actRuns.reduce((n, r) => n + r.updated, 0);
  const actErrors = actRuns.reduce((n, r) => n + r.errors, 0);
  if (actErrors) alerts.push(`⚠️ Activiteiten-syncs: ${actErrors} fout(en) deze week`);

  // Nieuwsbrief
  const nl = nlSnap.docs.map(d => d.data()).map(x => ({ at: toDate(x.timestamp), sent: x.sent || 0, errors: (x.errors || []).length }))[0];
  if (!nl || nl.at < new Date(now - 8 * DAY)) {
    alerts.push(`❌ Nieuwsbrief: niet verstuurd${nl ? ` sinds ${fmtDate(nl.at)}` : ''}`);
  } else if (nl.errors) {
    alerts.push(`⚠️ Nieuwsbrief: ${nl.errors} fout(en) bij versturen`);
  }

  // ── HTML ──
  const td = 'style="padding:6px 10px;border-bottom:1px solid #eee;"';
  const th = 'style="padding:6px 10px;border-bottom:2px solid #ccc;text-align:left;"';
  const html = `<!DOCTYPE html><html><body style="font-family:-apple-system,Segoe UI,sans-serif;color:#222;max-width:680px;margin:auto;">
<h2 style="margin-bottom:4px;">Weekrapport Nièvre &amp; Morvan</h2>
<p style="color:#666;margin-top:0;">${esc(fmtDate(weekAgo))} – ${esc(fmtDate(now))}</p>
${alerts.length
    ? `<div style="background:#fff4e5;border-left:4px solid #e67e22;padding:10px 14px;margin:16px 0;"><strong>Aandacht nodig</strong><ul style="margin:6px 0 0;padding-left:18px;">${alerts.map(a => `<li>${esc(a)}</li>`).join('')}</ul></div>`
    : `<div style="background:#eafaf1;border-left:4px solid #27ae60;padding:10px 14px;margin:16px 0;">Alles draait normaal.</div>`}
<h3>Evenementen</h3>
<p><strong>${newThisWeek}</strong> nieuw deze week · <strong>${upcoming}</strong> komende evenementen op de site${undated ? ` · ${undated} zonder datum` : ''}</p>
<table style="border-collapse:collapse;width:100%;font-size:14px;">
<tr><th ${th}></th><th ${th}>Bron</th><th ${th}>Runs</th><th ${th}>Nieuw</th><th ${th}>Op site</th><th ${th}>Laatste run</th></tr>
${rows.map(r => `<tr><td ${td}>${r.status}</td><td ${td}>${esc(r.label)}${r.note ? `<br><span style="color:#b9770e;font-size:12px;">${esc(r.note)}</span>` : ''}</td><td ${td}>${r.runs}</td><td ${td}>${r.savedWeek}</td><td ${td}>${r.upcoming}</td><td ${td}>${esc(fmtDate(r.lastAt))}</td></tr>`).join('')}
${['handmatig', 'lejdc'].filter(k => perSource[k]).map(k => `<tr><td ${td}></td><td ${td}>${k === 'handmatig' ? 'Handmatige import' : 'LeJDC (oud)'}</td><td ${td}>–</td><td ${td}>${perSource[k].newWeek}</td><td ${td}>${perSource[k].upcoming}</td><td ${td}>–</td></tr>`).join('')}
</table>
<h3>Activiteiten</h3>
<p><strong>${actCount}</strong> activiteiten in totaal · deze week ${actAdded} toegevoegd, ${actUpdated} bijgewerkt (${actRuns.length} sync-run${actRuns.length === 1 ? '' : 's'}).${actRuns.length === 0 ? ' <span style="color:#666;">De activiteiten-syncs draaien niet automatisch; start ze in het adminpaneel.</span>' : ''}</p>
<h3>Nieuwsbrief</h3>
<p>${nl ? `Laatst verstuurd ${esc(fmtDate(nl.at))} aan ${nl.sent} abonnee(s).` : 'Geen verzendingen gevonden.'}</p>
<p style="color:#999;font-size:12px;margin-top:24px;">Automatisch rapport · elke donderdag na de imports</p>
</body></html>`;

  const subject = alerts.length
    ? `⚠️ Weekrapport: ${alerts.length} aandachtspunt${alerts.length === 1 ? '' : 'en'} · ${newThisWeek} nieuwe events`
    : `✅ Weekrapport: ${newThisWeek} nieuwe events, ${actAdded} nieuwe activiteiten`;

  return { subject, html, alerts, newThisWeek, upcoming, actAdded };
}

export const handler = async (event) => {
  const token     = event?.headers?.['x-cron-token'] || event?.queryStringParameters?.token;
  const cronToken = process.env.CRON_SECRET_TOKEN;
  if (cronToken && token !== cronToken && event?.headers?.['x-admin-trigger'] !== '1' && !event?.headers?.['x-netlify-event']) {
    return { statusCode: 401, body: 'Unauthorized' };
  }
  const dryRun = event?.queryStringParameters?.dryRun === '1';

  try {
    const report = await buildReport();
    if (dryRun) return { statusCode: 200, headers: { 'Content-Type': 'text/html' }, body: report.html };

    const to = process.env.REPORT_EMAIL || process.env.VITE_ADMIN_EMAIL;
    const key = process.env.RESEND_API_KEY;
    if (!to || !key) throw new Error('REPORT_EMAIL/VITE_ADMIN_EMAIL of RESEND_API_KEY ontbreekt');

    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to, subject: report.subject, html: report.html }),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
    console.log('[weekly-report] verstuurd:', report.subject);
    return { statusCode: 200, body: JSON.stringify({ sent: true, subject: report.subject }) };
  } catch (err) {
    console.error('[weekly-report]', err.message);
    return { statusCode: 500, body: err.message };
  }
};
