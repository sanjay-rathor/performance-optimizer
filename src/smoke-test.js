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

  await fs.writeFile(path.join(sourceDir, "index.html"), [
    "<!doctype html>",
    "<html>",
    "<head>",
    "<link rel=\"stylesheet\" href=\"assets/css/style.css\">",
    "<script src=\"assets/js/app.js\"></script>",
    "</head>",
    "<body>",
    "<div class=\"slider\"><img class=\"slide\" data-lazy=\"assets/images/hero.png\" alt=\"Hero\"></div>",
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

  if (!/fetchpriority="high"/.test(optimizedHtml) || !/rel="preload"/.test(optimizedHtml)) {
    throw new Error("Smoke test failed: LCP preload/high priority hints were not added.");
  }

  if (optimizedPaths.includes("assets/images/unused.webp")) {
    throw new Error("Smoke test failed: unused WebP image remained in the output ZIP.");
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
