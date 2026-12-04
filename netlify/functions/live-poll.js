// netlify/functions/live-poll.js
//
// SCHEDULED function (see netlify.toml) — runs every minute. Finds
// bouts seeded by seed-live-card.js that are 'scheduled' or 'live' and
// scheduled for today, re-fetches each from Cito's Bout Detail endpoint
// (the same one sync-bout-detail.js uses), and UPSERTS the current
// whole-fight-so-far stats into mma_stats (round_number = 0) for both
// fighters. It does NOT compute Fight Points itself — calculate-team-
// score.js / the frontend compute points on read from mma_stats, same
// as for completed fights, so a live fight's score updates for free
// the moment this writes new numbers.
//
// Supabase Realtime is enabled on mma_stats and bouts (see migration
// enable_realtime_live_scoring), so any client subscribed to those
// tables gets pushed the update within ~1 min of it happening in the
// cage, no polling needed on the frontend.
//
// Bout lifecycle this function drives:
//   scheduled -> live       (first time Cito reports fighters/stats present)
//   live      -> completed  (Cito reports a status/winner/method)
// A bout past 'completed' is skipped on future runs (nothing left to poll).
//
// ENV VARS: CITO_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

import { createClient } from '@supabase/supabase-js';
import scoring from './scoring.js';
const { calculateFightPoints } = scoring;

const CITO_BASE = 'https://api.citoapi.com/api/v1';

export default async (req, context) => {
  /* admin guard: scheduler or x-admin-token only */
  { const __t = process.env.ADMIN_TOKEN, __ua = req.headers.get('user-agent') || '';
    if (!/Netlify (Functions Scheduler|Clockwork)/.test(__ua) && (!__t || req.headers.get('x-admin-token') !== __t))
      return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403, headers: { 'content-type': 'application/json' } }); }
  const CITO_API_KEY = process.env.CITO_API_KEY;
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!CITO_API_KEY || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return json(500, { error: 'Missing env vars.' });
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  // IMPORTANT: this used to be `new Date().toISOString().slice(0, 10)`, i.e.
  // "today" in UTC. bout_date is stored as the US event date (e.g.
  // 2026-10-10), but a live card running into the evening in US time zones
  // crosses into the *next* UTC day hours before the card ends (e.g. 7pm
  // Central = already Oct 11 UTC). At that point `bout_date >= todayUtc`
  // silently excluded EVERY bout still in progress — confirmed live
  // tonight: once the server clock crossed into Oct 11 UTC, this stopped
  // picking up any of the card's remaining scheduled/live bouts at all.
  // A 2-day lookback buffer tolerates any timezone skew without risking
  // picking up stale unrelated bouts (status is already scoped to
  // scheduled/live, so anything old here is still an active bout, not
  // noise).
  const cutoff = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  // ?rebuild=<cito_bout_id> re-reads one bout from Cito whatever its status
  // (used to repair stats written with the old name-matching bug).
  const rebuild = new URL(req.url).searchParams.get('rebuild');
  let boutQ = supabase.from('bouts').select('id, cito_bout_id, fighter_a, fighter_b, status, bout_date').not('cito_bout_id', 'is', null);
  boutQ = rebuild ? boutQ.eq('cito_bout_id', String(rebuild)) : boutQ.in('status', ['scheduled', 'confirmed', 'live']).gte('bout_date', cutoff);
  const { data: bouts, error: boutsErr } = await boutQ;

  if (boutsErr) return json(500, { error: boutsErr.message });

  // fighter_a/fighter_b were assigned at seed time from a hardcoded
  // [nameA, nameB] pairing (see seed-live-card.js), NOT from Cito's own
  // fighters[] array order in the bout-detail response below — those two
  // orderings are not guaranteed to match. So stats are matched to the
  // right fighter by NAME, same as seed-live-card.js/sync-bout-detail.js
  // do, with array order kept only as a last-resort fallback.
  const fighterIds = Array.from(new Set(bouts.flatMap((b) => [b.fighter_a, b.fighter_b])));
  const { data: fighterRows } = fighterIds.length
    ? await supabase.from('fighters').select('id, full_name').in('id', fighterIds)
    : { data: [] };
  const nameById = new Map((fighterRows || []).map((f) => [f.id, f.full_name]));

  const summary = { checked: bouts.length, updated: 0, completed: 0, errors: [], nameMatchWarnings: [] };

  for (const bout of bouts) {
    try {
      await pollBout(bout);
    } catch (e) {
      summary.errors.push({ boutId: bout.id, message: e.message });
    }
  }

  return json(200, summary);

  async function pollBout(bout) {
    const res = await fetch(`${CITO_BASE}/ufc/bouts/${bout.cito_bout_id}`, {
      headers: { 'x-api-key': CITO_API_KEY },
    });
    if (!res.ok) throw new Error(`Cito ${res.status} for boutId ${bout.cito_bout_id}`);

    const detail = await res.json();
    const data = detail.data || detail;
    const fightersRaw = data.fighters || [];
    const roundStats = data.roundStats || data.boutStats || [];

    // IMPORTANT: Cito's Bout Detail endpoint returns fighters[] (the
    // matchup) as soon as a fight is booked — well before it starts.
    // fighters[] alone is NOT a signal the fight is happening. Only
    // roundStats[] actually having entries (or Cito's own status field
    // explicitly saying so) means strikes have actually been recorded.
    const citoStatus = (data.status || '').toLowerCase();
    const citoSaysLive = citoStatus === 'live' || citoStatus === 'in_progress' || citoStatus === 'inprogress';
    // A fight that finished fast (quick KO/sub) can go straight from
    // "booked" to Cito reporting status: completed without this function
    // ever catching it mid-fight as "live" — and some completed fights'
    // roundStats[] can come back empty even though the fight is clearly
    // over (confirmed live tonight on cito_bout_id 13164: status
    // "completed" with a winner/method, but 0 roundStats entries). A
    // completed result is just as real a signal as "live" is, so it must
    // also pass the gate below, not just citoSaysLive.
    // A bare status of 'completed'/'final' is NOT enough: on UFC Doha (2026-11-21)
    // Cito reported it for three fights that had not started and one that was
    // live, and they were all marked completed with no winner or method, which
    // also stopped them being polled. A real final has a winner or a method.
    const hasResult = !!(data.winnerFighterSlug || data.method);
    const citoSaysFinal = hasResult && (citoStatus === 'completed' || citoStatus === 'final' || !!data.winnerFighterSlug);
    const hasRealStats = roundStats.length > 0;

    if (!hasRealStats && !citoSaysLive && !citoSaysFinal) {
      // Booked but not yet fought — nothing to sync, stay 'scheduled'.
      return;
    }

    if ((bout.status === 'scheduled' || bout.status === 'confirmed')) {
      await supabase.from('bouts').update({ status: 'live', last_live_sync_at: new Date().toISOString() }).eq('id', bout.id);
    }

    const isFinal = citoSaysFinal;

    const { data: performances } = await supabase
      .from('performances')
      .select('id, fighter_id')
      .eq('bout_id', bout.id);

    const perfByFighter = new Map((performances || []).map((p) => [p.fighter_id, p.id]));

    // Match Cito's fighters[] entries to our two known fighter_ids by
    // NAME first (reliable regardless of which order Cito lists them in),
    // falling back to raw array order (A = index 0) only if a name fails
    // to match — and flagging that fallback so it's visible, since a
    // silent array-order mismatch is exactly how stats get swapped.
    const [rawA, rawB] = fightersRaw.length >= 2 ? fightersRaw : [null, null];
    const matchedByName = fightersRaw.map((f) => ({ raw: f, norm: normalizeName(f.fighterName) }));
    // Match each of our fighters to a Cito entry. Exact normalized name first;
    // then last-name match (Cito says "Zachary Reese" where we have "Zach Reese");
    // then, if one side matched, the OTHER side is the remaining Cito entry.
    // Raw array order is only used when nothing else works. The old logic fell
    // back to array order per fighter, which could hand BOTH fighters the same
    // Cito entry (identical stats on both sides of a bout).
    const lastName = (n) => normalizeName((n || '').trim().split(/\s+/).slice(-1)[0]);
    const nA = nameById.get(bout.fighter_a), nB = nameById.get(bout.fighter_b);
    const pick = (nm, taken) =>
      matchedByName.find((m) => m !== taken && m.norm === normalizeName(nm)) ||
      matchedByName.find((m) => m !== taken && lastName(m.raw.fighterName) && lastName(m.raw.fighterName) === lastName(nm));
    let nameMatchA = pick(nA, null);
    let nameMatchB = pick(nB, nameMatchA);
    if (nameMatchA && !nameMatchB && matchedByName.length === 2) nameMatchB = matchedByName.find((m) => m !== nameMatchA);
    if (nameMatchB && !nameMatchA && matchedByName.length === 2) nameMatchA = matchedByName.find((m) => m !== nameMatchB);
    if (!nameMatchA && !nameMatchB && matchedByName.length === 2) { nameMatchA = matchedByName[0]; nameMatchB = matchedByName[1]; }
    if (!nameMatchA || !nameMatchB || nameMatchA === nameMatchB) {
      summary.nameMatchWarnings.push({
        boutId: bout.id,
        fighterANameExpected: nA,
        fighterBNameExpected: nB,
        citoFighterNames: fightersRaw.map((f) => f.fighterName),
      });
    }

    const slugFor = (fighterId) => {
      if (fighterId === bout.fighter_a) return nameMatchA ? nameMatchA.raw.fighterSlug || null : null;
      if (fighterId === bout.fighter_b) return nameMatchB ? nameMatchB.raw.fighterSlug || null : null;
      return null;
    };

    let anyUpdated = false;

    for (const fighterId of [bout.fighter_a, bout.fighter_b]) {
      const performanceId = perfByFighter.get(fighterId);
      if (!performanceId) continue;

      const slug = slugFor(fighterId);
      const fighterRounds = roundStats.filter((r) => r.fighterSlug === slug);
      if (fighterRounds.length === 0) continue;

      const totals = sumRounds(fighterRounds);

      const { error: upsertErr } = await supabase
        .from('mma_stats')
        .upsert(
          { performance_id: performanceId, round_number: 0, ...totals },
          { onConflict: 'performance_id,round_number' }
        );
      if (upsertErr) throw new Error(`mma_stats upsert failed: ${upsertErr.message}`);
      // Per-round rows too, so the Live Stats popup can show the current round,
      // the round chips and the per-round feed while the fight is still going.
      const roundRows = fighterRounds
        .filter((r) => Number.isInteger(r.round) && r.round > 0)
        .map((r) => ({ performance_id: performanceId, round_number: r.round, ...sumRounds([r]) }));
      if (roundRows.length) {
        const { error: rErr } = await supabase
          .from('mma_stats')
          .upsert(roundRows, { onConflict: 'performance_id,round_number' });
        if (rErr) summary.errors.push({ boutId: bout.id, message: 'round rows upsert failed: ' + rErr.message });
      }
      anyUpdated = true;
    }

    if (anyUpdated) {
      summary.updated++;
      // Write Fight Points onto each performance row. The league screens and
      // cr_refresh_scores read performances.fantasy_points, so without this
      // live stats never turn into points.
      const { data: sRows } = await supabase
        .from('mma_stats')
        .select('*')
        .in('performance_id', [...perfByFighter.values()])
        .eq('round_number', 0);
      const statsByPerf = new Map((sRows || []).map((r) => [r.performance_id, r]));
      const idA = perfByFighter.get(bout.fighter_a);
      const idB = perfByFighter.get(bout.fighter_b);
      for (const [mine, theirs] of [[idA, idB], [idB, idA]]) {
        const me = statsByPerf.get(mine);
        if (!mine || !me) continue;
        const pts = calculateFightPoints(me, statsByPerf.get(theirs) || null).total;
        const { error: fpErr } = await supabase.from('performances').update({ fantasy_points: pts }).eq('id', mine);
        if (fpErr) summary.errors.push({ boutId: bout.id, message: 'fantasy_points update failed: ' + fpErr.message });
      }
    }

    if (isFinal) {
      // Same bug class as the stats attribution above: this must use the
      // name-matched slugs (slugFor), not raw Cito array order — this exact
      // spot was still on the old rawA/rawB logic and was confirmed live
      // tonight to award the win (and the finish bonus that depends on it)
      // to the wrong fighter.
      const winnerSlug = data.winnerFighterSlug || null;
      let winnerId = null;
      if (winnerSlug && winnerSlug === slugFor(bout.fighter_a)) winnerId = bout.fighter_a;
      else if (winnerSlug && winnerSlug === slugFor(bout.fighter_b)) winnerId = bout.fighter_b;

      await supabase
        .from('bouts')
        .update({
          status: 'completed',
          winner_id: winnerId,
          method: data.method || null,
          end_round: data.resultRound || null,
          end_time: data.resultTime || null,
          last_live_sync_at: new Date().toISOString(),
        })
        .eq('id', bout.id);
      summary.completed++;
    } else {
      await supabase.from('bouts').update({ last_live_sync_at: new Date().toISOString() }).eq('id', bout.id);
    }
  }
};

function normalizeName(name) {
  return (name || '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function sumRounds(rounds) {
  const totals = {
    sig_strikes_landed: 0,
    sig_strikes_attempted: 0,
    total_strikes_landed: 0,
    head_strikes: 0,
    body_strikes: 0,
    leg_strikes: 0,
    distance_strikes: 0,
    clinch_strikes: 0,
    ground_strikes: 0,
    knockdowns: 0,
    takedowns_landed: 0,
    takedowns_attempted: 0,
    control_time_seconds: 0,
    submission_attempts: 0,
    reversals: 0,
  };
  for (const r of rounds) {
    const sig = parseXofY(r.significantStrikes);
    const td = parseXofY(r.takedowns);
    totals.sig_strikes_landed += sig.landed;
    totals.sig_strikes_attempted += sig.attempted;
    totals.total_strikes_landed += parseXofY(r.totalStrikes).landed;
    totals.head_strikes += parseXofY(r.head).landed;
    totals.body_strikes += parseXofY(r.body).landed;
    totals.leg_strikes += parseXofY(r.leg).landed;
    totals.distance_strikes += parseXofY(r.distance).landed;
    totals.clinch_strikes += parseXofY(r.clinch).landed;
    totals.ground_strikes += parseXofY(r.ground).landed;
    totals.knockdowns += r.knockdowns || 0;
    totals.takedowns_landed += td.landed;
    totals.takedowns_attempted += td.attempted;
    totals.control_time_seconds += parseControlTime(r.controlTime);
    totals.submission_attempts += r.submissionAttempts || 0;
    totals.reversals += r.reversals || 0;
  }
  return totals;
}

function parseXofY(str) {
  if (!str) return { landed: 0, attempted: 0 };
  const m = String(str).match(/(\d+)\s*of\s*(\d+)/i);
  if (!m) return { landed: 0, attempted: 0 };
  return { landed: parseInt(m[1], 10), attempted: parseInt(m[2], 10) };
}

function parseControlTime(str) {
  if (!str) return 0;
  const m = String(str).match(/(\d+):(\d+)/);
  if (!m) return 0;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

function json(status, body) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
