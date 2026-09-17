const path = require("path");
const { createReadStream, createWriteStream } = require("fs");
const { pipeline } = require("stream/promises");

const archiver = require("archiver");
const cheerio = require("cheerio");
const CleanCSS = require("clean-css");
const fg = require("fast-glob");
const fs = require("fs-extra");
const { minify: minifyHtml } = require("html-minifier-terser");
const sharp = require("sharp");
const terser = require("terser");
const unzipper = require("unzipper");

sharp.cache(false);

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png"]);
const IGNORE_GLOBS = ["**/node_modules/**", "**/.git/**", "**/__MACOSX/**"];
const RETRYABLE_REMOVE_ERRORS = new Set(["EBUSY", "ENOTEMPTY", "EPERM"]);
const HTML_IMAGE_REFERENCE_ATTRIBUTES = [
  "src",
  "data-src",
  "data-lazy",
  "data-original",
  "data-lazy-src",
  "data-bg",
  "data-background",
  "data-thumb",
  "data-lazyload"
];
const HTML_IMAGE_SRCSET_ATTRIBUTES = [
  "srcset",
  "data-srcset",
  "data-lazy-srcset"
];
const HTML_MISC_REFERENCE_ATTRIBUTES = [
  "poster",
  "href",
  ...HTML_IMAGE_REFERENCE_ATTRIBUTES
];
const DEFAULT_OPTIONS = {
  minifyHtml: true,
  minifyCss: true,
  minifyJs: true
};

function toPosix(filePath) {
  return filePath.replace(/\\/g, "/");
}

function normalizeRelative(filePath) {
  return path.posix.normalize(toPosix(filePath)).replace(/^\.?\//, "");
}

function getSavingsPercent(originalBytes, optimizedBytes) {
  if (!originalBytes) {
    return 0;
  }

  return Number((((originalBytes - optimizedBytes) / originalBytes) * 100).toFixed(2));
}

function normalizeOptions(options = {}) {
  return {
    minifyHtml: options.minifyHtml !== false,
    minifyCss: options.minifyCss !== false,
    minifyJs: options.minifyJs !== false
  };
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function removeFileWithRetries(filePath, attempts = 8) {
  let lastError = null;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await fs.chmod(filePath, 0o666).catch(() => {});
      await fs.remove(filePath);
      return true;
    } catch (error) {
      lastError = error;

      if (!RETRYABLE_REMOVE_ERRORS.has(error.code)) {
        throw error;
      }

      await sleep(125 * (attempt + 1));
    }
  }

  throw lastError;
}

function splitReference(reference) {
  const match = reference.match(/^([^?#]*)([?#].*)?$/);

  return {
    pathPart: match ? match[1] : reference,
    suffix: match && match[2] ? match[2] : ""
  };
}

function isExternalReference(reference) {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(reference)
    || reference.startsWith("data:")
    || reference.startsWith("mailto:")
    || reference.startsWith("tel:");
}

function resolveReference(referencePath, ownerRelPath) {
  const cleanReference = referencePath.trim();

  if (!cleanReference || isExternalReference(cleanReference)) {
    return null;
  }

  const normalizedReference = toPosix(cleanReference);

  if (normalizedReference.startsWith("/")) {
    return normalizeRelative(normalizedReference.slice(1));
  }

  const ownerDir = normalizeRelative(path.posix.dirname(toPosix(ownerRelPath)));
  const base = ownerDir === "." ? "" : ownerDir;

  return normalizeRelative(path.posix.join(base, normalizedReference));
}

function makeRelativeReference(webpRelPath, ownerRelPath, originalReference) {
  const ownerDir = normalizeRelative(path.posix.dirname(toPosix(ownerRelPath)));
  const base = ownerDir === "." ? "" : ownerDir;

  if (originalReference.startsWith("/")) {
    return `/${webpRelPath}`;
  }

  let nextReference = path.posix.relative(base, webpRelPath);

  if (!nextReference || nextReference === ".") {
    nextReference = path.posix.basename(webpRelPath);
  }

  if (!nextReference.startsWith(".") && originalReference.startsWith("./")) {
    nextReference = `./${nextReference}`;
  }

  return nextReference;
}

function rewriteReference(reference, ownerRelPath, imageMap) {
  if (!reference || isExternalReference(reference)) {
    return {
      changed: false,
      value: reference,
      image: null
    };
  }

  const { pathPart, suffix } = splitReference(reference);
  const resolvedRel = resolveReference(pathPart, ownerRelPath);

  if (!resolvedRel) {
    return {
      changed: false,
      value: reference,
      image: null
    };
  }

  const image = imageMap.get(resolvedRel.toLowerCase());

  if (!image) {
    return {
      changed: false,
      value: reference,
      image: null
    };
  }

  return {
    changed: true,
    value: `${makeRelativeReference(image.webpRelPath, ownerRelPath, pathPart)}${suffix}`,
    image
  };
}

function rewriteSrcset(srcset, ownerRelPath, imageMap) {
  let changed = false;
  let matchedImage = null;

  const value = srcset
    .split(",")
    .map((item) => {
      const trimmed = item.trim();

      if (!trimmed) {
        return trimmed;
      }

      const parts = trimmed.split(/\s+/);
      const rewritten = rewriteReference(parts[0], ownerRelPath, imageMap);

      if (rewritten.changed) {
        changed = true;
        matchedImage = matchedImage || rewritten.image;
        parts[0] = rewritten.value;
      }

      return parts.join(" ");
    })
    .join(", ");

  return { changed, value, image: matchedImage };
}

function rewriteCssUrls(css, ownerRelPath, imageMap) {
  let changedCount = 0;
  const value = css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (match, quote, rawReference) => {
    const rewritten = rewriteReference(rawReference.trim(), ownerRelPath, imageMap);

    if (!rewritten.changed) {
      return match;
    }

    changedCount += 1;
    const safeQuote = quote || "";
    return `url(${safeQuote}${rewritten.value}${safeQuote})`;
  });

  return { value, changedCount };
}

function rewriteJsImageStrings(js, ownerRelPath, imageMap) {
  let changedCount = 0;
  const value = js.replace(/(["'`])([^"'`]+?\.(?:png|jpe?g)(?:[?#][^"'`]*)?)\1/gi, (match, quote, rawReference) => {
    if (quote === "`" && rawReference.includes("${")) {
      return match;
    }

    const rewritten = rewriteReference(rawReference.trim(), ownerRelPath, imageMap);

    if (!rewritten.changed) {
      return match;
    }

    changedCount += 1;
    return `${quote}${rewritten.value}${quote}`;
  });

  return { value, changedCount };
}

function rewriteHtmlReferenceAttribute(item, attr, ownerRelPath, imageMap) {
  const value = item.attr(attr);

  if (!value) {
    return {
      changed: false,
      image: null
    };
  }

  if (/url\(/i.test(value)) {
    const rewritten = rewriteCssUrls(value, ownerRelPath, imageMap);

    if (rewritten.changedCount > 0) {
      item.attr(attr, rewritten.value);
      return {
        changed: true,
        image: null
      };
    }

    return {
      changed: false,
      image: null
    };
  }

  const rewritten = rewriteReference(value, ownerRelPath, imageMap);

  if (!rewritten.changed) {
    return {
      changed: false,
      image: null
    };
  }

  item.attr(attr, rewritten.value);

  return {
    changed: true,
    image: rewritten.image
  };
}

function safeZipTarget(rootDir, entryPath) {
  const normalizedEntry = toPosix(entryPath).replace(/^\/+/, "");
  const parts = normalizedEntry.split("/").filter(Boolean);

  if (!parts.length || parts.some((part) => part === "." || part === "..") || /^[a-z]:/i.test(parts[0])) {
    return null;
  }

  const target = path.resolve(rootDir, ...parts);
  const resolvedRoot = path.resolve(rootDir);

  if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) {
    return null;
  }

  return target;
}

async function extractZip(inputZip, destinationDir) {
  await fs.ensureDir(destinationDir);
  const directory = await unzipper.Open.file(inputZip);

  for (const entry of directory.files) {
    const target = safeZipTarget(destinationDir, entry.path);

    if (!target) {
      throw new Error(`Unsafe ZIP entry skipped: ${entry.path}`);
    }

    if (entry.type === "Directory") {
      await fs.ensureDir(target);
      continue;
    }

    await fs.ensureDir(path.dirname(target));
    await pipeline(entry.stream(), createWriteStream(target));
    await fs.chmod(target, 0o666).catch(() => {});
  }
}

async function zipDirectory(sourceDir, outputZip) {
  await fs.ensureDir(path.dirname(outputZip));

  return new Promise((resolve, reject) => {
    const output = createWriteStream(outputZip);
    const archive = archiver("zip", { zlib: { level: 9 } });

    output.on("close", resolve);
    archive.on("error", reject);
    archive.pipe(output);
    archive.directory(sourceDir, false);
    archive.finalize();
  });
}

async function getDirSize(rootDir) {
  const files = await fg(["**/*"], {
    cwd: rootDir,
    dot: true,
    onlyFiles: true,
    ignore: IGNORE_GLOBS
  });

  let bytes = 0;

  for (const file of files) {
    const stat = await fs.stat(path.join(rootDir, file));
    bytes += stat.size;
  }

  return bytes;
}

async function listProjectFiles(rootDir, patterns) {
  return fg(patterns, {
    cwd: rootDir,
    dot: true,
    onlyFiles: true,
    ignore: IGNORE_GLOBS
  });
}

async function convertImages(rootDir, report, webpQuality) {
  const imageFiles = await listProjectFiles(rootDir, ["**/*.jpg", "**/*.jpeg", "**/*.png"]);
  const imageMap = new Map();

  for (const imageRel of imageFiles) {
    const sourceRelPath = normalizeRelative(imageRel);
    const sourceAbsPath = path.join(rootDir, sourceRelPath);
    const parsed = path.posix.parse(sourceRelPath);
    const webpRelPath = normalizeRelative(path.posix.join(parsed.dir, `${parsed.name}.webp`));
    const webpAbsPath = path.join(rootDir, webpRelPath);

    try {
      const originalStat = await fs.stat(sourceAbsPath);
      const metadata = await sharp(sourceAbsPath).metadata();

      await fs.ensureDir(path.dirname(webpAbsPath));
      await sharp(sourceAbsPath)
        .rotate()
        .webp({
          quality: webpQuality,
          effort: 5,
          smartSubsample: true
        })
        .toFile(webpAbsPath);

      const webpStat = await fs.stat(webpAbsPath);
      const imageResult = {
        source: sourceRelPath,
        output: webpRelPath,
        width: metadata.width || null,
        height: metadata.height || null,
        originalBytes: originalStat.size,
        optimizedBytes: webpStat.size,
        savedBytes: originalStat.size - webpStat.size,
        savingsPercent: getSavingsPercent(originalStat.size, webpStat.size)
      };

      imageMap.set(sourceRelPath.toLowerCase(), {
        sourceRelPath,
        webpRelPath,
        width: imageResult.width,
        height: imageResult.height
      });

      report.images.push(imageResult);
      report.summary.imagesConverted += 1;
      report.summary.originalImageBytes += originalStat.size;
      report.summary.optimizedImageBytes += webpStat.size;
    } catch (error) {
      report.warnings.push({
        type: "image",
        file: sourceRelPath,
        message: error.message
      });
    }
  }

  report.summary.imagesFound = imageFiles.length;
  report.summary.imageBytesSaved = report.summary.originalImageBytes - report.summary.optimizedImageBytes;

  return imageMap;
}

async function optimizeHtmlFiles(rootDir, imageMap, report, options) {
  const htmlFiles = await listProjectFiles(rootDir, ["**/*.html", "**/*.htm"]);

  for (const htmlRel of htmlFiles) {
    const fileRelPath = normalizeRelative(htmlRel);
    const absPath = path.join(rootDir, fileRelPath);
    const before = await fs.readFile(absPath, "utf8");
    const $ = cheerio.load(before, {
      decodeEntities: false,
      lowerCaseAttributeNames: false,
      lowerCaseTags: false
    });

    let imageReferenceUpdates = 0;
    let dimensionUpdates = 0;
    let loadingUpdates = 0;
    let scriptUpdates = 0;
    let inlineStyleUpdates = 0;
    let imageIndex = 0;

    $("img").each((_index, element) => {
      const image = $(element);
      let matchedImage = null;

      for (const attr of HTML_IMAGE_REFERENCE_ATTRIBUTES) {
        const rewritten = rewriteHtmlReferenceAttribute(image, attr, fileRelPath, imageMap);

        if (rewritten.changed) {
          matchedImage = matchedImage || rewritten.image;
          imageReferenceUpdates += 1;
        }
      }

      for (const attr of HTML_IMAGE_SRCSET_ATTRIBUTES) {
        const srcset = image.attr(attr);

        if (!srcset) {
          continue;
        }

        const rewrittenSrcset = rewriteSrcset(srcset, fileRelPath, imageMap);

        if (rewrittenSrcset.changed) {
          image.attr(attr, rewrittenSrcset.value);
          matchedImage = matchedImage || rewrittenSrcset.image;
          imageReferenceUpdates += 1;
        }
      }

      if (matchedImage && matchedImage.width && matchedImage.height) {
        if (!image.attr("width")) {
          image.attr("width", String(matchedImage.width));
          dimensionUpdates += 1;
        }

        if (!image.attr("height")) {
          image.attr("height", String(matchedImage.height));
          dimensionUpdates += 1;
        }
      }

      if (!image.attr("decoding")) {
        image.attr("decoding", "async");
        loadingUpdates += 1;
      }

      if (imageIndex > 0 && !image.attr("loading")) {
        image.attr("loading", "lazy");
        loadingUpdates += 1;
      }

      if (imageIndex === 0 && !image.attr("loading") && !image.attr("fetchpriority")) {
        image.attr("fetchpriority", "high");
        loadingUpdates += 1;
      }

      imageIndex += 1;
    });

    $("[srcset], [data-srcset], [data-lazy-srcset]").each((_index, element) => {
      const item = $(element);

      if (item.is("img")) {
        return;
      }

      for (const attr of HTML_IMAGE_SRCSET_ATTRIBUTES) {
        const srcset = item.attr(attr);

        if (!srcset) {
          continue;
        }

        const rewritten = rewriteSrcset(srcset, fileRelPath, imageMap);

        if (rewritten.changed) {
          item.attr(attr, rewritten.value);
          imageReferenceUpdates += 1;
        }
      }
    });

    $("[poster], [href], [data-src], [data-lazy], [data-original], [data-lazy-src], [data-bg], [data-background], [data-thumb], [data-lazyload]").each((_index, element) => {
      const item = $(element);

      if (item.is("img")) {
        return;
      }

      for (const attr of HTML_MISC_REFERENCE_ATTRIBUTES) {
        const rewritten = rewriteHtmlReferenceAttribute(item, attr, fileRelPath, imageMap);
        if (rewritten.changed) {
          imageReferenceUpdates += 1;
        }
      }
    });

    $("[style]").each((_index, element) => {
      const item = $(element);
      const style = item.attr("style");
      const rewritten = rewriteCssUrls(style, fileRelPath, imageMap);

      if (rewritten.changedCount > 0) {
        item.attr("style", rewritten.value);
        inlineStyleUpdates += rewritten.changedCount;
      }
    });

    $("style").each((_index, element) => {
      const item = $(element);
      const style = item.html();
      const rewritten = rewriteCssUrls(style, fileRelPath, imageMap);

      if (rewritten.changedCount > 0) {
        item.text(rewritten.value);
        inlineStyleUpdates += rewritten.changedCount;
      }
    });

    $("script[src]").each((_index, element) => {
      const script = $(element);
      const type = (script.attr("type") || "").toLowerCase();

      if (!script.attr("defer") && !script.attr("async") && type !== "module") {
        script.attr("defer", "");
        scriptUpdates += 1;
      }
    });

    const processedHtml = $.html();
    const outputHtml = options.minifyHtml
      ? await minifyHtml(processedHtml, {
          collapseBooleanAttributes: true,
          collapseWhitespace: true,
          conservativeCollapse: true,
          decodeEntities: false,
          minifyCSS: options.minifyCss,
          minifyJS: options.minifyJs,
          removeComments: true,
          removeRedundantAttributes: false,
          sortAttributes: false,
          sortClassName: false
        })
      : processedHtml;

    await fs.writeFile(absPath, outputHtml, "utf8");
    const afterStat = await fs.stat(absPath);

    report.files.push({
      type: "html",
      file: fileRelPath,
      originalBytes: Buffer.byteLength(before),
      optimizedBytes: afterStat.size,
      minified: options.minifyHtml,
      imageReferenceUpdates,
      dimensionUpdates,
      loadingUpdates,
      scriptUpdates,
      inlineStyleUpdates
    });

    report.summary.htmlFilesOptimized += 1;
  }
}

async function optimizeCssFiles(rootDir, imageMap, report, options) {
  const cssFiles = await listProjectFiles(rootDir, ["**/*.css"]);

  for (const cssRel of cssFiles) {
    const fileRelPath = normalizeRelative(cssRel);
    const absPath = path.join(rootDir, fileRelPath);
    const before = await fs.readFile(absPath, "utf8");
    const rewritten = rewriteCssUrls(before, fileRelPath, imageMap);
    let outputCss = rewritten.value;

    if (options.minifyCss) {
      const minified = new CleanCSS({
        level: 1,
        rebase: false,
        returnPromise: false
      }).minify(rewritten.value);

      if (minified.errors.length) {
        report.warnings.push({
          type: "css",
          file: fileRelPath,
          message: minified.errors.join("; ")
        });
        continue;
      }

      for (const warning of minified.warnings) {
        report.warnings.push({
          type: "css",
          file: fileRelPath,
          message: warning
        });
      }

      outputCss = minified.styles;
    }

    await fs.writeFile(absPath, outputCss, "utf8");
    const afterStat = await fs.stat(absPath);

    report.files.push({
      type: "css",
      file: fileRelPath,
      originalBytes: Buffer.byteLength(before),
      optimizedBytes: afterStat.size,
      minified: options.minifyCss,
      imageReferenceUpdates: rewritten.changedCount
    });

    report.summary.cssFilesOptimized += 1;
  }
}

async function optimizeJsFiles(rootDir, imageMap, report, options) {
  const jsFiles = await listProjectFiles(rootDir, ["**/*.js"]);

  for (const jsRel of jsFiles) {
    const fileRelPath = normalizeRelative(jsRel);
    const absPath = path.join(rootDir, fileRelPath);
    const before = await fs.readFile(absPath, "utf8");
    const rewritten = rewriteJsImageStrings(before, fileRelPath, imageMap);
    let outputJs = rewritten.value;

    if (options.minifyJs) {
      const minified = await terser.minify(rewritten.value, {
        compress: {
          passes: 2
        },
        format: {
          comments: false
        },
        mangle: false
      });

      if (minified.error) {
        report.warnings.push({
          type: "js",
          file: fileRelPath,
          message: minified.error.message
        });
        continue;
      }

      outputJs = minified.code || rewritten.value;
    }

    await fs.writeFile(absPath, outputJs, "utf8");
    const afterStat = await fs.stat(absPath);

    report.files.push({
      type: "js",
      file: fileRelPath,
      originalBytes: Buffer.byteLength(before),
      optimizedBytes: afterStat.size,
      minified: options.minifyJs,
      imageReferenceUpdates: rewritten.changedCount
    });

    report.summary.jsFilesOptimized += 1;
  }
}

async function removeOriginalImages(rootDir, imageMap, report) {
  for (const image of imageMap.values()) {
    if (image.sourceRelPath.toLowerCase() === image.webpRelPath.toLowerCase()) {
      continue;
    }

    const sourceAbsPath = path.join(rootDir, image.sourceRelPath);

    try {
      await removeFileWithRetries(sourceAbsPath);
      report.summary.originalImagesRemoved += 1;
    } catch (error) {
      report.warnings.push({
        type: "image-cleanup",
        file: image.sourceRelPath,
        message: `Converted to WebP, but the original file could not be removed: ${error.message}`
      });
    }
  }
}

function createReport(webpQuality, options) {
  return {
    generatedAt: new Date().toISOString(),
    mode: "safe",
    webpQuality,
    options,
    summary: {
      imagesFound: 0,
      imagesConverted: 0,
      originalImagesRemoved: 0,
      originalImageBytes: 0,
      optimizedImageBytes: 0,
      imageBytesSaved: 0,
      originalProjectBytes: 0,
      optimizedProjectBytes: 0,
      zippedBytes: 0,
      htmlFilesOptimized: 0,
      cssFilesOptimized: 0,
      jsFilesOptimized: 0
    },
    images: [],
    files: [],
    warnings: []
  };
}

async function optimizeZip({ inputZip, workDir, outputZip, webpQuality = 78, options = DEFAULT_OPTIONS }) {
  const safeQuality = Math.max(40, Math.min(95, Number(webpQuality) || 78));
  const safeOptions = normalizeOptions(options);
  const sourceDir = path.join(workDir, "source");
  const report = createReport(safeQuality, safeOptions);

  await fs.remove(sourceDir);
  await fs.ensureDir(sourceDir);

  await extractZip(inputZip, sourceDir);
  report.summary.originalProjectBytes = await getDirSize(sourceDir);

  const imageMap = await convertImages(sourceDir, report, safeQuality);

  await optimizeHtmlFiles(sourceDir, imageMap, report, safeOptions);
  await optimizeCssFiles(sourceDir, imageMap, report, safeOptions);
  await optimizeJsFiles(sourceDir, imageMap, report, safeOptions);
  await removeOriginalImages(sourceDir, imageMap, report);

  report.summary.optimizedProjectBytes = await getDirSize(sourceDir);
  await fs.writeJson(path.join(sourceDir, "lp-optimizer-report.json"), report, { spaces: 2 });

  await zipDirectory(sourceDir, outputZip);

  const zipStat = await fs.stat(outputZip);
  report.summary.zippedBytes = zipStat.size;

  await fs.writeJson(path.join(sourceDir, "lp-optimizer-report.json"), report, { spaces: 2 });

  return {
    outputZip,
    report
  };
}

module.exports = {
  optimizeZip,
  rewriteReference,
  rewriteCssUrls,
  rewriteJsImageStrings
};
