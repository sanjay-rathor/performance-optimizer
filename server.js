const crypto = require("crypto");
const path = require("path");

const express = require("express");
const fs = require("fs-extra");
const multer = require("multer");

const { optimizeZip } = require("./src/optimizer");

const app = express();
const PORT = Number(process.env.PORT || 3077);
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 250);

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const STORAGE_DIR = path.join(ROOT_DIR, "storage");
const UPLOADS_DIR = path.join(STORAGE_DIR, "uploads");
const JOBS_DIR = path.join(STORAGE_DIR, "jobs");

const upload = multer({
  storage: multer.diskStorage({
    destination: async (_req, _file, cb) => {
      try {
        await fs.ensureDir(UPLOADS_DIR);
        cb(null, UPLOADS_DIR);
      } catch (error) {
        cb(error);
      }
    },
    filename: (_req, file, cb) => {
      const extension = path.extname(file.originalname).toLowerCase() || ".zip";
      cb(null, `${crypto.randomUUID()}${extension}`);
    }
  }),
  limits: {
    fileSize: MAX_UPLOAD_MB * 1024 * 1024,
    files: 1
  },
  fileFilter: (_req, file, cb) => {
    const isZip = path.extname(file.originalname).toLowerCase() === ".zip"
      || file.mimetype === "application/zip"
      || file.mimetype === "application/x-zip-compressed";

    if (!isZip) {
      cb(new Error("Please upload a .zip file."));
      return;
    }

    cb(null, true);
  }
});

function isSafeJobId(jobId) {
  return /^[a-f0-9-]{36}$/i.test(jobId);
}

function parseBooleanOption(value, fallback = true) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }

  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

async function cleanupOldJobs() {
  await fs.ensureDir(UPLOADS_DIR);
  await fs.ensureDir(JOBS_DIR);

  const cutoff = Date.now() - (24 * 60 * 60 * 1000);
  const folders = await fs.readdir(JOBS_DIR).catch(() => []);
  const uploads = await fs.readdir(UPLOADS_DIR).catch(() => []);

  await Promise.all(folders.map(async (folder) => {
    const target = path.join(JOBS_DIR, folder);
    const stat = await fs.stat(target).catch(() => null);

    if (stat && stat.mtimeMs < cutoff) {
      await fs.remove(target).catch((error) => {
        console.warn(`Could not clean old job ${folder}: ${error.message}`);
      });
    }
  }));

  await Promise.all(uploads.map(async (file) => {
    const target = path.join(UPLOADS_DIR, file);
    const stat = await fs.stat(target).catch(() => null);

    if (stat && stat.mtimeMs < cutoff) {
      await fs.remove(target).catch((error) => {
        console.warn(`Could not clean old upload ${file}: ${error.message}`);
      });
    }
  }));
}

app.use(express.static(PUBLIC_DIR));

app.post("/api/optimize", upload.single("zip"), async (req, res) => {
  const uploadedFile = req.file;

  if (!uploadedFile) {
    res.status(400).json({ error: "Upload a ZIP file first." });
    return;
  }

  const jobId = crypto.randomUUID();
  const jobDir = path.join(JOBS_DIR, jobId);
  const outputZip = path.join(jobDir, "optimized.zip");
  const quality = Number(req.body.quality || 78);
  const options = {
    minifyHtml: parseBooleanOption(req.body.minifyHtml, true),
    minifyCss: parseBooleanOption(req.body.minifyCss, true),
    minifyJs: parseBooleanOption(req.body.minifyJs, true)
  };

  try {
    await fs.ensureDir(jobDir);

    const result = await optimizeZip({
      inputZip: uploadedFile.path,
      workDir: jobDir,
      outputZip,
      webpQuality: quality,
      options
    });

    await fs.writeJson(path.join(jobDir, "report.json"), result.report, { spaces: 2 });
    await fs.remove(uploadedFile.path);
    cleanupOldJobs().catch(() => {});

    res.json({
      jobId,
      downloadUrl: `/download/${jobId}`,
      reportUrl: `/report/${jobId}`,
      report: result.report
    });
  } catch (error) {
    await fs.remove(uploadedFile.path).catch(() => {});
    await fs.remove(jobDir).catch(() => {});

    res.status(500).json({
      error: error.message || "Optimization failed."
    });
  }
});

app.get("/download/:jobId", async (req, res) => {
  const { jobId } = req.params;

  if (!isSafeJobId(jobId)) {
    res.status(404).send("Not found");
    return;
  }

  const file = path.join(JOBS_DIR, jobId, "optimized.zip");
  const exists = await fs.pathExists(file);

  if (!exists) {
    res.status(404).send("Optimized ZIP not found or expired.");
    return;
  }

  res.download(file, "lp-optimized.zip");
});

app.get("/report/:jobId", async (req, res) => {
  const { jobId } = req.params;

  if (!isSafeJobId(jobId)) {
    res.status(404).send("Not found");
    return;
  }

  const file = path.join(JOBS_DIR, jobId, "report.json");
  const exists = await fs.pathExists(file);

  if (!exists) {
    res.status(404).send("Report not found or expired.");
    return;
  }

  res.sendFile(file);
});

app.use((error, _req, res, _next) => {
  res.status(400).json({
    error: error.message || "Request failed."
  });
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

async function start() {
  await fs.ensureDir(UPLOADS_DIR);
  await fs.ensureDir(JOBS_DIR);

  app.listen(PORT, () => {
    console.log(`LP Optimizer is running at http://localhost:${PORT}`);
  });

  cleanupOldJobs().catch((error) => {
    console.warn(`Old job cleanup skipped: ${error.message}`);
  });
}

start().catch((error) => {
  console.error(error);
  process.exit(1);
});
