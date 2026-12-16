/**
 * Synchroniseert evenementen vanuit OpenAgenda voor département Nièvre (58).
 * Background function — geeft direct 202 terug, loopt max 15 min.
 *
 * Vereiste env var: OPENAGENDA_API_KEY
 *
 * Werkwijze: de globale /v2/events-zoekopdracht vereist extra toestemming
 * van OpenAgenda (403), dus we lopen een vaste lijst Nièvre-agenda's af via
 * /v2/agendas/{uid}/events. Alleen events met een locatie in de Nièvre
 * (postcode 58xxx) worden opgeslagen.
 *
 * Deduplicatie:
 *  - stabiele doc ID = oag_{uid} (hetzelfde event in meerdere agenda's → 1 doc)
 *  - overgeslagen als een andere bron al een event met dezelfde titel in
 *    dezelfde plaats heeft (bv. FAS / Culture Nevers)
 */

import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';

function getDb() {
  if (getApps().length === 0) {
    initializeApp({
      credential: cert({
        projectId: process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
      }),
    });
  }
  return getFirestore();
}

const BASE = 'https://api.openagenda.com/v2';
const PAGE_SIZE = 100;
const MAX_PAGES_PER_AGENDA = 5;
const MAX_DAYS_AHEAD = 180;

// Agenda's met evenementen in de Nièvre (uid → naam, voor logging).
// Nieuwe agenda zoeken: GET /v2/agendas?search=<plaats>&key=…
const AGENDAS = [
  { uid: 87576260, name: 'Ville de Nevers' },
  { uid: 6008621,  name: 'Culture Nevers' },
  { uid: 29131743, name: 'Nevers Agglomération' },
  { uid: 25270418, name: 'Nevers Agglo dans ma poche' },
  { uid: 75919660, name: 'La Maison/Nevers' },
  { uid: 60166642, name: 'Théâtre municipal de Nevers' },
  { uid: 30681849, name: 'Musée de la Faïence et des Beaux-Arts' },
  { uid: 16880077, name: 'Café Charbon Nevers' },
  { uid: 94413333, name: 'Médiathèque Jean Jaurès Nevers' },
  { uid: 13270445, name: 'Ville de Varennes-Vauzelles' },
  { uid: 39591490, name: 'Évènements à Cosne-Cours-sur-Loire' },
  { uid: 78874391, name: 'Médiathèques Cœur de Loire' },
  { uid: 46643934, name: 'Expositions dans la Nièvre' },
  { uid: 98206329, name: 'Musées de la Nièvre' },
  { uid: 68984266, name: 'OT Nièvre' },
  { uid: 69151396, name: "Chambre d'agriculture de la Nièvre" },
  { uid: 22055153, name: 'Centre social Puisaye Forterre' },
  { uid: 82720902, name: 'Tournée musique & danse BFC' },
  { uid: 76685088, name: 'Tournée théâtre BFC' },
];

function getLang(obj, lang) {
  if (!obj) return null;
  if (typeof obj === 'string') return obj;
  return obj[lang] || null;
}

function mapCategory(ev) {
  const text = [
    getLang(ev.title, 'fr'),
    getLang(ev.description, 'fr'),
    ...(ev.keywords?.fr || []),
  ].join(' ').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (/festival/.test(text)) return 'festival';
  if (/marche|foire|brocante|vide.?grenier|braderie/.test(text)) return 'markt';
  if (/concert|musique|jazz|rock|chanson|chorale|orchestre/.test(text)) return 'muziek';
  if (/sport|athle|velo|course|trail|rando/.test(text)) return 'sport';
  if (/nature|environnement|balade|foret|jardin/.test(text)) return 'natuur';
  if (/exposition|theatre|cinema|conference|patrimoine|danse|spectacle|musee|lecture|arts?\b/.test(text)) return 'cultuur';
  return 'overig';
}

function buildImageUrl(image) {
  if (!image) return null;
  if (typeof image === 'string') return image.startsWith('http') ? image : null;
  if (image.base && image.filename) return `${image.base}${image.filename}`;
  return null;
}

function normTitle(str) {
  return (str || '').toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

function isNievre(loc) {
  if (!loc) return false;
  return String(loc.postalCode || '').startsWith('58') || loc.department === 'Nièvre';
}

function hhmm(iso) {
  if (!iso) return null;
  return new Date(iso).toLocaleTimeString('fr-FR', {
    hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris',
  });
}

async function fetchAgendaEvents(uid, key) {
  const all = [];
  for (let page = 0; page < MAX_PAGES_PER_AGENDA; page++) {
    const params = new URLSearchParams({
      key,
      size: String(PAGE_SIZE),
      from: String(page * PAGE_SIZE),
      detailed: '1',
    });
    params.append('relative[]', 'current');
    params.append('relative[]', 'upcoming');

    const res = await fetch(`${BASE}/agendas/${uid}/events?${params}`, {
      headers: { 'User-Agent': 'nievre-morvan-tourisme/1.0' },
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`HTTP ${res.status}: ${txt.slice(0, 150)}`);
    }
    const json = await res.json();
    const events = json.events || [];
    all.push(...events);
    if (events.length < PAGE_SIZE || all.length >= (json.total ?? 0)) break;
  }
  return all;
}

export const handler = async () => {
  const startTime = Date.now();
  const db = getDb();
  const key = process.env.OPENAGENDA_API_KEY;

  let added = 0;
  let updated = 0;
  let skipped = 0;
  const errors = [];
  const log = [];

  const writeLog = async () => {
    try {
      await db.collection('morvan').doc('data').collection('scrape_runs').add({
        createdAt: Timestamp.now(),
        source: 'openagenda',
        savedCount: added,
        updatedCount: updated,
        skippedCount: skipped,
        errorCount: errors.length,
        errors: errors.slice(0, 20),
        log,
        durationMs: Date.now() - startTime,
      });
    } catch (e) {
      console.error('[openagenda] Log schrijven mislukt:', e.message);
    }
  };

  if (!key) {
    errors.push('OPENAGENDA_API_KEY niet ingesteld');
    await writeLog();
    return { statusCode: 500, body: 'OPENAGENDA_API_KEY niet ingesteld' };
  }

  const col = db.collection('morvan').doc('data').collection('events');

  // Bestaande events: handmatig bewerkte oag-docs + titels van andere bronnen
  const manualIds = new Set();
  const otherSourceKeys = new Set();
  try {
    const snap = await col.get();
    for (const d of snap.docs) {
      const e = d.data();
      if (d.id.startsWith('oag_')) {
        if (e.manuallyEdited) manualIds.add(d.id);
        continue;
      }
      otherSourceKeys.add(`${normTitle(e.title?.fr)}|${normTitle(e.city || e.location)}`);
    }
  } catch (e) {
    errors.push('Bestaande events laden: ' + e.message);
  }

  const now = new Date();
  const maxDate = new Date(now);
  maxDate.setDate(maxDate.getDate() + MAX_DAYS_AHEAD);
  const seen = new Set();
  const seenTitleDays = new Set();

  for (const agenda of AGENDAS) {
    let events;
    try {
      events = await fetchAgendaEvents(agenda.uid, key);
    } catch (err) {
      errors.push(`${agenda.name}: ${err.message}`);
      log.push(`✗ ${agenda.name}: ${err.message}`);
      continue;
    }

    let agendaSaved = 0;
    for (const ev of events) {
      const id = `oag_${ev.uid}`;
      if (seen.has(id)) continue; // zelfde event via andere agenda
      seen.add(id);

      try {
        const titleFr = getLang(ev.title, 'fr');
        if (!titleFr || manualIds.has(id) || !isNievre(ev.location)) { skipped++; continue; }

        const next = ev.nextTiming || ev.firstTiming;
        const last = ev.lastTiming || next;
        const begin = next?.begin ? new Date(next.begin) : null;
        const end   = last?.end   ? new Date(last.end)   : null;
        if (!begin || (end && end < now) || begin > maxDate) { skipped++; continue; }

        const city = ev.location?.city || null;
        if (otherSourceKeys.has(`${normTitle(titleFr)}|${normTitle(city)}`)) { skipped++; continue; }
        // Zelfde event onder twee OpenAgenda-uids (komt voor bij gedeelde agenda's)
        const dayKey = `${normTitle(titleFr)}|${begin.toISOString().slice(0, 10)}`;
        if (seenTitleDays.has(dayKey)) { skipped++; continue; }
        seenTitleDays.add(dayKey);

        const ref = col.doc(id);
        const existing = await ref.get();

        const data = {
          title: {
            fr: titleFr,
            en: getLang(ev.title, 'en'),
            nl: getLang(ev.title, 'nl'),
          },
          description: {
            fr: getLang(ev.description, 'fr'),
            en: getLang(ev.description, 'en'),
            nl: getLang(ev.description, 'nl'),
          },
          date:      Timestamp.fromDate(begin),
          endDate:   end ? Timestamp.fromDate(end) : null,
          timeStart: hhmm(next?.begin),
          timeEnd:   hhmm(next?.end),
          city,
          location:  ev.location?.name || city,
          address:   ev.location?.address || null,
          postcode:  ev.location?.postalCode || null,
          lat:       ev.location?.latitude  ?? null,
          lng:       ev.location?.longitude ?? null,
          type:      mapCategory(ev),
          price:     getLang(ev.conditions, 'fr'),
          sourceUrl: ev.canonicalUrl || `https://openagenda.com/agendas/${agenda.uid}/events/${ev.uid}`,
          sourceName: agenda.name,
          imageUrl:  buildImageUrl(ev.image),
          imageSource: ev.image ? 'openagenda' : null,
          source:    'openagenda',
          oagUid:    ev.uid,
          updatedAt: Timestamp.now(),
        };

        if (!existing.exists) {
          Object.assign(data, { createdAt: Timestamp.now(), hidden: false, featured: false });
          added++;
          agendaSaved++;
        } else {
          updated++;
        }
        await ref.set(data, { merge: true });
      } catch (err) {
        errors.push(`${id}: ${err.message}`);
      }
    }
    log.push(`${agenda.name}: ${events.length} events, ${agendaSaved} nieuw`);
  }

  log.push(`Klaar: ${added} nieuw, ${updated} bijgewerkt, ${skipped} overgeslagen, ${errors.length} fouten`);
  console.log('[openagenda]', log.join(' | '));
  await writeLog();
  return { statusCode: 200, body: JSON.stringify({ added, updated, skipped, errors: errors.length }) };
};
