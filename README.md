# LP Optimizer

Node.js tool for optimizing uploaded landing page ZIP files.

## What it does

- Extracts a ZIP containing HTML, CSS, JS, and image assets.
- Converts `.jpg`, `.jpeg`, and `.png` images to `.webp` using `sharp`.
- Rewrites image references in HTML, CSS, and simple static JS strings.
- Adds image `width`, `height`, `decoding`, `loading`, and first-image `fetchpriority` hints where safe.
- Minifies HTML, CSS, and JS.
- Removes original JPG/PNG files after WebP conversion.
- Adds `lp-optimizer-report.json` inside the optimized ZIP.

## Install

```bash
npm install
```

## Start upload app

```bash
npm start
```

Open:

```text
http://localhost:3077
```

## CLI usage

```bash
npm run optimize -- input.zip --out optimized.zip --quality 78
```

## Deployment

This app needs a Node.js server because it uploads ZIP files, extracts them, runs `sharp`, writes temporary files, and returns a generated ZIP. A static-only Netlify deploy will serve the UI, but `/api/optimize` will not work because `server.js` is not running.

Recommended production hosts:

- Render, Railway, Fly.io, DigitalOcean, AWS, or a VPS with persistent Node.js process support.
- Netlify only as the frontend, with `app.js` pointed at a separate Node backend.

Netlify Functions are not a good fit for normal landing page ZIPs because binary uploads and generated ZIP responses are tightly size-limited.

If Netlify shows `Unexpected server response (400)` after selecting a ZIP, the most likely cause is the upload size. Netlify's function payload limit is 6 MB, and binary uploads are Base64 encoded, which effectively reduces the usable upload size to about 4.5 MB. A landing page ZIP such as 9 MB will be rejected before the optimizer can process it.

## Notes

This first version uses safe automated optimization. It does not remove unused CSS by default because that can break landing pages that use dynamic classes, third-party widgets, sliders, or A/B testing scripts.
