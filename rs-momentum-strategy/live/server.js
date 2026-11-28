'use strict';

/**
 * Long-running process for the RS-momentum strategy. Daily cadence (RS
 * ranking is a whole-universe, once-a-day computation on Daily candles —
 * unlike multibagger-screener's rolling ~100/day batch, this can't be
 * partially updated: today's cross-sectional rank needs the whole
 * universe's data on the same day). Triggers once/day, 20:00-20:30 IST,
 * after market close (matches multibagger-screener's established timing —
 * Daily candles for the completed session should be available by then).
 *
 * Flow: sync state from GitHub -> fetch fresh ~14mo Nifty+universe data ->
 * compute today's RS ranks -> diff against tracked positions (new RS>=80
 * crossings, existing positions whose rank dropped below 50) -> gate new
 * candidates on Sales Growth 3Y >=15% via Screener.in (the source's
 * fundamental confirmation, live-only per the backtest's documented
 * limitation — Screener.in has no historical point-in-time data) -> alert
 * on Telegram -> persist state.
 *
 * RUN_ONCE=1 runs immediately and exits, for manual testing.
 *
 * On Railway this runs as a CRON service (schedule `30 14 * * *` UTC =
 * 20:00 IST, vars RUN_ONCE=1 + RUN_ONCE_RETRY=1) rather than as the 24/7
 * loop() below -- it only bills while a run is in progress. loop() is kept
 * for running it as an always-on process anywhere else.
 */

const fs = require('fs');
const path = require('path');
const { fetchUniverse } = require('./fetch_universe');
const { computeTodayRanks } = require('./today_ranks');
const { diffRsMomentum } = require('./diff_tracker');
const { loginToScreener, fetchFundamentals } = require('./fundamental_screener');
const { syncFromRemote, commitAndPushTrackedState } = require('./git_state');
const { computeForwardPerformance } = require('./forward_performance');
const { RsMomentumDb } = require('./db_store');

const rsMomentumDb = new RsMomentumDb();

const UPSTOX_TOKEN = process.env.UPSTOX_ACCESS_TOKEN;
const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_IDS = ['5937539323', '-5338709046'];
const SALES_GROWTH_MIN_PCT = 15; // matches multibagger-screener's own Sales Growth 3Y threshold

// Added 2026-07-30: this batch loop used to fire every Screener.in fetch
// back-to-back with zero delay -- a burst of N unpaced requests right after
// login. Root-caused a run of consecutive "fetch failed" (connection-level,
// not an HTTP error) login failures on Railway that left symbols stuck
// fundamentalsPending for over a week, while the NSE-announcements Java
// service (same Railway project, same account) kept working fine doing one
// sparse, event-driven lookup at a time. Can't prove Screener.in's exact
// rate-limiting rule from here, but "burst vs trickle" is the one confirmed
// difference between the two -- pacing every fetch is the cheap, already-
// precedented fix (matches the DarvasBox streamer's 150ms delay between
// symbols during backfill), not a guaranteed one.
const SCREENER_FETCH_DELAY_MS = 2000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TRIGGER_START_MIN = 20 * 60; // 20:00 IST
const TRIGGER_END_MIN = 20 * 60 + 30; // 20:30 IST
const POLL_MS = 10 * 60 * 1000;
const IST_OFFSET_MIN = 5 * 60 + 30;

const TRACKED_PATH = path.join(__dirname, 'tracked_rs_momentum.json');
const LOG_PATH = path.join(__dirname, 'rs_momentum_log.json');
const FORWARD_PERF_PATH = path.join(__dirname, 'rs_momentum_forward_performance.json');
const TODAY_RANKS_PATH = path.join(__dirname, 'rs_today_ranks.json');

if (!UPSTOX_TOKEN) {
  console.error('FATAL: UPSTOX_ACCESS_TOKEN env var not set. Cannot start.');
  process.exit(1);
}

function istMinutesAndDate() {
  const now = new Date();
  const ist = new Date(now.getTime() + IST_OFFSET_MIN * 60 * 1000);
  return { minutesOfDay: ist.getUTCHours() * 60 + ist.getUTCMinutes(), dateStr: ist.toISOString().slice(0, 10) };
}

async function sendTelegramAlert(text) {
  console.log('[ALERT]', text.replace(/\n/g, ' | '));
  if (!TELEGRAM_TOKEN) return;
  for (const chatId of TELEGRAM_CHAT_IDS) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text }),
      });
      if (!res.ok) console.warn(`  Telegram send failed for chat ${chatId}: HTTP ${res.status}`);
    } catch (e) {
      console.warn(`  Telegram send error for chat ${chatId}: ${e.message}`);
    }
  }
}

function formatEntryAlert(c, fundamentals) {
  return [
    '[RS MOMENTUM] New position entered — LONG',
    `Stock: ${c.symbol}${fundamentals.companyName ? ' (' + fundamentals.companyName + ')' : ''}`,
    `Entry: ₹${c.price.toFixed(2)}`,
    `RS Rank: ${c.rsRankAtEntry.toFixed(1)}/100 (>=80 required)`,
    `Sales Growth 3Y: ${fundamentals.salesGrowth3Y}% (>=15% required)`,
    `Sector: ${fundamentals.sectorTags?.Industry || 'n/a'}`,
    'No fixed target/stop — holds while RS rank stays >=50, exits on relative weakness.',
    '(Positional, 1-2yr horizon. Alert only — no order placed.)',
  ].join('\n');
}

// Used when Screener.in is unreachable at alert time (see runOnce): the RS
// crossing is real and alerted immediately rather than silently dropped,
// but the Sales Growth 3Y gate hasn't actually been checked yet -- flagged
// explicitly so this isn't mistaken for a fully-confirmed entry.
function formatPendingEntryAlert(c) {
  return [
    '[RS MOMENTUM] New position entered — LONG (fundamentals pending)',
    `Stock: ${c.symbol}`,
    `Entry: ₹${c.price.toFixed(2)}`,
    `RS Rank: ${c.rsRankAtEntry.toFixed(1)}/100 (>=80 required)`,
    'Sales Growth 3Y: NOT YET CHECKED — Screener.in unreachable at alert time.',
    'Will auto-confirm (or retract) once Screener.in is reachable again.',
    'No fixed target/stop — holds while RS rank stays >=50, exits on relative weakness.',
    '(Positional, 1-2yr horizon. Alert only — no order placed.)',
  ].join('\n');
}

function formatFundamentalsConfirmedAlert(symbol, fundamentals) {
  return [
    `[RS MOMENTUM] ${symbol}: fundamentals confirmed`,
    `Sales Growth 3Y: ${fundamentals.salesGrowth3Y}% (>=15% required) — gate cleared.`,
    'Position remains tracked, no action needed.',
  ].join('\n');
}

function formatFundamentalsFailedAlert(symbol, fundamentals) {
  return [
    `[RS MOMENTUM] ${symbol}: retracted — fundamentals gate failed`,
    `Sales Growth 3Y: ${fundamentals ? fundamentals.salesGrowth3Y + '%' : 'unavailable'} (>=15% required) — does not clear.`,
    'This was alerted earlier as fundamentals-pending; no longer tracked.',
  ].join('\n');
}

function formatExitAlert(e) {
  const pnlStr = (e.pnlPct >= 0 ? '+' : '') + e.pnlPct.toFixed(2) + '%';
  return [
    '[RS MOMENTUM] Position closed — relative weakness',
    `Stock: ${e.symbol}`,
    `Entry: ₹${e.entryPrice.toFixed(2)} (${e.entryDate})`,
    `Exit: ₹${e.exitPrice.toFixed(2)} (${e.date})`,
    `RS Rank at exit: ${e.exitRsRank.toFixed(1)}/100 (<50 triggered exit)`,
    `P&L: ${pnlStr}`,
  ].join('\n');
}

async function runOnce() {
  const { dateStr } = istMinutesAndDate();
  console.log(`\n=== RS momentum daily run: ${new Date().toISOString()} (${dateStr}) ===`);

  await rsMomentumDb.init();
  await syncFromRemote();

  const universe = await fetchUniverse(UPSTOX_TOKEN);
  const todayRanks = computeTodayRanks(universe);
  console.log(`Computed RS ranks for ${Object.keys(todayRanks).length} stocks.`);

  // Full-universe snapshot (added 2026-07-30, consumed by the Quarterly
  // Results dashboard card's RS Rank chip): computeTodayRanks already ranks
  // every stock in this universe cross-sectionally each run, but historically
  // only symbols that crossed the RS>=80/<50 thresholds ever got written
  // anywhere (rs_momentum_log.json) -- the rest of the day's ranks were
  // computed and immediately discarded. Persisting the whole snapshot here
  // (same commitAndPushTrackedState() call below) lets other services look
  // up ANY of this universe's ~300 symbols' current rank via GithubJsonStore,
  // not just ones that already triggered a momentum alert. One caveat this
  // service's OWN daily (not intraday) cadence already implies: "today's"
  // rank is only as fresh as the last run (20:00-20:30 IST after close).
  const rankSnapshot = {};
  for (const [symbol, r] of Object.entries(todayRanks)) {
    if (r && r.today) rankSnapshot[symbol] = { rank: r.today.rank, date: r.today.date };
  }
  fs.writeFileSync(TODAY_RANKS_PATH, JSON.stringify(rankSnapshot, null, 1));

  const tracked = fs.existsSync(TRACKED_PATH) ? JSON.parse(fs.readFileSync(TRACKED_PATH, 'utf8')) : {};
  const { newCandidates, exits, updatedTracked } = diffRsMomentum(todayRanks, tracked);
  console.log(`RS>=80 crossings: ${newCandidates.length}. Exits (RS<50): ${exits.length}.`);

  const logEntries = [];

  for (const e of exits) {
    await sendTelegramAlert(formatExitAlert(e));
    logEntries.push({ type: 'EXIT', symbol: e.symbol, date: e.date, price: e.exitPrice, pnlPct: e.pnlPct });
    await rsMomentumDb.upsertStatus({ symbol: e.symbol, status: 'EXIT', date: e.date, price: e.exitPrice, pnlPct: e.pnlPct });
  }

  const username = process.env.SCREENER_USERNAME;
  const password = process.env.SCREENER_PASSWORD;
  let cookies = null;
  if (!username || !password) {
    console.error('SCREENER_USERNAME/SCREENER_PASSWORD not set — Sales Growth gate unavailable this run.');
  } else {
    try {
      cookies = await loginToScreener(username, password);
    } catch (e1) {
      // Screener.in has been unreachable from Railway for extended stretches
      // (ETIMEDOUT at connect, not a Screener.in outage -- see 2026-07-22
      // investigation). This used to throw out of runOnce() entirely,
      // silently dropping any RS>=80 crossing found the same day and also
      // skipping the state commit for already-processed exits below. Now:
      // treat it as "gate temporarily unavailable" rather than fatal.
      console.warn(`Screener.in login failed (${e1.message}) — Sales Growth gate unavailable this run, alerting new candidates as fundamentals-pending.`);
    }
  }

  if (newCandidates.length > 0) {
    for (const c of newCandidates) {
      if (!cookies) {
        updatedTracked[c.symbol] = {
          entryDate: c.date,
          entryPrice: c.price,
          rsRankAtEntry: c.rsRankAtEntry,
          salesGrowth3Y: null,
          fundamentalsPending: true,
        };
        await sendTelegramAlert(formatPendingEntryAlert(c));
        logEntries.push({ type: 'ENTRY_PENDING', symbol: c.symbol, date: c.date, price: c.price, rsRankAtEntry: c.rsRankAtEntry });
        await rsMomentumDb.upsertStatus({ symbol: c.symbol, status: 'ENTRY_PENDING', date: c.date, price: c.price, rsRankAtEntry: c.rsRankAtEntry });
        continue;
      }
      try {
        await sleep(SCREENER_FETCH_DELAY_MS);
        const fundamentals = await fetchFundamentals(c.symbol, cookies);
        if (!fundamentals) {
          console.log(`  ${c.symbol}: could not fetch fundamentals, skipping.`);
          continue;
        }
        if (fundamentals.salesGrowth3Y == null || fundamentals.salesGrowth3Y < SALES_GROWTH_MIN_PCT) {
          console.log(`  ${c.symbol}: RS>=80 but Sales Growth 3Y (${fundamentals.salesGrowth3Y}%) doesn't clear ${SALES_GROWTH_MIN_PCT}% — not tracked.`);
          continue;
        }
        updatedTracked[c.symbol] = {
          entryDate: c.date,
          entryPrice: c.price,
          rsRankAtEntry: c.rsRankAtEntry,
          salesGrowth3Y: fundamentals.salesGrowth3Y,
        };
        await sendTelegramAlert(formatEntryAlert(c, fundamentals));
        logEntries.push({ type: 'ENTRY', symbol: c.symbol, date: c.date, price: c.price, rsRankAtEntry: c.rsRankAtEntry, salesGrowth3Y: fundamentals.salesGrowth3Y });
        await rsMomentumDb.upsertStatus({
          symbol: c.symbol, companyName: fundamentals.companyName, status: 'ENTRY', date: c.date,
          price: c.price, rsRankAtEntry: c.rsRankAtEntry, salesGrowth3Y: fundamentals.salesGrowth3Y,
        });
      } catch (e2) {
        console.warn(`  ${c.symbol}: fundamentals check failed (${e2.message}) — not tracked this run.`);
      }
    }
  }

  // Retry the Sales Growth gate for positions alerted earlier as
  // fundamentals-pending (only possible once Screener.in is reachable
  // again). Confirms them in place or retracts them -- either way the user
  // gets a follow-up instead of an unconfirmed entry sitting silently.
  if (cookies) {
    const pendingSymbols = Object.keys(updatedTracked).filter((s) => updatedTracked[s].fundamentalsPending);
    for (const symbol of pendingSymbols) {
      try {
        await sleep(SCREENER_FETCH_DELAY_MS);
        // Captured before mutating/deleting updatedTracked[symbol] below --
        // both outcomes need the ORIGINAL pending entry's rsRankAtEntry/price
        // carried forward, or the dashboard card for this event has nothing
        // to show (see fix note on the log entries just below).
        const { rsRankAtEntry, entryPrice } = updatedTracked[symbol];
        const fundamentals = await fetchFundamentals(symbol, cookies);
        if (fundamentals && fundamentals.salesGrowth3Y != null && fundamentals.salesGrowth3Y >= SALES_GROWTH_MIN_PCT) {
          updatedTracked[symbol].salesGrowth3Y = fundamentals.salesGrowth3Y;
          delete updatedTracked[symbol].fundamentalsPending;
          await sendTelegramAlert(formatFundamentalsConfirmedAlert(symbol, fundamentals));
          // date/rsRankAtEntry/price were missing here previously -- the
          // dashboard's renderRsMomentum renders one card per raw log event
          // (index.html reads r.rsRankAtEntry/r.date directly off THIS
          // object, not a per-symbol summary), so a FUNDAMENTALS_CONFIRMED/
          // FAILED event with neither showed a card with no RS Rank and no
          // date at all -- reported 2026-07-30.
          logEntries.push({
            type: 'FUNDAMENTALS_CONFIRMED', symbol, date: dateStr, price: entryPrice,
            rsRankAtEntry, salesGrowth3Y: fundamentals.salesGrowth3Y,
          });
          await rsMomentumDb.upsertStatus({
            symbol, companyName: fundamentals.companyName, status: 'FUNDAMENTALS_CONFIRMED', date: dateStr,
            price: entryPrice, rsRankAtEntry, salesGrowth3Y: fundamentals.salesGrowth3Y,
          });
        } else {
          await sendTelegramAlert(formatFundamentalsFailedAlert(symbol, fundamentals));
          logEntries.push({ type: 'FUNDAMENTALS_FAILED', symbol, date: dateStr, price: entryPrice, rsRankAtEntry });
          await rsMomentumDb.upsertStatus({ symbol, status: 'FUNDAMENTALS_FAILED', date: dateStr, price: entryPrice, rsRankAtEntry });
          delete updatedTracked[symbol];
        }
      } catch (e3) {
        console.warn(`  ${symbol}: pending fundamentals retry failed (${e3.message}) — still pending.`);
      }
    }
  }

  fs.writeFileSync(TRACKED_PATH, JSON.stringify(updatedTracked, null, 1));
  let fullLog = fs.existsSync(LOG_PATH) ? JSON.parse(fs.readFileSync(LOG_PATH, 'utf8')) : [];
  if (logEntries.length > 0) {
    fullLog = [...fullLog, ...logEntries];
    fs.writeFileSync(LOG_PATH, JSON.stringify(fullLog, null, 1));
  }

  // "How did it do after we alerted it" -- reuses the universe data already
  // fetched above (no extra Upstox calls), shown on the dashboard. See
  // forward_performance.js's docstring.
  const forwardPerformance = computeForwardPerformance(fullLog, universe.bySymbol);
  fs.writeFileSync(FORWARD_PERF_PATH, JSON.stringify(forwardPerformance, null, 1));
  console.log(`Forward performance computed for ${forwardPerformance.length} symbol(s).`);

  await commitAndPushTrackedState(dateStr);
  console.log(`=== Run complete: ${new Date().toISOString()} ===`);
}

function fmtMinutes(m) {
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

async function loop() {
  let lastRunDate = null;
  let gaveUpDate = null;
  console.log(`RS momentum strategy: waiting for the next ${fmtMinutes(TRIGGER_START_MIN)}-${fmtMinutes(TRIGGER_END_MIN)} IST window...`);
  while (true) {
    const { minutesOfDay, dateStr } = istMinutesAndDate();
    if (minutesOfDay >= TRIGGER_START_MIN && minutesOfDay < TRIGGER_END_MIN && lastRunDate !== dateStr) {
      try {
        await runOnce();
        lastRunDate = dateStr;
        console.log("Waiting for tomorrow's window...");
      } catch (e) {
        console.error('Daily run failed:', e);
        // lastRunDate is only marked on success (below), so a failed attempt
        // gets retried at the next POLL_MS tick as long as we're still
        // inside today's window, instead of waiting until tomorrow after a
        // single transient blip (real incident: a Screener.in connection
        // blip around 2026-07-26/27 silently cost multiple consecutive days
        // across this and the multibagger service). Same fix applied there
        // after a recurrence on 2026-08-01.
        await sendTelegramAlert(`⚠️ RS momentum strategy: daily run attempt failed, retrying within today's window.\n${e.message}`).catch((err) => console.error('Failure alert itself failed:', err.message));
      }
    } else if (minutesOfDay >= TRIGGER_END_MIN && lastRunDate !== dateStr && gaveUpDate !== dateStr) {
      // Window closed with every retry inside it failing -- distinct,
      // one-time alert (not repeated on every later poll tick) so a fully
      // lost day is still surfaced instead of just going quiet.
      gaveUpDate = dateStr;
      console.error("Today's window closed with no successful run.");
      await sendTelegramAlert("⚠️ RS momentum strategy: today's window closed — no ranking, no dashboard update.").catch((err) => console.error('Failure alert itself failed:', err.message));
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

// Cron mode (Railway cron service, fired at 20:00 IST): one process per day
// instead of a 24/7 poller, so the retry-within-window + failure alerts that
// loop() gives us have to live here too -- otherwise a single transient
// Screener.in/Upstox blip would silently cost the day (see loop()'s comments).
// Same cadence as loop(): up to 3 attempts, POLL_MS (10 min) apart, i.e.
// still inside the 20:00-20:30 IST window.
const CRON_MAX_ATTEMPTS = 3;

async function runOnceWithRetries() {
  for (let attempt = 1; attempt <= CRON_MAX_ATTEMPTS; attempt++) {
    try {
      await runOnce();
      return;
    } catch (e) {
      console.error(`Daily run attempt ${attempt}/${CRON_MAX_ATTEMPTS} failed:`, e);
      if (attempt < CRON_MAX_ATTEMPTS) {
        await sendTelegramAlert(`⚠️ RS momentum strategy: daily run attempt failed, retrying within today's window.\n${e.message}`).catch((err) => console.error('Failure alert itself failed:', err.message));
        await sleep(POLL_MS);
      }
    }
  }
  console.error("Today's window closed with no successful run.");
  await sendTelegramAlert("⚠️ RS momentum strategy: today's window closed — no ranking, no dashboard update.").catch((err) => console.error('Failure alert itself failed:', err.message));
  throw new Error('All daily run attempts failed');
}

module.exports = { runOnce };

if (require.main === module) {
  if (process.env.RUN_ONCE === '1') {
    // RUN_ONCE_RETRY=1 is what the Railway cron service sets; plain RUN_ONCE=1
    // keeps its old single-shot behaviour for manual local runs.
    (process.env.RUN_ONCE_RETRY === '1' ? runOnceWithRetries() : runOnce())
      .then(() => process.exit(0))
      .catch((e) => {
        console.error(e);
        process.exit(1);
      });
  } else {
    loop();
  }
}
