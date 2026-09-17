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

## Notes

This first version uses safe automated optimization. It does not remove unused CSS by default because that can break landing pages that use dynamic classes, third-party widgets, sliders, or A/B testing scripts.
