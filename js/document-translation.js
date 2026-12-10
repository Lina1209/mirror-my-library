import { getAll } from "./db.js";

const $ = id => document.getElementById(id);
const ENDPOINT_KEY = "mirror-google-translation";
const TARGETS = [
  ["ru", "Русский"], ["kk", "Қазақша"], ["en", "English"], ["uk", "Українська"],
  ["de", "Deutsch"], ["fr", "Français"], ["es", "Español"], ["it", "Italiano"],
  ["tr", "Türkçe"], ["pl", "Polski"], ["zh-CN", "中文"], ["ja", "日本語"],
  ["ar", "العربية"], ["pt", "Português"], ["nl", "Nederlands"]
];
let libraryBooks = [];
let selectedFile = null;
let busy = false;

function say(message, error = false) {
  const node = $("documentTranslationStatus");
  if (node) {
    node.textContent = message;
    node.dataset.error = error ? "true" : "false";
  }
}
function getEndpoint() {
  try {
    const settings = JSON.parse(localStorage.getItem(ENDPOINT_KEY) || "{}");
    return String(settings.endpoint || "").trim().replace(/\/+$/, "");
  } catch { return ""; }
}
function getExtension(name) {
  const lower = String(name || "").toLowerCase();
  if (lower.endsWith(".fb2.zip")) return "fb2.zip";
  return lower.split(".").pop() || "";
}
function mimeFor(name) {
  const ext = getExtension(name);
  return ({
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    epub: "application/epub+zip",
    fb2: "application/xml",
    "fb2.zip": "application/zip",
    txt: "text/plain",
    html: "text/html",
    htm: "text/html"
  })[ext] || "application/octet-stream";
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
  const words = [...core.matchAll(/\S+/g)];
  if (!words.length) return [{ text: value, before: "" }];
  const parts = [];
  let start = words[0].index;
  let end = words[0].index + words[0][0].length;
  let before = leading;
  for (const word of words.slice(1)) {
    const wordStart = word.index;
    const wordEnd = wordStart + word[0].length;
    if (wordEnd - start <= limit) {
      end = wordEnd;
      continue;
    }
    parts.push({ text: core.slice(start, end), before });
    before = core.slice(end, wordStart);
    start = wordStart;
    end = wordEnd;
  }
  parts.push({ text: core.slice(start, end), before });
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
function collectTextNodes(doc) {
  const nodes = [];
  const walker = doc.createTreeWalker(doc, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (!node.nodeValue || !node.nodeValue.trim()) continue;
    const parent = node.parentElement;
    if (!parent || parent.closest("script,style,noscript,svg,math")) continue;
    if (["instrText", "script", "style"].includes(parent.localName)) continue;
    nodes.push(node);
  }
  return nodes;
}
async function translateStrings(strings, target, endpoint, progress) {
  const output = [];
  let offset = 0;
  while (offset < strings.length) {
    const batch = [];
    let chars = 0;
    while (offset < strings.length && batch.length < 80) {
      const value = strings[offset];
      if (batch.length && chars + value.length > 28000) break;
      if (value.length > 5000) throw new Error("Один текстовый фрагмент превышает лимит 5000 символов.");
      batch.push(value);
      chars += value.length;
      offset++;
    }
    const response = await fetch(endpoint + "/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target, contents: batch })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Сервис перевода ответил ошибкой " + response.status + ".");
    if (!Array.isArray(data.translations) || data.translations.length !== batch.length) {
      throw new Error("Сервис вернул неполный результат перевода.");
    }
    for (const item of data.translations) {
      const html = new DOMParser().parseFromString(String(item.translatedText || ""), "text/html");
      output.push(html.documentElement.textContent || "");
    }
    progress?.(Math.min(100, Math.round(offset * 100 / strings.length)));
  }
  return output;
}
async function translateNodeList(nodes, target, endpoint, progress) {
  const records = nodes.map(node => ({ node, parts: splitLongText(node.nodeValue) }));
  const flat = records.flatMap(record => record.parts.map(part => part.text));
  if (!flat.length) return false;
  const translated = await translateStrings(flat, target, endpoint, progress);
  let cursor = 0;
  for (const record of records) {
    const results = record.parts.map(() => translated[cursor++]);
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
async function translateXML(raw, target, endpoint, progress) {
  const doc = parseXML(raw);
  const nodes = collectTextNodes(doc);
  if (!await translateNodeList(nodes, target, endpoint, progress)) return null;
  let declaration = raw.match(/^\s*(<\?xml[^?]*\?>)/i)?.[1] || "";
  if (declaration) {
    declaration = declaration.replace(/encoding\s*=\s*["'][^"']+["']/i, 'encoding="UTF-8"');
  }
  const serialized = new XMLSerializer().serializeToString(doc);
  return declaration ? declaration + serialized.replace(/^\s*<\?xml[^?]*\?>/i, "") : serialized;
}
async function translateHTML(raw, target, endpoint, progress) {
  const doc = new DOMParser().parseFromString(raw, "text/html");
  if (!await translateNodeList(collectTextNodes(doc), target, endpoint, progress)) return null;
  return "<!doctype html>\n" + doc.documentElement.outerHTML;
}
async function translateText(raw, target, endpoint, progress) {
  const wrapper = document.implementation.createHTMLDocument("");
  const textNode = wrapper.createTextNode(raw);
  if (!await translateNodeList([textNode], target, endpoint, progress)) return null;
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
async function translateZip(file, ext, target, endpoint, progress) {
  await ensureJSZip();
  const archive = await window.JSZip.loadAsync(await file.arrayBuffer());
  const names = Object.keys(archive.files);
  let candidates = [];
  if (ext === "docx") {
    candidates = names.filter(name => /^word\/(document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/i.test(name));
  } else if (ext === "epub") {
    candidates = names.filter(name => /\.(xhtml|html|htm|ncx|opf)$/i.test(name));
  } else if (ext === "fb2.zip") {
    candidates = names.filter(name => /\.fb2$/i.test(name) && !archive.files[name].dir).slice(0, 1);
  }
  if (!candidates.length) throw new Error("В архиве не найдены поддерживаемые текстовые части.");
  let completed = 0;
  let translatedEntries = 0;
  for (const name of candidates) {
    const entry = archive.file(name);
    if (!entry) continue;
    let raw = ext === "fb2.zip" ? decodeBytes(await entry.async("uint8array")) : await entry.async("string");
    if (ext === "fb2.zip") raw = normalizeFB2Entities(raw);
    const translated = await translateXML(raw, target, endpoint, value => {
      progress?.(Math.round((completed + value / 100) * 100 / candidates.length));
    });
    if (translated !== null) {
      archive.file(name, translated);
      translatedEntries++;
    }
    completed++;
  }
  if (!translatedEntries) throw new Error("В файле не найден текст для перевода.");
  if (ext === "epub" && archive.file("mimetype")) {
    archive.file("mimetype", "application/epub+zip", { compression: "STORE" });
  }
  return archive.generateAsync({
    type: "blob",
    mimeType: mimeFor(file.name),
    compression: "DEFLATE",
    compressionOptions: { level: 6 }
  });
}
async function buildTranslatedFile(file, target, endpoint, progress) {
  const ext = getExtension(file.name);
  if (ext === "pdf") {
    throw new Error("PDF пока не поддерживается для перевода с сохранением исходной вёрстки. Не буду создавать файл с изменённым или потерянным макетом.");
  }
  let blob;
  if (["docx", "epub", "fb2.zip"].includes(ext)) {
    blob = await translateZip(file, ext, target, endpoint, progress);
  } else if (ext === "fb2") {
    const raw = normalizeFB2Entities(decodeBytes(await file.arrayBuffer()));
    const translated = await translateXML(raw, target, endpoint, progress);
    if (translated === null) throw new Error("В файле не найден текст для перевода.");
    blob = new Blob([translated], { type: mimeFor(file.name) });
  } else if (["html", "htm"].includes(ext)) {
    const raw = decodeBytes(await file.arrayBuffer());
    const translated = await translateHTML(raw, target, endpoint, progress);
    if (translated === null) throw new Error("В файле не найден текст для перевода.");
    blob = new Blob([translated], { type: mimeFor(file.name) });
  } else if (ext === "txt") {
    const raw = decodeBytes(await file.arrayBuffer());
    const translated = await translateText(raw, target, endpoint, progress);
    if (translated === null) throw new Error("В файле не найден текст для перевода.");
    blob = new Blob([translated], { type: mimeFor(file.name) });
  } else {
    throw new Error("Поддерживаются DOCX, EPUB, FB2, FB2.ZIP, HTML и TXT.");
  }
  const name = /\.fb2\.zip$/i.test(file.name)
    ? file.name.replace(/\.fb2\.zip$/i, "-translated.fb2.zip")
    : file.name.replace(/(\.[^.]+)$/i, "-translated$1");
  return new File([blob], name, { type: mimeFor(file.name), lastModified: Date.now() });
}
function makeLibraryFile(book) {
  const isFB2Zip = /\.fb2\.zip$/i.test(book.name || "");
  const hasOriginalArchive = isFB2Zip && Boolean(book.downloadData);
  const bytes = hasOriginalArchive ? book.downloadData : book.data;
  const name = isFB2Zip && !hasOriginalArchive ? book.name.replace(/\.zip$/i, "") : book.name;
  return new File([bytes], name || (book.title + "." + book.ext), { type: hasOriginalArchive ? "application/zip" : (book.type || mimeFor(name)) });
}
async function refreshLibraryOptions() {
  libraryBooks = await getAll("books");
  const select = $("documentTranslationBook");
  if (!select) return;
  select.replaceChildren(new Option("Выберите книгу из библиотеки…", ""));
  const supported = libraryBooks.filter(book => ["docx", "epub", "fb2", "txt", "html", "htm"].includes(book.ext) || /\.fb2\.zip$/i.test(book.name || ""));
  for (const book of supported) {
    select.add(new Option((book.title || book.name) + " · " + book.ext.toUpperCase(), book.id));
  }
}
async function getSelectedFile() {
  const bookId = $("documentTranslationBook")?.value;
  if (bookId) {
    const book = libraryBooks.find(item => item.id === bookId);
    if (!book) throw new Error("Книга не найдена в локальной библиотеке.");
    return makeLibraryFile(book);
  }
  return selectedFile;
}
function setup() {
  const targetSelect = $("documentTranslationTarget");
  TARGETS.forEach(([code, label]) => targetSelect?.add(new Option(label, code)));
  $("documentTranslationFile")?.addEventListener("change", event => {
    selectedFile = event.target.files?.[0] || null;
    if (selectedFile && $("documentTranslationBook")) $("documentTranslationBook").value = "";
    say(selectedFile ? "Выбран файл: " + selectedFile.name : "Файл не выбран.");
  });
  $("documentTranslationBook")?.addEventListener("change", event => {
    if (event.target.value) {
      selectedFile = null;
      if ($("documentTranslationFile")) $("documentTranslationFile").value = "";
    }
  });
  $("documentTranslationRefresh")?.addEventListener("click", () => refreshLibraryOptions().catch(error => say(error.message, true)));
  $("documentTranslationStart")?.addEventListener("click", async () => {
    if (busy) return;
    const endpoint = getEndpoint();
    if (!endpoint) {
      say("Сначала откройте «🌐 Перевод» в верхней панели и укажите адрес защищённого Cloudflare Worker.", true);
      return;
    }
    const file = await getSelectedFile().catch(error => { say(error.message, true); return null; });
    if (!file) {
      say("Выберите файл с телефона или книгу из библиотеки.", true);
      return;
    }
    const targetCode = targetSelect?.value || "ru";
    if (busy) return;
    busy = true;
    const button = $("documentTranslationStart");
    const progress = $("documentTranslationProgress");
    button.disabled = true;
    progress.value = 0;
    say("Подготавливаем отдельную переводную редакцию. Оригинал не изменяется…");
    try {
      const translatedFile = await buildTranslatedFile(file, targetCode, endpoint, value => {
        progress.value = value;
        say("Переводим текстовые фрагменты… " + value + "%");
      });
      if (typeof window.addMirrorFileToLibrary !== "function") {
        throw new Error("Библиотека ещё загружается. Обновите страницу и повторите.");
      }
      const id = await window.addMirrorFileToLibrary(translatedFile);
      if (!id) throw new Error("Переведённый файл создан, но не удалось добавить его в библиотеку.");
      progress.value = 100;
      say("Готово. Перевод сохранён в библиотеке как отдельная редакция. Оригинал не изменён.");
      await refreshLibraryOptions();
    } catch (error) {
      console.error("Document translation:", error);
      say(error.message || "Не удалось перевести документ.", true);
    } finally {
      busy = false;
      button.disabled = false;
    }
  });
  refreshLibraryOptions().catch(error => say(error.message, true));
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", setup, { once: true });
else setup();
