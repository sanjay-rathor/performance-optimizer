const crypto = require("crypto");
const path = require("path");

const archiver = require("archiver");
const fs = require("fs-extra");
const sharp = require("sharp");
const unzipper = require("unzipper");

const { optimizeZip } = require("./optimizer");

async function zipDirectory(sourceDir, outputZip) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outputZip);
    const archive = archiver("zip", { zlib: { level: 9 } });

    output.on("close", resolve);
    archive.on("error", reject);
    archive.pipe(output);
    archive.directory(sourceDir, false);
    archive.finalize();
  });
}

function createPatternBuffer(width, height) {
  const buffer = Buffer.alloc(width * height * 3);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 3;
      buffer[index] = (x * 13 + y * 7) % 256;
      buffer[index + 1] = (x * 5 + y * 17) % 256;
      buffer[index + 2] = (x * 19 + y * 3) % 256;
    }
  }

  return buffer;
}

async function main() {
  const tempDir = path.join(__dirname, "..", "storage", "smoke", crypto.randomUUID());
  const sourceDir = path.join(tempDir, "source");
  const inputZip = path.join(tempDir, "input.zip");
  const outputZip = path.join(tempDir, "optimized.zip");
  const workDir = path.join(tempDir, "work");

  await fs.ensureDir(path.join(sourceDir, "assets", "images"));
  await fs.ensureDir(path.join(sourceDir, "assets", "css"));
  await fs.ensureDir(path.join(sourceDir, "assets", "js"));

  await sharp({
    create: {
      width: 2400,
      height: 1200,
      channels: 3,
      background: "#7fd957"
    }
  }).png().toFile(path.join(sourceDir, "assets", "images", "hero.png"));

  await sharp({
    create: {
      width: 120,
      height: 80,
      channels: 3,
      background: "#ff7ab6"
    }
  }).png().toFile(path.join(sourceDir, "assets", "images", "unused.png"));

  await sharp(createPatternBuffer(960, 540), {
    raw: {
      width: 960,
      height: 540,
      channels: 3
    }
  }).webp({ quality: 100 }).toFile(path.join(sourceDir, "assets", "images", "existing.webp"));

  await fs.writeFile(path.join(sourceDir, "index.html"), [
    "<!doctype html>",
    "<html>",
    "<head>",
    "<link rel=\"stylesheet\" href=\"assets/css/style.css\">",
    "<script src=\"assets/js/app.js\"></script>",
    "</head>",
    "<body>",
    "<div class=\"slider\"><img class=\"slide\" data-lazy=\"assets/images/hero.png\" alt=\"Hero\"></div>",
    "<img class=\"existing\" src=\"assets/images/existing.webp\" alt=\"Existing WebP\">",
    "</body>",
    "</html>"
  ].join(""));

  await fs.writeFile(path.join(sourceDir, "assets", "css", "style.css"), "@font-face{font-family:Demo;src:url('../fonts/demo.woff2')}.hero{background:url('../images/hero.png');color:#111}");
  await fs.writeFile(path.join(sourceDir, "assets", "js", "app.js"), "const hero='assets/images/hero.png'; console.log(hero);");
  await zipDirectory(sourceDir, inputZip);

  const result = await optimizeZip({
    inputZip,
    workDir,
    outputZip,
    webpQuality: 78
  });

  if (!await fs.pathExists(outputZip)) {
    throw new Error("Smoke test failed: output ZIP was not created.");
  }

  if (result.report.summary.imagesConverted !== 2) {
    throw new Error("Smoke test failed: images were not converted.");
  }

  if (result.report.summary.webpImagesChecked !== 1) {
    throw new Error("Smoke test failed: existing WebP image was not checked.");
  }

  if (result.report.summary.webpImagesOptimized !== 1) {
    throw new Error("Smoke test failed: existing WebP image was not optimized.");
  }

  if (result.report.summary.imagesResized !== 1) {
    throw new Error("Smoke test failed: oversized image was not resized.");
  }

  if (result.report.summary.unusedImagesRemoved !== 1) {
    throw new Error("Smoke test failed: unused image was not removed.");
  }

  if (result.report.summary.lcpHintsAdded === 0) {
    throw new Error("Smoke test failed: LCP hints were not added.");
  }

  if (result.report.summary.fcpHintsAdded === 0) {
    throw new Error("Smoke test failed: FCP hints were not added.");
  }

  if (result.report.summary.ttfbHintsAdded === 0) {
    throw new Error("Smoke test failed: TTFB deployment hints were not added.");
  }

  const optimized = await unzipper.Open.file(outputZip);
  const indexEntry = optimized.files.find((file) => file.path === "index.html");
  const optimizedHtml = (await indexEntry.buffer()).toString("utf8");
  const optimizedPaths = optimized.files.map((file) => file.path);

  if (!/data-lazy="assets\/images\/hero\.webp"/.test(optimizedHtml)) {
    throw new Error("Smoke test failed: lazy slider image was not rewritten to WebP.");
  }

  if (!/width="1920"/.test(optimizedHtml) || !/height="960"/.test(optimizedHtml)) {
    throw new Error("Smoke test failed: resized lazy slider image dimensions were not added.");
  }

  const heroReport = result.report.images.find((image) => image.source === "assets/images/hero.png");

  if (!heroReport || !heroReport.resized || heroReport.width !== 1920 || heroReport.height !== 960) {
    throw new Error("Smoke test failed: resized image was not reported correctly.");
  }

  const existingWebpReport = result.report.images.find((image) => image.source === "assets/images/existing.webp");

  if (!existingWebpReport || !existingWebpReport.webpOptimized || existingWebpReport.converted) {
    throw new Error("Smoke test failed: existing WebP image was not reported correctly.");
  }

  if (existingWebpReport.source !== existingWebpReport.output || existingWebpReport.savedBytes <= 0) {
    throw new Error("Smoke test failed: existing WebP output path or savings were incorrect.");
  }

  if (!/fetchpriority="high"/.test(optimizedHtml) || !/rel="preload"/.test(optimizedHtml)) {
    throw new Error("Smoke test failed: LCP preload/high priority hints were not added.");
  }

  if (optimizedPaths.includes("assets/images/unused.webp")) {
    throw new Error("Smoke test failed: unused WebP image remained in the output ZIP.");
  }

  if (!optimizedPaths.includes("assets/images/existing.webp")) {
    throw new Error("Smoke test failed: optimized existing WebP image was missing.");
  }

  if (optimizedPaths.some((filePath) => filePath.includes(".tmp.webp"))) {
    throw new Error("Smoke test failed: temporary WebP file remained in the output ZIP.");
  }

  if (!optimizedPaths.includes("_headers") || !optimizedPaths.includes(".htaccess")) {
    throw new Error("Smoke test failed: performance header files were not included.");
  }

  console.log("Smoke test passed.");
  console.log(`Output: ${outputZip}`);
  console.log(`Images converted: ${result.report.summary.imagesConverted}`);
  console.log(`HTML files optimized: ${result.report.summary.htmlFilesOptimized}`);

  await fs.remove(tempDir);
}

main().catch(async (error) => {
  console.error(error.message || error);
  process.exit(1);
});
