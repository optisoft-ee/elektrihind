// Elektrihinna andmelaua vaheserver (Cloudflare Worker).
// Lehe avamisel küsib leht siit värsked CSV-d. Worker tõmbab andmed Eleringist ja
// ENTSO-E-st, hoiab neid lühikest aega vahemälus (KV) ja lisab CORS-päised.
// ENTSO-E token on Workeri saladus (ENTSOE_TOKEN) ega jõua kunagi lehele.
//
// Teed:  /hind.csv  /susteem.csv  /tootmisliigid.csv  /ulekanded.csv  /meta.json
// Vastuse päis X-Uuendatud ütleb, millal andmed allikast tõmmati.

const TZ = 'Europe/Tallinn';
const ELERING = 'https://dashboard.elering.ee/api';
const ENTSOE = 'https://web-api.tp.entsoe.eu/api';

// Mitu minutit andmeid vahemälust antakse, enne kui allikast uuesti küsitakse.
const TTL_MIN = { hind: 15, susteem: 10, tootmisliigid: 15, ulekanded: 30 };
// Kui allikas ei vasta, antakse vana koopiat kuni nii kaua (tundides).
const STALE_MAX_H = 48;

const Z = {
  EE: '10Y1001A1001A39I', FI: '10YFI-1--------U', LV: '10YLV-1001A00074',
  LT: '10YLT-1001A0008Q', SE4: '10Y1001A1001A47J',
};
const PSR = {
  B19: 'tuul', B18: 'tuul', B16: 'paike', B01: 'bio', B11: 'hudro', B12: 'hudro',
  B07: 'polevkivi', B04: 'gaas', B08: 'turvas', B17: 'jaatmed',
  B03: 'muu', B15: 'muu', B20: 'muu', B25: 'salvesti',
};
const LIIGID = ['tuul', 'paike', 'bio', 'hudro', 'polevkivi', 'gaas', 'turvas', 'jaatmed', 'muu', 'salvesti'];

// ---------- abi ----------

const fmtH = new Intl.DateTimeFormat('sv-SE', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});
const hourKey = (d) => fmtH.format(d).replace(' ', 'T') + ':00';
const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
const isoMs = (d) => d.toISOString();
const entsoeTime = (d) => d.toISOString().replace(/[-:T]/g, '').slice(0, 12);

// Tallinna kesköö UTC-ajana (täna 00:00 kohaliku aja järgi).
function tallinnMidnight(now) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(now).map((x) => [x.type, x.value]),
  );
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  const offset = asUtc - Math.floor(now.getTime() / 1000) * 1000; // Tallinna nihe ms
  return new Date(Date.UTC(+p.year, +p.month - 1, +p.day) - offset);
}

function aken(now) {
  const mid = tallinnMidnight(now);
  return { start: new Date(mid.getTime() - 24 * 3600e3), now, end: new Date(mid.getTime() + 48 * 3600e3) };
}

function toCsv(header, rows) {
  return [header.join(','), ...rows.map((r) => r.map((v) => (v == null ? '' : v)).join(','))].join('\n') + '\n';
}

async function get(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'optisoft-elektrihind/1.0' }, signal: AbortSignal.timeout(25000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) {
      last = e;
      if (i < tries - 1) await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
    }
  }
  throw new Error(`${url.split('?')[0]}: ${last && last.message}`);
}

// Käivitab ülesanded nii, et korraga on pooleli kõige rohkem `n` (ENTSO-E on aeglane).
async function piiratud(tasks, n = 2) {
  const out = new Array(tasks.length);
  let i = 0;
  const worker = async () => { while (i < tasks.length) { const j = i++; out[j] = await tasks[j](); } };
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, worker));
  return out;
}

// ---------- Elering ----------

// Rootsi SE4 päev-ette hind (A44), tunni keskmine, €/MWh. Mitme resolutsiooni korral kõige peenem.
async function entsoeSe4Hind(env, { start, end }) {
  const xml = await entsoe(env, { documentType: 'A44', in_Domain: Z.SE4, out_Domain: Z.SE4, periodStart: entsoeTime(start), periodEnd: entsoeTime(end) });
  const byStep = new Map();
  for (const { t, v, step } of periods(xml, false, 'price.amount')) {
    const m = byStep.get(step) || new Map();
    m.set(t.getTime(), v);
    byStep.set(step, m);
  }
  if (!byStep.size) throw new Error('ENTSO-E ei andnud SE4 hindu');
  const h = new Map();
  for (const [t, v] of byStep.get(Math.min(...byStep.keys()))) {
    const k = hourKey(new Date(t));
    (h.get(k) || h.set(k, []).get(k)).push(v);
  }
  return new Map([...h].map(([k, a]) => [k, r2(a.reduce((x, y) => x + y, 0) / a.length)]));
}

async function eleringHind(env, { start, end }) {
  const [txt, se4] = await Promise.all([
    get(`${ELERING}/nps/price?start=${isoMs(start)}&end=${isoMs(end)}`),
    entsoeSe4Hind(env, { start, end }).catch((e) => { console.log('se4 hind:', e.message); return new Map(); }),
  ]);
  const d = JSON.parse(txt).data || {};
  const acc = {};
  for (const c of ['ee', 'fi', 'lv', 'lt']) {
    acc[c] = new Map();
    for (const p of d[c] || []) {
      const k = hourKey(new Date(p.timestamp * 1000));
      const a = acc[c].get(k) || [];
      a.push(p.price);
      acc[c].set(k, a);
    }
  }
  const mean = (c, k) => { const a = acc[c].get(k); return a && a.length ? r2(a.reduce((x, y) => x + y, 0) / a.length) : null; };
  const rows = [...acc.ee.keys()].sort().map((k) => [k, mean('ee', k), mean('fi', k), mean('lv', k), mean('lt', k), se4.has(k) ? se4.get(k) : null]);
  if (!rows.length) throw new Error('Elering ei andnud hindu');
  return toCsv(['aeg', 'bors_eur_mwh', 'fi', 'lv', 'lt', 'se4'], rows);
}

async function eleringSusteem({ start, end }) {
  const d = JSON.parse(await get(`${ELERING}/system/with-plan?start=${isoMs(start)}&end=${isoMs(end)}`)).data || {};
  const agg = (points, fields) => {
    const m = new Map();
    for (const p of points || []) {
      const k = hourKey(new Date(p.timestamp * 1000));
      const o = m.get(k) || {};
      for (const f of fields) if (p[f] != null) (o[f] = o[f] || []).push(p[f]);
      m.set(k, o);
    }
    const out = new Map();
    for (const [k, o] of m) {
      const x = {};
      for (const [f, a] of Object.entries(o)) x[f] = r2(a.reduce((s, v) => s + v, 0) / a.length);
      out.set(k, x);
    }
    return out;
  };
  const real = agg(d.real, ['production', 'consumption', 'production_renewable', 'solar_energy_production']);
  const plan = agg(d.plan, ['production', 'consumption', 'production_renewable', 'solar_energy_forecast']);
  const rows = [];
  for (const k of [...real.keys()].sort()) {
    const o = real.get(k);
    rows.push([k, 'tegelik', o.production, o.consumption, o.production_renewable, o.solar_energy_production]);
  }
  for (const k of [...plan.keys()].sort()) {
    const o = plan.get(k);
    if (o.production == null && o.production_renewable == null) continue;
    rows.push([k, 'prognoos', o.production, o.consumption, o.production_renewable, o.solar_energy_forecast]);
  }
  if (!rows.length) throw new Error('Elering ei andnud süsteemiandmeid');
  return toCsv(['aeg', 'liik', 'tootmine', 'tarbimine', 'taastuv', 'paike'], rows);
}

// ---------- ENTSO-E ----------

function entsoe(env, params) {
  if (!env.ENTSOE_TOKEN) throw new Error('ENTSOE_TOKEN puudub');
  const q = new URLSearchParams({ securityToken: env.ENTSOE_TOKEN, ...params });
  return get(`${ENTSOE}?${q}`);
}

const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<(?:\\w+:)?${name.replace('.', '\\.')}[^>]*>([^<]*)<`));
  return m ? m[1].trim() : null;
};
const blocks = (xml, name) => xml.match(new RegExp(`<(?:\\w+:)?${name}[\\s>][\\s\\S]*?</(?:\\w+:)?${name}>`, 'g')) || [];

// Annab {psr, t, v, step} iga punkti kohta. A03 kõver täidetakse eelmise väärtusega.
function* periods(xml, skipOut = false, value = 'quantity') {
  for (const ts of blocks(xml, 'TimeSeries')) {
    if (skipOut && /outBiddingZone_Domain\.mRID/.test(ts)) continue;
    const psr = tag(ts, 'psrType');
    for (const p of blocks(ts, 'Period')) {
      const st = new Date(tag(p, 'start'));
      const en = new Date(tag(p, 'end'));
      const step = { PT15M: 15, PT30M: 30, PT60M: 60 }[tag(p, 'resolution')] || 60;
      const n = Math.round((en - st) / 60000 / step);
      const pts = new Map(blocks(p, 'Point').map((x) => [+tag(x, 'position'), +tag(x, value)]));
      let last = null;
      for (let i = 1; i <= n; i++) {
        if (pts.has(i)) last = pts.get(i);
        if (last == null) continue;
        yield { psr, t: new Date(st.getTime() + (i - 1) * step * 60000), v: last, step };
      }
    }
  }
}

async function entsoeTootmine(env, { start, now, end }) {
  const gen = (xml) => {
    const acc = new Map();
    for (const { psr, t, v, step } of periods(xml, true)) {
      const col = PSR[psr];
      if (!col) continue;
      const k = hourKey(t);
      const o = acc.get(k) || {};
      o[col] = (o[col] || 0) + (v * step) / 60;
      acc.set(k, o);
    }
    return acc;
  };
  const [realXml, progXml] = await Promise.all([
    entsoe(env, { documentType: 'A75', processType: 'A16', in_Domain: Z.EE, periodStart: entsoeTime(start), periodEnd: entsoeTime(now) }),
    entsoe(env, { documentType: 'A69', processType: 'A01', in_Domain: Z.EE, periodStart: entsoeTime(start), periodEnd: entsoeTime(end) }),
  ]);
  const rows = [];
  for (const [liik, m] of [['tegelik', gen(realXml)], ['prognoos', gen(progXml)]]) {
    for (const k of [...m.keys()].sort()) rows.push([k, liik, ...LIIGID.map((c) => (c in m.get(k) ? r1(m.get(k)[c]) : null))]);
  }
  if (!rows.length) throw new Error('ENTSO-E ei andnud tootmisandmeid');
  return toCsv(['aeg', 'liik', ...LIIGID], rows);
}

async function entsoeUlekanded(env, { start, end }) {
  const sched = async (frm, to) => {
    const xml = await entsoe(env, {
      documentType: 'A09', 'contract_MarketAgreement.Type': 'A01', in_Domain: Z[to], out_Domain: Z[frm],
      periodStart: entsoeTime(start), periodEnd: entsoeTime(end),
    });
    // Väärtused 15-minutilisele ruudustikule, et eri resolutsiooniga suunad joonduksid.
    const m = new Map();
    for (const { t, v, step } of periods(xml)) {
      for (let j = 0; j < step; j += 15) { const k = t.getTime() + j * 60000; m.set(k, (m.get(k) || 0) + v); }
    }
    return m;
  };
  const net = (a, b) => {
    const m = new Map();
    for (const k of new Set([...a.keys(), ...b.keys()])) m.set(k, (a.get(k) || 0) - (b.get(k) || 0));
    return m;
  };
  const LINKS = { fi_ee: ['FI', 'EE'], lv_ee: ['LV', 'EE'], se4_lt: ['SE4', 'LT'], lv_lt: ['LV', 'LT'] };
  // Iga ühendus eraldi: kui üks ei vasta, jääb ainult selle veerg tühjaks.
  const res = await piiratud(Object.entries(LINKS).map(([name, [a, b]]) => async () => {
    try { return [name, net(await sched(a, b), await sched(b, a))]; } catch (e) { return [name, null, e.message]; }
  }), 2);
  const series = Object.fromEntries(res.filter((x) => x[1]).map((x) => x.slice(0, 2)));
  if (!Object.keys(series).length) throw new Error(res.map((x) => `${x[0]}: ${x[2]}`).join('; '));
  const h = new Map();
  for (const [name, m] of Object.entries(series)) {
    for (const [t, v] of m) {
      const k = hourKey(new Date(t));
      const o = h.get(k) || {};
      (o[name] = o[name] || []).push(v);
      h.set(k, o);
    }
  }
  const rows = [...h.keys()].sort().map((k) => {
    const o = h.get(k);
    const avg = (n) => (o[n] ? Math.round(o[n].reduce((x, y) => x + y, 0) / o[n].length) : null);
    return [k, avg('fi_ee'), o.fi_ee ? Math.round(Math.max(...o.fi_ee)) : null, avg('lv_ee'), avg('se4_lt'), avg('lv_lt')];
  });
  if (!rows.length) throw new Error('ENTSO-E ei andnud ülekandeid');
  return toCsv(['aeg', 'fi_ee', 'fi_ee_max', 'lv_ee', 'se4_lt', 'lv_lt'], rows);
}

const JOBS = {
  hind: (env, w) => eleringHind(env, w),
  susteem: (env, w) => eleringSusteem(w),
  tootmisliigid: (env, w) => entsoeTootmine(env, w),
  ulekanded: (env, w) => entsoeUlekanded(env, w),
};

// ---------- vahemälu ----------
// Esimene kiht on isolaadi mälu, teine KV (kui seotud). KV-s hoitakse ka viimast
// õnnestunud tulemust, et allika tõrke ajal oleks midagi anda.

const mem = new Map();

async function readCache(env, id) {
  const m = mem.get(id);
  if (m) return m;
  if (!env.CACHE) return null;
  const v = await env.CACHE.get('ds:' + id, 'json');
  if (v) mem.set(id, v);
  return v;
}

async function writeCache(env, id, entry) {
  mem.set(id, entry);
  if (env.CACHE) await env.CACHE.put('ds:' + id, JSON.stringify(entry), { expirationTtl: STALE_MAX_H * 3600 });
}

// Cloudflare ei luba ühe päringu lubadust (promise) teises päringus oodata, seega
// päringute vahel jagatakse ainult ajatemplit: kui sama isolaat juba uuendab, ei
// alustata teist uuendust, vaid antakse vana koopia.
const refreshing = new Map(); // id -> algusaeg (ms)

async function refresh(env, id, prev) {
  refreshing.set(id, Date.now());
  try {
    const csv = await JOBS[id](env, aken(new Date()));
    const entry = { at: Date.now(), csv, error: null };
    await writeCache(env, id, entry);
    return entry;
  } catch (e) {
    const error = String((e && e.message) || e);
    if (prev) await writeCache(env, id, { ...prev, error }).catch(() => {});
    throw new Error(error);
  } finally {
    refreshing.delete(id);
  }
}

async function dataset(env, ctx, id, { wait = false } = {}) {
  const now = Date.now();
  const cached = await readCache(env, id);
  const usable = cached && now - cached.at < STALE_MAX_H * 3600e3;
  if (cached && now - cached.at < TTL_MIN[id] * 60e3) return { ...cached, cache: 'HIT' };

  // Vana koopia olemas: anna see kohe ja uuenda taustal (päring ei pea ootama).
  if (usable && !wait) {
    const busy = refreshing.has(id) && now - refreshing.get(id) < 90e3;
    if (!busy) ctx.waitUntil(refresh(env, id, cached).catch(() => {}));
    return { ...cached, cache: 'STALE' };
  }

  // Koopiat pole: oota uuendust. waitUntil laseb sel lõpuni joosta ja vahemällu
  // kirjutada ka siis, kui brauser vahepeal ootamise lõpetab.
  const p = refresh(env, id, usable ? cached : null);
  ctx.waitUntil(p.catch(() => {}));
  try {
    return { ...(await p), cache: 'MISS' };
  } catch (e) {
    if (usable) return { ...cached, cache: 'STALE', error: e.message };
    throw e;
  }
}

// ---------- HTTP ----------

function cors(env, req) {
  const allowed = (env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean);
  const origin = req.headers.get('Origin');
  let allow = '*';
  if (!allowed.includes('*')) allow = origin && allowed.includes(origin) ? origin : allowed[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Expose-Headers': 'X-Uuendatud, X-Vahemalu, X-Viga',
    Vary: 'Origin',
  };
}

export default {
  async fetch(req, env, ctx) {
    const h = cors(env, req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    if (req.method !== 'GET') return new Response('Ainult GET', { status: 405, headers: h });

    const path = new URL(req.url).pathname.replace(/^\/+/, '');

    if (path === 'meta.json') {
      const allikad = {};
      for (const id of Object.keys(JOBS)) {
        const c = await readCache(env, id);
        allikad[id] = c ? { uuendatud: new Date(c.at).toISOString().slice(0, 19) + 'Z', viga: c.error || null } : null;
      }
      return Response.json({ allikad }, { headers: { ...h, 'Cache-Control': 'no-store' } });
    }

    const id = path.replace(/\.csv$/, '');
    if (!JOBS[id]) return new Response('Tundmatu andmestik', { status: 404, headers: h });

    try {
      const d = await dataset(env, ctx, id);
      const headers = {
        ...h,
        'Content-Type': 'text/csv; charset=utf-8',
        'Cache-Control': 'public, max-age=60',
        'X-Uuendatud': new Date(d.at).toISOString(),
        'X-Vahemalu': d.cache,
      };
      if (d.error) headers['X-Viga'] = encodeURIComponent(d.error.slice(0, 200));
      return new Response(d.csv, { headers });
    } catch (e) {
      return new Response('Allikas ei vastanud: ' + (e.message || e), { status: 502, headers: { ...h, 'Cache-Control': 'no-store' } });
    }
  },

  // Valikuline: Cron Trigger käivitab iga tund ka GitHubi töövoo, et repo data/ kaust
  // (ajalugu ja varukoopia) püsiks värske. Vajab saladust GITHUB_TOKEN
  // (fine-grained, ainult repo optisoft-ee/elektrihind, Actions: Read and write).
  // Lisaks soojendab see vahemälu, et esimene külastaja ei peaks ootama.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.allSettled(Object.keys(JOBS).map((id) => dataset(env, ctx, id, { wait: true }))));
    if (env.GITHUB_TOKEN && env.GITHUB_REPO) {
      ctx.waitUntil(
        fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/uuenda.yml/dispatches`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.GITHUB_TOKEN}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'optisoft-elektrihind-worker',
          },
          body: JSON.stringify({ ref: 'main' }),
        }).then((r) => { if (!r.ok) console.log('GitHub dispatch', r.status); }),
      );
    }
  },
};

// Testimiseks (vt README).
export { JOBS, aken, hourKey, tallinnMidnight, periods };
