const crypto = require("crypto");
const os = require("os");
const path = require("path");

const fs = require("fs-extra");

const { optimizeZip } = require("./optimizer");

function getArgValue(args, name, fallback = null) {
  const index = args.indexOf(name);

  if (index === -1 || index === args.length - 1) {
    return fallback;
  }

  return args[index + 1];
}

async function main() {
  const args = process.argv.slice(2);
  const inputZip = args.find((arg) => !arg.startsWith("--"));

  if (!inputZip) {
    console.error("Usage: npm run optimize -- input.zip --out optimized.zip --quality 78");
    process.exit(1);
  }

  const inputAbsPath = path.resolve(inputZip);
  const outputAbsPath = path.resolve(getArgValue(args, "--out", "lp-optimized.zip"));
  const quality = Number(getArgValue(args, "--quality", "78"));
  const workDir = path.join(os.tmpdir(), `lp-optimizer-${crypto.randomUUID()}`);

  try {
    await fs.ensureDir(workDir);

    const result = await optimizeZip({
      inputZip: inputAbsPath,
      outputZip: outputAbsPath,
      workDir,
      webpQuality: quality
    });

    const reportPath = outputAbsPath.replace(/\.zip$/i, "-report.json");
    await fs.writeJson(reportPath, result.report, { spaces: 2 });

    console.log(`Optimized ZIP: ${outputAbsPath}`);
    console.log(`Report: ${reportPath}`);
    console.log(`Images converted: ${result.report.summary.imagesConverted}`);
    console.log(`Image bytes saved: ${result.report.summary.imageBytesSaved}`);
  } finally {
    await fs.remove(workDir).catch(() => {});
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
