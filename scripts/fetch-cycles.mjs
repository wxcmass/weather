import fs from 'node:fs/promises';
import path from 'node:path';

const HISTORY_FILE = path.resolve('bufr-history.json');
const MAX_CYCLES_PER_MODEL = 12;
const CYCLE_SECONDS = 6 * 3600;

// TODO: Update these coordinates to match your dashboard's location
const LAT = 42.4167;
const LON = -71.6828;

// TODO: Adjust endpoint URLs / model slugs to match your HTML CONFIG
const MODELS = [
  {
    key: 'ecmwf',
    runModel: 'ecmwf_ifs025',
    metaUrl: 'https://api.open-meteo.com/data/ecmwf_ifs025/static/meta.json',
    forecastUrl: `https://api.open-meteo.com/v1/ecmwf?latitude=${LAT}&longitude=${LON}&hourly=precipitation,rain,snowfall&precipitation_unit=inch&forecast_days=10&timezone=UTC`
  },
  {
    key: 'gfs',
    runModel: 'gfs_seamless',
    metaUrl: 'https://api.open-meteo.com/data/ncep_gfs025/static/meta.json',
    forecastUrl: `https://api.open-meteo.com/v1/gfs?latitude=${LAT}&longitude=${LON}&hourly=precipitation,rain,snowfall&precipitation_unit=inch&forecast_days=10&timezone=UTC`
  },
  {
    key: 'rrfs',
    runModel: 'ncep_rrfs_conus',
    metaUrl: 'https://api.open-meteo.com/data/ncep_rrfs_conus/static/meta.json',
    forecastUrl: `https://api.open-meteo.com/v1/forecast?latitude=${LAT}&longitude=${LON}&models=ncep_rrfs_conus&hourly=precipitation,rain,snowfall&precipitation_unit=inch&timezone=UTC`
  }
];

async function loadHistory() {
  try {
    const raw = await fs.readFile(HISTORY_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return { updatedAt: null, models: {} };
  }
}

// Fetches one specific past run from the Single Runs API. Returns null if it is not available.
async function fetchPastRun(model, initUnix) {
  const run = new Date(initUnix * 1000).toISOString().slice(0, 16);
  const url = `https://single-runs-api.open-meteo.com/v1/forecast?latitude=${LAT}&longitude=${LON}&models=${model.runModel}&run=${run}&hourly=precipitation,rain,snowfall&precipitation_unit=inch&forecast_days=10&timezone=UTC`;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      console.warn(`[${model.key}] Backfill ${run}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      return null;
    }
    const { hourly } = await res.json();
    const valid = (hourly?.precipitation || []).filter((v) => v !== null).length;
    return valid >= 24 ? hourly : null;
  } catch (err) {
    console.warn(`[${model.key}] Backfill ${run}: ${err.message}`);
    return null;
  }
}

// Fills any missing cycles (missed or delayed workflow runs) among the newest MAX_CYCLES_PER_MODEL.
async function backfill(history, model, latestInit) {
  const newest = Math.floor(latestInit / CYCLE_SECONDS) * CYCLE_SECONDS;
  const list = [...(history.models[model.key] || [])];
  let added = 0;

  for (let i = 0; i < MAX_CYCLES_PER_MODEL; i++) {
    const initUnix = newest - i * CYCLE_SECONDS;
    if (list.some((entry) => entry.initUnix === initUnix)) continue;
    const hourly = await fetchPastRun(model, initUnix);
    if (!hourly) continue;
    const initDate = new Date(initUnix * 1000);
    list.push({
      cycleId: initDate.toISOString(),
      cycleLabel: `${String(initDate.getUTCHours()).padStart(2, '0')}Z`,
      initUnix,
      fetchedAt: new Date().toISOString(),
      hourly
    });
    added++;
  }

  if (!added) return false;
  history.models[model.key] = list.sort((a, b) => b.initUnix - a.initUnix).slice(0, MAX_CYCLES_PER_MODEL);
  console.log(`[${model.key}] Backfilled ${added} cycle(s).`);
  return true;
}

async function main() {
  const history = await loadHistory();
  let changed = false;
  const latestInits = new Map();

  for (const model of MODELS) {
    try {
      const metaRes = await fetch(model.metaUrl);
      if (!metaRes.ok) {
        console.warn(`[${model.key}] Meta fetch failed: HTTP ${metaRes.status}`);
        continue;
      }

      const meta = await metaRes.json();
      // Open-Meteo meta.json exposes last_run_initialisation_time (Unix seconds)
      const initUnix = meta.last_run_initialisation_time;
      if (!initUnix) {
        console.warn(`[${model.key}] Missing last_run_initialisation_time`);
        continue;
      }

      latestInits.set(model, initUnix);

      const initDate = new Date(initUnix * 1000);
      const cycleHour = initDate.getUTCHours();
      const cycleLabel = `${String(cycleHour).padStart(2, '0')}Z`;
      const cycleId = initDate.toISOString(); // e.g., "2026-12-17T18:00:00.000Z"

      // Only record 00Z, 06Z, 12Z, and 18Z synoptic cycles
      if (![0, 6, 12, 18].includes(cycleHour)) {
        console.log(`[${model.key}] Skipping off-synoptic cycle ${cycleLabel} (${cycleId})`);
        continue;
      }

      const existing = history.models[model.key] || [];
      if (existing.some((entry) => entry.cycleId === cycleId)) {
        console.log(`[${model.key}] Cycle ${cycleId} already saved.`);
        continue;
      }

      console.log(`[${model.key}] New cycle detected: ${cycleId} (${cycleLabel}). Fetching forecast...`);
      const fcRes = await fetch(model.forecastUrl);
      if (!fcRes.ok) {
        console.warn(`[${model.key}] Forecast fetch failed: HTTP ${fcRes.status}`);
        continue;
      }

      const forecast = await fcRes.json();

      const updatedList = [
        {
          cycleId,
          cycleLabel,
          initUnix,
          fetchedAt: new Date().toISOString(),
          hourly: forecast.hourly || {}
        },
        ...existing
      ]
        // Keep newest cycles first, capped at MAX_CYCLES_PER_MODEL
        .sort((a, b) => b.initUnix - a.initUnix)
        .slice(0, MAX_CYCLES_PER_MODEL);

      history.models[model.key] = updatedList;
      changed = true;
    } catch (err) {
      console.error(`[${model.key}] Error:`, err.message);
    }
  }

  for (const [model, latestInit] of latestInits) {
    if (await backfill(history, model, latestInit)) changed = true;
  }

  if (changed) {
    history.updatedAt = new Date().toISOString();
    await fs.writeFile(HISTORY_FILE, JSON.stringify(history, null, 2) + '\n', 'utf8');
    console.log('Saved updated bufr-history.json');
  } else {
    console.log('No updates needed.');
  }
}

main();
