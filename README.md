# Gold & Ochre — Fall Foliage Predictor

A static, no-backend interactive map that predicts fall foliage color-change
timing for the Northern Hemisphere temperate zone (~25–72°N).

- **Long-term outlook**: click anywhere to get a predicted peak-color date
  (± days), based on ~8 years of historical daily temperatures at that point.
- **Short-term (14-day)**: same model, but grounded in real observed weather
  for the last ~90 days plus an actual 16-day forecast, giving today's
  estimated % color change and a day-by-day trajectory.
- **Colorize visible area**: grid-samples the current map viewport and paints
  a heatmap of predictions across it.

All data comes from the free, key-less [Open-Meteo](https://open-meteo.com/)
APIs, called directly from the browser — there is no server component.

## Run locally

```
python3 -m http.server 8080
```
then open http://localhost:8080/

## Deploy to GitHub Pages

1. Push this folder to a GitHub repo.
2. Repo Settings → Pages → Deploy from branch → `main` / root.
3. Done — it's pure static HTML/CSS/JS, no build step.

## How the model works

See the comment block at the top of `js/phenology.js` for the full writeup.
In short: a senescence index combines a photoperiod (day-length) cue with
accumulated cooling-degree-days, calibrated by grid search against known
peak-foliage dates for 7 reference U.S. cities (mean error ≈ 4 days).
