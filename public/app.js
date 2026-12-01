(function () {
  const zipInput = document.getElementById("zipInput");
  const chooseButton = document.getElementById("chooseButton");
  const dropZone = document.getElementById("dropZone");
  const fileLabel = document.getElementById("fileLabel");
  const qualityRange = document.getElementById("qualityRange");
  const qualityValue = document.getElementById("qualityValue");
  const minifyHtml = document.getElementById("minifyHtml");
  const minifyCss = document.getElementById("minifyCss");
  const minifyJs = document.getElementById("minifyJs");
  const optimizeButton = document.getElementById("optimizeButton");
  const statusText = document.getElementById("statusText");
  const progressText = document.getElementById("progressText");
  const progressFill = document.getElementById("progressFill");
  const serverChip = document.getElementById("serverChip");
  const imagesConverted = document.getElementById("imagesConverted");
  const imagesResized = document.getElementById("imagesResized");
  const webpImagesOptimized = document.getElementById("webpImagesOptimized");
  const imageSavings = document.getElementById("imageSavings");
  const unusedImagesRemoved = document.getElementById("unusedImagesRemoved");
  const codeFiles = document.getElementById("codeFiles");
  const zipSize = document.getElementById("zipSize");
  const downloadLink = document.getElementById("downloadLink");
  const reportLink = document.getElementById("reportLink");
  const imageRows = document.getElementById("imageRows");
  const reportSubtitle = document.getElementById("reportSubtitle");
  const warnings = document.getElementById("warnings");
  const warningList = document.getElementById("warningList");

  const NETLIFY_BINARY_UPLOAD_LIMIT_BYTES = 4.5 * 1024 * 1024;
  let selectedFile = null;

  function formatBytes(bytes) {
    const value = Number(bytes || 0);

    if (value < 1024) {
      return `${value} B`;
    }

    const units = ["KB", "MB", "GB"];
    let size = value / 1024;
    let index = 0;

    while (size >= 1024 && index < units.length - 1) {
      size /= 1024;
      index += 1;
    }

    return `${size.toFixed(size >= 10 ? 1 : 2)} ${units[index]}`;
  }

  function setProgress(percent, label) {
    const safePercent = Math.max(0, Math.min(100, Math.round(percent)));
    progressFill.style.width = `${safePercent}%`;
    progressText.textContent = `${safePercent}%`;

    if (label) {
      statusText.textContent = label;
    }
  }

  function setBusy(isBusy) {
    optimizeButton.disabled = isBusy || !selectedFile;
    zipInput.disabled = isBusy;
    qualityRange.disabled = isBusy;
    minifyHtml.disabled = isBusy;
    minifyCss.disabled = isBusy;
    minifyJs.disabled = isBusy;
    serverChip.textContent = isBusy ? "Working" : "Ready";
  }

  function isNetlifyHost() {
    return window.location.hostname.endsWith(".netlify.app");
  }

  function getNetlifyUploadLimitMessage() {
    return `This ZIP is too large for Netlify upload processing. Netlify binary uploads are effectively limited to about ${formatBytes(NETLIFY_BINARY_UPLOAD_LIMIT_BYTES)} for Functions. Use the local Node app or deploy the backend to Render/Railway/Fly.io.`;
  }

  function getServerResponseError(request) {
    const contentType = request.getResponseHeader("content-type") || "";
    const body = request.responseText || "";

    if (request.status === 413) {
      return "Upload is too large for this host. Netlify Functions have small request limits for binary uploads.";
    }

    if ((request.status === 400 || request.status === 0) && selectedFile && selectedFile.size > NETLIFY_BINARY_UPLOAD_LIMIT_BYTES) {
      return getNetlifyUploadLimitMessage();
    }

    if (contentType.includes("text/html") || body.trim().startsWith("<")) {
      return "Backend API is not running. Netlify static hosting cannot run server.js, so /api/optimize returned an HTML page instead of JSON.";
    }

    return `Unexpected server response${request.status ? ` (${request.status})` : ""}.`;
  }

  function resetDownloadLinks() {
    for (const link of [downloadLink, reportLink]) {
      link.href = "#";
      link.classList.add("is-disabled");
      link.setAttribute("aria-disabled", "true");
    }
  }

  function setDownloadLinks(data) {
    downloadLink.href = data.downloadUrl;
    reportLink.href = data.reportUrl;

    for (const link of [downloadLink, reportLink]) {
      link.classList.remove("is-disabled");
      link.removeAttribute("aria-disabled");
    }
  }

  function renderWarnings(report) {
    warningList.innerHTML = "";

    if (!report.warnings || report.warnings.length === 0) {
      warnings.hidden = true;
      return;
    }

    for (const warning of report.warnings) {
      const item = document.createElement("li");
      item.textContent = `${warning.file || warning.type}: ${warning.message}`;
      warningList.appendChild(item);
    }

    warnings.hidden = false;
  }

  function appendCell(row, value) {
    const cell = document.createElement("td");
    cell.textContent = value;
    row.appendChild(cell);
  }

  function renderImages(report) {
    imageRows.innerHTML = "";

    if (!report.images || report.images.length === 0) {
      imageRows.innerHTML = "<tr class=\"empty-row\"><td colspan=\"6\">No images were found in this ZIP.</td></tr>";
      return;
    }

    for (const image of report.images) {
      const row = document.createElement("tr");
      const savedLabel = `${formatBytes(image.savedBytes)} (${image.savingsPercent}%)`;
      const status = [];

      if (image.resized) {
        status.push("resized");
      }

      if (image.sourceFormat === "webp") {
        status.push(image.webpOptimized ? "compressed" : "kept");
      }

      const sizeLabel = image.width && image.height
        ? `${image.width} x ${image.height}${status.length ? ` (${status.join(", ")})` : ""}`
        : "-";

      appendCell(row, image.source);
      appendCell(row, image.output);
      appendCell(row, sizeLabel);
      appendCell(row, formatBytes(image.originalBytes));
      appendCell(row, formatBytes(image.optimizedBytes));
      appendCell(row, savedLabel);

      imageRows.appendChild(row);
    }
  }

  function renderReport(data) {
    const report = data.report;
    const summary = report.summary;
    const optimizedCodeFiles = summary.htmlFilesOptimized + summary.cssFilesOptimized + summary.jsFilesOptimized;

    imagesConverted.textContent = String(summary.imagesConverted);
    imagesResized.textContent = String(summary.imagesResized || 0);
    webpImagesOptimized.textContent = String(summary.webpImagesOptimized || 0);
    imageSavings.textContent = formatBytes(summary.imageBytesSaved);
    unusedImagesRemoved.textContent = String(summary.unusedImagesRemoved || 0);
    codeFiles.textContent = String(optimizedCodeFiles);
    zipSize.textContent = formatBytes(summary.zippedBytes);

    reportSubtitle.textContent = `${summary.htmlFilesOptimized} HTML, ${summary.cssFilesOptimized} CSS, and ${summary.jsFilesOptimized} JS files optimized. LCP/FCP/TTFB hints added: ${(summary.lcpHintsAdded || 0) + (summary.fcpHintsAdded || 0) + (summary.ttfbHintsAdded || 0)}.`;
    reportSubtitle.textContent += ` Alt attributes added: ${summary.altAttributesAdded || 0}. Images needing alt text review: ${summary.imagesNeedingAltReview || 0}.`;

    renderImages(report);
    renderWarnings(report);
    setDownloadLinks(data);
  }

  function handleFile(file) {
    selectedFile = file || null;
    resetDownloadLinks();

    if (!selectedFile) {
      fileLabel.textContent = "Drop ZIP here or choose a file containing HTML, CSS, JS, and images.";
      optimizeButton.disabled = true;
      return;
    }

    fileLabel.textContent = `${selectedFile.name} (${formatBytes(selectedFile.size)})`;
    optimizeButton.disabled = false;
    setProgress(0, "Ready to optimize.");
  }

  function uploadFile() {
    if (!selectedFile) {
      return;
    }

    if (isNetlifyHost() && selectedFile.size > NETLIFY_BINARY_UPLOAD_LIMIT_BYTES) {
      setProgress(0, getNetlifyUploadLimitMessage());
      return;
    }

    const formData = new FormData();
    const request = new XMLHttpRequest();

    formData.append("zip", selectedFile);
    formData.append("quality", qualityRange.value);
    formData.append("minifyHtml", String(minifyHtml.checked));
    formData.append("minifyCss", String(minifyCss.checked));
    formData.append("minifyJs", String(minifyJs.checked));

    setBusy(true);
    resetDownloadLinks();
    setProgress(2, "Uploading ZIP...");

    request.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) {
        setProgress((event.loaded / event.total) * 50, "Uploading ZIP...");
      }
    });

    request.addEventListener("load", () => {
      setBusy(false);

      let data = null;

      try {
        data = JSON.parse(request.responseText);
      } catch (_error) {
        setProgress(0, getServerResponseError(request));
        return;
      }

      if (request.status < 200 || request.status >= 300) {
        setProgress(0, data.error || "Optimization failed.");
        return;
      }

      setProgress(100, "Optimization complete.");
      renderReport(data);
    });

    request.addEventListener("error", () => {
      setBusy(false);
      setProgress(0, "Network error while uploading.");
    });

    request.open("POST", "/api/optimize");
    request.send(formData);
    setProgress(55, "Optimizing files...");
  }

  qualityRange.addEventListener("input", () => {
    qualityValue.textContent = qualityRange.value;
  });

  zipInput.addEventListener("change", () => {
    handleFile(zipInput.files[0]);
  });

  chooseButton.addEventListener("click", () => {
    zipInput.click();
  });

  optimizeButton.addEventListener("click", uploadFile);

  for (const eventName of ["dragenter", "dragover"]) {
    dropZone.addEventListener(eventName, (event) => {
      event.preventDefault();
      dropZone.classList.add("is-dragging");
    });
  }

  for (const eventName of ["dragleave", "drop"]) {
    dropZone.addEventListener(eventName, (event) => {
      event.preventDefault();
      dropZone.classList.remove("is-dragging");
    });
  }

  dropZone.addEventListener("drop", (event) => {
    const file = event.dataTransfer.files[0];

    if (file) {
      zipInput.files = event.dataTransfer.files;
      handleFile(file);
    }
  });
}());
