// Read-only: what fighter data does Cito carry per org? Looks at the fighters inside one upcoming and one completed bout,
// the org's fighters endpoint, one fighter profile, and stats coverage flags.
const CITO_BASE = 'https://api.citoapi.com/api/v1';
const ORGS = ['pfl','oktagon','ksw','lfa','cage-warriors','one','rizin'];
export default async (req) => {
  /* admin guard: scheduler or x-admin-token only */
  { const __t = process.env.ADMIN_TOKEN, __ua = req.headers.get('user-agent') || '';
    if (!/Netlify (Functions Scheduler|Clockwork)/.test(__ua) && (!__t || req.headers.get('x-admin-token') !== __t))
      return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403, headers: { 'content-type': 'application/json' } }); }
  const key = process.env.CITO_API_KEY;
  if (!key) return json(500, { error: 'Missing CITO_API_KEY' });
  const get = async (p) => { try { const r = await fetch(CITO_BASE + p, { headers: { 'x-api-key': key } }); const t = await r.text(); try { return { http: r.status, b: JSON.parse(t) }; } catch { return { http: r.status, raw: t.slice(0, 100) }; } } catch (e) { return { http: 0, raw: String(e) }; } };
  const unwrap = (b) => b && (b.data ?? b);
  const arr = (b) => { const d = unwrap(b); return Array.isArray(d) ? d : (d && (d.events || d.items || d.results || d.bouts || d.fighters)) || []; };
  const dt = (e) => e.date || e.event_date || e.start_date || '';
  const today = new Date().toISOString().slice(0, 10);
  const out = { fetchedAt: new Date().toISOString(), orgs: {} };
  for (const o of ORGS) {
    const row = {};
    const ev = arr((await get(`/${o}/events`)).b).sort((a, b) => String(dt(a)).localeCompare(String(dt(b))));
    const up = ev.find(e => String(dt(e)) >= today && e.status !== 'completed');
    const done = ev.filter(e => e.status === 'completed').slice(-1)[0];
    for (const [label, e] of [['upcoming', up], ['completed', done]]) {
      if (!e) continue;
      const d = unwrap((await get(`/${o}/events/${e.slug}`)).b);
      const bouts = (d && (d.bouts || d.fights)) || [];
      const withF = bouts.filter(x => Array.isArray(x.fighters) && x.fighters.length);
      const b0 = withF[0] || bouts[0] || {};
      row[label] = { event: e.slug, bouts: bouts.length, boutsWithFighters: withF.length,
        fighterKeys: b0.fighters && b0.fighters[0] ? Object.keys(b0.fighters[0]).join(',') : null,
        fighterSample: b0.fighters ? JSON.stringify(b0.fighters).slice(0, 700) : null,
        statsCoverage: b0.statsCoverage ? JSON.stringify(b0.statsCoverage).slice(0, 300) : null,
        hasStats: b0.hasStats, statsAvailable: b0.statsAvailable, odds: b0.odds ? JSON.stringify(b0.odds).slice(0, 200) : null,
        scorecards: b0.scorecards ? 'yes' : null };
      row._slug = row._slug || (b0.fighters && b0.fighters[0] && (b0.fighters[0].slug || b0.fighters[0].fighterSlug));
    }
    const fl = await get(`/${o}/fighters`);
    const list = arr(fl.b);
    row.fightersEndpoint = { http: fl.http, count: list.length, keys: list[0] ? Object.keys(list[0]).join(',') : null, sample: list[0] ? JSON.stringify(list[0]).slice(0, 600) : (fl.raw || null) };
    if (row._slug) { const f = await get(`/${o}/fighters/${row._slug}`); row.profile = { http: f.http, sample: f.b ? JSON.stringify(unwrap(f.b)).slice(0, 1200) : f.raw }; }
    delete row._slug;
    out.orgs[o] = row;
  }
  return json(200, out);
};
const json = (s, b) => new Response(JSON.stringify(b, null, 2), { status: s, headers: { 'content-type': 'application/json' } });
