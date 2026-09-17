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
      width: 480,
      height: 260,
      channels: 3,
      background: "#7fd957"
    }
  }).png().toFile(path.join(sourceDir, "assets", "images", "hero.png"));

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

  await fs.writeFile(path.join(sourceDir, "assets", "css", "style.css"), ".hero{background:url('../images/hero.png'); color: #111; }");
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

  if (result.report.summary.imagesConverted !== 1) {
    throw new Error("Smoke test failed: image was not converted.");
  }

  const optimized = await unzipper.Open.file(outputZip);
  const indexEntry = optimized.files.find((file) => file.path === "index.html");
  const optimizedHtml = (await indexEntry.buffer()).toString("utf8");

  if (!/data-lazy="assets\/images\/hero\.webp"/.test(optimizedHtml)) {
    throw new Error("Smoke test failed: lazy slider image was not rewritten to WebP.");
  }

  if (!/width="480"/.test(optimizedHtml) || !/height="260"/.test(optimizedHtml)) {
    throw new Error("Smoke test failed: lazy slider image dimensions were not added.");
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
