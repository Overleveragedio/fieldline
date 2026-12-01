/**
 * FIELDLINE — Takeoff compile logic (pure code, no AI)
 *
 * The AI reads each sheet and reports what it sees. Everything that is
 * arithmetic or a lookup happens here, so it is exact and repeatable:
 *   - merge identical items across sheets and sum quantities
 *   - pipe: total footage per size/material/schedule → + cut allowance → joints
 *   - flanged joints → gaskets, stud bolts and heavy hex nuts (ASME B16.5 table)
 *   - every line keeps the sheets it came from
 */

// ─── ASME B16.5 raised-face stud bolting: NPS → [bolts per joint, stud dia, RF stud length]
// Source: ASME B16.5 stud bolt charts (Class 150/300 with 1/16" RF, Class 600 with 1/4" RF).
const B16_5 = {
  150: {
    '1/2': [4, '1/2', '2-1/4'], '3/4': [4, '1/2', '2-1/2'], '1': [4, '1/2', '2-1/2'], '1-1/4': [4, '1/2', '2-3/4'],
    '1-1/2': [4, '1/2', '2-3/4'], '2': [4, '5/8', '3-1/4'], '2-1/2': [4, '5/8', '3-1/2'], '3': [4, '5/8', '3-1/2'],
    '3-1/2': [8, '5/8', '3-1/2'], '4': [8, '5/8', '3-1/2'], '5': [8, '3/4', '3-3/4'], '6': [8, '3/4', '4'],
    '8': [8, '3/4', '4-1/4'], '10': [12, '7/8', '4-1/2'], '12': [12, '7/8', '4-3/4'], '14': [12, '1', '5-1/4'],
    '16': [16, '1', '5-1/4'], '18': [16, '1-1/8', '5-3/4'], '20': [20, '1-1/8', '6-1/4'], '24': [20, '1-1/4', '6-3/4'],
  },
  300: {
    '1/2': [4, '1/2', '2-1/2'], '3/4': [4, '5/8', '3'], '1': [4, '5/8', '3'], '1-1/4': [4, '5/8', '3-1/4'],
    '1-1/2': [4, '3/4', '3-1/2'], '2': [8, '5/8', '3-1/2'], '2-1/2': [8, '3/4', '4'], '3': [8, '3/4', '4-1/4'],
    '3-1/2': [8, '3/4', '4-1/4'], '4': [8, '3/4', '4-1/2'], '5': [8, '3/4', '4-3/4'], '6': [12, '3/4', '4-3/4'],
    '8': [12, '7/8', '5-1/2'], '10': [16, '1', '6-1/4'], '12': [16, '1-1/8', '6-3/4'], '14': [20, '1-1/8', '7'],
    '16': [20, '1-1/4', '7-1/2'], '18': [24, '1-1/4', '7-3/4'], '20': [24, '1-1/4', '8'], '24': [24, '1-1/2', '9'],
  },
  600: {
    '1/2': [4, '1/2', '3'], '3/4': [4, '5/8', '3-1/2'], '1': [4, '5/8', '3-1/2'], '1-1/4': [4, '5/8', '3-3/4'],
    '1-1/2': [4, '3/4', '4-1/4'], '2': [8, '5/8', '4-1/4'], '2-1/2': [8, '3/4', '4-3/4'], '3': [8, '3/4', '5'],
    '3-1/2': [8, '7/8', '5-1/2'], '4': [8, '7/8', '5-3/4'], '5': [8, '1', '6-1/2'], '6': [12, '1', '6-3/4'],
    '8': [12, '1-1/8', '7-1/2'], '10': [16, '1-1/4', '8-1/2'], '12': [20, '1-1/4', '8-3/4'], '14': [20, '1-3/8', '9-1/4'],
    '16': [20, '1-1/2', '10'], '18': [20, '1-5/8', '10-3/4'], '20': [24, '1-5/8', '11-1/4'], '24': [24, '1-7/8', '13'],
  },
};

const DN_TO_NPS = { 15: '1/2', 20: '3/4', 25: '1', 32: '1-1/4', 40: '1-1/2', 50: '2', 65: '2-1/2', 80: '3', 90: '3-1/2',
  100: '4', 125: '5', 150: '6', 200: '8', 250: '10', 300: '12', 350: '14', 400: '16', 450: '18', 500: '20', 600: '24' };
const FRAC = { '.25': '1/4', '.5': '1/2', '.75': '3/4' };

/** Normalize one nominal size to NPS text like "2-1/2". Returns null if unreadable. */
function normNps(raw) {
  if (raw == null) return null;
  let s = String(raw).trim().toLowerCase().replace(/[″”"]/g, '').replace(/inch(es)?|in\b|nps/g, '').trim();
  const dn = s.match(/^dn\s*(\d+)/) || s.match(/^(\d+)\s*mm$/);
  if (dn) return DN_TO_NPS[+dn[1]] || null;
  s = s.replace(/\s+/g, ' ');
  let m;
  if ((m = s.match(/^(\d+)[ -](\d+)\/(\d+)$/))) return `${+m[1]}-${m[2]}/${m[3]}`;        // 2-1/2, 2 1/2
  if ((m = s.match(/^(\d+)\/(\d+)$/))) return `${m[1]}/${m[2]}`;                          // 3/4
  if ((m = s.match(/^(\d+)(\.\d+)?$/))) {                                                   // 2, 2.5
    const whole = +m[1], dec = m[2] ? String(+('0' + m[2])).replace(/^0/, '') : '';
    if (!dec) return String(whole);
    const f = FRAC[dec];
    if (!f) return null;
    return whole ? `${whole}-${f}` : f;
  }
  return null;
}

/** "2 x 1", "2\" x 1-1/2\"" → { key: '2x1-1/2', display: '2" x 1-1/2"', main: '2' } */
function normSize(raw) {
  if (raw == null || raw === '') return { key: '', display: '', main: null };
  const parts = String(raw).split(/\s*[x×X]\s*/).map(normNps);
  if (parts.some(p => p == null)) {
    const t = String(raw).trim();
    return { key: t.toLowerCase().replace(/\s+/g, ''), display: t, main: null };
  }
  return { key: parts.join('x'), display: parts.map(p => `${p}"`).join(' x '), main: parts[0] };
}

/** "150#", "CL150", "Class 150", "150 lb", "PN20" → 150 (pressure classes only) */
function normClass(raw) {
  if (raw == null) return null;
  const m = String(raw).match(/(?:class|cl\.?|^|\s)\s*(150|300|400|600|900|1500|2500)\s*(?:#|lb|lbs)?\b/i) || String(raw).match(/^(150|300|400|600|900|1500|2500)$/);
  return m ? +m[1] : null;
}

const norm = (v) => String(v || '').toLowerCase()
  .replace(/90°|90 deg(ree)?s?/g, '90').replace(/45°|45 deg(ree)?s?/g, '45')
  .replace(/\bell\b/g, 'elbow').replace(/\blr\b/g, 'long radius').replace(/\bsr\b/g, 'short radius')
  .replace(/\bwn\b/g, 'weld neck').replace(/\bso\b/g, 'slip on').replace(/\bbw\b/g, 'butt weld').replace(/\bsw\b/g, 'socket weld')
  .replace(/[^a-z0-9/.\- ]+/g, ' ').replace(/\s+/g, ' ').trim();

const CATEGORY_ORDER = ['pipe', 'fitting', 'flange', 'valve', 'gasket', 'bolting', 'instrument', 'specialty', 'support', 'other'];
const CATEGORY_LABEL = { pipe: 'Pipe', fitting: 'Fittings', flange: 'Flanges', valve: 'Valves', gasket: 'Gaskets',
  bolting: 'Bolting', instrument: 'Instruments', specialty: 'Specialty items', support: 'Supports', other: 'Other' };

function qtyNum(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * compile(sheets, options)
 * sheets: [{ ref: 'A-101 (p.1)', file, page, result: <AI sheet JSON> | null, status }]
 * options: { cutAllowancePct = 5, jointLengthFt = 21 }
 */
function compile(sheets, { cutAllowancePct = 5, jointLengthFt = 21 } = {}) {
  const allowance = Math.max(0, Math.min(50, Number(cutAllowancePct) || 0));
  const jointLen = [20, 21, 40].includes(Number(jointLengthFt)) ? Number(jointLengthFt) : 21;

  const groups = new Map();   // merged line items
  const pipe = new Map();     // pipe footage
  const joints = new Map();   // flanged joints by size+class
  const detail = [];          // every extracted line with its sheet
  const warnings = [];
  const types = new Set();

  for (const sh of sheets) {
    const r = sh.result;
    if (!r) continue;
    const type = (r.sheet?.drawing_type || 'other').toLowerCase();
    types.add(type);
    const boltingFromTable = !!r.sheet?.bolting_listed_on_sheet;

    for (const it of (Array.isArray(r.items) ? r.items : [])) {
      const cat = CATEGORY_ORDER.includes(it.category) ? it.category : 'other';
      if (boltingFromTable === false && (cat === 'bolting' || cat === 'gasket') && !it.from_bom_table) {
        // bolting/gaskets are generated from flanged joints below unless the sheet's own BOM lists them
        detail.push({ sheet: sh.ref, ...it, note_internal: 'Covered by calculated bolting' });
        continue;
      }
      const size = normSize(it.size);
      const cls = normClass(it.rating);
      const qty = qtyNum(it.qty);
      detail.push({ sheet: sh.ref, category: cat, tag: it.tag || '', size: size.display || it.size || '', description: it.description || '',
        material: it.material || '', rating: it.rating || '', end_connection: it.end_connection || '', qty, unit: it.unit || (cat === 'pipe' ? 'ft' : 'ea'),
        source: it.source || '', confidence: it.confidence || '', notes: it.notes || '' });

      if (cat === 'pipe') {
        const lenFt = it.unit === 'm' && qty != null ? qty * 3.28084 : qty;
        const k = [size.key, norm(it.material), norm(it.rating)].join('|');
        const g = pipe.get(k) || { size: size.display || it.size || '', material: it.material || '', schedule: it.rating || '',
          description: it.description || 'Pipe', feet: 0, unknown: 0, sheets: new Set() };
        if (lenFt == null) g.unknown++; else g.feet += lenFt;
        g.sheets.add(sh.ref);
        pipe.set(k, g);
        continue;
      }

      const k = [cat, size.key, norm(it.description), norm(it.material), cls || norm(it.rating), norm(it.end_connection)].join('|');
      const g = groups.get(k) || { category: cat, size: size.display || it.size || '', description: it.description || '',
        material: it.material || '', rating: it.rating || '', end_connection: it.end_connection || '', qty: 0, unknown: 0,
        unit: 'ea', tags: new Set(), tagQty: new Map(), sheets: new Set(), lowConfidence: false };
      const tag = String(it.tag || '').trim().toUpperCase();
      if (tag) {
        // A tagged item (HV-101, PI-205…) is one physical item even if it shows on the P&ID,
        // the iso and a continuation sheet — count each tag once.
        g.tags.add(tag);
        if (qty == null) { if (!g.tagQty.has(tag)) g.tagQty.set(tag, null); }
        else g.tagQty.set(tag, Math.max(g.tagQty.get(tag) || 0, qty));
      } else if (qty == null) g.unknown++; else g.qty += qty;
      if (it.confidence === 'low') g.lowConfidence = true;
      g.sheets.add(sh.ref);
      groups.set(k, g);
    }

    if (!boltingFromTable) {
      for (const fj of (Array.isArray(r.flanged_joints) ? r.flanged_joints : [])) {
        const size = normSize(fj.size), cls = normClass(fj.rating), n = qtyNum(fj.count);
        const k = `${size.main || size.key}|${cls || '?'}`;
        const j = joints.get(k) || { nps: size.main, sizeDisplay: size.main ? `${size.main}"` : (fj.size || '?'), cls, count: 0, unknown: 0, sheets: new Set() };
        if (n == null) j.unknown++; else j.count += n;
        j.sheets.add(sh.ref);
        joints.set(k, j);
      }
    }
  }

  // ── Lines: merged items
  const lines = [];
  for (const g of groups.values()) {
    for (const q of g.tagQty.values()) { if (q == null) g.unknown++; else g.qty += q; }
    const flags = [];
    if (g.unknown) flags.push(g.qty ? `Quantity missing on ${g.unknown} occurrence(s) — check` : 'Quantity not readable — check');
    if (g.lowConfidence) flags.push('Low confidence read — verify against drawing');
    lines.push({ category: g.category, description: g.description, size: g.size, material: g.material, rating: g.rating,
      end_connection: g.end_connection, qty: g.qty || (g.unknown ? null : 0), unit: 'ea',
      tags: [...g.tags].sort().join(', '), sheets: [...g.sheets], flags });
  }

  // ── Pipe: footage → allowance → joints
  for (const g of pipe.values()) {
    const withAllowance = g.feet * (1 + allowance / 100);
    const flags = [];
    if (g.unknown) flags.push(`Length missing on ${g.unknown} run(s) — footage is understated`);
    lines.push({ category: 'pipe', description: g.description, size: g.size, material: g.material, rating: g.schedule, end_connection: '',
      qty: Math.round(withAllowance * 10) / 10, unit: 'ft', net_ft: Math.round(g.feet * 10) / 10,
      joints: g.feet ? Math.ceil(withAllowance / jointLen) : null, sheets: [...g.sheets], tags: '', flags });
  }

  // ── Flanged joints → gaskets + stud bolts + nuts (ASME B16.5)
  const boltingRows = [];
  for (const j of joints.values()) {
    const row = B16_5[j.cls] && j.nps ? B16_5[j.cls][j.nps] : null;
    const flags = [];
    if (j.unknown) flags.push(`Joint count missing on ${j.unknown} occurrence(s)`);
    const clsText = j.cls ? `Class ${j.cls}` : 'class unknown';
    boltingRows.push({ size: j.sizeDisplay, cls: j.cls, joints: j.count, sheets: [...j.sheets],
      bolts_per_joint: row ? row[0] : null, stud: row ? `${row[1]}" x ${row[2]}"` : null });
    lines.push({ category: 'gasket', description: `Gasket, ${clsText} RF — type per piping spec`, size: j.sizeDisplay, material: 'Per spec',
      rating: j.cls ? `Class ${j.cls}` : '', end_connection: '', qty: j.count || null, unit: 'ea', sheets: [...j.sheets], tags: '',
      calculated: true, flags: flags.concat(j.cls ? [] : ['Flange class not shown — confirm']) });
    if (row) {
      const studs = j.count * row[0];
      lines.push({ category: 'bolting', order: 0, description: `Stud bolt ${row[1]}" x ${row[2]}" (${row[0]} per joint)`, size: j.sizeDisplay,
        material: 'A193 B7 (or per spec)', rating: `Class ${j.cls}`, end_connection: '', qty: studs || null, unit: 'ea',
        sheets: [...j.sheets], tags: '', calculated: true, flags: flags.slice() });
      lines.push({ category: 'bolting', order: 1, description: `Heavy hex nut ${row[1]}" (2 per stud)`, size: j.sizeDisplay,
        material: 'A194 2H (or per spec)', rating: `Class ${j.cls}`, end_connection: '', qty: studs * 2 || null, unit: 'ea',
        sheets: [...j.sheets], tags: '', calculated: true, flags: flags.slice() });
    } else {
      lines.push({ category: 'bolting', description: `Stud bolts + nuts for ${j.count || '?'} flanged joint(s)`, size: j.sizeDisplay,
        material: 'Per spec', rating: j.cls ? `Class ${j.cls}` : '', end_connection: '', qty: null, unit: 'set', sheets: [...j.sheets],
        tags: '', calculated: true, flags: ['Size/class outside the built-in ASME B16.5 table (Class 150/300/600, ½"–24") — size bolting manually'] });
    }
  }

  lines.sort((a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category)
    || sizeOrder(a.size) - sizeOrder(b.size) || (a.order || 0) - (b.order || 0) || String(a.description).localeCompare(String(b.description)));

  // ── Warnings about what the drawings can and can't give
  const failed = sheets.filter(s => s.status === 'error');
  const partial = sheets.filter(s => s.result?.sheet?.incomplete);
  if (failed.length) warnings.push(`${failed.length} sheet(s) could not be read: ${failed.map(s => s.ref).join(', ')}. Their material is NOT included.`);
  if (partial.length) warnings.push(`${partial.length} sheet(s) were very dense and may be incomplete: ${partial.map(s => s.ref).join(', ')}.`);
  if (types.size && [...types].every(t => t === 'pid')) {
    warnings.push('These are P&IDs. P&IDs show valves, instruments and specialty items, but not pipe lengths or most fittings — upload isometrics for a full takeoff.');
  } else if (types.has('pid')) {
    warnings.push('Some sheets are P&IDs. Pipe and fittings come from the isometric sheets only; P&ID sheets contribute valves, instruments and specialty items.');
  }
  if (lines.some(l => l.calculated)) warnings.push('Gaskets and stud bolts are calculated from flanged-joint counts using ASME B16.5 raised-face charts (B7 studs, 2H nuts). Confirm gasket type, bolting material and RTJ facings against the piping spec.');
  if (lines.some(l => l.flags.length)) warnings.push('Lines marked "Check" need a human look before quoting.');

  return {
    assumptions: { cut_allowance_pct: allowance, joint_length_ft: jointLen, bolting_standard: 'ASME B16.5 RF' },
    drawing_types: [...types],
    lines: lines.map(l => ({ ...l, category_label: CATEGORY_LABEL[l.category] })),
    bolting: boltingRows,
    detail,
    warnings,
    totals: { line_count: lines.length, flagged: lines.filter(l => l.flags.length).length,
      pipe_ft: Math.round(lines.filter(l => l.category === 'pipe').reduce((s, l) => s + (l.qty || 0), 0)) },
  };
}

function sizeOrder(display) {
  const n = normNps(String(display || '').split(/\s*x\s*/i)[0]);
  if (!n) return 999;
  const m = n.match(/^(\d+)(?:-(\d+)\/(\d+))?$/) || [];
  if (n.includes('/') && !n.includes('-')) { const [a, b] = n.split('/'); return +a / +b; }
  return (+m[1] || 0) + (m[2] ? +m[2] / +m[3] : 0);
}

module.exports = { compile, normNps, normSize, normClass, B16_5, CATEGORY_LABEL };
