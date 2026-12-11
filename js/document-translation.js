import { getAll } from "./db.js";

const $ = id => document.getElementById(id);
const SETTINGS_KEY = "mirror-google-translation";
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_VISUAL_BYTES = 40 * 1024 * 1024;
const MAX_PDF_PAGES = 80;
const VISUAL_EXTS = new Set(["pdf", "jpg", "jpeg", "png", "webp", "gif", "bmp", "cbz"]);
const LANGUAGES = [
  ["ru", "Русский"], ["kk", "Казахский"], ["en", "Английский"], ["uk", "Украинский"],
  ["de", "Немецкий"], ["fr", "Французский"], ["es", "Испанский"], ["it", "Итальянский"],
  ["tr", "Турецкий"], ["pl", "Польский"], ["zh-CN", "Китайский (упрощённый)"],
  ["ja", "Японский"], ["ar", "Арабский"], ["pt", "Португальский"], ["nl", "Нидерландский"]
];
let libraryBooks = [];
let selectedFile = null;
let busy = false;
let activeController = null;

function say(message, error = false) {
  const node = $("documentTranslationStatus");
  if (!node) return;
  node.textContent = message;
  node.dataset.error = error ? "true" : "false";
}
function phase(message, detail, value) {
  if ($("documentTranslationPhase")) $("documentTranslationPhase").textContent = message;
  if ($("documentTranslationProgressDetail")) $("documentTranslationProgressDetail").textContent = detail;
  if ($("documentTranslationPercent")) $("documentTranslationPercent").textContent = Math.round(value) + "%";
  if ($("documentTranslationProgress")) $("documentTranslationProgress").value = Math.max(0, Math.min(100, value));
}
function updateSteps(current) {
  document.querySelectorAll(".translation-steps li").forEach((item, index) => {
    item.classList.toggle("is-current", index === current - 1);
    item.classList.toggle("is-complete", index < current - 1);
  });
}
function getEndpoint() {
  try {
    const settings = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    return String(settings.endpoint || "").trim().replace(/\/+$/, "");
  } catch { return ""; }
}
function validateEndpoint(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Не удалось прочитать адрес сервиса. Проверьте адрес в разделе «Перевод»."); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("Для безопасности укажите HTTPS-адрес Worker без логина, пароля, параметров и дополнительных путей.");
  }
  return url.origin;
}
function extension(name) {
  const lower = String(name || "").toLowerCase();
  if (lower.endsWith(".fb2.zip")) return "fb2.zip";
  return lower.split(".").pop() || "";
}
function mimeFor(name) {
  const ext = extension(name);
  return ({
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    docm: "application/vnd.ms-word.document.macroEnabled.12",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    pptm: "application/vnd.ms-powerpoint.presentation.macroEnabled.12",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    xlsm: "application/vnd.ms-excel.sheet.macroEnabled.12",
    odt: "application/vnd.oasis.opendocument.text",
    ods: "application/vnd.oasis.opendocument.spreadsheet",
    odp: "application/vnd.oasis.opendocument.presentation",
    epub: "application/epub+zip", fb2: "application/xml", "fb2.zip": "application/zip",
    txt: "text/plain", html: "text/html", htm: "text/html"
  })[ext] || "application/octet-stream";
}
function formatSize(bytes) {
  if (bytes < 1024) return bytes + " Б";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + " КБ";
  return (bytes / (1024 * 1024)).toFixed(1) + " МБ";
}
function languageName(code) {
  return LANGUAGES.find(([value]) => value === code)?.[1] || code;
}
function decodeBytes(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const prefix = new TextDecoder("ascii").decode(data.subarray(0, 300));
  const declared = prefix.match(/encoding\s*=\s*["']([^"']+)["']/i)?.[1];
  for (const label of [declared, "utf-8", "windows-1251"]) {
    if (!label) continue;
    try { return new TextDecoder(label, { fatal: true }).decode(data); } catch {}
  }
  return new TextDecoder("windows-1251").decode(data);
}
function splitLongText(value, limit = 4500) {
  const leading = value.slice(0, value.length - value.trimStart().length);
  const trailing = value.slice(value.trimEnd().length);
  const core = value.trim();
  if (!core) return [{ text: "", before: value, after: "" }];
  if (core.length <= limit) return [{ text: core, before: leading, after: trailing }];
  const parts = [];
  let cursor = 0;
  let before = leading;
  while (cursor < core.length) {
    let end = Math.min(cursor + limit, core.length);
    if (end < core.length) {
      const whitespace = core.lastIndexOf(" ", end);
      const newline = core.lastIndexOf("\n", end);
      const splitAt = Math.max(whitespace, newline);
      if (splitAt > cursor + Math.floor(limit * 0.55)) end = splitAt;
      if (end > 0 && /[\uD800-\uDBFF]/.test(core[end - 1])) end--;
    }
    const text = core.slice(cursor, end);
    if (!text) throw new Error("Не удалось разделить слишком длинный текстовый фрагмент.");
    parts.push({ text, before });
    let next = end;
    while (next < core.length && /\s/.test(core[next])) next++;
    before = core.slice(end, next);
    cursor = next;
  }
  parts[parts.length - 1].after = trailing;
  return parts;
}
function parseXML(raw) {
  const doc = new DOMParser().parseFromString(raw, "application/xml");
  if (!doc.documentElement || doc.querySelector("parsererror")) {
    throw new Error("В документе обнаружена ошибка XML. Оригинал не изменён.");
  }
  return doc;
}
function normalizeFB2Entities(raw) {
  const textarea = document.createElement("textarea");
  const xmlEntities = new Set(["amp", "lt", "gt", "quot", "apos"]);
  return raw.replace(/&([a-z][a-z0-9.-]*);/gi, (entity, name) => {
    if (xmlEntities.has(name.toLowerCase())) return entity;
    textarea.innerHTML = entity;
    const decoded = textarea.value;
    return decoded !== entity ? decoded : entity.replace("&", "&amp;");
  });
}
function collectTextNodes(root, onlyTextElements = false) {
  const nodes = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (!node.nodeValue || !node.nodeValue.trim()) continue;
    const parent = node.parentElement;
    if (!parent || parent.closest("script,style,noscript,svg,math")) continue;
    if (["instrText", "delText", "script", "style"].includes(parent.localName)) continue;
    if (onlyTextElements && parent.localName !== "t") continue;
    const value = node.nodeValue.trim();
    if (value.length < 2 || !/\p{L}/u.test(value)) continue;
    if (/^(https?:\/\/|mailto:)\S+$/i.test(value)) continue;
    if (/^[\d\s.,:;/%+−\-–—#№]+$/u.test(value)) continue;
    nodes.push(node);
  }
  return nodes;
}
async function wait(ms, signal) {
  await new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new DOMException("Перевод отменён.", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}
async function translateStrings(strings, target, source, endpoint, progress, signal) {
  const output = [];
  let offset = 0;
  while (offset < strings.length) {
    if (signal?.aborted) throw new DOMException("Перевод отменён.", "AbortError");
    const batch = [];
    let chars = 0;
    while (offset < strings.length && batch.length < 80) {
      const value = strings[offset];
      if (batch.length && chars + value.length > 28000) break;
      if (value.length > 5000) throw new Error("Один текстовый фрагмент превышает лимит сервиса перевода.");
      batch.push(value);
      chars += value.length;
      offset++;
    }
    let response;
    let data;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        response = await fetch(endpoint + "/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ target, ...(source ? { source } : {}), contents: batch }),
          signal
        });
      } catch (error) {
        if (error.name === "AbortError") throw error;
        if (attempt === 2) throw new Error(error.message || "Не удалось связаться с сервисом перевода.");
        await wait(650 * (attempt + 1), signal);
        continue;
      }
      data = await response.json().catch(() => ({}));
      if (response.ok) break;
      const retryable = [429, 500, 502, 503, 504].includes(response.status);
      if (!retryable || attempt === 2) {
        throw new Error(data.error || "Сервис перевода ответил ошибкой " + response.status + ".");
      }
      const retryAfter = Number(response.headers.get("Retry-After") || 0) * 1000;
      await wait(Math.min(60000, Math.max(650 * (attempt + 1), retryAfter)), signal);
    }
    if (!response?.ok) throw new Error(data?.error || "Не удалось получить перевод после повторных попыток.");
    if (!Array.isArray(data.translations) || data.translations.length !== batch.length) {
      throw new Error("Сервис вернул неполный перевод. Исходный файл сохранён без изменений.");
    }
    for (const item of data.translations) {
      const html = new DOMParser().parseFromString(String(item.translatedText || ""), "text/html");
      output.push(html.documentElement.textContent || "");
    }
    progress?.(Math.min(100, Math.round(offset * 100 / strings.length)));
  }
  return output;
}
async function translateNodeList(nodes, target, source, endpoint, progress, signal) {
  const records = nodes.map(node => ({ node, parts: splitLongText(node.nodeValue) }));
  const flat = records.flatMap(record => record.parts.map(part => part.text)).filter(Boolean);
  if (!flat.length) return false;
  const translated = await translateStrings(flat, target, source, endpoint, progress, signal);
  let cursor = 0;
  for (const record of records) {
    const results = record.parts.map(part => part.text ? translated[cursor++] : "");
    const first = record.parts[0];
    const last = record.parts[record.parts.length - 1];
    let rebuilt = (first.before || "") + (results[0] || "");
    for (let i = 1; i < record.parts.length; i++) {
      rebuilt += (record.parts[i].before || "") + (results[i] || "");
    }
    rebuilt += last.after || "";
    record.node.nodeValue = rebuilt;
  }
  return true;
}
async function translateXML(raw, target, source, endpoint, progress, signal, bodyOnly = false, onlyTextElements = false) {
  const doc = parseXML(raw);
  if (bodyOnly) {
    const bodies = [...doc.getElementsByTagName("body")];
    if (!bodies.length) throw new Error("В FB2 не найден раздел основного текста.");
    const results = await Promise.all(bodies.map(body =>
      translateNodeList(collectTextNodes(body, onlyTextElements), target, source, endpoint, progress, signal)
    ));
    if (!results.some(Boolean)) return null;
  } else {
    if (!await translateNodeList(collectTextNodes(doc, onlyTextElements), target, source, endpoint, progress, signal)) return null;
  }
  let declaration = raw.match(/^\s*(<\?xml[^?]*\?>)/i)?.[1] || "";
  if (declaration) declaration = declaration.replace(/encoding\s*=\s*["'][^"']+["']/i, 'encoding="UTF-8"');
  const serialized = new XMLSerializer().serializeToString(doc);
  return declaration ? declaration + serialized.replace(/^\s*<\?xml[^?]*\?>/i, "") : serialized;
}
async function translateHTML(raw, target, source, endpoint, progress, signal) {
  const doc = new DOMParser().parseFromString(raw, "text/html");
  if (!await translateNodeList(collectTextNodes(doc), target, source, endpoint, progress, signal)) return null;
  return "<!doctype html>\n" + doc.documentElement.outerHTML;
}
async function translateText(raw, target, source, endpoint, progress, signal) {
  const wrapper = document.implementation.createHTMLDocument("");
  const textNode = wrapper.createTextNode(raw);
  if (!await translateNodeList([textNode], target, source, endpoint, progress, signal)) return null;
  return textNode.nodeValue;
}
async function ensureJSZip() {
  if (window.JSZip) return;
  await new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js";
    script.onload = resolve;
    script.onerror = () => reject(new Error("Не удалось загрузить библиотеку ZIP. Проверьте интернет."));
    document.head.append(script);
  });
  if (!window.JSZip) throw new Error("Библиотека ZIP не запустилась.");
}
async function translateXlsxChartStringCaches(raw, target, source, endpoint, progress, signal) {
  const doc = parseXML(raw);
  const caches = [
    ...Array.from(doc.getElementsByTagNameNS("*", "strCache")),
    ...Array.from(doc.getElementsByTagNameNS("*", "multiLvlStrCache"))
  ];
  const nodes = [];
  for (const cache of caches) {
    for (const value of Array.from(cache.getElementsByTagNameNS("*", "v"))) {
      for (const node of Array.from(value.childNodes)) {
        if (node.nodeType !== Node.TEXT_NODE || !node.nodeValue?.trim()) continue;
        const text = node.nodeValue.trim();
        if (text.length < 2 || !/\p{L}/u.test(text)) continue;
        nodes.push(node);
      }
    }
  }
  if (!nodes.length) return null;
  await translateNodeList(nodes, target, source, endpoint, progress, signal);
  const declaration = raw.match(/^\s*(<\?xml[^?]*\?>)/i)?.[1] || "";
  const serialized = new XMLSerializer().serializeToString(doc);
  return declaration ? declaration + serialized.replace(/^\s*<\?xml[^?]*\?>/i, "") : serialized;
}
async function translateZip(file, ext, target, source, endpoint, progress, signal) {
  await ensureJSZip();
  const archive = await window.JSZip.loadAsync(await file.arrayBuffer());
  const names = Object.keys(archive.files);
  const firstFile = names.find(name => !archive.files[name].dir);
  let candidates = [];
  if (ext === "docx" || ext === "docm") {
    candidates = names.filter(name => /^word\/(document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/i.test(name));
    if (!archive.file("word/document.xml")) throw new Error("В документе Word не найден основной XML-файл.");
  } else if (ext === "pptx" || ext === "pptm") {
    candidates = names.filter(name => /^ppt\/(slides\/slide\d+|notesSlides\/notesSlide\d+|charts\/chart\d+|diagrams\/(data|drawing)\d+)\.xml$/i.test(name));
    if (!archive.file("ppt/presentation.xml")) throw new Error("В презентации не найден основной файл.");
  } else if (ext === "xlsx" || ext === "xlsm") {
    candidates = names.filter(name => /^xl\/(sharedStrings|worksheets\/sheet\d+|charts\/chart\d+)\.xml$/i.test(name));
    if (!archive.file("xl/workbook.xml")) throw new Error("В таблице не найден файл книги Excel.");
  } else if (["odt", "ods", "odp"].includes(ext)) {
    if (firstFile !== "mimetype" || !archive.file("content.xml")) {
      throw new Error("Структура OpenDocument повреждена: mimetype должен быть первым, а content.xml — присутствовать.");
    }
    candidates = names.filter(name => ["content.xml", "styles.xml"].includes(name));
  } else if (ext === "epub") {
    candidates = names.filter(name => /\.(xhtml|html|htm|ncx)$/i.test(name));
    if (archive.file("mimetype") && firstFile !== "mimetype") throw new Error("Структура EPUB повреждена: файл mimetype должен быть первым.");
  } else if (ext === "fb2.zip") {
    candidates = names.filter(name => /\.fb2$/i.test(name) && !archive.files[name].dir);
  }
  if (!candidates.length) throw new Error("В архиве не найдены поддерживаемые текстовые части.");
  let completed = 0;
  let translatedEntries = 0;
  for (const name of candidates) {
    if (signal?.aborted) throw new DOMException("Перевод отменён.", "AbortError");
    const entry = archive.file(name);
    if (!entry) continue;
    let raw = ext === "fb2.zip" ? decodeBytes(await entry.async("uint8array")) : await entry.async("string");
    if (ext === "fb2.zip") raw = normalizeFB2Entities(raw);
    const onProgress = value => progress?.(Math.round((completed + value / 100) * 100 / candidates.length));
    const isExcelChart = (ext === "xlsx" || ext === "xlsm") && /^xl\/charts\/chart\d+\.xml$/i.test(name);
    const translated = isExcelChart
      ? await translateXlsxChartStringCaches(raw, target, source, endpoint, onProgress, signal)
      : await translateXML(raw, target, source, endpoint, onProgress, signal, ext === "fb2.zip", ext === "xlsx" || ext === "xlsm");
    if (translated !== null) {
      archive.file(name, translated);
      translatedEntries++;
    }
    completed++;
    progress?.(Math.round(completed * 100 / candidates.length));
  }
  if (!translatedEntries) throw new Error("В документе не найден текст для перевода.");
  if (ext === "epub" && archive.file("mimetype")) {
    archive.file("mimetype", "application/epub+zip", { compression: "STORE" });
  }
  if (["odt", "ods", "odp"].includes(ext) && archive.file("mimetype")) {
    archive.file("mimetype", mimeFor(file.name), { compression: "STORE" });
  }
  const blob = await archive.generateAsync({
    type: "blob", mimeType: mimeFor(file.name), compression: "DEFLATE",
    compressionOptions: { level: 6 }, streamFiles: false
  });
  const check = await window.JSZip.loadAsync(blob);
  if (["docx", "docm"].includes(ext) && (!check.file("[Content_Types].xml") || !check.file("word/document.xml"))) {
    throw new Error("Не удалось проверить целостность созданного DOCX. Перевод не добавлен.");
  }
  if (ext === "epub") {
    if (!check.file("META-INF/container.xml") || (check.file("mimetype") && await check.file("mimetype").async("string") !== "application/epub+zip")) {
      throw new Error("Не удалось проверить структуру созданного EPUB. Перевод не добавлен.");
    }
  }
  if (["pptx", "pptm"].includes(ext) && !check.file("ppt/presentation.xml")) {
    throw new Error("Не удалось проверить структуру созданной презентации. Перевод не добавлен.");
  }
  if (["xlsx", "xlsm"].includes(ext) && !check.file("xl/workbook.xml")) {
    throw new Error("Не удалось проверить структуру созданной таблицы. Перевод не добавлен.");
  }
  if (["odt", "ods", "odp"].includes(ext)) {
    if (!check.file("content.xml") || await check.file("mimetype").async("string") !== mimeFor(file.name)) {
      throw new Error("Не удалось проверить структуру созданного OpenDocument. Перевод не добавлен.");
    }
  }
  return blob;
}

function loadScript(src, ready) {
  if (ready()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = () => ready() ? resolve() : reject(new Error("Библиотека не запустилась."));
    script.onerror = () => reject(new Error("Не удалось загрузить библиотеку. Проверьте интернет."));
    document.head.append(script);
  });
}
async function ensurePDFLib() {
  await loadScript("https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js", () => window.PDFLib?.PDFDocument);
}
async function ensureTesseract() {
  await loadScript("https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js", () => window.Tesseract?.createWorker);
}
async function loadPdfJs() {
  const pdfjs = await import("https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build/pdf.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build/pdf.worker.mjs";
  return pdfjs;
}
function ocrLang(source) {
  const map = { ru: "rus", en: "eng", de: "deu", fr: "fra", es: "spa", it: "ita", pt: "por", tr: "tur", pl: "pol", uk: "ukr", kk: "kaz", zh: "chi_sim", "zh-CN": "chi_sim", ja: "jpn", ar: "ara", nl: "nld" };
  return map[source] || "rus+eng";
}
function fitFont(ctx, value, maxWidth, start) {
  let size = Math.max(10, start);
  ctx.font = size + "px sans-serif";
  while (size > 8 && ctx.measureText(value).width > maxWidth) {
    size -= 1;
    ctx.font = size + "px sans-serif";
  }
  return size;
}
function paintTranslation(ctx, box, text) {
  const pad = 2;
  const x = Math.max(0, box.x - pad);
  const y = Math.max(0, box.y - pad);
  const w = Math.max(8, box.w + pad * 2);
  const h = Math.max(10, box.h + pad * 2);
  ctx.save();
  ctx.fillStyle = "rgba(255,255,255,0.9)";
  ctx.fillRect(x, y, w, h);
  const size = fitFont(ctx, text, w - 4, Math.max(10, h * 0.72));
  ctx.fillStyle = "#1b1714";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x + 2, y + h / 2, w - 4);
  ctx.restore();
  return size;
}
async function ocrBoxes(canvas, source) {
  await ensureTesseract();
  const worker = await window.Tesseract.createWorker(ocrLang(source));
  try {
    const result = await worker.recognize(canvas);
    const lines = result?.data?.lines || [];
    return lines
      .map(line => {
        const box = line.bbox || {};
        const text = String(line.text || "").replace(/\s+/g, " ").trim();
        if (!text || text.length < 2) return null;
        return { x: box.x0 || 0, y: box.y0 || 0, w: Math.max(8, (box.x1 || 0) - (box.x0 || 0)), h: Math.max(10, (box.y1 || 0) - (box.y0 || 0)), text };
      })
      .filter(Boolean);
  } finally {
    try { await worker.terminate(); } catch {}
  }
}
function textBoxesFromPage(page, viewport) {
  return page.getTextContent().then(content => {
    const boxes = [];
    for (const item of content.items || []) {
      const text = String(item.str || "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      const tx = item.transform || [1, 0, 0, 1, 0, 0];
      const [x, y] = viewport.convertToViewportPoint(tx[4], tx[5]);
      const height = Math.max(10, Math.abs(tx[3] || item.height || 12) * viewport.scale);
      const width = Math.max(8, (item.width || text.length * 6) * viewport.scale);
      boxes.push({ x, y: y - height * 0.85, w: width, h: height, text });
    }
    return boxes;
  });
}
async function overlayTranslated(canvas, boxes, target, source, endpoint, progress, signal) {
  if (!boxes.length) return canvas;
  const unique = [...new Set(boxes.map(box => box.text))];
  const translated = await translateStrings(unique, target, source, endpoint, progress, signal);
  const map = new Map(unique.map((value, index) => [value, translated[index] || value]));
  const ctx = canvas.getContext("2d");
  for (const box of boxes) {
    const value = map.get(box.text) || box.text;
    if (!value || value === box.text) continue;
    paintTranslation(ctx, box, value);
  }
  return canvas;
}
async function translatePDF(file, target, source, endpoint, progress, signal) {
  const pdfjs = await loadPdfJs();
  await ensurePDFLib();
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjs.getDocument({ data, useWorkerFetch: false }).promise;
  const pages = Math.min(doc.numPages, MAX_PDF_PAGES);
  const out = await window.PDFLib.PDFDocument.create();
  for (let n = 1; n <= pages; n++) {
    if (signal?.aborted) throw new DOMException("Перевод отменён.", "AbortError");
    progress?.(Math.round((n - 1) * 100 / pages));
    const page = await doc.getPage(n);
    const viewport = page.getViewport({ scale: 1.4 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const ctx = canvas.getContext("2d");
    await page.render({ canvasContext: ctx, viewport }).promise;
    let boxes = await textBoxesFromPage(page, viewport);
    const textLen = boxes.reduce((sum, box) => sum + box.text.length, 0);
    if (textLen < 24) boxes = await ocrBoxes(canvas, source);
    await overlayTranslated(canvas, boxes, target, source, endpoint, null, signal);
    const png = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
    const image = await out.embedPng(await png.arrayBuffer());
    const sheet = out.addPage([image.width, image.height]);
    sheet.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
  }
  const bytes = await out.save();
  const note = doc.numPages > pages ? " Переведены первые " + pages + " страниц." : "";
  return { blob: new Blob([bytes], { type: "application/pdf" }), note };
}
async function translateImageFile(file, target, source, endpoint, progress, signal) {
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise((resolve, reject) => {
      const node = new Image();
      node.onload = () => resolve(node);
      node.onerror = () => reject(new Error("Не удалось открыть изображение."));
      node.src = url;
    });
    const maxSide = 1800;
    const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    progress?.(15);
    const boxes = await ocrBoxes(canvas, source);
    if (!boxes.length) throw new Error("На изображении не найден текст для перевода.");
    await overlayTranslated(canvas, boxes, target, source, endpoint, progress, signal);
    const type = file.type && file.type.startsWith("image/") ? file.type : "image/png";
    const blob = await new Promise(resolve => canvas.toBlob(resolve, type === "image/jpeg" ? "image/jpeg" : "image/png", 0.92));
    return { blob, note: "" };
  } finally {
    URL.revokeObjectURL(url);
  }
}
async function translateCBZ(file, target, source, endpoint, progress, signal) {
  await ensureJSZip();
  const archive = await window.JSZip.loadAsync(await file.arrayBuffer());
  const names = Object.keys(archive.files).filter(name => !archive.files[name].dir && /\.(png|jpe?g|webp|gif|bmp)$/i.test(name)).sort();
  if (!names.length) throw new Error("В комиксе не найдены страницы-изображения.");
  const out = new window.JSZip();
  for (let i = 0; i < names.length; i++) {
    if (signal?.aborted) throw new DOMException("Перевод отменён.", "AbortError");
    progress?.(Math.round(i * 100 / names.length));
    const entry = archive.file(names[i]);
    const bytes = await entry.async("uint8array");
    const pageFile = new File([bytes], names[i], { type: "image/png" });
    const result = await translateImageFile(pageFile, target, source, endpoint, null, signal);
    out.file(names[i].replace(/\.[^.]+$/, "") + ".png", await result.blob.arrayBuffer());
  }
  const blob = await out.generateAsync({ type: "blob", mimeType: "application/vnd.comicbook+zip" });
  return { blob, note: "" };
}
async function translateRTF(file, target, source, endpoint, progress, signal) {
  const raw = decodeBytes(await file.arrayBuffer());
  const parts = raw.split(/(\\[a-zA-Z]+-?\d* ?|\\'[\da-fA-F]{2}|\\[{}\\]|[{}])/);
  const texts = [];
  const indexes = [];
  parts.forEach((part, index) => {
    if (!part || part.startsWith("\\") || part === "{" || part === "}") return;
    const value = part.replace(/\s+/g, " ").trim();
    if (value.length < 2) return;
    texts.push(part);
    indexes.push(index);
  });
  if (!texts.length) throw new Error("В RTF не найден текст для перевода.");
  const translated = await translateStrings(texts.map(value => value.trim()), target, source, endpoint, progress, signal);
  indexes.forEach((index, i) => { parts[index] = translated[i] || parts[index]; });
  return { blob: new Blob([parts.join("")], { type: "application/rtf" }), note: "" };
}

async function buildTranslatedFile(file, target, source, endpoint, progress, signal) {
  const ext = extension(file.name);
  if (ext === "pdf") {
    const result = await translatePDF(file, target, source, endpoint, progress, signal);
    const name = file.name.replace(/(\.[^.]+)$/i, "-translated$1");
    return new File([result.blob], name, { type: "application/pdf", lastModified: Date.now() });
  }
  if (["jpg", "jpeg", "png", "webp", "gif", "bmp"].includes(ext)) {
    const result = await translateImageFile(file, target, source, endpoint, progress, signal);
    const name = file.name.replace(/(\.[^.]+)$/i, "-translated.png");
    return new File([result.blob], name, { type: result.blob.type || "image/png", lastModified: Date.now() });
  }
  if (ext === "cbz") {
    const result = await translateCBZ(file, target, source, endpoint, progress, signal);
    const name = file.name.replace(/(\.[^.]+)$/i, "-translated.cbz");
    return new File([result.blob], name, { type: "application/vnd.comicbook+zip", lastModified: Date.now() });
  }
  if (ext === "rtf") {
    const result = await translateRTF(file, target, source, endpoint, progress, signal);
    const name = file.name.replace(/(\.[^.]+)$/i, "-translated.rtf");
    return new File([result.blob], name, { type: "application/rtf", lastModified: Date.now() });
  }
  let blob;
  if (["docx", "docm", "pptx", "pptm", "xlsx", "xlsm", "odt", "ods", "odp", "epub", "fb2.zip"].includes(ext)) {
    blob = await translateZip(file, ext, target, source, endpoint, progress, signal);
  } else if (ext === "fb2") {
    const raw = normalizeFB2Entities(decodeBytes(await file.arrayBuffer()));
    const translated = await translateXML(raw, target, source, endpoint, progress, signal, true);
    if (translated === null) throw new Error("В FB2 не найден текст для перевода.");
    blob = new Blob([translated], { type: mimeFor(file.name) });
  } else if (["html", "htm"].includes(ext)) {
    const raw = decodeBytes(await file.arrayBuffer());
    const translated = await translateHTML(raw, target, source, endpoint, progress, signal);
    if (translated === null) throw new Error("В HTML не найден текст для перевода.");
    blob = new Blob([translated], { type: mimeFor(file.name) });
  } else if (ext === "txt") {
    const raw = decodeBytes(await file.arrayBuffer());
    const translated = await translateText(raw, target, source, endpoint, progress, signal);
    if (translated === null) throw new Error("В TXT не найден текст для перевода.");
    blob = new Blob([translated], { type: mimeFor(file.name) });
  } else {
    throw new Error("Этот формат пока нельзя перевести с сохранением макета.");
  }
  const name = /\.fb2\.zip$/i.test(file.name)
    ? file.name.replace(/\.fb2\.zip$/i, "-translated.fb2.zip")
    : file.name.replace(/(\.[^.]+)$/i, "-translated$1");
  return new File([blob], name, { type: mimeFor(name), lastModified: Date.now() });
}
function makeLibraryFile(book) {
  const isFB2Zip = /\.fb2\.zip$/i.test(book.name || "");
  const hasOriginalArchive = isFB2Zip && Boolean(book.downloadData);
  const bytes = hasOriginalArchive ? book.downloadData : book.data;
  const name = isFB2Zip && !hasOriginalArchive ? book.name.replace(/\.zip$/i, "") : book.name;
  return new File([bytes], name || (book.title + "." + book.ext), { type: hasOriginalArchive ? "application/zip" : (book.type || mimeFor(name)) });
}
function updateFileSummary(file, book = null) {
  const node = $("documentTranslationFileSummary");
  if (!node) return;
  node.replaceChildren();
  const icon = document.createElement("span");
  icon.className = "translation-file-icon";
  icon.textContent = "▤";
  const details = document.createElement("span");
  const name = document.createElement("b");
  const meta = document.createElement("small");
  name.textContent = file ? file.name : "Документ не выбран";
  meta.textContent = file ? extension(file.name).toUpperCase() + " · " + formatSize(file.size) + (book ? " · Из вашей библиотеки" : " · С устройства") : "Выберите книгу из библиотеки или файл на устройстве.";
  details.append(name, meta);
  node.append(icon, details);
}
async function refreshLibraryOptions() {
  libraryBooks = await getAll("books");
  const select = $("documentTranslationBook");
  if (!select) return;
  const previous = select.value;
  select.replaceChildren(new Option("Выберите книгу…", ""));
  const supported = libraryBooks.filter(book =>
    ["docx", "docm", "pptx", "pptm", "xlsx", "xlsm", "odt", "ods", "odp", "epub", "fb2", "txt", "html", "htm", "pdf", "rtf", "jpg", "jpeg", "png", "webp", "gif", "bmp", "cbz"].includes(book.ext) ||
    /\.fb2\.zip$/i.test(book.name || "")
  );
  for (const book of supported) {
    select.add(new Option((book.title || book.name) + " · " + extension(book.name).toUpperCase(), book.id));
  }
  if (supported.some(book => book.id === previous)) select.value = previous;
}
async function selectedInput() {
  const id = $("documentTranslationBook")?.value;
  if (id) {
    const book = libraryBooks.find(item => item.id === id);
    if (!book) throw new Error("Книга не найдена в локальной библиотеке. Обновите список.");
    return { file: makeLibraryFile(book), book };
  }
  return { file: selectedFile, book: null };
}
function setBusy(value) {
  busy = value;
  if ($("documentTranslationStart")) $("documentTranslationStart").disabled = value || !$("documentTranslationConsent")?.checked;
  if ($("documentTranslationCancel")) $("documentTranslationCancel").hidden = !value;
  ["documentTranslationBook", "documentTranslationFile", "documentTranslationTarget", "documentTranslationSource", "documentTranslationConsent"].forEach(id => {
    if ($(id)) $(id).disabled = value;
  });
}
function populateLanguageSelects() {
  const source = $("documentTranslationSource");
  const target = $("documentTranslationTarget");
  if (!source || !target) return;
  source.replaceChildren(new Option("Определить автоматически", ""));
  target.replaceChildren();
  LANGUAGES.forEach(([code, label]) => {
    source.add(new Option(label, code));
    target.add(new Option(label, code));
  });
  target.value = "ru";
}
function setup() {
  populateLanguageSelects();
  updateFileSummary(null);
  $("documentTranslationConsent")?.addEventListener("change", event => {
    if (!busy && $("documentTranslationStart")) $("documentTranslationStart").disabled = !event.target.checked;
  });
  $("documentTranslationFile")?.addEventListener("change", event => {
    selectedFile = event.target.files?.[0] || null;
    if (selectedFile && $("documentTranslationBook")) $("documentTranslationBook").value = "";
    updateFileSummary(selectedFile);
    say(selectedFile ? "Файл выбран. Проверьте язык перевода и согласие на передачу текста." : "Файл не выбран.");
  });
  $("documentTranslationBook")?.addEventListener("change", async event => {
    if (event.target.value) {
      selectedFile = null;
      if ($("documentTranslationFile")) $("documentTranslationFile").value = "";
      const selection = await selectedInput();
      updateFileSummary(selection.file, selection.book);
      say("Книга выбрана из локальной библиотеки. Оригинал останется без изменений.");
    } else updateFileSummary(selectedFile);
  });
  $("documentTranslationRefresh")?.addEventListener("click", async () => {
    try { await refreshLibraryOptions(); say("Список книг обновлён."); }
    catch (error) { say(error.message, true); }
  });
  $("documentTranslationCancel")?.addEventListener("click", () => {
    if (activeController && busy) {
      activeController.abort();
      phase("Отмена…", "Останавливаем запрос. Исходный файл не затронут.", $("documentTranslationProgress")?.value || 0);
    }
  });
  $("documentTranslationStart")?.addEventListener("click", async () => {
    if (busy) return;
    if (!$("documentTranslationConsent")?.checked) {
      say("Подтвердите передачу текста в сервис перевода, чтобы продолжить.", true);
      return;
    }
    let endpoint;
    try { endpoint = validateEndpoint(getEndpoint()); }
    catch (error) { say(error.message, true); return; }
    let selection;
    try { selection = await selectedInput(); }
    catch (error) { say(error.message, true); return; }
    const file = selection.file;
    const book = selection.book;
    if (!file) { say("Сначала выберите книгу из библиотеки или файл с телефона.", true); return; }
    const ext = extension(file.name);
    const limit = VISUAL_EXTS.has(ext) ? MAX_VISUAL_BYTES : MAX_FILE_BYTES;
    if (file.size > limit) {
      say("Размер файла " + formatSize(file.size) + ". Максимальный размер для этого режима — " + formatSize(limit) + ".", true);
      return;
    }
    if (!["docx", "docm", "pptx", "pptm", "xlsx", "xlsm", "odt", "ods", "odp", "epub", "fb2", "fb2.zip", "html", "htm", "txt", "pdf", "rtf", "jpg", "jpeg", "png", "webp", "gif", "bmp", "cbz"].includes(ext)) {
      say("Поддерживаются DOCX, Excel, PPTX, ODT, EPUB, FB2, PDF (включая скан), RTF, TXT, HTML, JPG/PNG и комиксы CBZ.", true);
      return;
    }
    const target = $("documentTranslationTarget")?.value || "ru";
    const source = $("documentTranslationSource")?.value || "";
    if (source && source === target) { say("Язык оригинала и язык перевода совпадают. Выберите другой язык назначения.", true); return; }
    activeController = new AbortController();
    const signal = activeController.signal;
    setBusy(true);
    $("documentTranslationProgressPanel").hidden = false;
    phase("Проверка и подготовка", "Оригинал не изменяется. Создаём временную копию в памяти браузера.", 0);
    updateSteps(1);
    say("Подготавливаем отдельную редакцию. Оригинал останется в библиотеке.");
    try {
      phase("Перевод текста", "Переводим " + file.name + ". Сервис может тарифицировать обработку текста.", 2);
      updateSteps(3);
      const translatedFile = await buildTranslatedFile(file, target, source, endpoint, value => {
        phase("Перевод текста", "Обработано " + value + "% текстовых фрагментов. Не закрывайте страницу до завершения.", Math.max(2, value * 0.88));
      }, signal);
      if (signal.aborted) throw new DOMException("Перевод отменён.", "AbortError");
      phase("Проверка и сохранение", "Проверяем готовый файл и добавляем его как отдельную редакцию.", 92);
      updateSteps(4);
      if (typeof window.addMirrorFileToLibrary !== "function") {
        throw new Error("Библиотека ещё загружается. Обновите страницу и повторите.");
      }
      const edition = {
        kind: "translation", sourceBookId: book?.id || null, sourceName: file.name,
        sourceFormat: ext, sourceLanguage: source || "auto",
        targetLanguage: target, targetLanguageName: languageName(target)
      };
      const id = await window.addMirrorFileToLibrary(translatedFile, edition);
      if (!id) throw new Error("Не удалось добавить перевод в библиотеку. Исходный документ сохранён.");
      phase("Готово", "Перевод сохранён. Оригинал не перезаписан.", 100);
      updateSteps(4);
      say("Готово! «" + translatedFile.name + "» добавлен в библиотеку как отдельная редакция (" + languageName(target) + "). Найдите отметку «Перевод» на карточке книги.");
      await refreshLibraryOptions();
      updateFileSummary(translatedFile);
      if ($("documentTranslationBook")) $("documentTranslationBook").value = "";
      selectedFile = null;
      if ($("documentTranslationFile")) $("documentTranslationFile").value = "";
      $("documentTranslationConsent").checked = false;
    } catch (error) {
      if (error.name === "AbortError") {
        phase("Перевод отменён", "Оригинал сохранён. Неполная редакция в библиотеку не добавлена.", $("documentTranslationProgress")?.value || 0);
        say("Перевод отменён. Оригинал не изменён, неполный файл не добавлен.");
      } else {
        console.error("Document translation:", error);
        phase("Не удалось завершить", "Оригинал сохранён. Проверьте соединение и настройки сервиса.", $("documentTranslationProgress")?.value || 0);
        say(error.message || "Не удалось перевести документ. Оригинал не изменён.", true);
      }
    } finally {
      activeController = null;
      setBusy(false);
    }
  });
  refreshLibraryOptions().catch(error => say("Не удалось загрузить список книг: " + error.message, true));
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", setup, { once: true });
else setup();
