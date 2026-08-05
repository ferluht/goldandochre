// Thin client for the Open-Meteo family of APIs (no key required, CORS-enabled).
// All calls support comma-separated multi-location batching, which the heatmap
// sampler relies on to keep grid queries to a handful of HTTP requests.

const Climate = (() => {
  const FORECAST_BASE = "https://api.open-meteo.com/v1/forecast";
  const ARCHIVE_BASE = "https://archive-api.open-meteo.com/v1/archive";
  const GEOCODE_BASE = "https://geocoding-api.open-meteo.com/v1/search";

  // Open-Meteo's free anonymous tier has a modest hourly cap shared across
  // everyone hitting it from the same network. Two things blunt that:
  // (1) round coordinates before building the URL so nearby clicks reuse the
  // same cached response instead of each minting a fresh request, and
  // (2) persist the cache in localStorage so a page reload doesn't refetch.
  const LS_PREFIX = "goldandochre_cache_v1:";
  const LS_TTL_MS = {
    archive: 24 * 3600 * 1000, // historical climatology barely changes day to day
    forecast: 3 * 3600 * 1000, // forecast/actuals should stay reasonably fresh
    geocoding: 7 * 24 * 3600 * 1000,
  };

  const cache = new Map();

  function ttlFor(url) {
    if (url.includes(ARCHIVE_BASE)) return LS_TTL_MS.archive;
    if (url.includes(FORECAST_BASE)) return LS_TTL_MS.forecast;
    return LS_TTL_MS.geocoding;
  }

  function readLocalStorage(url) {
    try {
      const raw = localStorage.getItem(LS_PREFIX + url);
      if (!raw) return null;
      const { t, data } = JSON.parse(raw);
      if (Date.now() - t > ttlFor(url)) return null;
      return data;
    } catch {
      return null;
    }
  }

  function writeLocalStorage(url, data) {
    try {
      localStorage.setItem(LS_PREFIX + url, JSON.stringify({ t: Date.now(), data }));
    } catch {
      // storage full/unavailable — in-memory cache still covers this session
    }
  }

  async function getJSON(url) {
    if (cache.has(url)) return cache.get(url);
    const cached = readLocalStorage(url);
    if (cached) {
      cache.set(url, cached);
      return cached;
    }
    const res = await fetch(url);
    if (!res.ok) {
      const err = new Error(res.status === 429 ? "rate-limited" : `Open-Meteo request failed: ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const json = await res.json();
    cache.set(url, json);
    writeLocalStorage(url, json);
    return json;
  }

  // Was 0.1° (~11km) — too coarse for mountainous terrain: confirmed a real
  // case (Dilijan, Armenia) where 0.1° rounding shifted the query onto a
  // different Open-Meteo grid cell entirely, returning elevation 2469m
  // instead of 1267m for the exact coordinate, a ~1200m error that also
  // silently corrupts the temperature data feeding predictions, not just
  // the displayed elevation. Open-Meteo's own model grid is ~0.0625°
  // (~7km, empirically confirmed by comparing query vs. returned lat/lon) —
  // 0.01° (~1.1km) stays well inside a single grid cell for virtually all
  // clicks, so it keeps most of the cache-hit benefit for repeated/nearby
  // clicks without risking a different underlying data point.
  function joinCoords(points) {
    return {
      lat: points.map((p) => p.lat.toFixed(2)).join(","),
      lon: points.map((p) => p.lon.toFixed(2)).join(","),
    };
  }

  // Normalizes single- vs multi-location Open-Meteo responses into an array.
  function asArray(json) {
    return Array.isArray(json) ? json : [json];
  }

  /**
   * Actual (past_days) + forecast (forecast_days) daily mean temperature.
   * Used for the short-term / near-term model.
   */
  // Only max/min are fetched — mean is derived client-side as (max+min)/2,
  // which is also the standard convention degree-day models use anyway, so
  // this isn't a downgrade. It cuts the requested variable count from 3 to 2,
  // directly cutting Open-Meteo's per-request weight (they weight by
  // variables × locations) by roughly a third.
  async function fetchForecast(points, { pastDays = 92, forecastDays = 16 } = {}) {
    const { lat, lon } = joinCoords(points);
    const url = `${FORECAST_BASE}?latitude=${lat}&longitude=${lon}&daily=temperature_2m_max,temperature_2m_min&past_days=${pastDays}&forecast_days=${forecastDays}&timezone=auto`;
    const json = await getJSON(url);
    return asArray(json).map(normalizeDaily);
  }

  /**
   * Multi-year daily history for a location, used to build climatological
   * normals and the interannual spread of the senescence-crossing date.
   */
  async function fetchHistorical(points, startDate, endDate) {
    const { lat, lon } = joinCoords(points);
    const url = `${ARCHIVE_BASE}?latitude=${lat}&longitude=${lon}&start_date=${startDate}&end_date=${endDate}&daily=temperature_2m_max,temperature_2m_min&timezone=auto`;
    const json = await getJSON(url);
    return asArray(json).map(normalizeDaily);
  }

  function normalizeDaily(loc) {
    const d = loc.daily || {};
    const tmax = d.temperature_2m_max || [];
    const tmin = d.temperature_2m_min || [];
    const tmean = tmax.map((mx, i) => (mx != null && tmin[i] != null ? (mx + tmin[i]) / 2 : null));
    return {
      lat: loc.latitude,
      lon: loc.longitude,
      elevation: loc.elevation,
      dates: d.time || [],
      tmean,
      tmax,
      tmin,
    };
  }

  async function geocode(name) {
    const url = `${GEOCODE_BASE}?name=${encodeURIComponent(name)}&count=5&language=en&format=json`;
    const json = await getJSON(url);
    return json.results || [];
  }

  const NOMINATIM_REVERSE_BASE = "https://nominatim.openstreetmap.org/reverse";
  // Labels map-clicked pins with the nearest place name instead of raw
  // coordinates. accept-language=en forces English output (Nominatim
  // otherwise returns the local script). zoom controls how far DOWN the
  // admin hierarchy Nominatim resolves before stopping — it's not just a
  // detail hint, lower values genuinely omit finer levels from the response.
  // zoom=12 truncates before "village" ever appears (verified: a real point
  // in Ushguli, Georgia returned only county/state at zoom<=12, and only
  // gained "village": "Ushguli" once zoom reached 14+), so 16 is used here
  // to reliably reach village/hamlet level. Nominatim only sends CORS
  // headers when it sees a real browser Origin header, which fetch() always
  // supplies — verified working.
  // Ordered most-specific-first, NOT admin-hierarchy order. A point can sit
  // inside a "neighbourhood" that's itself inside a big "city" — e.g. Kojori
  // is tagged as a neighbourhood of Tbilisi in OSM, so both "city": "Tbilisi"
  // and "neighbourhood": "Kojori" appear in the same response. Checking city
  // first (as an admin-hierarchy walk would) silently returns the wrong,
  // less useful name; neighbourhood/quarter/suburb must be tried before city.
  const PLACE_FIELD_PRIORITY = [
    "village",
    "town",
    "hamlet",
    "isolated_dwelling",
    "neighbourhood",
    "quarter",
    "suburb",
    "city_district",
    "borough",
    "city",
    "municipality",
    "county",
    "state_district",
    "state",
  ];

  async function reverseGeocode(lat, lon) {
    const url = `${NOMINATIM_REVERSE_BASE}?format=jsonv2&lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}&zoom=16&addressdetails=1&accept-language=en`;
    try {
      const json = await getJSON(url);
      const a = json.address || {};
      for (const field of PLACE_FIELD_PRIORITY) {
        if (a[field]) return a[field];
      }
      return json.name || null;
    } catch {
      return null;
    }
  }

  return { fetchForecast, fetchHistorical, geocode, reverseGeocode };
})();

window.Climate = Climate;
