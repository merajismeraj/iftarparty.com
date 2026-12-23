'use strict';
/**
 * Seating inventory. A venue can list halls and tables ("Private hall, 40 seats × 2", "Table for 6 × 10").
 * A booking takes units of one type for the length of its session window:
 *   hall  – one hall per party, as long as the guests fit;
 *   table – tables combined to seat the party: ceil(guests / seats).
 * Availability for a type is its quantity minus the units held by bookings whose time overlaps.
 * A booking without a unit (the venue was booked whole) blocks every unit while it overlaps.
 * Venues with no active units keep the original rule: one party at a time (sessions.clash).
 */
const sessions = require('./sessions');

const KINDS = [['hall', 'Private hall'], ['table', 'Tables']];
const KIND_KEYS = KINDS.map(([k]) => k);
const MAX_ROWS = 12;

async function units(db, venueId, { activeOnly = true } = {}) {
  return await db.prepare(
    `SELECT * FROM venue_units WHERE venue_id = ? ${activeOnly ? 'AND active = 1' : ''} ORDER BY sort_order, id`
  ).all(venueId);
}

/** Units of this type a party of `guests` needs, or null if it can't be seated in this type. */
function needed(unit, guests) {
  const g = Number(guests) || 0;
  if (g < 1) return 1;
  if (unit.kind === 'hall') return g <= unit.seats ? 1 : null;
  const n = Math.ceil(g / unit.seats);
  return n <= unit.quantity ? n : null;
}

/** Units of `unit` still free for [startMin, startMin + minutes), given the venue's active bookings. */
function remaining(unit, bookings, startMin, minutes, exceptId) {
  const want = [startMin, startMin + minutes];
  let used = 0;
  for (const b of bookings) {
    if (b.id === exceptId) continue;
    const [s, e] = sessions.interval(b);
    if (!(want[0] < e && s < want[1])) continue;
    if (b.unit_id == null) return 0; // whole-venue booking
    if (b.unit_id === unit.id) used += Number(b.unit_qty) || 1;
  }
  return Math.max(0, unit.quantity - used);
}

/** Short description for cards, forms and booking summaries. */
function describe(unit, qty) {
  if (unit.kind === 'hall') return `${unit.label} (up to ${unit.seats})`;
  return qty ? `${qty} × ${unit.label}` : `${unit.label} (seats ${unit.seats})`;
}

/**
 * Parse the venue form's seating rows (units[i][kind|label|seats|quantity|fee|id]).
 * Blank rows are skipped. Returns { rows, errors } with fee in minor units via toMinor.
 */
function parseRows(input, toMinor) {
  const list = Array.isArray(input) ? input : Object.values(input || {});
  const rows = [];
  const errors = [];
  for (const raw of list.slice(0, MAX_ROWS)) {
    if (!raw || typeof raw !== 'object') continue;
    const label = String(raw.label ?? '').trim().slice(0, 80);
    const seatsRaw = String(raw.seats ?? '').trim();
    const qtyRaw = String(raw.quantity ?? '').trim();
    if (!label && !seatsRaw && !qtyRaw) continue;
    const row = {
      id: Number.parseInt(raw.id, 10) || null,
      kind: KIND_KEYS.includes(raw.kind) ? raw.kind : 'table',
      label,
      seats: Number.parseInt(seatsRaw, 10),
      quantity: Number.parseInt(qtyRaw, 10),
      fee: raw.fee === '' || raw.fee == null ? 0 : toMinor(raw.fee),
    };
    const name = label || 'a seating row';
    if (!label) errors.push('Give each seating type a name, e.g. “Family hall” or “Table for 6”.');
    if (!(row.seats >= 1 && row.seats <= 2000)) errors.push(`Seats for ${name} must be a number from 1 to 2000.`);
    if (!(row.quantity >= 1 && row.quantity <= 500)) errors.push(`How many of ${name} must be a number from 1 to 500.`);
    if (!Number.isFinite(row.fee) || row.fee < 0) errors.push(`The fee for ${name} must be an amount (0 if none).`);
    rows.push(row);
  }
  return { rows, errors: [...new Set(errors)] };
}

/**
 * Save a venue's seating rows: update rows that keep their id, add new ones, and retire the rest.
 * Retired units that bookings refer to are deactivated, others deleted.
 */
async function saveRows(db, venueId, rows) {
  const existing = await units(db, venueId, { activeOnly: false });
  const keep = new Set();
  for (const [i, r] of rows.entries()) {
    const match = r.id && existing.find((u) => u.id === r.id);
    if (match) {
      keep.add(match.id);
      await db.prepare('UPDATE venue_units SET kind=?, label=?, seats=?, quantity=?, fee=?, active=1, sort_order=? WHERE id=?')
        .run(r.kind, r.label, r.seats, r.quantity, r.fee, i, match.id);
    } else {
      await db.prepare('INSERT INTO venue_units (venue_id, kind, label, seats, quantity, fee, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(venueId, r.kind, r.label, r.seats, r.quantity, r.fee, i);
    }
  }
  for (const u of existing.filter((x) => !keep.has(x.id))) {
    const used = await db.prepare('SELECT 1 FROM bookings WHERE unit_id = ? LIMIT 1').get(u.id);
    if (used) await db.prepare('UPDATE venue_units SET active = 0 WHERE id = ?').run(u.id);
    else await db.prepare('DELETE FROM venue_units WHERE id = ?').run(u.id);
  }
}

module.exports = { KINDS, KIND_KEYS, MAX_ROWS, units, needed, remaining, describe, parseRows, saveRows };
