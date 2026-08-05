(() => {
  const map = L.map("map", { worldCopyJump: true }).setView([42.5, 44.5], 7); // Caucasus
  // Switched from Wikimedia's "osm-intl" (which supported forced English
  // labels via lang=en) to standard OSM tiles after confirming Wikimedia
  // permanently rejects any tile not already popular/cached on its edge for
  // third-party referers/UAs — not a rate limit that pacing could work
  // around (verified: the same single uncached tile 403'd on 8/8 repeated
  // sequential requests with delays). Matched the grey-tile bug reported
  // after deploying, since a real user's pans/zooms are mostly cache misses.
  // tile.openstreetmap.org — the tile service OSM actually sanctions for
  // reasonable-traffic third-party use — passed a 20-request burst 20/20.
  // Trade-off accepted: place labels revert to local script (no lang=en
  // equivalent here); only major cities render in English.
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenStreetMap contributors",
    maxZoom: 19,
  }).addTo(map);
  // Drop Leaflet's own branding prefix from the attribution control;
  // the actual required map-data attribution above is untouched.
  map.attributionControl.setPrefix(false);

  let mode = "long"; // 'long' | 'short'
  const today = new Date();

  // Pinned points persist on the map so the user can build up and compare
  // several locations instead of each click replacing the last one. Keyed by
  // a rounded "lat,lon" string. Each pin caches its fetched climate data and
  // computed predictions so switching modes / re-selecting a pin doesn't
  // necessarily refetch. Pins can additionally be added to the bottom
  // timeline strip, which always compares long-term predicted peak dates.
  const pins = new Map();
  let activePinKey = null;

  const statusText = document.getElementById("status-text");
  const sidebarEmpty = document.getElementById("sidebar-empty");
  const sidebarContent = document.getElementById("sidebar-content");
  const timelinePanel = document.getElementById("timeline-panel");
  const timelineInner = document.getElementById("timeline-inner");
  const timelineZoomLabel = document.getElementById("timeline-zoom-label");

  let timelineZoom = 100; // percent width of the scrollable inner track; 100 = fit container
  document.getElementById("timeline-zoom-in").addEventListener("click", () => setTimelineZoom(timelineZoom * 2));
  document.getElementById("timeline-zoom-out").addEventListener("click", () => setTimelineZoom(timelineZoom / 2));
  function setTimelineZoom(z) {
    timelineZoom = Math.max(100, Math.min(1600, z));
    timelineZoomLabel.textContent = `${timelineZoom}%`;
    renderTimelinePanel();
  }

  function setStatus(msg) {
    statusText.textContent = msg;
  }

  const isMobileLayout = () => window.matchMedia("(max-width: 768px)").matches;
  // On the mobile stacked layout the sidebar sits below the map instead of
  // beside it, so selecting a pin wouldn't otherwise show any visible
  // feedback above the fold.
  function scrollSidebarIntoViewOnMobile() {
    if (isMobileLayout()) {
      document.getElementById("sidebar").scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  function pinKey(lat, lon) {
    return `${lat.toFixed(3)},${lon.toFixed(3)}`;
  }

  // ---------- pin persistence (survives reload) ----------
  // Only the identity (lat/lon/label/timeline membership) is persisted —
  // predictions are recomputed on restore rather than stored, since "today"
  // moves and stale cached predictions would silently drift out of date.
  // Actual climate data still comes back fast via Climate's own localStorage
  // cache, so restoring is normally network-free within its TTL.
  const PINS_LS_KEY = "goldandochre_pins_v1";
  function savePinsToStorage() {
    try {
      const data = [...pins.values()].map((p) => ({ lat: p.lat, lon: p.lon, label: p.label, labelSource: p.labelSource, inTimeline: p.inTimeline }));
      localStorage.setItem(PINS_LS_KEY, JSON.stringify(data));
    } catch {
      // storage full/unavailable — pins just won't survive a reload this time
    }
  }
  function loadPinsFromStorage() {
    try {
      const raw = localStorage.getItem(PINS_LS_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  function friendlyError(e, fallbackPrefix) {
    if (e.status === 429) return "Open-Meteo's free hourly request limit was hit — it resets within the hour, try again shortly.";
    return `${fallbackPrefix}: ${e.message}`;
  }

  // ---------- mode toggle ----------
  document.getElementById("mode-long").addEventListener("click", () => setMode("long"));
  document.getElementById("mode-short").addEventListener("click", () => setMode("short"));
  async function setMode(m) {
    mode = m;
    document.getElementById("mode-long").classList.toggle("active", m === "long");
    document.getElementById("mode-short").classList.toggle("active", m === "short");

    // Long-term recompute is free (pure computation on cached history);
    // short-term needs a forecast fetch per pin the first time.
    await Promise.all([...pins.values()].map((pin) => ensurePrediction(pin).catch(() => {})));
    pins.forEach(updateMarkerStyle);
    if (activePinKey && pins.has(activePinKey)) showPin(activePinKey);
  }

  // ---------- search ----------
  const searchInput = document.getElementById("search-input");
  const searchResults = document.getElementById("search-results");
  let searchTimer = null;
  searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    const q = searchInput.value.trim();
    if (q.length < 2) {
      searchResults.classList.remove("visible");
      return;
    }
    searchTimer = setTimeout(async () => {
      try {
        const results = await Climate.geocode(q);
        searchResults.innerHTML = "";
        results.forEach((r) => {
          const div = document.createElement("div");
          div.className = "search-result";
          const label = `${r.name}${r.admin1 ? ", " + r.admin1 : ""}, ${r.country}`;
          div.textContent = label;
          div.addEventListener("click", () => {
            map.setView([r.latitude, r.longitude], 8);
            addOrSelectPin(r.latitude, r.longitude, r.name);
            searchResults.classList.remove("visible");
            searchInput.value = label;
          });
          searchResults.appendChild(div);
        });
        searchResults.classList.toggle("visible", results.length > 0);
      } catch (e) {
        setStatus("Search failed: " + e.message);
      }
    }, 350);
  });
  document.addEventListener("click", (e) => {
    if (!document.getElementById("search-form").contains(e.target)) {
      searchResults.classList.remove("visible");
    }
  });

  // ---------- map click ----------
  map.on("click", (e) => {
    addOrSelectPin(e.latlng.lat, e.latlng.lng, null);
  });

  // ---------- pin lifecycle ----------
  // labelSource distinguishes a name typed/chosen by the user via search
  // (trustworthy, never auto-changed) from one resolved automatically via
  // reverse geocoding or a raw-coordinate fallback (both eligible to be
  // silently re-resolved later — e.g. after a reverse-geocode fix ships).
  function createPin(lat, lon, label, inTimeline, labelSource) {
    const key = pinKey(lat, lon);
    const marker = L.circleMarker([lat, lon], {
      radius: 9,
      color: "#f1ece3",
      weight: 2,
      fillColor: "rgb(120,120,120)",
      fillOpacity: 0.85,
    }).addTo(map);

    const pin = {
      key,
      lat,
      lon,
      label: label || `${lat.toFixed(2)}, ${lon.toFixed(2)}`,
      labelSource: labelSource || (label ? "search" : "coord"),
      elevation: null,
      hist: null,
      forecast: null,
      predLong: null,
      predShort: null,
      inTimeline: !!inTimeline,
      marker,
    };
    pins.set(key, pin);
    marker.on("click", () => showPin(key));
    return pin;
  }

  async function addOrSelectPin(lat, lon, label) {
    const key = pinKey(lat, lon);
    if (pins.has(key)) {
      showPin(key);
      return;
    }
    if (!Phenology.isSupportedLocation(lat)) {
      activePinKey = null;
      showUnsupported(`Latitude ${lat.toFixed(1)}° is outside the temperate deciduous-forest band (~25–72°N) this tool models.`);
      return;
    }
    let resolvedLabel = label;
    let labelSource = label ? "search" : "coord";
    if (!resolvedLabel) {
      setStatus("Looking up nearest place…");
      resolvedLabel = await Climate.reverseGeocode(lat, lon).catch(() => null);
      if (resolvedLabel) labelSource = "reverse";
    }
    if (pins.has(key)) {
      // A second click landed on the same rounded location while the lookup
      // was in flight — just select the pin that won the race instead of
      // creating a duplicate.
      showPin(key);
      return;
    }
    createPin(lat, lon, resolvedLabel, false, labelSource);
    savePinsToStorage();
    showPin(key);
  }

  function removePin(key) {
    const pin = pins.get(key);
    if (!pin) return;
    map.removeLayer(pin.marker);
    pins.delete(key);
    if (activePinKey === key) {
      activePinKey = null;
      sidebarContent.classList.add("hidden");
      sidebarEmpty.classList.remove("hidden");
    }
    savePinsToStorage();
    renderTimelinePanel();
  }

  // Rebuild pins left over from a previous session. Markers appear
  // immediately (gray, then colored once each prediction resolves); nothing
  // is auto-selected into the sidebar so a restore stays unobtrusive.
  async function restorePins() {
    const saved = loadPinsFromStorage();
    if (saved.length === 0) return;
    // Entries saved before labelSource existed have no such field at all —
    // default those to "reverse" (re-resolvable) rather than "search"
    // (trusted/untouched), since that's the safer assumption for fixing
    // stale bad names and search results will just re-resolve to ~the same name.
    saved.forEach((s) => createPin(s.lat, s.lon, s.label, s.inTimeline, s.labelSource || "reverse"));
    setStatus(`Restoring ${saved.length} saved location${saved.length === 1 ? "" : "s"}…`);
    await Promise.all([...pins.values()].map((pin) => ensurePrediction(pin).catch(() => {})));

    // Names saved from search are never touched, but names saved from
    // reverse-geocoding (or a raw-coordinate fallback, if that lookup failed
    // last time) get silently re-resolved — so a later fix to the geocoding
    // logic (like the zoom-level bug that returned "Mestia Municipality"
    // instead of "Ushguli") automatically corrects labels saved before the fix,
    // without the user having to delete and re-add anything.
    const toRelabel = [...pins.values()].filter((p) => p.labelSource === "reverse" || p.labelSource === "coord");
    if (toRelabel.length > 0) {
      await Promise.all(
        toRelabel.map(async (pin) => {
          const name = await Climate.reverseGeocode(pin.lat, pin.lon).catch(() => null);
          if (name && name !== pin.label) {
            pin.label = name;
            pin.labelSource = "reverse";
          }
        })
      );
      savePinsToStorage();
    }

    pins.forEach(updateMarkerStyle);
    renderTimelinePanel();
    setStatus("Ready.");
  }

  async function ensurePrediction(pin) {
    if (!pin.hist) {
      const year = today.getUTCFullYear();
      const [hist] = await Climate.fetchHistorical([{ lat: pin.lat, lon: pin.lon }], `${year - 8}-08-01`, `${year - 1}-12-31`);
      pin.hist = hist;
      pin.elevation = hist.elevation;
    }
    if (!pin.predLong) {
      pin.predLong = Phenology.longTermPrediction(pin.lat, pin.hist, today.getUTCFullYear());
    }
    if (mode === "short" && !pin.predShort) {
      if (!pin.forecast) {
        const [fc] = await Climate.fetchForecast([{ lat: pin.lat, lon: pin.lon }]);
        pin.forecast = fc;
      }
      pin.predShort = Phenology.shortTermPrediction(pin.lat, pin.forecast, pin.hist, today);
    }
  }

  function currentPred(pin) {
    return mode === "long" ? pin.predLong : pin.predShort;
  }

  function updateMarkerStyle(pin) {
    const pred = currentPred(pin);
    const color = pred ? ColorScale.colorForPrediction(mode, pred, today) : "rgb(120,120,120)";
    pin.marker.setStyle({
      fillColor: color,
      weight: pin.key === activePinKey ? 3 : 2,
      radius: pin.key === activePinKey ? 11 : 9,
    });
  }

  async function showPin(key) {
    activePinKey = key;
    const pin = pins.get(key);
    if (!pin) return;
    pins.forEach(updateMarkerStyle);

    setStatus("Fetching climate data…");
    sidebarEmpty.classList.add("hidden");
    sidebarContent.classList.remove("hidden");
    sidebarContent.innerHTML = `<div class="sub">Loading…</div>`;
    scrollSidebarIntoViewOnMobile();

    try {
      await ensurePrediction(pin);
      updateMarkerStyle(pin);
      const pred = currentPred(pin);
      if (mode === "long") renderLongTerm(pin, pred);
      else renderShortTerm(pin, pred);
      setStatus("Ready.");
    } catch (e) {
      // Deliberately leave the pin/marker in place on failure (as a gray dot)
      // instead of silently removing it — auto-removing here previously
      // masked real errors by reverting straight back to the empty-state
      // placeholder, making failures indistinguishable from "nothing happened."
      setStatus(friendlyError(e, "Error"));
      sidebarContent.innerHTML = `
        <div class="card">
          <h2>Couldn't load this location</h2>
          <div class="sub">${friendlyError(e, "Could not fetch data")}</div>
          <div style="margin-top:10px; display:flex; gap:6px;">
            <button class="timeline-toggle-btn" id="retry-pin-btn">Retry</button>
            <button class="remove-pin-btn" id="error-remove-pin-btn">✕ Remove</button>
          </div>
        </div>`;
      const retryBtn = document.getElementById("retry-pin-btn");
      if (retryBtn) retryBtn.addEventListener("click", () => showPin(key));
      const removeBtn = document.getElementById("error-remove-pin-btn");
      if (removeBtn) removeBtn.addEventListener("click", () => removePin(key));
    }
  }

  function showUnsupported(msg) {
    sidebarEmpty.classList.add("hidden");
    sidebarContent.classList.remove("hidden");
    sidebarContent.innerHTML = `<div class="card"><h2>Not applicable here</h2><div class="sub">${msg}</div></div>`;
    scrollSidebarIntoViewOnMobile();
  }

  function fmtDate(d) {
    return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  }

  function fmtElevation(m) {
    if (m == null || Number.isNaN(m)) return "unknown elevation";
    return `${Math.round(m)}m / ${Math.round(m * 3.28084)}ft elevation`;
  }

  function renderVividnessCard(vividness) {
    if (!vividness) return "";
    return `
      <div class="card">
        <h2>Expected vividness</h2>
        <div class="sub">${vividness.label}</div>
        <div class="sub">Avg. day/night swing in the run-up to peak: ${vividness.avgDiurnalRangeC.toFixed(1)}°C</div>
      </div>`;
  }

  // ---------- timeline add/remove ----------
  async function toggleTimeline(key) {
    const pin = pins.get(key);
    if (!pin) return;
    if (!pin.inTimeline) {
      try {
        await ensurePrediction(pin); // predLong is always computed here regardless of active mode
      } catch (e) {
        setStatus(friendlyError(e, "Could not add to timeline"));
        return;
      }
    }
    pin.inTimeline = !pin.inTimeline;
    savePinsToStorage();
    renderTimelinePanel();
    if (activePinKey === key) showPin(key); // refresh the toggle button label
  }

  function renderTimelineButton(pin) {
    const disabled = pin.predLong && pin.predLong.unsupported ? "disabled" : "";
    const label = pin.inTimeline ? "− Remove from timeline" : "+ Add to timeline";
    return `<button class="timeline-toggle-btn" data-key="${pin.key}" ${disabled}>${label}</button>`;
  }

  function renderHeaderRow(pin) {
    return `
      <div class="pin-header">
        <div class="pin-label">${pin.label}</div>
        <div style="display:flex; gap:6px;">
          ${renderTimelineButton(pin)}
          <button class="remove-pin-btn" data-key="${pin.key}" title="Remove this location">✕</button>
        </div>
      </div>`;
  }

  function wireCardButtons(pin) {
    const tBtn = sidebarContent.querySelector(".timeline-toggle-btn");
    if (tBtn) tBtn.addEventListener("click", () => toggleTimeline(pin.key));
    const rBtn = sidebarContent.querySelector(".remove-pin-btn");
    if (rBtn) rBtn.addEventListener("click", () => removePin(pin.key));
  }

  function renderLongTerm(pin, pred) {
    if (pred.unsupported) {
      sidebarContent.innerHTML = renderHeaderRow(pin) + `<div class="card"><h2>Not applicable here</h2><div class="sub">${pred.reason}</div></div>`;
      wireCardButtons(pin);
      return;
    }
    const frostLine = pred.typicalFirstFrostDate
      ? `<div class="sub">Typical first frost: ${fmtDate(pred.typicalFirstFrostDate)}</div>`
      : "";
    const html = `
      ${renderHeaderRow(pin)}
      <div class="card">
        <h2>Predicted peak color</h2>
        <div class="big-date">${fmtDate(pred.peakDate)}</div>
        <div class="sub">Window: ${fmtDate(pred.windowStart)} – ${fmtDate(pred.windowEnd)} (±${pred.confidenceDays} days)</div>
        <div class="sub">${pin.lat.toFixed(2)}, ${pin.lon.toFixed(2)} — ${fmtElevation(pin.elevation)}</div>
        <div class="sub">Based on ${pred.sampleYears} years of historical daily temperatures at this point.</div>
        ${frostLine}
      </div>
      <div class="card">
        <h2>Season timeline</h2>
        ${renderTimelineSVG(pred, today)}
      </div>
      ${renderVividnessCard(pred.vividness)}
      <div class="explain">
        <strong>How this is estimated:</strong> a senescence index combines (1) a photoperiod
        cue — the model expects color change to start once daylight drops toward ~10–15h
        — with (2) accumulated cooling-degree-days (temperature summed below 12°C) since Aug 1,
        each of the last ~8 years at this location, plus (3) a one-time bump on the typical
        first-frost date and an immediate jump to peak on a hard freeze (≤ -4°C), since frost is
        a discrete trigger, not just "one more cool day." Elevation isn't a separate input — it
        comes through automatically because the underlying temperature data is elevation-corrected,
        so a mountain point and a nearby valley point get genuinely different dates. Vividness is
        estimated separately from the day/night temperature swing in the weeks before peak (bigger
        swings favor stronger reds). The ± window is the actual year-to-year spread of the crossing
        date here, not a fixed guess.
        <br/><br/>
        <em>Note: the frost-bump constant is a reasoned estimate, not empirically calibrated like
        the other constants (Open-Meteo's rate limit blocked a grid-search validation pass).</em>
      </div>`;
    sidebarContent.innerHTML = html;
    wireCardButtons(pin);
  }

  function renderShortTerm(pin, pred) {
    if (pred.unsupported) {
      sidebarContent.innerHTML = renderHeaderRow(pin) + `<div class="card"><h2>Not applicable here</h2><div class="sub">${pred.reason}</div></div>`;
      wireCardButtons(pin);
      return;
    }
    const pct = pred.currentColorPct != null ? pred.currentColorPct : 0;
    const peakStr = pred.peakDate
      ? `${fmtDate(pred.peakDate)} (±${pred.confidenceDays}d)${pred.withinForecastHorizon ? " — within forecast horizon" : " — extrapolated past 16-day forecast"}`
      : "beyond the 2-week window (still ramping up)";
    const frostBits = [];
    if (pred.firstFrostDate) frostBits.push(`First frost: ${fmtDate(pred.firstFrostDate)}`);
    if (pred.hardFreezeDate) frostBits.push(`Killing freeze: ${fmtDate(pred.hardFreezeDate)}`);
    const frostLine = frostBits.length ? `<div class="sub">${frostBits.join(" · ")}</div>` : "";

    const html = `
      ${renderHeaderRow(pin)}
      <div class="card">
        <h2>Right now</h2>
        <div class="big-date">${pct}% color change</div>
        <div class="sub">${pin.lat.toFixed(2)}, ${pin.lon.toFixed(2)} — ${fmtElevation(pin.elevation)}</div>
        <div class="sub">Recent-weather anomaly vs. normal: ${pred.anomalyC >= 0 ? "+" : ""}${pred.anomalyC.toFixed(1)}°C</div>
        ${frostLine}
      </div>
      <div class="card">
        <h2>Predicted peak</h2>
        <div class="sub">${peakStr}</div>
      </div>
      <div class="card">
        <h2>Next 14 days</h2>
        ${renderTrajectorySVG(pred.trajectory)}
      </div>
      ${renderVividnessCard(pred.vividness)}
      <div class="explain">
        <strong>How this is estimated:</strong> uses real observed temperatures for the past
        ~90 days plus Open-Meteo's actual 16-day forecast at this location, converted to the
        same cooling-degree-day + frost-trigger senescence index as the long-term model. Days
        beyond the 16-day forecast horizon are filled in with this location's climatological
        normal, bias-corrected by how much warmer/cooler this season has run so far (the anomaly
        above), decaying back toward normal over ~6 weeks. Vividness reflects the day/night
        temperature swing over the run-up to peak.
      </div>`;
    sidebarContent.innerHTML = html;
    wireCardButtons(pin);
  }

  function renderTrajectorySVG(trajectory) {
    const w = 300,
      h = 90,
      pad = 4;
    const pts = trajectory.map((t, i) => {
      const x = pad + (i / (trajectory.length - 1)) * (w - 2 * pad);
      const y = h - pad - ((t.colorPct || 0) / 100) * (h - 2 * pad);
      return [x, y];
    });
    const path = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
    const todayLabel = fmtDate(trajectory[0].date);
    const lastLabel = fmtDate(trajectory[trajectory.length - 1].date);
    return `
      <svg class="chart" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
        <polyline points="${pts.map((p) => p.join(",")).join(" ")}" fill="none" stroke="#d97b29" stroke-width="2"/>
        <path d="${path} L${w - pad},${h} L${pad},${h} Z" fill="#d97b29" opacity="0.15"/>
      </svg>
      <div class="sub" style="display:flex;justify-content:space-between;"><span>${todayLabel}</span><span>${lastLabel}</span></div>
      <div class="legend"><span>0%</span><div class="legend-gradient"></div><span>100%</span></div>`;
  }

  function renderTimelineSVG(pred, today) {
    const w = 300,
      h = 46;
    const year = today.getUTCFullYear();
    const seasonStart = new Date(Date.UTC(year, 7, 1)).getTime();
    const seasonEnd = new Date(Date.UTC(year, 11, 15)).getTime();
    const xOf = (d) => 4 + ((d.getTime() - seasonStart) / (seasonEnd - seasonStart)) * (w - 8);
    const peakX = xOf(pred.peakDate);
    const lowX = xOf(pred.windowStart);
    const highX = xOf(pred.windowEnd);
    const todayX = xOf(Phenology.stripTime(today));
    return `
      <svg class="chart" viewBox="0 0 ${w} ${h}">
        <rect x="4" y="18" width="${w - 8}" height="6" rx="3" fill="#2a241d"/>
        <rect x="${Math.max(4, lowX)}" y="18" width="${Math.max(0, highX - lowX)}" height="6" rx="3" fill="#d97b2977"/>
        <line x1="${peakX}" y1="10" x2="${peakX}" y2="30" stroke="#d97b29" stroke-width="2"/>
        <line x1="${todayX}" y1="14" x2="${todayX}" y2="26" stroke="#f1ece3" stroke-width="1.5" stroke-dasharray="2,2"/>
        <text x="4" y="44" font-size="9" fill="#a89f92">Aug 1</text>
        <text x="${w - 40}" y="44" font-size="9" fill="#a89f92">Dec 15</text>
      </svg>
      <div class="sub">Dashed line = today. Solid bar = predicted peak ± confidence.</div>`;
  }

  // ---------- bottom timeline panel (locations explicitly added) ----------
  // One horizontal lane per location (not just a dot) so the full ± confidence
  // window is visible as a bar — overlapping bars mean overlapping seasons,
  // which a single-point-per-location view couldn't show. Zoom widens
  // #timeline-inner (percent of the scrollable #timeline-track); everything
  // inside is positioned in percent of that inner width, so it fans out
  // automatically without recomputing the x-scale itself.
  const ROW_HEIGHT = 28;
  const ROWS_TOP_PAD = 26;

  function renderTimelinePanel() {
    const items = [...pins.values()].filter((p) => p.inTimeline && p.predLong && !p.predLong.unsupported);
    if (items.length === 0) {
      timelinePanel.classList.add("hidden");
      timelineInner.innerHTML = "";
      return;
    }
    timelinePanel.classList.remove("hidden");

    const year = today.getUTCFullYear();
    const seasonStart = new Date(Date.UTC(year, 7, 1)).getTime();
    const seasonEnd = new Date(Date.UTC(year, 11, 15)).getTime();
    const xOf = (d) => ((d.getTime() - seasonStart) / (seasonEnd - seasonStart)) * 100;
    const todayX = xOf(Phenology.stripTime(today));

    items.sort((a, b) => a.predLong.peakDate - b.predLong.peakDate);

    const trackHeight = ROWS_TOP_PAD + items.length * ROW_HEIGHT + 6;
    timelineInner.style.width = `${timelineZoom}%`;
    timelineInner.style.height = `${trackHeight}px`;

    const months = [
      ["Aug", 7],
      ["Sep", 8],
      ["Oct", 9],
      ["Nov", 10],
      ["Dec", 11],
    ];
    const ticks = months
      .map(([label, m]) => {
        const x = xOf(new Date(Date.UTC(year, m, 1)));
        return `<div class="timeline-tick" style="left:${x}%">${label}</div>`;
      })
      .join("");

    // Weekly minor gridlines spanning the full row stack, for a sense of scale
    // finer than "which month" when comparing peak windows close together.
    // Date labels on them only show once zoomed in enough to have room.
    const showWeekLabels = timelineZoom >= 400;
    let weekLines = "";
    for (let t = seasonStart; t <= seasonEnd; t += 7 * 86400000) {
      const x = ((t - seasonStart) / (seasonEnd - seasonStart)) * 100;
      const label = showWeekLabels ? new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";
      weekLines += `<div class="timeline-week-tick" style="left:${x}%; height:${trackHeight - 20}px">${label ? `<span class="timeline-week-label">${label}</span>` : ""}</div>`;
    }

    const rows = items
      .map((pin, i) => {
        const pred = pin.predLong;
        const barX = xOf(pred.windowStart);
        const barW = xOf(pred.windowEnd) - barX;
        const dotX = xOf(pred.peakDate);
        const color = ColorScale.colorForPrediction("long", pred, today);
        const top = ROWS_TOP_PAD + i * ROW_HEIGHT;
        const active = pin.key === activePinKey ? "active" : "";
        return `
        <div class="timeline-row ${active}" style="top:${top}px" data-key="${pin.key}" title="${pin.label}: ${fmtDate(pred.windowStart)} – ${fmtDate(pred.windowEnd)}, peak ${fmtDate(pred.peakDate)}">
          <div class="timeline-range-bar" style="left:${barX}%; width:${barW}%; background:${color}"></div>
          <div class="timeline-dot" style="left:${dotX}%; background:${color}"></div>
          <div class="timeline-row-label" style="left:${Math.min(barX, dotX)}%">${pin.label}</div>
        </div>`;
      })
      .join("");

    timelineInner.innerHTML = `
      <div class="timeline-axis-line" style="top:${ROWS_TOP_PAD - 6}px"></div>
      ${weekLines}
      <div class="timeline-today-line" style="left:${todayX}%; height:${trackHeight}px" title="Today"></div>
      ${ticks}
      ${rows}`;

    timelineInner.querySelectorAll(".timeline-row").forEach((el) => {
      el.addEventListener("click", () => {
        const pin = pins.get(el.dataset.key);
        if (pin) map.panTo([pin.lat, pin.lon]);
        showPin(el.dataset.key);
      });
    });
  }

  restorePins();
})();
