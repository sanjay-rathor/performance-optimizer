# LP Optimizer

Node.js tool for optimizing uploaded landing page ZIP files.

## What it does

- Extracts a ZIP containing HTML, CSS, JS, and image assets.
- Converts `.jpg`, `.jpeg`, and `.png` images to `.webp` using `sharp`.
- Recompresses existing `.webp` images when it can reduce file size or when resizing is needed.
- Resizes images wider than 2000px down to 1920px wide while keeping height proportional.
- Rewrites image references in HTML, CSS, and simple static JS strings.
- Adds image `width`, `height`, `decoding`, `loading`, and first-image `fetchpriority` hints where safe.
- Removes unused image files after scanning optimized HTML, CSS, JS, and other text assets for references.
- Adds LCP helpers such as hero image preload, `loading="eager"`, and `fetchpriority="high"`.
- Adds FCP helpers such as external-origin preconnect hints and `font-display: swap` for `@font-face`.
- Adds deploy-ready `_headers` and `.htaccess` performance hints for static caching/compression where supported.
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

This version uses safe automated optimization. It does not remove unused CSS by default because that can break landing pages that use dynamic classes, third-party widgets, sliders, or A/B testing scripts. TTFB depends heavily on the deployment host, server location, CDN, and cache configuration; the generated `_headers` and `.htaccess` files provide deploy-ready hints, but the host must support them.
