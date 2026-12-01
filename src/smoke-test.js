const crypto = require("crypto");
const path = require("path");

const archiver = require("archiver");
const cheerio = require("cheerio");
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
  }).png().toFile(path.join(sourceDir, "assets", "images", "hero #1.png"));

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
  }).webp({ quality: 100 }).toFile(path.join(sourceDir, "assets", "images", "existing + draft.webp"));

  await sharp({ create: { width: 16, height: 16, channels: 3, background: "#fff" } })
    .webp({ quality: 40 }).toFile(path.join(sourceDir, "assets", "images", "hero_1.webp"));

  await fs.writeFile(path.join(sourceDir, "assets", "images", "mark & badge.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');

  await fs.writeFile(path.join(sourceDir, "index.html"), [
    "<!doctype html>",
    "<html>",
    "<head>",
    "<title>Admissions</title>",
    "<link rel=\"stylesheet\" href=\"assets/css/style.css\">",
    "<script src=\"assets/js/app.js\"></script>",
    "</head>",
    "<body>",
    '<div class="slider"><img class="slide" data-lazy="assets/images/hero%20%231.png?v=2#main" alt="Hero"></div>',
    '<img class="existing" src="assets/images/existing + draft.webp" srcset="assets/images/hero_1.webp, assets/images/existing%20%2B%20draft.webp 2x" alt="Existing WebP">',
    '<img class="badge" src="assets/images/mark &amp; badge.svg" alt="  Badge &amp;  mark  ">',
    '<img id="filename-alt" src="assets/images/hero_1.webp" data-src="assets/images/mark%20%26%20badge.svg">',
    '<span id="team-label">Admissions team</span><img id="label-alt" src="assets/images/hero_1.webp" aria-labelledby="team-label">',
    '<figure><img id="caption-alt" src="assets/images/hero_1.webp"><figcaption>A campus tour</figcaption></figure>',
    '<img id="decorative-alt" src="assets/images/mark &amp; badge.svg" role="presentation">',
    '<img id="existing-empty-alt" src="assets/images/mark &amp; badge.svg" alt="">',
    '<img id="blank-alt" src="assets/images/hero_1.webp" title="Preview of the campus" alt="   ">',
    '<section><h2>Campus life</h2><img id="section-alt" src="assets/images/hero_1.webp"></section>',
    '<img id="review-alt" src="assets/images/hero_1.webp" alt>',
    '<script>window.badge = "assets/images/mark & badge.svg";</script>',
    "</body>",
    "</html>"
  ].join(""));
  await fs.writeFile(path.join(sourceDir, "untitled.htm"), '<!doctype html><img src="assets/images/hero_1.webp" alt="">');

  await fs.writeFile(path.join(sourceDir, "assets", "css", "style.css"), "@font-face{font-family:Demo;src:url('../fonts/demo.woff2')}.hero{background:url('../images/hero #1.png');color:#111}");
  await fs.writeFile(path.join(sourceDir, "assets", "js", "app.js"), "const hero='assets/images/hero%20%231.png'; const draft='../images/existing + draft.webp'; console.log(hero, draft);");
  const jsxSource = "const component = <div>Campus preview</div>;\n";
  await fs.writeFile(path.join(sourceDir, "assets", "js", "component.js"), jsxSource);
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

  if (result.report.summary.webpImagesChecked !== 2) {
    throw new Error("Smoke test failed: existing WebP image was not checked.");
  }

  if (result.report.summary.webpImagesOptimized < 1) {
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
  const jsxEntry = optimized.files.find((file) => file.path === "assets/js/component.js");
  const jsxWarning = result.report.warnings.find((warning) => warning.file === "assets/js/component.js");
  if (!jsxEntry || (await jsxEntry.buffer()).toString("utf8") !== jsxSource
    || !jsxWarning?.message.includes("JavaScript minification skipped")) {
    throw new Error("Smoke test failed: a JavaScript parsing error prevented preserving the file with a warning.");
  }

  const indexEntry = optimized.files.find((file) => file.path === "index.html");
  const optimizedHtml = (await indexEntry.buffer()).toString("utf8");
  const $ = cheerio.load(optimizedHtml);
  const optimizedPaths = optimized.files.map((file) => file.path);

  if ($("#filename-alt").attr("alt") !== "Mark badge"
    || $("#label-alt").attr("alt") !== "Admissions team"
    || $("#caption-alt").attr("alt") !== "A campus tour"
    || $("#decorative-alt").attr("alt") !== "Mark badge"
    || $("#existing-empty-alt").attr("alt") !== "Mark badge"
    || $("#blank-alt").attr("alt") !== "Preview of the campus"
    || $("#section-alt").attr("alt") !== "Image for Campus life"
    || $(".slide").attr("alt") !== "Hero"
    || $(".badge").attr("alt") !== "  Badge &  mark  "
    || $("#review-alt").attr("alt") !== "Image for Admissions"
    || $("img").toArray().some((img) => !$(img).attr("alt")?.trim())) {
    throw new Error("Smoke test failed: missing or existing alt attributes were not handled correctly.");
  }

  const untitledHtml = (await optimized.files.find((file) => file.path === "untitled.htm").buffer()).toString("utf8");
  if (cheerio.load(untitledHtml)("img").attr("alt") !== "Image") {
    throw new Error("Smoke test failed: the page with no context was missing fallback alt text.");
  }

  const { altAttributesAdded, imagesNeedingAltReview } = result.report.summary;
  const altWarnings = result.report.warnings.filter((warning) => warning.type === "image-alt");
  if (altAttributesAdded !== 9 || imagesNeedingAltReview !== 3 || altWarnings.length !== 3) {
    throw new Error("Smoke test failed: alt text results were not reported correctly.");
  }

  if ($(".slide").attr("data-lazy") !== "assets/images/hero_1_2.webp?v=2#main") {
    throw new Error("Smoke test failed: lazy slider image was not rewritten to WebP.");
  }

  if (!/width="1920"/.test(optimizedHtml) || !/height="960"/.test(optimizedHtml)) {
    throw new Error("Smoke test failed: resized lazy slider image dimensions were not added.");
  }

  const heroReport = result.report.images.find((image) => image.source === "assets/images/hero #1.png");

  if (!heroReport || !heroReport.resized || heroReport.width !== 1920 || heroReport.height !== 960) {
    throw new Error("Smoke test failed: resized image was not reported correctly.");
  }

  const existingWebpReport = result.report.images.find((image) => image.source === "assets/images/existing + draft.webp");

  if (!existingWebpReport || !existingWebpReport.webpOptimized || existingWebpReport.converted) {
    throw new Error("Smoke test failed: existing WebP image was not reported correctly.");
  }

  if (existingWebpReport.output !== "assets/images/existing_draft.webp" || existingWebpReport.savedBytes <= 0) {
    throw new Error("Smoke test failed: existing WebP output path or savings were incorrect.");
  }

  if (!/fetchpriority="high"/.test(optimizedHtml) || !/rel="preload"/.test(optimizedHtml)) {
    throw new Error("Smoke test failed: LCP preload/high priority hints were not added.");
  }

  if (optimizedPaths.includes("assets/images/unused.webp")) {
    throw new Error("Smoke test failed: unused WebP image remained in the output ZIP.");
  }

  const expectedImages = ["hero_1.webp", "hero_1_2.webp", "existing_draft.webp", "mark_badge.svg"];
  if (!expectedImages.every((file) => optimizedPaths.includes(`assets/images/${file}`))
    || optimizedPaths.some((file) => /hero #1|existing \+ draft|mark & badge/.test(file))) {
    throw new Error("Smoke test failed: image output names were not sanitized without collisions.");
  }
  const collisionImage = optimized.files.find((file) => file.path === "assets/images/hero_1.webp");
  if ((await sharp(await collisionImage.buffer()).metadata()).width !== 16) {
    throw new Error("Smoke test failed: the existing image was overwritten during conversion.");
  }

  const optimizedCss = (await optimized.files.find((file) => file.path === "assets/css/style.css").buffer()).toString("utf8");
  const optimizedJs = (await optimized.files.find((file) => file.path === "assets/js/app.js").buffer()).toString("utf8");
  if ($(".existing").attr("srcset") !== "assets/images/hero_1.webp, assets/images/existing_draft.webp 2x"
    || $(".badge").attr("src") !== "assets/images/mark_badge.svg"
    || !$('script:not([src])').text().includes("assets/images/mark_badge.svg")
    || !optimizedCss.includes("../images/hero_1_2.webp")
    || !optimizedJs.includes("assets/images/hero_1_2.webp")
    || !optimizedJs.includes("../images/existing_draft.webp")) {
    throw new Error("Smoke test failed: a filename change was not reflected in HTML, CSS, or JavaScript.");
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
