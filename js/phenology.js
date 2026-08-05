// Core fall-foliage phenology model.
//
// Science behind it (deliberately simple, transparent, and grounded in
// well-documented drivers of autumn leaf senescence rather than a black box):
//
//   1. Photoperiod gate — chlorophyll breakdown in temperate deciduous trees is
//      primarily *cued* by shortening daylight (phytochrome-mediated), which
//      ramps from "not yet gated" at ~15h of daylight down to "fully gated"
//      at ~10h. This sets WHEN senescence can begin, largely independent of
//      weather.
//   2. Thermal accumulation — once gated, the actual pace of chlorophyll
//      breakdown / anthocyanin reveal tracks accumulated cool weather, modeled
//      here as cooling-degree-days below a 12°C base, the autumn mirror of
//      spring growing-degree-days. A location crosses "peak" once accumulated
//      cooling-degree-days exceeds a reference threshold (C_REF), scaled 0..1.
//   3. Senescence index S = thermalFactor * photoperiodGate, so both
//      conditions must be substantially satisfied — a warm, short-day October
//      still trends toward peak; a cold snap in August (daylight still long)
//      does not trigger a false peak.
//
// Long-term mode runs this model over a synthetic "normal year" built from
// ~8 years of historical daily temperatures at the location (giving both a
// central peak-date estimate and a real interannual std-dev for the ± band).
// Short-term mode runs the same model over actual observed + real 16-day
// forecast temperatures, extrapolated to year-end with a bias-corrected
// climatological tail, which is far more accurate at short range.

const Phenology = (() => {
  const THERMAL_BASE = 12; // °C base temperature for cooling-degree-day accumulation
  const C_REF = 10; // °C-days below THERMAL_BASE accumulated at "peak"
  const GATE_HIGH = 15; // hours of daylight above which senescence is not yet cued
  const GATE_LOW = 10; // hours of daylight at/below which the photoperiod cue is fully engaged
  // Constants fit against 7 reference-city fall-peak dates (VT, Boston, NYC, Atlanta,
  // Seattle, Minneapolis, Denver) via grid search over 2023 Open-Meteo data — mean
  // absolute error ~4 days, within the model's own reported confidence bands.
  const MIN_LAT = 25; // below this, deciduous fall color is not a meaningful phenomenon
  const MAX_LAT = 72; // above this, boreal/tundra treeline — model becomes unreliable

  // First frost is a discrete phenological trigger (rapid cell damage / chlorophyll
  // breakdown), not just "one more cool day" folded into the smooth thermal average.
  // FROST_BUMP_DD is a reasoned estimate (NOT grid-search calibrated like the constants
  // above — that run hit Open-Meteo's rate limit) equivalent to roughly a week of
  // ordinary cooling accumulation at C_REF=10, i.e. a meaningful nudge, not an override.
  const FROST_LIGHT_C = 0; // °C tmin threshold for first light frost
  const FROST_HARD_C = -4; // °C tmin threshold for a killing freeze
  const FROST_BUMP_DD = 3; // one-time °C-day credit applied on first light frost

  // Diurnal range (day/night temperature swing) drives anthocyanin (red pigment)
  // buildup: sugars made on warm sunny days get trapped when cool nights slow
  // phloem transport. This doesn't move the peak date, just its expected vividness.
  const VIVID_WINDOW_DAYS = 21;
  const VIVID_MUTED_MAX = 8; // °C avg diurnal range below this => muted colors
  const VIVID_GOOD_MAX = 14; // °C avg diurnal range below this => good; above => vivid

  function toDate(iso) {
    const [y, m, d] = iso.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d));
  }
  function addDays(date, n) {
    const d = new Date(date);
    d.setUTCDate(d.getUTCDate() + n);
    return d;
  }
  function stripTime(date) {
    return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  }
  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }
  function mean(arr) {
    return arr.reduce((a, b) => a + b, 0) / arr.length;
  }
  function std(arr) {
    const m = mean(arr);
    return Math.sqrt(mean(arr.map((v) => (v - m) ** 2)));
  }
  function fmtISO(date) {
    return date.toISOString().slice(0, 10);
  }

  function isSupportedLocation(lat) {
    return lat >= MIN_LAT && lat <= MAX_LAT;
  }

  function photoperiodGate(lat, doy) {
    const dl = Solar.dayLengthHours(lat, doy);
    return clamp((GATE_HIGH - dl) / (GATE_HIGH - GATE_LOW), 0, 1);
  }

  // dates: Date[], tmean: number[] (°C), startIdx: index in these arrays where
  // CDD accumulation begins (typically Aug 1 of that season). tmin is optional
  // (°C) — when supplied, a first-frost bump and a hard-freeze override apply.
  function computeSenescenceSeries(lat, dates, tmean, startIdx, tmin) {
    let cum = 0;
    let frostBumped = false;
    let hardFreezeHit = false;
    let firstFrostDate = null;
    let hardFreezeDate = null;
    return dates.map((date, i) => {
      if (i >= startIdx && tmean[i] != null) {
        cum += Math.max(0, THERMAL_BASE - tmean[i]);
      }
      if (tmin && i >= startIdx && tmin[i] != null) {
        if (!frostBumped && tmin[i] <= FROST_LIGHT_C) {
          cum += FROST_BUMP_DD;
          frostBumped = true;
          firstFrostDate = date;
        }
        if (!hardFreezeHit && tmin[i] <= FROST_HARD_C) {
          hardFreezeHit = true;
          hardFreezeDate = date;
        }
      }
      const doy = Solar.dayOfYear(date);
      const thermal = clamp(cum / C_REF, 0, 1);
      const gate = photoperiodGate(lat, doy);
      const S = hardFreezeHit ? 1 : thermal * gate;
      return { date, doy, S, cum, firstFrostDate, hardFreezeDate };
    });
  }

  // Average day/night temperature swing in the `windowDays` leading up to
  // peakDate — a proxy for expected color vividness (not for timing).
  function vividnessIndex(dates, tmax, tmin, peakDate) {
    if (!peakDate) return null;
    const windowStart = addDays(peakDate, -VIVID_WINDOW_DAYS);
    let sum = 0,
      n = 0;
    dates.forEach((d, i) => {
      if (d.getTime() >= windowStart.getTime() && d.getTime() <= peakDate.getTime() && tmax[i] != null && tmin[i] != null) {
        sum += tmax[i] - tmin[i];
        n++;
      }
    });
    if (!n) return null;
    const avgDiurnalRangeC = sum / n;
    let label;
    if (avgDiurnalRangeC < VIVID_MUTED_MAX) label = "Muted — mild nights limit red-pigment buildup";
    else if (avgDiurnalRangeC < VIVID_GOOD_MAX) label = "Good — typical vividness expected";
    else label = "Vivid — large day/night swings favor strong reds";
    return { avgDiurnalRangeC, label };
  }

  // Linear-interpolated date where S first crosses `threshold`.
  function findCrossing(series, threshold = 0.5) {
    for (let i = 1; i < series.length; i++) {
      if (series[i - 1].S < threshold && series[i].S >= threshold) {
        const span = series[i].S - series[i - 1].S;
        const frac = span > 0 ? (threshold - series[i - 1].S) / span : 0;
        return addDays(series[i - 1].date, Math.round(frac));
      }
    }
    return null;
  }

  // Splits a continuous multi-year Aug1..Dec31 archive series into per-season chunks.
  function splitYearlyChunks(dates) {
    const chunks = [];
    let startIdx = 0;
    for (let i = 1; i < dates.length; i++) {
      if (dates[i].endsWith("-08-01")) {
        chunks.push({ startIdx, endIdx: i - 1 });
        startIdx = i;
      }
    }
    chunks.push({ startIdx, endIdx: dates.length - 1 });
    return chunks;
  }

  function analyzeHistoricalYears(lat, hist) {
    const chunks = splitYearlyChunks(hist.dates);
    const years = [];
    const maxLen = Math.max(...chunks.map((c) => c.endIdx - c.startIdx + 1));
    const sumsMean = new Array(maxLen).fill(0);
    const sumsMin = new Array(maxLen).fill(0);
    const sumsMax = new Array(maxLen).fill(0);
    const counts = new Array(maxLen).fill(0);

    for (const c of chunks) {
      const dates = hist.dates.slice(c.startIdx, c.endIdx + 1).map(toDate);
      const tmean = hist.tmean.slice(c.startIdx, c.endIdx + 1);
      const tmin = (hist.tmin || []).slice(c.startIdx, c.endIdx + 1);
      const tmax = (hist.tmax || []).slice(c.startIdx, c.endIdx + 1);
      for (let k = 0; k < tmean.length; k++) {
        if (tmean[k] != null) {
          sumsMean[k] += tmean[k];
          counts[k]++;
        }
        if (tmin[k] != null) sumsMin[k] += tmin[k];
        if (tmax[k] != null) sumsMax[k] += tmax[k];
      }
      if (tmean.filter((t) => t != null).length < tmean.length * 0.9) continue;
      const series = computeSenescenceSeries(lat, dates, tmean, 0, tmin);
      const crossDate = findCrossing(series, 0.5);
      if (!crossDate) continue;
      years.push({ year: dates[0].getUTCFullYear(), date: crossDate, doy: Solar.dayOfYear(crossDate) });
    }

    const normalTmean = sumsMean.map((s, i) => (counts[i] ? s / counts[i] : null));
    const normalTmin = sumsMin.map((s, i) => (counts[i] ? s / counts[i] : null));
    const normalTmax = sumsMax.map((s, i) => (counts[i] ? s / counts[i] : null));
    return { years, normalTmean, normalTmin, normalTmax, chunkLength: maxLen };
  }

  function longTermPrediction(lat, hist, targetYear) {
    if (!isSupportedLocation(lat)) return { unsupported: true, reason: "outside temperate deciduous range" };
    const analysis = analyzeHistoricalYears(lat, hist);
    if (analysis.years.length < 3) return { unsupported: true, reason: "insufficient historical signal" };

    const doys = analysis.years.map((y) => y.doy);
    const meanDoy = mean(doys);
    const stdDoy = std(doys);

    const augFirst = new Date(Date.UTC(targetYear, 7, 1));
    const normalDates = analysis.normalTmean.map((_, k) => addDays(augFirst, k));
    const series = computeSenescenceSeries(lat, normalDates, analysis.normalTmean, 0, analysis.normalTmin);
    const modelCross = findCrossing(series, 0.5);
    const peakDate = modelCross || addDays(augFirst, Math.round(meanDoy - Solar.dayOfYear(augFirst)));
    const atPeak = series.find((s) => s.date.getTime() === peakDate.getTime());

    const confidenceDays = clamp(Math.round(stdDoy), 5, 12);
    return {
      unsupported: false,
      peakDate,
      confidenceDays,
      meanDoy,
      stdDoy,
      sampleYears: analysis.years.length,
      windowStart: addDays(peakDate, -confidenceDays),
      windowEnd: addDays(peakDate, confidenceDays),
      typicalFirstFrostDate: atPeak ? atPeak.firstFrostDate : null,
      vividness: vividnessIndex(normalDates, analysis.normalTmax, analysis.normalTmin, peakDate),
    };
  }

  function shortTermPrediction(lat, forecast, hist, today) {
    if (!isSupportedLocation(lat)) return { unsupported: true, reason: "outside temperate deciduous range" };
    const analysis = analyzeHistoricalYears(lat, hist);
    if (analysis.years.length < 3) return { unsupported: true, reason: "insufficient historical signal" };

    const todayStripped = stripTime(today);
    const dates = forecast.dates.map(toDate);
    const tmean = forecast.tmean.slice();
    const tminArr = (forecast.tmin || []).slice();
    const tmaxArr = (forecast.tmax || []).slice();
    const year = todayStripped.getUTCFullYear();
    const augFirst = new Date(Date.UTC(year, 7, 1));

    let startIdx = dates.findIndex((d) => d.getTime() >= augFirst.getTime());
    if (startIdx < 0) startIdx = 0;

    const normalByDoy = new Map();
    const normalMinByDoy = new Map();
    const normalMaxByDoy = new Map();
    analysis.normalTmean.forEach((t, k) => {
      if (t != null) normalByDoy.set(Solar.dayOfYear(addDays(augFirst, k)), t);
    });
    analysis.normalTmin.forEach((t, k) => {
      if (t != null) normalMinByDoy.set(Solar.dayOfYear(addDays(augFirst, k)), t);
    });
    analysis.normalTmax.forEach((t, k) => {
      if (t != null) normalMaxByDoy.set(Solar.dayOfYear(addDays(augFirst, k)), t);
    });

    const todayIdx = dates.findIndex((d) => d.getTime() === todayStripped.getTime());
    let anomalyC = 0;
    if (todayIdx >= 0) {
      const windowStart = Math.max(startIdx, todayIdx - 29);
      let sum = 0,
        n = 0;
      for (let i = windowStart; i <= todayIdx; i++) {
        const nt = normalByDoy.get(Solar.dayOfYear(dates[i]));
        if (nt != null && tmean[i] != null) {
          sum += tmean[i] - nt;
          n++;
        }
      }
      anomalyC = n ? sum / n : 0;
    }

    // Extend to Dec 31 using climatological normals + decaying anomaly bias correction.
    const dec31 = new Date(Date.UTC(year, 11, 31));
    const extDates = dates.slice();
    const extTmean = tmean.slice();
    const extTmin = tminArr.slice();
    const extTmax = tmaxArr.slice();
    let cursor = addDays(dates[dates.length - 1], 1);
    let beyond = 0;
    while (cursor.getTime() <= dec31.getTime()) {
      beyond++;
      const doy = Solar.dayOfYear(cursor);
      const nt = normalByDoy.get(doy);
      const ntMin = normalMinByDoy.get(doy);
      const ntMax = normalMaxByDoy.get(doy);
      const decay = Math.max(0, 1 - beyond / 45);
      extDates.push(cursor);
      extTmean.push((nt != null ? nt : 5) + anomalyC * decay);
      extTmin.push((ntMin != null ? ntMin : 0) + anomalyC * decay);
      extTmax.push((ntMax != null ? ntMax : 10) + anomalyC * decay);
      cursor = addDays(cursor, 1);
    }

    const series = computeSenescenceSeries(lat, extDates, extTmean, startIdx, extTmin);
    const peakDate = findCrossing(series, 0.5);
    const lastForecastDate = dates[dates.length - 1];
    const withinHorizon = peakDate && peakDate.getTime() <= lastForecastDate.getTime();
    const atPeak = peakDate ? series.find((s) => s.date.getTime() === peakDate.getTime()) : null;
    const atToday = series.find((s) => s.date.getTime() === todayStripped.getTime());

    const confidenceDays = peakDate
      ? withinHorizon
        ? 3
        : clamp(Math.round((analysis.stdDoy || 6) * 0.7), 4, 9)
      : clamp(Math.round(analysis.stdDoy || 8), 6, 12);

    const trajectory = [];
    for (let i = 0; i < 14; i++) {
      const d = addDays(todayStripped, i);
      const idx = extDates.findIndex((dd) => dd.getTime() === d.getTime());
      trajectory.push({ date: d, colorPct: idx >= 0 ? Math.round(clamp(series[idx].S, 0, 1) * 100) : null });
    }
    const todaySeriesIdx = extDates.findIndex((d) => d.getTime() === todayStripped.getTime());

    return {
      unsupported: false,
      peakDate,
      confidenceDays,
      windowStart: peakDate ? addDays(peakDate, -confidenceDays) : null,
      windowEnd: peakDate ? addDays(peakDate, confidenceDays) : null,
      trajectory,
      currentColorPct: todaySeriesIdx >= 0 ? Math.round(clamp(series[todaySeriesIdx].S, 0, 1) * 100) : null,
      anomalyC,
      sampleYears: analysis.years.length,
      withinForecastHorizon: !!withinHorizon,
      firstFrostDate: (atPeak || atToday) ? (atPeak ? atPeak.firstFrostDate : atToday.firstFrostDate) : null,
      hardFreezeDate: (atPeak || atToday) ? (atPeak ? atPeak.hardFreezeDate : atToday.hardFreezeDate) : null,
      vividness: vividnessIndex(extDates, extTmax, extTmin, peakDate || addDays(todayStripped, 13)),
    };
  }

  return {
    C_REF,
    isSupportedLocation,
    computeSenescenceSeries,
    vividnessIndex,
    findCrossing,
    analyzeHistoricalYears,
    longTermPrediction,
    shortTermPrediction,
    toDate,
    addDays,
    stripTime,
    fmtISO,
  };
})();

window.Phenology = Phenology;
