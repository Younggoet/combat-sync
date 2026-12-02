// netlify/functions/gif-search.js
//
// GET /.netlify/functions/gif-search?q=knockout   -> search
// GET /.netlify/functions/gif-search               -> trending
//
// Proxy for the fight page comment box GIF picker. The key stays on the server.
// Set GIPHY_API_KEY in this site's environment to turn the picker on; without it the
// function answers { enabled: false } and the fight page falls back to "paste a GIF link".
// Results are PG-13 and capped at 24.

const CORS = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' };

exports.handler = async (event) => {
  const key = process.env.GIPHY_API_KEY;
  if (!key) return { statusCode: 200, headers: CORS, body: JSON.stringify({ enabled: false, results: [] }) };
  const q = ((event.queryStringParameters || {}).q || '').trim().slice(0, 60);
  const url = q
    ? `https://api.giphy.com/v1/gifs/search?api_key=${encodeURIComponent(key)}&q=${encodeURIComponent(q)}&limit=24&rating=pg-13&lang=en`
    : `https://api.giphy.com/v1/gifs/trending?api_key=${encodeURIComponent(key)}&limit=24&rating=pg-13`;
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error('giphy ' + r.status);
    const j = await r.json();
    const results = (j.data || []).map((g) => ({
      id: g.id,
      url: g.images && g.images.downsized && g.images.downsized.url,
      preview: g.images && (g.images.fixed_width_small || g.images.fixed_width || {}).url,
    })).filter((g) => g.url && g.preview && /^https:\/\/media\d*\.giphy\.com\//.test(g.url));
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ enabled: true, results }) };
  } catch (e) {
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ enabled: true, results: [], error: 'GIF search is unavailable right now' }) };
  }
};
