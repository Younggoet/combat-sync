// Verifies the caller's Supabase login token (Authorization: Bearer <jwt>).
const { createClient } = require('@supabase/supabase-js');

async function getCaller(event, supabase) {
  const h = (event.headers && (event.headers.authorization || event.headers.Authorization)) || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return null;
  const { data, error } = await supabase.auth.getUser(m[1]);
  if (error || !data || !data.user) return null;
  return data.user;
}

const deny = (code, msg) => ({
  statusCode: code,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ error: msg }),
});

module.exports = { getCaller, deny };
