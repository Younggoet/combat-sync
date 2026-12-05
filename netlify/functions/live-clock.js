/**
 * Combat — Netlify function: live-clock (public, read-only)
 *
 * GET /.netlify/functions/live-clock
 * Returns the round and clock Cito reports for every bout that is live
 * right now: { updated, bouts: { "<citoBoutId>": { round, time, status } } }.
 * Cito's live endpoint refreshes about every 1-2 seconds; the response is
 * edge-cached for 2 seconds so many viewers share one Cito call.
 * Empty clocks stay null. Nothing here is estimated.
 */
const CITO_BASE = 'https://api.citoapi.com/api/v1';

exports.handler = async (event) => {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=2',
    'Netlify-CDN-Cache-Control': 'public, s-maxage=2, stale-while-revalidate=5',
  };
  try {
    const res = await fetch(`${CITO_BASE}/ufc/live`, { headers: { 'x-api-key': process.env.CITO_API_KEY } });
    if (!res.ok) return { statusCode: 200, headers: { ...headers, 'Cache-Control': 'no-store', 'Netlify-CDN-Cache-Control': 'no-store' }, body: JSON.stringify({ updated: new Date().toISOString(), bouts: {}, upstream: res.status }) };
    const j = await res.json();
    if (event && event.queryStringParameters && event.queryStringParameters.debug) return { statusCode: 200, headers: { ...headers, 'Cache-Control': 'no-store', 'Netlify-CDN-Cache-Control': 'no-store' }, body: JSON.stringify({ keys: Object.keys(j || {}), raw: JSON.stringify(j).slice(0, 2500) }) };
    const list = j.liveBouts || j.bouts || j.data || [];
    const bouts = {};
    for (const b of Array.isArray(list) ? list : []) {
      const id = String(b.boutId || b.id || '').replace(/^ufc-/, '');
      if (!id) continue;
      bouts[id] = { round: b.currentRound ?? null, time: b.currentTime ?? null, status: b.status || null };
    }
    return { statusCode: 200, headers, body: JSON.stringify({ updated: new Date().toISOString(), bouts }) };
  } catch (e) {
    return { statusCode: 200, headers: { ...headers, 'Cache-Control': 'no-store', 'Netlify-CDN-Cache-Control': 'no-store' }, body: JSON.stringify({ updated: new Date().toISOString(), bouts: {}, error: 'unavailable' }) };
  }
};
