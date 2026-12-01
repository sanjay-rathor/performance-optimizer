const crypto = require("crypto");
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

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const OUTPUT_IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".avif", ".gif", ".svg", ".ico"]);
const TEXT_REFERENCE_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".css",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".svg",
  ".xml",
  ".txt",
  ".php",
  ".asp",
  ".aspx",
  ".jsx",
  ".ts",
  ".tsx",
  ".vue",
  ".svelte"
]);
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
  "data-lazy-srcset",
  "imagesrcset"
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
const IMAGE_RESIZE_TRIGGER_WIDTH = 2000;
const IMAGE_RESIZE_TARGET_WIDTH = 1920;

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

function getTemporaryWebpPath(webpAbsPath) {
  return path.join(
    path.dirname(webpAbsPath),
    `.${crypto.randomUUID()}.tmp.webp`
  );
}

async function reserveImageOutput(rootDir, sourceRelPath, extension, reservedPaths) {
  const parsed = path.posix.parse(sourceRelPath);
  const stem = parsed.name.replace(/[^a-z0-9_]+/gi, "_");
  let output = path.posix.join(parsed.dir, stem + extension);
  let suffix = 2;

  while (output !== sourceRelPath && (
    reservedPaths.has(output.toLowerCase()) || await fs.pathExists(path.join(rootDir, output))
  )) {
    output = path.posix.join(parsed.dir, `${stem}_${suffix}${extension}`);
    suffix += 1;
  }

  reservedPaths.add(output.toLowerCase());
  return output;
}

function getImageArea(image) {
  return Number(image && image.width || 0) * Number(image && image.height || 0);
}

function getExternalOrigin(value) {
  if (!value || !/^https?:\/\//i.test(value)) {
    return null;
  }

  try {
    return new URL(value).origin;
  } catch (_error) {
    return null;
  }
}

function getHead($) {
  let head = $("head").first();

  if (head.length) {
    return head;
  }

  if ($("html").length) {
    $("html").prepend("<head></head>");
    return $("head").first();
  }

  $.root().prepend("<head></head>");
  return $("head").first();
}

function addPreconnectHints($, origins) {
  const head = getHead($);
  let added = 0;

  for (const origin of origins.slice(0, 4)) {
    const existing = $(`link[rel="preconnect"][href="${origin}"]`);

    if (existing.length) {
      continue;
    }

    const link = $("<link>");
    link.attr("rel", "preconnect");
    link.attr("href", origin);
    link.attr("crossorigin", "");
    head.append(link);
    added += 1;
  }

  return added;
}

function addLcpPreload($, reference) {
  if (!reference || isExternalReference(reference) || /^(?:data:|#)/i.test(reference)) {
    return 0;
  }

  const href = reference;
  const existing = $('link[rel="preload"][as="image"]').filter((_index, element) => $(element).attr("href") === href);

  if (existing.length) {
    return 0;
  }

  const link = $("<link>");
  link.attr("rel", "preload");
  link.attr("as", "image");
  link.attr("href", href);
  link.attr("fetchpriority", "high");
  getHead($).prepend(link);

  return 1;
}

function chooseLcpCandidate(candidates) {
  const visibleCandidates = candidates
    .filter((candidate) => candidate.image && candidate.reference)
    .slice(0, 8);

  if (!visibleCandidates.length) {
    return null;
  }

  return visibleCandidates
    .sort((a, b) => {
      const areaDifference = getImageArea(b.matchedImage) - getImageArea(a.matchedImage);
      return areaDifference || a.index - b.index;
    })[0];
}

function addFontDisplaySwap(css) {
  let updates = 0;
  const value = css.replace(/@font-face\s*{[^}]*}/gi, (block) => {
    if (/font-display\s*:/i.test(block)) {
      return block;
    }

    updates += 1;
    return block.replace(/}\s*$/, "font-display: swap; }");
  });

  return { value, updates };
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

function rewriteReference(reference, ownerRelPath, imageMap, allowProjectRelative = false) {
  if (!reference || isExternalReference(reference)) {
    return {
      changed: false,
      value: reference,
      image: null
    };
  }

  const { pathPart, suffix } = splitReference(reference);
  let decoded = pathPart;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch (_error) {
    // A literal percent can appear in older relative references.
  }

  const candidates = [...new Set([decoded, pathPart])].map((candidate) => ({ candidate, suffix }));
  if (suffix) candidates.push({ candidate: reference, suffix: "" });

  for (const { candidate, suffix: outputSuffix } of candidates) {
    const owners = allowProjectRelative && !/^(?:[./]|\\)/.test(candidate)
      ? [ownerRelPath, "index.html"]
      : [ownerRelPath];

    for (const owner of owners) {
      const resolved = resolveReference(candidate, owner);
      const image = resolved && imageMap.get(resolved.toLowerCase());
      if (!image) continue;

      if (image.sourceRelPath === image.webpRelPath) {
        return { changed: false, value: reference, image };
      }

      const nextPath = makeRelativeReference(image.webpRelPath, owner, pathPart);
      const value = nextPath.split("/").map(encodePathSegment).join("/") + outputSuffix;
      return { changed: value !== reference, value, image };
    }
  }

  return { changed: false, value: reference, image: null };
}

function encodePathSegment(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (character) => (
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  ));
}

function rewriteSrcset(srcset, ownerRelPath, imageMap) {
  let changed = false;
  let matchedImage = null;
  let matchedReference = null;

  const urls = /[\s,]*([^\s,]\S*)/gy;
  let value = "";
  let copiedThrough = 0;
  let token;

  // Commas inside a URL are valid. Trailing commas end the candidate.
  while ((token = urls.exec(srcset))) {
    const reference = token[1].replace(/,+$/, "");
    const rewritten = rewriteReference(reference, ownerRelPath, imageMap);

    matchedImage = matchedImage || rewritten.image;
    if (rewritten.image) matchedReference = matchedReference || rewritten.value;

    if (rewritten.changed) {
      const start = urls.lastIndex - token[1].length;
      value += srcset.slice(copiedThrough, start) + rewritten.value;
      copiedThrough = start + reference.length;
      changed = true;
    }

    if (token[1] === reference) {
      const separator = srcset.indexOf(",", urls.lastIndex);
      if (separator === -1) break;
      urls.lastIndex = separator + 1;
    }
  }

  return {
    changed,
    value: value + srcset.slice(copiedThrough),
    image: matchedImage,
    reference: matchedReference
  };
}

function rewriteCssUrls(css, ownerRelPath, imageMap) {
  let changedCount = 0;
  const value = css.replace(/\burl\(\s*(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|((?:\\[\s\S]|[^'"\\)])+?))\s*\)/gi, (match, doubleQuoted, singleQuoted, unquoted) => {
    const rawReference = doubleQuoted ?? singleQuoted ?? unquoted;
    const reference = rawReference.replace(/\\(?:([a-f0-9]{1,6})[\t\n\f\r ]?|(\r\n|[\s\S]))/gi, (_escape, hex, character) => {
      if (!hex) return /^[\n\f\r]/.test(character) ? "" : character;

      const code = parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
    });
    const rewritten = rewriteReference(reference.trim(), ownerRelPath, imageMap);

    if (!rewritten.changed) {
      return match;
    }

    changedCount += 1;
    return `url(${JSON.stringify(rewritten.value)})`;
  });

  return { value, changedCount };
}

function rewriteJsImageStrings(js, ownerRelPath, imageMap) {
  let changedCount = 0;
  const value = js.replace(/(["'`])((?:\\[^\r\n]|(?!\1)[^\\\r\n])*)\1/g, (match, quote, rawReference) => {
    if (quote === "`" && rawReference.includes("${")) {
      return match;
    }

    const reference = rawReference.replace(/\\(?:u([a-f\d]{4})|x([a-f\d]{2})|(["'`\\/]))/gi, (_escape, unicode, hex, character) => (
      character ?? String.fromCharCode(parseInt(unicode || hex, 16))
    ));
    const rewritten = rewriteReference(reference, ownerRelPath, imageMap, true);

    if (!rewritten.changed) {
      return match;
    }

    changedCount += 1;
    const escaped = rewritten.value.replaceAll("\\", "\\\\").replaceAll(quote, `\\${quote}`);
    return `${quote}${quote === "`" ? escaped.replaceAll("${", "\\${") : escaped}${quote}`;
  });

  return { value, changedCount };
}

function rewriteHtmlReferenceAttribute(item, attr, ownerRelPath, imageMap) {
  const value = item.attr(attr);

  if (!value) {
    return {
      changed: false,
      image: null,
      value
    };
  }

  if (/url\(/i.test(value)) {
    const rewritten = rewriteCssUrls(value, ownerRelPath, imageMap);

    if (rewritten.changedCount > 0) {
      item.attr(attr, rewritten.value);
      return {
        changed: true,
        image: null,
        value: rewritten.value
      };
    }

    return {
      changed: false,
      image: null,
      value
    };
  }

  const rewritten = rewriteReference(value, ownerRelPath, imageMap);

  if (rewritten.changed) item.attr(attr, rewritten.value);
  return rewritten;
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
  const files = (await listProjectFiles(rootDir, ["**/*"])).map(normalizeRelative);
  const reservedPaths = new Set(files.map((file) => file.toLowerCase()));
  const imageFiles = files.filter((file) => OUTPUT_IMAGE_EXTENSIONS.has(path.extname(file).toLowerCase()));
  const imageMap = new Map();

  for (const sourceRelPath of imageFiles.sort()) {
    const sourceAbsPath = path.join(rootDir, sourceRelPath);
    const extension = path.extname(sourceRelPath);
    const sourceExtension = extension.toLowerCase();
    const canOptimize = IMAGE_EXTENSIONS.has(sourceExtension);
    const isWebpSource = sourceExtension === ".webp";
    const converted = canOptimize && !isWebpSource;
    let temporaryPath;

    try {
      const webpRelPath = await reserveImageOutput(rootDir, sourceRelPath, converted ? ".webp" : extension, reservedPaths);
      const webpAbsPath = path.join(rootDir, webpRelPath);
      const originalStat = await fs.stat(sourceAbsPath);
      const metadata = canOptimize ? await sharp(sourceAbsPath).metadata() : {};
      const shouldResize = metadata.width > IMAGE_RESIZE_TRIGGER_WIDTH;
      let optimizedBytes = originalStat.size;
      let outputInfo = metadata;
      let usedEncoding = false;

      if (canOptimize) {
        temporaryPath = getTemporaryWebpPath(webpAbsPath);
        const imagePipeline = sharp(sourceAbsPath).rotate();

        if (shouldResize) {
          imagePipeline.resize({ width: IMAGE_RESIZE_TARGET_WIDTH, withoutEnlargement: true });
        }

        const encoded = await imagePipeline.webp({
          quality: webpQuality,
          effort: 5,
          smartSubsample: true
        }).toFile(temporaryPath);

        if (converted || shouldResize || encoded.size < originalStat.size) {
          await fs.rename(temporaryPath, webpAbsPath);
          outputInfo = encoded;
          optimizedBytes = encoded.size;
          usedEncoding = true;
        }
      }

      if (!usedEncoding && webpRelPath !== sourceRelPath) {
        await fs.copyFile(sourceAbsPath, webpAbsPath, fs.constants.COPYFILE_EXCL);
      } else if (!canOptimize) {
        continue;
      }

      const imageResult = {
        source: sourceRelPath,
        output: webpRelPath,
        sourceFormat: sourceExtension.slice(1),
        converted,
        webpOptimized: isWebpSource && usedEncoding,
        originalWidth: metadata.width || null,
        originalHeight: metadata.height || null,
        width: outputInfo.width || null,
        height: outputInfo.height || null,
        resized: shouldResize,
        originalBytes: originalStat.size,
        optimizedBytes,
        savedBytes: originalStat.size - optimizedBytes,
        savingsPercent: getSavingsPercent(originalStat.size, optimizedBytes)
      };

      imageMap.set(sourceRelPath.toLowerCase(), {
        sourceRelPath,
        webpRelPath,
        width: imageResult.width,
        height: imageResult.height
      });

      report.images.push(imageResult);
      if (isWebpSource) {
        report.summary.webpImagesChecked += 1;
        if (usedEncoding) {
          report.summary.webpImagesOptimized += 1;
        }
      } else if (converted) {
        report.summary.imagesConverted += 1;
      }
      if (shouldResize) {
        report.summary.imagesResized += 1;
      }
      report.summary.originalImageBytes += originalStat.size;
      report.summary.optimizedImageBytes += optimizedBytes;
    } catch (error) {
      report.warnings.push({
        type: "image",
        file: sourceRelPath,
        message: error.message
      });
    } finally {
      if (temporaryPath) await fs.remove(temporaryPath).catch(() => {});
    }
  }

  report.summary.imagesFound = imageFiles.length;
  report.summary.imageBytesSaved = report.summary.originalImageBytes - report.summary.optimizedImageBytes;

  return imageMap;
}

function normalizeAltText(value) {
  return (value || "").replace(/\s+/g, " ").trim();
}

function getFilenameAltText(reference) {
  if (!reference || /^(?:data|blob):/i.test(reference.trim())) return "";

  const parts = splitReference(reference.trim());
  let filename = path.posix.basename(toPosix(parts.pathPart));
  try {
    filename = decodeURIComponent(filename);
  } catch (_error) {
    // A filename can contain a literal percent sign.
  }

  const extension = path.posix.extname(filename);
  if (!OUTPUT_IMAGE_EXTENSIONS.has(extension.toLowerCase())) return "";

  const stem = filename.slice(0, -extension.length);
  if (/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(stem)) return "";

  const words = stem
    .replace(/(?:^|[-_ @])\d+x\d+(?=$|[-_ ])/gi, " ")
    .replace(/@\d+x$/i, "")
    .replace(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2")
    .match(/[\p{L}\p{M}\p{N}]+/gu) || [];
  const generic = /^(?:image|img|picture|pic|photo|dscn?|screenshot|banner|hero|slider?|asset|stock|shutterstock|istock|getty|icon|logo|placeholder|spacer|blank|default|untitled|background|bg|desktop|mobile|tablet|large|small|copy|final|new|\d+x?|(?:img|dscn?|pic)\d+|v\d+|[a-f\d]{12,})$/i;
  if (!words.some((word) => /\p{L}/u.test(word) && !generic.test(word))) return "";

  return words.join(" ").replace(/^\p{L}/u, (letter) => letter.toUpperCase());
}

function inferImageAltText(image, textForId) {
  const labelIds = normalizeAltText(image.attr("aria-labelledby"));
  const labelledBy = labelIds ? labelIds.split(" ").map(textForId).join(" ") : "";
  const explicit = [labelledBy, image.attr("aria-label"), image.attr("data-alt"), image.attr("title")]
    .map(normalizeAltText).find(Boolean);
  if (explicit) return explicit;

  const control = image.closest("a[href], button");
  const controlLabel = normalizeAltText(control.attr("aria-label"));
  if (controlLabel && control.find("img").length === 1 && !normalizeAltText(control.text())) {
    return controlLabel;
  }

  const sources = ["data-src", "data-lazy", "data-original", "data-lazy-src", "src"]
    .map((attr) => image.attr(attr));
  const pictureSource = image.parent("picture").children("source").first();
  for (const element of [image, pictureSource]) {
    for (const attr of HTML_IMAGE_SRCSET_ATTRIBUTES) {
      const candidate = (element.attr(attr) || "").match(/^[\s,]*([^\s,]\S*)/);
      if (candidate) sources.push(candidate[1].replace(/,+$/, ""));
    }
  }

  const filenameAlt = sources.map(getFilenameAltText).find(Boolean);
  if (filenameAlt) return filenameAlt;

  const figure = image.closest("figure");
  if (figure.find("img").length === 1) {
    return normalizeAltText(figure.children("figcaption").first().text()) || null;
  }

  return null;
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
    let altAttributesAdded = 0;
    let imagesNeedingAltReview = 0;
    let loadingUpdates = 0;
    let lcpHintUpdates = 0;
    let fcpHintUpdates = 0;
    let scriptUpdates = 0;
    let inlineStyleUpdates = 0;
    let imageIndex = 0;
    const imageElements = [];
    const lcpCandidates = [];
    const elementsById = new Map();
    $("[id]").each((_index, element) => {
      const id = $(element).attr("id");
      if (!elementsById.has(id)) elementsById.set(id, element);
    });
    const textForId = (id) => $(elementsById.get(id)).text();
    const pageAltContext = normalizeAltText($("h1").first().text()) || normalizeAltText($("title").first().text());

    $("img").each((index, element) => {
      const image = $(element);
      let matchedImage = null;
      let matchedReference = null;

      if (!normalizeAltText(image.attr("alt"))) {
        const alt = inferImageAltText(image, textForId);
        if (alt) {
          image.attr("alt", alt);
        } else {
          const section = image.closest("section, article, aside");
          const sectionHeading = normalizeAltText(section.find("h1, h2, h3, h4, h5, h6").first().text());
          const context = sectionHeading || pageAltContext;
          image.attr("alt", context ? `Image for ${context}` : "Image");
          imagesNeedingAltReview += 1;
          report.warnings.push({
            type: "image-alt",
            file: fileRelPath,
            message: `Image ${index + 1} was given fallback alt text. Review it for a more specific description.`
          });
        }
        altAttributesAdded += 1;
      }

      for (const attr of HTML_IMAGE_REFERENCE_ATTRIBUTES) {
        const rewritten = rewriteHtmlReferenceAttribute(image, attr, fileRelPath, imageMap);

        if (rewritten.image) {
          matchedImage = matchedImage || rewritten.image;
          matchedReference = matchedReference || rewritten.value;
        }
        if (rewritten.changed) imageReferenceUpdates += 1;
      }

      for (const attr of HTML_IMAGE_SRCSET_ATTRIBUTES) {
        const srcset = image.attr(attr);

        if (!srcset) {
          continue;
        }

        const rewrittenSrcset = rewriteSrcset(srcset, fileRelPath, imageMap);

        matchedImage = matchedImage || rewrittenSrcset.image;
        matchedReference = matchedReference || rewrittenSrcset.reference;
        if (rewrittenSrcset.changed) {
          image.attr(attr, rewrittenSrcset.value);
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

      const imageInfo = {
        image,
        index: imageIndex,
        matchedImage,
        reference: matchedReference
      };

      imageElements.push(imageInfo);

      if (matchedImage && matchedReference) {
        lcpCandidates.push(imageInfo);
      }

      imageIndex += 1;
    });

    const lcpCandidate = chooseLcpCandidate(lcpCandidates);

    for (const imageInfo of imageElements) {
      const image = imageInfo.image;

      if (!image.attr("decoding")) {
        image.attr("decoding", "async");
        loadingUpdates += 1;
      }

      if (imageInfo === lcpCandidate) {
        if (image.attr("loading") !== "eager") {
          image.attr("loading", "eager");
          lcpHintUpdates += 1;
        }

        if (image.attr("fetchpriority") !== "high") {
          image.attr("fetchpriority", "high");
          lcpHintUpdates += 1;
        }

        if (!image.attr("src") && imageInfo.reference && !isExternalReference(imageInfo.reference)) {
          image.attr("src", imageInfo.reference);
          lcpHintUpdates += 1;
        }

        continue;
      }

      if (!image.attr("loading")) {
        image.attr("loading", "lazy");
        loadingUpdates += 1;
      }
    }

    if (lcpCandidate) {
      lcpHintUpdates += addLcpPreload($, lcpCandidate.reference);
    }

    $(HTML_IMAGE_SRCSET_ATTRIBUTES.map((attr) => `[${attr}]`).join(", ")).each((_index, element) => {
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

    $(HTML_MISC_REFERENCE_ATTRIBUTES.map((attr) => `[${attr}]`).join(", ")).each((_index, element) => {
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

    $('meta[property^="og:image"], meta[name^="twitter:image"], meta[itemprop="image"]').each((_index, element) => {
      const rewritten = rewriteHtmlReferenceAttribute($(element), "content", fileRelPath, imageMap);
      if (rewritten.changed) imageReferenceUpdates += 1;
    });

    $("script:not([src])").each((_index, element) => {
      const script = $(element);
      const type = (script.attr("type") || "").trim().toLowerCase();
      if (type && !/^(?:module|(?:text|application)\/(?:java|ecma)script)$/.test(type)) return;

      const rewritten = rewriteJsImageStrings(script.text(), fileRelPath, imageMap);
      if (rewritten.changedCount) {
        script.text(rewritten.value);
        imageReferenceUpdates += rewritten.changedCount;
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
      const fontDisplay = addFontDisplaySwap(rewritten.value);

      if (rewritten.changedCount > 0 || fontDisplay.updates > 0) {
        item.text(fontDisplay.value);
        inlineStyleUpdates += rewritten.changedCount;
        fcpHintUpdates += fontDisplay.updates;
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

    const externalOrigins = new Set();

    $("link[href], script[src], img[src]").each((_index, element) => {
      const item = $(element);
      const origin = getExternalOrigin(item.attr("href") || item.attr("src"));

      if (origin) {
        externalOrigins.add(origin);
      }
    });

    fcpHintUpdates += addPreconnectHints($, Array.from(externalOrigins));

    const processedHtml = $.html();
    let outputHtml = processedHtml;
    let htmlMinified = false;

    if (options.minifyHtml) {
      try {
        outputHtml = await minifyHtml(processedHtml, {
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
        });
        htmlMinified = true;
      } catch (error) {
        report.warnings.push({
          type: "html",
          file: fileRelPath,
          message: `HTML minification skipped. Kept the unminified HTML with optimization updates. ${error.message}`
        });
      }
    }

    await fs.writeFile(absPath, outputHtml, "utf8");
    const afterStat = await fs.stat(absPath);

    report.files.push({
      type: "html",
      file: fileRelPath,
      originalBytes: Buffer.byteLength(before),
      optimizedBytes: afterStat.size,
      minified: htmlMinified,
      imageReferenceUpdates,
      dimensionUpdates,
      altAttributesAdded,
      imagesNeedingAltReview,
      loadingUpdates,
      lcpHintUpdates,
      fcpHintUpdates,
      scriptUpdates,
      inlineStyleUpdates
    });

    report.summary.htmlFilesOptimized += 1;
    report.summary.altAttributesAdded += altAttributesAdded;
    report.summary.imagesNeedingAltReview += imagesNeedingAltReview;
    report.summary.lcpHintsAdded += lcpHintUpdates;
    report.summary.fcpHintsAdded += fcpHintUpdates;
  }
}

async function optimizeCssFiles(rootDir, imageMap, report, options) {
  const cssFiles = await listProjectFiles(rootDir, ["**/*.css"]);

  for (const cssRel of cssFiles) {
    const fileRelPath = normalizeRelative(cssRel);
    const absPath = path.join(rootDir, fileRelPath);
    const before = await fs.readFile(absPath, "utf8");
    const rewritten = rewriteCssUrls(before, fileRelPath, imageMap);
    const fontDisplay = addFontDisplaySwap(rewritten.value);
    let outputCss = fontDisplay.value;

    if (options.minifyCss) {
      const minified = new CleanCSS({
        level: 1,
        rebase: false,
        returnPromise: false
      }).minify(outputCss);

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
      imageReferenceUpdates: rewritten.changedCount,
      fcpHintUpdates: fontDisplay.updates
    });

    report.summary.cssFilesOptimized += 1;
    report.summary.fcpHintsAdded += fontDisplay.updates;
  }
}

async function optimizeJsFiles(rootDir, imageMap, report, options) {
  const jsFiles = await listProjectFiles(rootDir, ["**/*.js", "**/*.mjs", "**/*.cjs"]);

  for (const jsRel of jsFiles) {
    const fileRelPath = normalizeRelative(jsRel);
    const absPath = path.join(rootDir, fileRelPath);
    const before = await fs.readFile(absPath, "utf8");
    const rewritten = rewriteJsImageStrings(before, fileRelPath, imageMap);
    let outputJs = rewritten.value;

    if (options.minifyJs) {
      try {
        const minified = await terser.minify(rewritten.value, {
          compress: {
            passes: 2
          },
          format: {
            comments: false
          },
          mangle: false
        });
        outputJs = minified.code || rewritten.value;
      } catch (error) {
        const location = Number.isInteger(error.line) ? ` at line ${error.line}` : "";
        report.warnings.push({
          type: "js",
          file: fileRelPath,
          message: `JavaScript minification skipped${location}. Kept the original file. ${error.message}`
        });
        continue;
      }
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

async function removeOriginalImages(rootDir, imageMap, report, corpus) {
  for (const image of imageMap.values()) {
    if (image.sourceRelPath.toLowerCase() === image.webpRelPath.toLowerCase()) {
      continue;
    }

    if (isImageReferencedInCorpus(image.sourceRelPath, corpus, false)) {
      report.warnings.push({
        type: "image-cleanup",
        file: image.sourceRelPath,
        message: "Kept the original image because a reference to its old name remains."
      });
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
        message: `The original file could not be removed: ${error.message}`
      });
    }
  }
}

async function buildReferenceCorpus(rootDir) {
  const textFiles = await listProjectFiles(rootDir, ["**/*"]);
  const chunks = [];

  for (const fileRel of textFiles) {
    const extension = path.extname(fileRel).toLowerCase();

    if (!TEXT_REFERENCE_EXTENSIONS.has(extension)) {
      continue;
    }

    const absPath = path.join(rootDir, fileRel);
    const stat = await fs.stat(absPath).catch(() => null);

    if (!stat || stat.size > 5 * 1024 * 1024) {
      continue;
    }

    chunks.push((await fs.readFile(absPath, "utf8")).toLowerCase());
  }

  return chunks.join("\n");
}

function isImageReferencedInCorpus(imageRelPath, corpus, includeStem = true) {
  const normalizedPath = normalizeRelative(imageRelPath).toLowerCase();
  const basename = path.posix.basename(normalizedPath);
  const stem = path.posix.basename(normalizedPath, path.posix.extname(normalizedPath));
  const encodedPath = encodeURI(normalizedPath).toLowerCase();
  const encodedBasename = encodeURIComponent(basename).toLowerCase();
  const checks = [
    normalizedPath,
    `/${normalizedPath}`,
    `./${normalizedPath}`,
    encodedPath,
    basename,
    encodedBasename,
    encodePathSegment(basename).toLowerCase()
  ];

  if (includeStem && stem.length >= 6) {
    checks.push(stem);
  }

  return checks.some((value) => value && corpus.includes(value));
}

async function removeEmptyDirectories(rootDir) {
  const directories = await fg(["**/*"], {
    cwd: rootDir,
    dot: true,
    onlyDirectories: true,
    ignore: IGNORE_GLOBS
  });

  for (const directory of directories.sort((a, b) => b.length - a.length)) {
    const absPath = path.join(rootDir, directory);
    const children = await fs.readdir(absPath).catch(() => []);

    if (!children.length) {
      await fs.remove(absPath).catch(() => {});
    }
  }
}

async function removeUnusedImages(rootDir, report, corpus) {
  const imageFiles = await listProjectFiles(rootDir, ["**/*"]);

  for (const imageRel of imageFiles) {
    const normalizedPath = normalizeRelative(imageRel);
    const extension = path.extname(normalizedPath).toLowerCase();

    if (!OUTPUT_IMAGE_EXTENSIONS.has(extension)) {
      continue;
    }

    report.summary.unusedImagesChecked += 1;

    if (isImageReferencedInCorpus(normalizedPath, corpus)) {
      continue;
    }

    const absPath = path.join(rootDir, normalizedPath);
    const stat = await fs.stat(absPath).catch(() => null);

    if (!stat) {
      continue;
    }

    try {
      await removeFileWithRetries(absPath);
      report.summary.unusedImagesRemoved += 1;
      report.summary.unusedImageBytesRemoved += stat.size;
      report.unusedImages.push({
        file: normalizedPath,
        bytesRemoved: stat.size
      });
    } catch (error) {
      report.warnings.push({
        type: "unused-image-cleanup",
        file: normalizedPath,
        message: `Image appeared unused, but could not be removed: ${error.message}`
      });
    }
  }

  await removeEmptyDirectories(rootDir);
}

async function writePerformanceServerHints(rootDir, report) {
  const headersPath = path.join(rootDir, "_headers");
  const htaccessPath = path.join(rootDir, ".htaccess");
  const headersMarker = "# LP Optimizer performance headers";
  const headersContent = `${headersMarker}
/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin

/*.html
  Cache-Control: public, max-age=0, must-revalidate

/assets/*
  Cache-Control: public, max-age=31536000, immutable

/*.css
  Cache-Control: public, max-age=31536000, immutable

/*.js
  Cache-Control: public, max-age=31536000, immutable

/*.webp
  Cache-Control: public, max-age=31536000, immutable
`;
  const htaccessMarker = "# LP Optimizer performance headers";
  const htaccessContent = `${htaccessMarker}
<IfModule mod_deflate.c>
  AddOutputFilterByType DEFLATE text/html text/plain text/css text/javascript application/javascript application/json image/svg+xml
</IfModule>

<IfModule mod_expires.c>
  ExpiresActive On
  ExpiresByType text/html "access plus 0 seconds"
  ExpiresByType text/css "access plus 1 year"
  ExpiresByType application/javascript "access plus 1 year"
  ExpiresByType image/webp "access plus 1 year"
  ExpiresByType image/svg+xml "access plus 1 year"
  ExpiresByType image/png "access plus 1 year"
  ExpiresByType image/jpeg "access plus 1 year"
</IfModule>

<IfModule mod_headers.c>
  <FilesMatch "\\.(css|js|webp|avif|gif|png|jpe?g|svg|ico|woff2?)$">
    Header set Cache-Control "public, max-age=31536000, immutable"
  </FilesMatch>
  <FilesMatch "\\.(html|htm)$">
    Header set Cache-Control "public, max-age=0, must-revalidate"
  </FilesMatch>
</IfModule>
`;

  let added = 0;

  if (!await fs.pathExists(headersPath)) {
    await fs.writeFile(headersPath, headersContent, "utf8");
    added += 1;
  } else {
    const existing = await fs.readFile(headersPath, "utf8").catch(() => "");

    if (!existing.includes(headersMarker)) {
      await fs.appendFile(headersPath, `\n${headersContent}`, "utf8");
      added += 1;
    }
  }

  if (!await fs.pathExists(htaccessPath)) {
    await fs.writeFile(htaccessPath, htaccessContent, "utf8");
    added += 1;
  } else {
    const existing = await fs.readFile(htaccessPath, "utf8").catch(() => "");

    if (!existing.includes(htaccessMarker)) {
      await fs.appendFile(htaccessPath, `\n${htaccessContent}`, "utf8");
      added += 1;
    }
  }

  report.summary.ttfbHintsAdded += added;

  if (added > 0) {
    report.performance.push({
      type: "ttfb",
      message: "Added static hosting cache/compression header files. First-byte time still depends on the deployed host, CDN, and server location."
    });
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
      webpImagesChecked: 0,
      webpImagesOptimized: 0,
      imagesResized: 0,
      originalImagesRemoved: 0,
      originalImageBytes: 0,
      optimizedImageBytes: 0,
      imageBytesSaved: 0,
      originalProjectBytes: 0,
      optimizedProjectBytes: 0,
      zippedBytes: 0,
      unusedImagesChecked: 0,
      unusedImagesRemoved: 0,
      unusedImageBytesRemoved: 0,
      lcpHintsAdded: 0,
      fcpHintsAdded: 0,
      ttfbHintsAdded: 0,
      altAttributesAdded: 0,
      imagesNeedingAltReview: 0,
      htmlFilesOptimized: 0,
      cssFilesOptimized: 0,
      jsFilesOptimized: 0
    },
    images: [],
    unusedImages: [],
    performance: [],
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
  const corpus = await buildReferenceCorpus(sourceDir);
  await removeOriginalImages(sourceDir, imageMap, report, corpus);
  await removeUnusedImages(sourceDir, report, corpus);
  await writePerformanceServerHints(sourceDir, report);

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
