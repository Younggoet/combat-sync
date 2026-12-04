// netlify/functions/cito-card-coverage.js
// Read-only: for each org, opens the next 2 upcoming events and the latest completed one and reports
// how many bouts are listed, how many have both fighters named, and (completed) how many carry a winner/method.
const CITO_BASE = 'https://api.citoapi.com/api/v1';
const ORGS = ['bkfc','raf','pfl','oktagon','ksw','lfa','cage-warriors','one','rizin'];
export default async (req) => {
  /* admin guard: scheduler or x-admin-token only */
  { const __t = process.env.ADMIN_TOKEN, __ua = req.headers.get('user-agent') || '';
    if (!/Netlify (Functions Scheduler|Clockwork)/.test(__ua) && (!__t || req.headers.get('x-admin-token') !== __t))
      return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403, headers: { 'content-type': 'application/json' } }); }
  const key = process.env.CITO_API_KEY;
  if (!key) return json(500, { error: 'Missing CITO_API_KEY' });
  const get = async (p) => { try { const r = await fetch(CITO_BASE + p, { headers: { 'x-api-key': key } }); const t = await r.text(); try { return { http: r.status, b: JSON.parse(t) }; } catch { return { http: r.status, raw: t.slice(0, 100) }; } } catch (e) { return { http: 0, raw: String(e) }; } };
  const arr = (b) => { const d = b && (b.data ?? b); return Array.isArray(d) ? d : (d && (d.events || d.items || d.results || d.bouts || d.fights)) || []; };
  const dt = (e) => e.date || e.event_date || e.start_date || e.start_time || e.scheduled_at || '';
  const out = { fetchedAt: new Date().toISOString(), orgs: {} };
  const today = new Date().toISOString().slice(0, 10);
  for (const o of ORGS) {
    const r = await get(`/${o}/events`);
    const list = arr(r.b).slice().sort((a, b) => String(dt(a)).localeCompare(String(dt(b))));
    const up = list.filter(e => String(dt(e)) >= today && e.status !== 'completed').slice(0, 2);
    const done = list.filter(e => e.status === 'completed').slice(-1);
    const rows = [];
    for (const e of [...up, ...done]) {
      const slug = e.slug; const d = await get(`/${o}/events/${slug}`);
      const body = d.b && (d.b.data ?? d.b);
      const bouts = (body && (body.bouts || body.fights || body.matches || body.card)) || [];
      const bl = Array.isArray(bouts) ? bouts : [];
      const name = (x, k) => { const v = x[k]; return typeof v === 'string' ? v : (v && (v.name || v.full_name)) || null; };
      const named = bl.filter(x => (name(x,'fighter_a')||name(x,'fighter1')||name(x,'red')||name(x,'home')) && (name(x,'fighter_b')||name(x,'fighter2')||name(x,'blue')||name(x,'away'))).length;
      const won = bl.filter(x => x.winner || x.winner_id || x.result || x.method).length;
      rows.push({ date: dt(e), status: e.status, slug, listCountField: JSON.stringify(e.bouts ?? e.bout_count ?? null), http: d.http, boutsInDetail: bl.length, bothFightersNamed: named, withWinnerOrMethod: won, sampleBoutKeys: bl[0] ? Object.keys(bl[0]).join(',') : null, sample: bl[0] ? JSON.stringify(bl[0]).slice(0, 350) : (d.raw || null) });
    }
    out.orgs[o] = rows;
  }
  return json(200, out);
};
const json = (s, b) => new Response(JSON.stringify(b, null, 2), { status: s, headers: { 'content-type': 'application/json' } });
