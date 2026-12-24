// Copies flights and hotel stays from Madeline's Google Calendar into the
// Personal calendar. Gmail puts bookings on Google Calendar; this reads the
// calendar's private iCal feed (secret GCAL_ICS_URL) every few hours.
// Each event is copied once: if she edits or deletes the copy, it stays that way.
const SUPABASE_URL = 'https://lcfnmxufyipclcfpteqz.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImxjZm5teHVmeWlwY2xjZnB0ZXF6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzIzODc1NjEsImV4cCI6MjA4Nzk2MzU2MX0.r-QcVdtX7gTVrKY3ue2OmMm13Nvh2rhvAN2nQ-Uhjv4';
const HOME_TZ = 'America/Los_Angeles';
// Departure airports to their time zones, so a flight shows its local
// departure time. Unknown airports fall back to Pacific with a "PT" label.
const AIRPORT_TZ = {
  'America/Los_Angeles': 'SFO OAK SJC SMF LAX BUR LGB SNA ONT SAN PSP SBA SEA PDX LAS RNO',
  'America/Phoenix': 'PHX TUS',
  'America/Denver': 'DEN SLC ABQ BOI JAC',
  'America/Chicago': 'ORD MDW DFW DAL IAH HOU AUS SAT MSP MSY STL MCI BNA MEM MKE',
  'America/New_York': 'JFK LGA EWR BOS PHL IAD DCA BWI ATL MIA FLL MCO TPA CLT RDU PIT DTW CLE CMH IND CVG BDL PVD BUF SAV CHS RIC ORF',
  'Pacific/Honolulu': 'HNL OGG KOA LIH',
  'America/Anchorage': 'ANC',
  'Europe/London': 'LHR LGW',
  'Europe/Paris': 'CDG',
  'America/Mexico_City': 'MEX',
  'America/Cancun': 'CUN',
};
const TZ_OF = Object.fromEntries(Object.entries(AIRPORT_TZ).flatMap(([tz, codes]) => codes.split(' ').map(c => [c, tz])));
const IS_TRAVEL = /\bflight\b|^stay at\b|\bhotel\b|\bairbnb\b|\bcheck[- ]?in\b/i;

function parseIcs(text) {
  const lines = text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const events = [];
  let ev = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') ev = {};
    else if (line === 'END:VEVENT') { if (ev) events.push(ev); ev = null; }
    else if (ev) {
      const i = line.indexOf(':');
      if (i < 0) continue;
      const [name, ...params] = line.slice(0, i).split(';');
      const p = Object.fromEntries(params.map(x => x.split('=')));
      ev[name] = { value: line.slice(i + 1), ...p };
    }
  }
  return events;
}

const unescape = s => s.replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1').trim();

// { date: 'YYYY-MM-DD', time: '7:05am' | null, allDay }
function parseWhen(prop, tz = HOME_TZ, known = false) {
  if (!prop) return null;
  const v = prop.value;
  const date = `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`;
  if (prop.VALUE === 'DATE' || v.length === 8) return { date, time: null, allDay: true };
  let h = +v.slice(9, 11), m = v.slice(11, 13), d = date, label = '';
  if (v.endsWith('Z')) {
    const utc = new Date(`${date}T${v.slice(9, 11)}:${m}:00Z`);
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(utc).map(x => [x.type, x.value]));
    d = `${parts.year}-${parts.month}-${parts.day}`; h = +parts.hour; m = parts.minute; label = known ? '' : ' PT';
  }
  const time = `${h % 12 || 12}${m === '00' ? '' : ':' + m}${h < 12 ? 'am' : 'pm'}${label}`;
  return { date: d, time, allDay: false };
}

// Short names so entries fit in a calendar day: "✈️ 4:50pm United to Vegas", "🏨 W Las Vegas".
const CITY = { 'San Francisco': 'SF', 'Las Vegas': 'Vegas', 'Washington': 'DC', 'Los Angeles': 'LA', 'New York': 'NYC', 'Philadelphia': 'Philly' };
const shortCity = s => {
  // "Flight to San Francisco, CA, US (UA 276)" -> "San Francisco" -> "SF"
  const city = (s.match(/flight to ([^(]+)/i)?.[1] || s).split(',')[0].trim();
  return CITY[city] || city;
};
// Gmail titles carry the flight code: "Flight to Las Vegas (UA 1434)".
// Unknown codes show as the two-letter code.
const AIRLINE = {
  AA: 'American', UA: 'United', DL: 'Delta', WN: 'Southwest', AS: 'Alaska', B6: 'JetBlue',
  F9: 'Frontier', NK: 'Spirit', HA: 'Hawaiian', G4: 'Allegiant', SY: 'Sun Country', MX: 'Breeze',
  AC: 'Air Canada', BA: 'British Airways', VS: 'Virgin Atlantic', AF: 'Air France', KL: 'KLM',
  LH: 'Lufthansa', AM: 'Aeroméxico',
};
const airline = s => {
  const code = s.match(/\(([A-Z0-9]{2}) ?\d{1,4}\)/)?.[1];
  return code ? AIRLINE[code] || code : '';
};
const shortStay = s => s.replace(/^stay at\s+/i, '').split(',')[0].replace(/\s+by marriott\b/i, '').trim();

function toTrip(ev) {
  const summary = unescape(ev.SUMMARY?.value || '');
  if (!IS_TRAVEL.test(summary) || ev.RRULE || ev.STATUS?.value === 'CANCELLED') return null;
  const flight = /\bflight\b/i.test(summary);
  const code = flight && (unescape(ev.LOCATION?.value || '').match(/\b[A-Z]{3}\b/g) || []).find(c => TZ_OF[c]);
  const start = parseWhen(ev.DTSTART, code ? TZ_OF[code] : HOME_TZ, !!code);
  if (!start) return null;
  const endRaw = parseWhen(ev.DTEND) || start;
  let end = endRaw.date;
  // An all-day DTEND is the day after the last day (Gmail stays: after checkout).
  if (endRaw.allDay && end > start.date) {
    const d = new Date(end + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 1);
    end = d.toISOString().slice(0, 10);
  }
  const name = flight
    ? `✈️ ${[start.time, airline(summary), 'to ' + shortCity(summary)].filter(Boolean).join(' ')}`
    : `🏨 ${shortStay(summary)}`;
  return { uid: ev.UID?.value, name, start_date: start.date, end_date: end < start.date ? start.date : end };
}

// One booking can reach Google Calendar several times (confirmation, reminder,
// check-in email), each with its own UID and spelling: "The Notary Hotel" and
// "AK THE NOTARY HOTEL". She or an assistant may also have added it by hand.
const FILLER = new Set(['the', 'hotel', 'hotels', 'by', 'at', 'a', 'an', 'and']);
const words = s => s.normalize('NFD').replace(/[\u0300-\u036f.'’]/g, '').toLowerCase()
  .split(/[^a-z0-9]+/).filter(w => w && !FILLER.has(w));
const isHotel = t => t.name.startsWith('🏨');
const isFlight = t => t.name.startsWith('✈');
const flightKey = t => {
  const time = t.name.match(/\d{1,2}(:\d{2})?[ap]m/i)?.[0].toLowerCase();
  const to = t.name.match(/\bto (.+)$/i)?.[1].trim().toLowerCase();
  return time && to ? `${t.start_date} ${time} ${to}` : null;
};
function sameBooking(a, b) {
  if (isFlight(a) && isFlight(b)) return !!flightKey(a) && flightKey(a) === flightKey(b);
  if (!isHotel(a) || !isHotel(b)) return false;
  // Sharing a night counts; checking out the day the other starts does not.
  const nights = a.start_date === b.start_date || (a.start_date < b.end_date && b.start_date < a.end_date);
  if (!nights) return false;
  const [few, many] = [words(a.name), words(b.name)].sort((x, y) => x.length - y.length);
  return few.length > 0 && few.every(w => many.includes(w));
}

async function main() {
  const url = process.env.GCAL_ICS_URL, key = process.env.TRIP_KEY;
  if (!url || !key) { console.log('GCAL_ICS_URL or TRIP_KEY not set; nothing to do.'); return; }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Calendar feed returned ${res.status}`);
  const events = parseIcs(await res.text());

  const since = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
  const trips = events.map(toTrip).filter(t => t && t.uid && t.end_date >= since);
  console.log(`${events.length} events in feed, ${trips.length} upcoming flights/hotels.`);
  if (!trips.length) return;
  let added = 0, merged = 0;

  const { createClient } = require('@supabase/supabase-js');
  const db = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { global: { headers: { 'x-trip-key': key } } });
  const { data: seen, error: seenErr } = await db.from('gcal_imports').select('uid').in('uid', trips.map(t => t.uid));
  if (seenErr) throw seenErr;
  const seenSet = new Set(seen.map(r => r.uid));

  // She can delete the Flight or Hotel category (2026-12-21): then they come in with no color.
  const { data: kinds, error: kindsErr } = await db.from('trip_types').select('key').eq('calendar', 'personal');
  if (kindsErr) throw kindsErr;
  const hasKind = new Set(kinds.map(k => k.key));

  // Everything already on the calendar, by hand or by an earlier run.
  const { data: current, error: currentErr } = await db.from('trips')
    .select('id, name, start_date, end_date').eq('calendar', 'personal').gte('end_date', since);
  if (currentErr) throw currentErr;

  for (const { uid, ...trip } of trips.filter(t => !seenSet.has(t.uid))) {
    const match = current.find(t => sameBooking(t, trip));
    if (match) {
      // Keep the entry that is there; only a longer stay changes it.
      if (isHotel(trip) && trip.end_date > match.end_date) {
        const { error } = await db.from('trips').update({ end_date: trip.end_date }).eq('id', match.id);
        if (error) throw error;
        match.end_date = trip.end_date;
      }
      const { error } = await db.from('gcal_imports').insert({ uid, trip_id: match.id });
      if (error) throw error;
      merged++;
      continue;
    }
    const kind = trip.name.startsWith('✈️') ? 'flight' : 'hotel';
    const { data, error } = await db.from('trips')
      .insert({ ...trip, created_by: hasKind.has(kind) ? kind : null, calendar: 'personal' }).select('id').single();
    if (error) throw error;
    const { error: logErr } = await db.from('gcal_imports').insert({ uid, trip_id: data.id });
    if (logErr) throw logErr;
    current.push({ ...trip, id: data.id });
    added++;
  }
  // Counts only: the run logs of this public repo are visible to anyone.
  console.log(`Added ${added}, already there ${merged}.`);
}

if (require.main === module) main().catch(e => { console.error(e.message || e); process.exit(1); });
module.exports = { parseIcs, toTrip, sameBooking };
