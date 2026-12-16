import { useState, useEffect } from 'react';
import { collection, getDocs } from 'firebase/firestore';
import { db } from '../firebase';

// Normaliseer scraper-typen (Frans/Engels) naar NL-typen die de UI verwacht
const TYPE_MAP = {
  concert: 'muziek', musique: 'muziek', music: 'muziek',
  spectacle: 'cultuur', theatre: 'cultuur', théâtre: 'cultuur',
  exposition: 'cultuur', culture: 'cultuur', cultural: 'cultuur',
  'marché': 'markt', marche: 'markt', foire: 'markt', brocante: 'markt',
  'vide-grenier': 'markt', market: 'markt',
  festival: 'festival',
  sport: 'sport', sportif: 'sport',
  balade: 'natuur', rando: 'natuur', 'randonnée': 'natuur', nature: 'natuur',
  autre: 'overig', other: 'overig', overig: 'overig',
};
const UNDATED_MAX_AGE_DAYS = 14;
const VALID_TYPES = new Set(['festival','muziek','markt','sport','natuur','cultuur','overig']);

function normalizeType(type) {
  if (!type) return 'overig';
  const t = type.toLowerCase().trim()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (VALID_TYPES.has(t)) return t;
  return TYPE_MAP[t] || 'overig';
}

// ── Dubbele events uit verschillende bronnen samenvoegen ──────────────────
// Bv. dezelfde expositie via FAS, Koikispass en OpenAgenda, met net andere
// titels en datums. Zelfde plaats + overlappende periode + grotendeels
// dezelfde titelwoorden = één event; we houden de rijkste versie.
const GENERIC_WORDS = new Set([
  'exposition', 'expo', 'concert', 'spectacle', 'theatre', 'avec', 'dans',
  'pour', 'les', 'des', 'une', 'sur', 'aux', 'marche', 'noel', 'fete',
  'partie', '1ere', 'premiere',
]);
const DAY_MS = 86400000;

function norm(str) {
  return (str || '').toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

function titleWords(e) {
  const place = new Set(norm(e.city || e.location).split(' '));
  return new Set(norm(e.title?.fr).split(' ')
    .filter(w => w.length > 3 && !GENERIC_WORDS.has(w) && !place.has(w)));
}

function eventRange(e) {
  const start = e.date?.toDate?.()?.getTime();
  if (start == null) return null;
  const end = e.endDate?.toDate?.()?.getTime() ?? start;
  return [start, Math.max(start, end)];
}

function richness(e) {
  return (e.imageUrl ? 2 : 0) + (e.title?.nl || e.title?.en ? 1 : 0)
    + Math.min((e.description?.fr || '').length, 400) / 400;
}

function isSameEvent(a, b) {
  if (norm(a.city || a.location) !== norm(b.city || b.location)) return false;
  const ra = a._range, rb = b._range;
  if (!ra || !rb) return false;
  const wa = a._words, wb = b._words;
  const smaller = Math.min(wa.size, wb.size);
  if (smaller < 2) return false;
  let common = 0;
  for (const w of wa) if (wb.has(w)) common++;
  const similarity = common / smaller;
  // Bijna identieke titel (bv. een expositie die bronnen met andere
  // start-/einddatums melden): ruime datumspeling. Anders moeten de
  // periodes overlappen (1 dag speling voor tijdzone-verschillen).
  const slack = similarity >= 0.9 && smaller >= 3 ? 60 * DAY_MS : DAY_MS;
  if (ra[0] > rb[1] + slack || rb[0] > ra[1] + slack) return false;
  return similarity >= 0.7;
}

function dedupeAcrossSources(list) {
  const items = list.map(e => ({ ...e, _range: eventRange(e), _words: titleWords(e) }));
  items.sort((a, b) => richness(b) - richness(a)); // rijkste eerst behouden
  const kept = [];
  for (const e of items) {
    if (!kept.some(k => isSameEvent(k, e))) kept.push(e);
  }
  return kept.map(({ _range, _words, ...e }) => e); // eslint-disable-line no-unused-vars
}

export function useEvents(typeFilter = 'all') {
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    setLoading(true);
    setError(null);

    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('timeout')), 12000)
    );

    Promise.race([
      getDocs(collection(db, 'morvan', 'data', 'events')),
      timeout,
    ])
      .then(snap => {
        const now = new Date();
        now.setHours(0, 0, 0, 0);
        const FAR_FUTURE = new Date(8640000000000000);
        // Events zonder datum (bv. scraper kon de datum niet lezen) tonen we
        // alleen kort na het binnenhalen; anders blijven ze eeuwig staan.
        const undatedCutoff = new Date(now);
        undatedCutoff.setDate(undatedCutoff.getDate() - UNDATED_MAX_AGE_DAYS);
        let data = snap.docs.map(d => {
          const raw = d.data();
          return { id: d.id, ...raw, type: normalizeType(raw.type) };
        })
          .filter(e => {
            if (e.hidden) return false;
            const relevant = e.endDate?.toDate?.() || e.date?.toDate?.();
            if (relevant) return relevant >= now;
            const added = e.createdAt?.toDate?.() || e.updatedAt?.toDate?.();
            return added ? added >= undatedCutoff : false;
          });
        data = dedupeAcrossSources(data);
        if (typeFilter !== 'all') {
          data = data.filter(e => e.type === typeFilter);
        }
        // Null-datum events naar het einde, rest chronologisch
        data.sort((a, b) => {
          const da = a.date?.toDate?.() ?? FAR_FUTURE;
          const db2 = b.date?.toDate?.() ?? FAR_FUTURE;
          return da - db2;
        });
        setEvents(data);
        setLoading(false);
      })
      .catch(err => {
        console.error('[useEvents] fout:', err.code || err.message);
        setError(err.message);
        setLoading(false);
      });
  }, [typeFilter]);

  return { events, loading, error };
}
