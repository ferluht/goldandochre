// Shared color-scale logic for predictions: long-term = days-until-peak,
// short-term = current % color. Used to color pin markers and the bottom
// timeline consistently.

const ColorScale = (() => {
  function colorScaleLongTerm(daysUntilPeak) {
    // green (far off) -> gold -> orange -> red -> brown (past peak)
    const stops = [
      { t: -14, c: [90, 60, 40] },
      { t: 0, c: [181, 56, 31] },
      { t: 10, c: [217, 118, 27] },
      { t: 25, c: [201, 162, 39] },
      { t: 60, c: [58, 125, 58] },
      { t: 120, c: [40, 90, 60] },
    ];
    return interpolateStops(daysUntilPeak, stops);
  }

  function colorScaleShortTerm(colorPct) {
    const stops = [
      { t: 0, c: [58, 125, 58] },
      { t: 30, c: [201, 162, 39] },
      { t: 60, c: [217, 118, 27] },
      { t: 85, c: [181, 56, 31] },
      { t: 100, c: [90, 51, 32] },
    ];
    return interpolateStops(colorPct, stops);
  }

  function interpolateStops(t, stops) {
    if (t <= stops[0].t) return rgb(stops[0].c);
    for (let i = 1; i < stops.length; i++) {
      if (t <= stops[i].t) {
        const a = stops[i - 1],
          b = stops[i];
        const f = (t - a.t) / (b.t - a.t);
        const c = a.c.map((v, k) => Math.round(v + (b.c[k] - v) * f));
        return rgb(c);
      }
    }
    return rgb(stops[stops.length - 1].c);
  }
  function rgb(c) {
    return `rgb(${c[0]},${c[1]},${c[2]})`;
  }

  function colorForPrediction(mode, pred, today) {
    if (!pred || pred.unsupported) return "rgb(120,120,120)";
    if (mode === "long") {
      const daysUntil = Math.round((pred.peakDate - Phenology.stripTime(today)) / 86400000);
      return colorScaleLongTerm(daysUntil);
    }
    const pct = pred.currentColorPct != null ? pred.currentColorPct : 0;
    return colorScaleShortTerm(pct);
  }

  return { colorForPrediction };
})();

window.ColorScale = ColorScale;
