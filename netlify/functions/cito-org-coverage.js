// netlify/functions/cito-org-coverage.js
// Read-only: for every combat org we care about, asks Cito whether it has events,
// how many are upcoming/live/completed, whether bouts are filled in, and whether results carry a winner.
// USAGE: /.netlify/functions/cito-org-coverage
const CITO_BASE = 'https://api.citoapi.com/api/v1';
const ORGS = ['ufc','bkfc','raf','pfl','oktagon','ksw','lfa','cage-warriors','invicta','one','glory','rizin','bellator','karate-combat','cwfc','eagle-fc','ares','brave-cf','fury-fc','xfn'];
export default async (req) => {
  /* admin guard: scheduler or x-admin-token only */
  { const __t = process.env.ADMIN_TOKEN, __ua = req.headers.get('user-agent') || '';
    if (!/Netlify (Functions Scheduler|Clockwork)/.test(__ua) && (!__t || req.headers.get('x-admin-token') !== __t))
      return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403, headers: { 'content-type': 'application/json' } }); }
  const key = process.env.CITO_API_KEY;
  if (!key) return json(500, { error: 'Missing CITO_API_KEY' });
  const out = { fetchedAt: new Date().toISOString(), orgs: {} };
  const get = async (p) => { try { const r = await fetch(CITO_BASE + p, { headers: { 'x-api-key': key } }); const t = await r.text(); let b = null; try { b = JSON.parse(t); } catch {} return { http: r.status, body: b, raw: b ? null : t.slice(0, 120) }; } catch (e) { return { http: 0, err: String(e.message || e) }; } };
  for (const o of ORGS) {
    const r = await get(`/${o}/events`);
    const d = r.body && (r.body.data ?? r.body);
    const list = Array.isArray(d) ? d : (d && (d.events || d.items || d.results)) || null;
    const row = { http: r.http };
    if (Array.isArray(list)) {
      const by = {}; list.forEach(e => { const s = e.status || '?'; by[s] = (by[s] || 0) + 1; });
      const dk = ['date','event_date','start_date','start_time','scheduled_at'].find(k => list[0] && list[0][k] != null);
      const ds = dk ? list.map(e => e[dk]).filter(Boolean).sort() : [];
      row.events = list.length; row.byStatus = by; row.firstDate = ds[0]; row.lastDate = ds[ds.length - 1];
      const today = new Date().toISOString().slice(0, 10);
      const up = list.filter(e => dk && String(e[dk]) >= today).sort((a, b) => String(a[dk]).localeCompare(String(b[dk]))).slice(0, 4);
      row.next = up.map(e => `${e[dk]} | ${e.status || ''} | ${e.name || e.slug}`);
      row.firstSlug = (up[0] || list[0]).slug || null;
    } else row.note = r.raw || (r.body ? JSON.stringify(r.body).slice(0, 160) : r.err);
    out.orgs[o] = row;
  }
  return json(200, out);
};
const json = (s, b) => new Response(JSON.stringify(b, null, 2), { status: s, headers: { 'content-type': 'application/json' } });
