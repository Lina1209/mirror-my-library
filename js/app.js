import { put, getAll, getOne, remove } from "./db.js";
import { extension, extractMetadata, safeHTML, fb2ToHTML, decodeFB2, decodeText } from "./parsers.js";

const $ = id => document.getElementById(id);
const state = {
  books: [], filter: "all", activeBook: null,
  libraryLayout: localStorage.getItem("mirror-library-layout") === "cards" ? "cards" : "list",
  epub: null, rendition: null, epubText: "", pdf: null, pdfPage: 1, pdfZoom: 1, pdfRenderTask: null, pdfRenderVersion: 0,
  fontSize: Math.max(13, Math.min(30, Number(localStorage.getItem("mirror-font-size")) || 18)), currentTextPages: [], textPage: 0,
  pdfAnnotations: {}, pdfOverlay: null, pdfPageCanvas: null, pdfImageObjects: {}, pdfTextObjects: {}, selectedPDFTextObjectId: null, pdfEditTool: "view", pdfUndo: {}, pdfExportUrl: null, detailDownloadUrl: null, imageObjectUrl: null
};
const filters = {
  all: "Все книги", reading: "Читаю сейчас",
  finished: "Прочитано", favorites: "Избранное"
};
let toastTimer;

function toast(message) {
  const element = $("toast");
  if (!element) return;
  element.textContent = message;
  element.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove("show"), 2800);
}
function makeId() {
  return crypto.randomUUID ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
function percent(value) {
  return Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
}
function plural(n) {
  return n === 1 ? "книга" : n > 1 && n < 5 ? "книги" : "книг";
}
function setReaderStatus(text) { $("pageStatus").textContent = text; }

function updateReaderProgress(percentValue, detail = "") {
  const range = $("readerProgressRange");
  const value = Math.max(0, Math.min(100, Number(percentValue) || 0));
  if (range) {
    range.value = String(Math.round(value * 10));
    range.disabled = !state.activeBook;
  }
  const percentLabel = $("readerProgressPercent");
  if (percentLabel) percentLabel.textContent = Math.round(value) + "%";
  const textLabel = $("readerProgressText");
  if (textLabel) textLabel.textContent = detail || (state.activeBook ? "Прогресс чтения" : "Прогресс чтения");
}

$("readerProgressRange")?.addEventListener("change", async event => {
  if (!state.activeBook) return;
  const fraction = Number(event.target.value) / 1000;
  if (state.pdf) {
    state.pdfPage = Math.max(1, Math.min(state.pdf.numPages, Math.round(fraction * (state.pdf.numPages - 1)) + 1));
    await renderPDFPage();
  } else if (state.rendition && state.epub) {
    try {
      if (!state.epub.locations.length()) await state.epub.locations.generate(1000);
      const cfi = state.epub.locations.cfiFromPercentage(fraction);
      if (cfi) await state.rendition.display(cfi);
    } catch (error) {
      console.warn("EPUB progress navigation:", error);
      toast("Не удалось перейти к выбранному месту в EPUB.");
    }
  } else if (state.currentTextPages.length) {
    state.textPage = Math.max(0, Math.min(state.currentTextPages.length - 1, Math.round(fraction * (state.currentTextPages.length - 1))));
    if (state.activeBook.ext === "fb2") renderFB2Page();
    else if (state.activeBook.ext === "epub") renderEPUBFallbackPage();
    else renderTextPage();
  } else if (state.activeBook.ext === "html") {
    const content = $("readerContent");
    const maxScroll = Math.max(0, content.scrollHeight - content.clientHeight);
    content.scrollTop = maxScroll * fraction;
    updateReaderProgress(fraction * 100);
  }
});

async function refresh() {
  const [books, progress] = await Promise.all([getAll("books"), getAll("progress")]);
  const progressByBook = new Map(progress.map(item => [item.bookId, item]));
  state.books = books.map(book => ({
    ...book,
    progress: progressByBook.get(book.id) || { percent: 0, status: "new" }
  }));
  renderBooks();
}
window.refreshMirrorLibrary = refresh;

function createBookCover(book) {
  const cover = document.createElement("div");
  const extClass = book.ext?.startsWith("fb2") ? "fb2" : (book.ext || "");
  cover.className = `cover ${["fb2", "epub", "pdf", "txt"].includes(extClass) ? extClass : ""}`;
  if (book.coverData) {
    const image = document.createElement("img");
    image.src = book.coverData;
    image.alt = `Обложка книги «${book.title || book.name || "Без названия"}»`;
    image.loading = "lazy";
    cover.classList.add("has-real-cover");
    cover.append(image);
  } else {
    const coverTitle = document.createElement("span");
    coverTitle.textContent = book.title || book.name || "Без названия";
    cover.append(coverTitle);
  }
  return cover;
}

let readerLibraryTarget = "reader";
let readerPickerOpenAfterUpload = false;
let pendingReaderOpenAfterUpload = false;

function renderReaderLibraryPicker() {
  const term = $("readerLibrarySearch").value.trim().toLocaleLowerCase();
  const books = state.books.filter(book =>
    !term || `${book.title || ""} ${book.author || ""} ${book.name || ""}`.toLocaleLowerCase().includes(term)
  );
  const grid = $("readerLibraryGrid");
  const listMode = $("readerPickerList").classList.contains("active");
  grid.classList.toggle("reader-picker-list", listMode);
  grid.replaceChildren();
  for (const book of books) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "reader-picker-book";
    card.title = `Открыть «${book.title || book.name}»`;
    const cover = createBookCover(book);
    const details = document.createElement("span");
    details.className = "reader-picker-details";
    const title = document.createElement("strong");
    title.textContent = book.title || book.name || "Без названия";
    const author = document.createElement("small");
    author.textContent = book.author || "Автор не указан";
    const format = document.createElement("small");
    format.className = "reader-picker-format";
    format.textContent = (book.ext || "").toUpperCase();
    details.append(title, author, format);
    card.append(cover, details);
    card.addEventListener("click", () => {
      $("readerLibraryDialog").close();
      if (readerLibraryTarget === "studio") sendBookToStudio(book.id);
      else openBook(book.id);
    });
    grid.append(card);
  }
  $("readerLibraryEmpty").classList.toggle("hidden", books.length > 0);
  grid.classList.toggle("hidden", books.length === 0);
}

function openReaderLibraryPicker(target = "reader", openAfterUpload = false) {
  readerLibraryTarget = target;
  readerPickerOpenAfterUpload = target === "reader" && openAfterUpload;
  $("readerLibraryTitle").textContent = target === "studio" ? "Выбрать документ из библиотеки" : "Книжная полка";
  $("readerLibrarySubtitle").textContent = target === "studio"
    ? "Выберите сохранённый файл для просмотра и обработки в Студии"
    : "Ваша библиотека · обложка, название и автор";
  $("readerLibrarySearch").value = "";
  $("readerPickerCards").classList.add("active");
  $("readerPickerList").classList.remove("active");
  $("readerPickerCards").setAttribute("aria-pressed", "true");
  $("readerPickerList").setAttribute("aria-pressed", "false");
  renderReaderLibraryPicker();
  $("readerLibraryDialog").showModal();
}

function renderBooks() {
  const term = $("searchInput").value.trim().toLowerCase();
  const filtered = state.books.filter(book => {
    const p = book.progress || {};
    const matchesFilter = state.filter === "all"
      || (state.filter === "reading" && p.status === "reading")
      || (state.filter === "finished" && p.status === "finished")
      || (state.filter === "favorites" && book.favorite);
    const matchesSearch = !term
      || `${book.title} ${book.author} ${book.name}`.toLowerCase().includes(term);
    return matchesFilter && matchesSearch;
  });

  $("sectionTitle").textContent = filters[state.filter];
  $("sectionSubtitle").textContent = `${filtered.length} ${plural(filtered.length)} в подборке`;
  $("allCount").textContent = state.books.length;
  $("readingCount").textContent = state.books.filter(b => b.progress.status === "reading").length;
  $("finishedCount").textContent = state.books.filter(b => b.progress.status === "finished").length;
  $("favoriteCount").textContent = state.books.filter(b => b.favorite).length;

  const grid = $("bookGrid");
  grid.classList.toggle("book-list-view", state.libraryLayout === "list");
  $("cardsViewBtn")?.classList.toggle("active", state.libraryLayout === "cards");
  $("listViewBtn")?.classList.toggle("active", state.libraryLayout === "list");
  $("cardsViewBtn")?.setAttribute("aria-pressed", String(state.libraryLayout === "cards"));
  $("listViewBtn")?.setAttribute("aria-pressed", String(state.libraryLayout === "list"));
  grid.replaceChildren();
  filtered.forEach(book => {
    const card = document.createElement("article");
    card.className = "book-card";

    const cover = createBookCover(book);

    const row = document.createElement("div");
    row.className = "card-row";
    const title = document.createElement("div");
    title.className = "book-title";
    title.textContent = book.title;
    title.title = book.title;

    const actions = document.createElement("div");
    actions.className = "card-actions";
    const favorite = document.createElement("button");
    favorite.className = "mini-btn";
    favorite.textContent = book.favorite ? "♥" : "♡";
    favorite.title = "Избранное";
    favorite.onclick = async () => {
      book.favorite = !book.favorite;
      await put("books", book);
      await refresh();
    };
    const more = document.createElement("button");
    more.className = "mini-btn";
    more.textContent = "···";
    more.title = "Действия";
    more.onclick = () => showDetails(book);
    const canOpenInStudio = ["pdf", "docx", "xlsx", "xls", "csv", "png", "jpg", "jpeg", "webp", "gif", "bmp"].includes(book.ext);
    if (canOpenInStudio) {
      const studio = document.createElement("button");
      studio.className = "mini-btn studio-shortcut";
      studio.textContent = "✎";
      studio.title = "Открыть в студии документов";
      studio.setAttribute("aria-label", "Открыть " + book.title + " в студии документов");
      studio.onclick = event => { event.stopPropagation(); sendBookToStudio(book.id); };
      actions.append(studio);
    }
    actions.append(favorite, more);
    row.append(title, actions);

    const author = document.createElement("div");
    author.className = "book-author";
    author.textContent = book.author || "Автор не указан";

    const track = document.createElement("div");
    track.className = "progress-track";
    const fill = document.createElement("div");
    fill.className = "progress-fill";
    fill.style.width = `${percent(book.progress.percent)}%`;
    track.append(fill);

    const label = document.createElement("div");
    label.className = "progress-label";
    label.textContent = book.progress.status === "finished" ? "Прочитано"
      : book.progress.percent ? `Прочитано ${percent(book.progress.percent)}%` : "Ещё не открывали";

    if (book.edition?.kind === "translation") {
      const edition = document.createElement("div");
      edition.className = "book-edition-badge";
      edition.textContent = "Перевод · " + (book.edition.targetLanguageName || book.edition.targetLanguage || "новая редакция");
      edition.title = book.edition.sourceName ? "Переведено из: " + book.edition.sourceName : "Отдельная переводная редакция";
      card.append(cover, edition, row, author, track, label);
    } else {
      card.append(cover, row, author, track, label);
    }
    card.onclick = event => {
      if (!event.target.closest("button")) openBook(book.id);
    };
    grid.append(card);
  });
  $("emptyState").classList.toggle("hidden", filtered.length > 0);
}

async function sendBookToStudio(bookId) {
  const book = await getOne("books", bookId);
  if (!book) return;
  const supported = ["pdf", "docx", "xlsx", "xls", "csv", "png", "jpg", "jpeg", "webp", "gif", "bmp"];
  if (!supported.includes(book.ext)) {
    toast("Этот формат можно читать, но перенос в редактор пока не поддерживается.");
    return;
  }
  if (typeof window.openMirrorBookInStudio !== "function") {
    toast("Студия документов ещё загружается. Попробуйте через мгновение.");
    return;
  }
  const mime = book.type || (book.ext === "pdf" ? "application/pdf" : book.ext === "docx" ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : book.ext === "xlsx" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : book.ext === "csv" ? "text/csv" : `image/${book.ext === "jpg" ? "jpeg" : book.ext}`);
  const file = new File([book.data], book.name || book.title || `document.${book.ext}`, { type: mime });
  try {
    $("detailsDialog")?.close();
    await window.openMirrorBookInStudio(file, book.id);
    toast("Документ открыт в студии. Оригинал сохранён в библиотеке.");
  } catch (error) {
    console.error("Open in Document Studio:", error);
    toast("Не удалось передать файл в студию: " + (error?.message || "ошибка"));
  }
}

function showDetails(book) {
  const body = $("detailsBody");
  body.replaceChildren();
  const heading = document.createElement("h3");
  heading.textContent = book.title;
  const info = document.createElement("p");
  info.textContent = `${book.author || "Автор не указан"} · ${book.name}`;
  const editionInfo = document.createElement("p");
  if (book.edition?.kind === "translation") {
    editionInfo.className = "book-edition-detail";
    editionInfo.textContent = "Перевод на " + (book.edition.targetLanguageName || book.edition.targetLanguage || "другой язык") +
      (book.edition.sourceName ? " · Оригинал: " + book.edition.sourceName : "");
  }
  const actions = document.createElement("div");
  actions.className = "modal-actions";

  const open = document.createElement("button");
  open.className = "primary";
  open.textContent = "Открыть";
  open.onclick = () => { $("detailsDialog").close(); openBook(book.id); };

  if (state.detailDownloadUrl) { URL.revokeObjectURL(state.detailDownloadUrl); state.detailDownloadUrl = null; }
  const fileInfo = getBookDownloadInfo(book);
  const download = document.createElement("a");
  download.className = "secondary";
  download.textContent = book.edition?.kind === "translation" ? "↓ Скачать перевод" : "↓ Скачать оригинал";
  download.href = URL.createObjectURL(new Blob([fileInfo.data], { type: fileInfo.type }));
  download.download = fileInfo.name;
  state.detailDownloadUrl = download.href;
  download.setAttribute("aria-label", "Скачать исходный файл " + fileInfo.name);
  const downloadHint = document.createElement("small");
  downloadHint.className = "download-hint";
  downloadHint.textContent = "Если загрузка не началась, нажмите «Скачать оригинал» ещё раз."; 

  const del = document.createElement("button");
  del.className = "secondary";
  del.textContent = "Удалить";
  del.onclick = async () => {
    if (!confirm("Удалить книгу из библиотеки?")) return;
    await remove("books", book.id);
    await remove("progress", book.id);
    const marks = await getAll("bookmarks");
    for (const mark of marks.filter(item => item.bookId === book.id)) {
      await remove("bookmarks", mark.id);
    }
    $("detailsDialog").close();
    await refresh();
    toast("Книга удалена");
  };

  const canOpenInStudio = ["pdf", "docx", "xlsx", "xls", "csv", "png", "jpg", "jpeg", "webp", "gif", "bmp"].includes(book.ext);
  if (canOpenInStudio) {
    const studio = document.createElement("button");
    studio.className = "secondary";
    studio.textContent = "✎ Открыть в студии";
    studio.onclick = () => sendBookToStudio(book.id);
    actions.append(open, studio, download, del);
  } else {
    actions.append(open, download, del);
  }
  body.append(heading, info);
  if (book.edition?.kind === "translation") body.append(editionInfo);
  body.append(actions, downloadHint);
  $("detailsDialog").showModal();
  setTimeout(() => {
    if (state.detailDownloadUrl === download.href) {
      URL.revokeObjectURL(download.href);
      state.detailDownloadUrl = null;
    }
  }, 5 * 60 * 1000);
}

function getBookDownloadInfo(book) {
  const unsafe = new Set(["/", "\\", ":", "*", "?", '"' , "<", ">", "|"]);
  const name = Array.from(String(book.downloadName || book.name || "document"), ch => unsafe.has(ch) || ch.charCodeAt(0) < 32 ? "_" : ch).join("");
  const ext = extension(name);
  const mime = {
    "fb2": "application/xml", "fb2.zip": "application/zip", "epub": "application/epub+zip",
    "pdf": "application/pdf", "txt": "text/plain;charset=utf-8", "html": "text/html;charset=utf-8",
    "htm": "text/html;charset=utf-8", "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "xls": "application/vnd.ms-excel", "csv": "text/csv;charset=utf-8"
  };
  return { data: book.downloadData || book.data, name, type: book.downloadType || book.type || mime[ext] || "application/octet-stream" };
}

function downloadBook(book) {
  try {
    const file = getBookDownloadInfo(book);
    if (!file.data) throw new Error("Содержимое файла не найдено в библиотеке.");
    const blob = new Blob([file.data], { type: file.type });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = file.name;
    anchor.style.display = "none";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    // На мобильных браузерах загрузка может стартовать не сразу.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    toast("Файл подготовлен к скачиванию. Если загрузка не началась, откройте карточку и нажмите ссылку ещё раз.");
  } catch (error) {
    console.error("Download book:", error);
    toast("Не удалось скачать файл: " + (error.message || "ошибка загрузки"));
  }
}

async function ensureScript(test, src, label) {
  if (test()) return;
  await new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`Не удалось загрузить библиотеку ${label}. Проверьте интернет.`));
    document.head.append(script);
  });
  if (!test()) throw new Error(`Библиотека ${label} не запустилась.`);
}

async function createPDFCoverThumbnail(file) {
  try {
    const pdfjs = await import("https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build/pdf.mjs");
    pdfjs.GlobalWorkerOptions.workerSrc = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build/pdf.worker.mjs";
    const pdfDocument = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    try {
      const page = await pdfDocument.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(0.42, 180 / base.width, 240 / base.height);
      const viewport = page.getViewport({ scale: Math.max(0.1, scale) });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
      return canvas.toDataURL("image/jpeg", 0.82);
    } finally {
      await pdfDocument.destroy();
    }
  } catch (error) {
    console.warn("Не удалось создать миниатюру первой страницы PDF:", error);
    return "";
  }
}

async function resizeCoverData(data, maxWidth = 360, maxHeight = 520) {
  if (typeof data !== "string" || !data.startsWith("data:image/")) return "";
  return new Promise(resolve => {
    const image = new Image();
    image.onload = () => {
      try {
        const scale = Math.min(1, maxWidth / image.naturalWidth, maxHeight / image.naturalHeight);
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", 0.84));
      } catch { resolve(data); }
    };
    image.onerror = () => resolve(data);
    image.src = data;
  });
}
async function fileToCoverData(file) {
  const raw = await new Promise(resolve => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => resolve("");
    reader.readAsDataURL(file);
  });
  return resizeCoverData(raw);
}

async function importFiles(fileList, editionMetadata = null) {
  let added = 0;
  const addedIds = [];
  for (const file of fileList) {
    let ext = extension(file.name);
    if (!["fb2", "fb2.zip", "epub", "pdf", "txt", "html", "htm", "docx", "docm", "pptx", "pptm", "xlsx", "xlsm", "odt", "ods", "odp", "xls", "csv", "png", "jpg", "jpeg", "webp", "gif", "bmp"].includes(ext)) {
      toast(`Формат не поддерживается: ${file.name}`);
      continue;
    }
    try {
      let data = file;
      const originalArchive = ext === "fb2.zip" ? await file.arrayBuffer() : null;
      if (ext === "fb2.zip") {
        await ensureScript(() => !!window.JSZip,
          "https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js", "ZIP");
        const archive = await window.JSZip.loadAsync(file);
        const entry = Object.values(archive.files)
          .find(item => !item.dir && item.name.toLowerCase().endsWith(".fb2"));
        if (!entry) throw new Error("В ZIP-архиве не найден файл FB2.");
        data = new Blob([await entry.async("uint8array")], { type: "application/xml" });
        ext = "fb2";
      }
      if (["epub", "docx", "docm", "pptx", "pptm", "xlsx", "xlsm", "odt", "ods", "odp", "xls"].includes(ext)) {
        await ensureScript(() => !!window.JSZip,
          "https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js", "ZIP");
      }
      const metadata = await extractMetadata(data, ext);
      if (!metadata.coverData && ext === "pdf") metadata.coverData = await createPDFCoverThumbnail(data);
      if (!metadata.coverData && ["png", "jpg", "jpeg", "webp", "gif", "bmp"].includes(ext)) metadata.coverData = await fileToCoverData(data);
      if (metadata.coverData) metadata.coverData = await resizeCoverData(metadata.coverData);
      const bookId = makeId();
      await put("books", {
        id: bookId, name: file.name, title: metadata.title,
        author: metadata.author, ...(metadata.coverData ? { coverData: metadata.coverData } : {}), ext, type: file.type,
        data: await data.arrayBuffer(),
        ...(originalArchive ? { downloadData: originalArchive, downloadType: file.type || "application/zip" } : {}),
        ...(editionMetadata ? { edition: { ...editionMetadata, createdAt: Date.now() } } : {}),
        addedAt: Date.now(), favorite: false
      });
      added++;
      addedIds.push(bookId);
    } catch (error) {
      console.error(error);
      toast(`${file.name}: ${error.message}`);
    }
  }
  await refresh();
  if (added) toast(`Добавлено: ${added} ${plural(added)}`);
  return addedIds;
}
window.addMirrorFileToLibrary = async (file, editionMetadata = null) => {
  const ids = await importFiles([file], editionMetadata);
  return ids[0] || null;
};

async function saveProgress(bookId, value, locator = {}) {
  const valuePercent = percent(value);
  const status = valuePercent >= 99 ? "finished" : valuePercent > 0 ? "reading" : "new";
  await put("progress", {
    bookId, percent: valuePercent, status, ...locator, updatedAt: Date.now()
  });
  const book = state.books.find(item => item.id === bookId);
  if (book) book.progress = { percent: valuePercent, status, ...locator };
}

function splitText(text, maxLength = 2800) {
  const pages = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + maxLength, text.length);
    if (end < text.length) {
      const lineBreak = text.lastIndexOf("\n", end);
      if (lineBreak > start + maxLength * 0.55) end = lineBreak + 1;
    }
    pages.push(text.slice(start, end));
    start = end;
  }
  return pages.length ? pages : [""];
}

function updateTextNav(label = "Страница") {
  $("prevBtn").disabled = state.textPage <= 0;
  $("nextBtn").disabled = state.textPage >= state.currentTextPages.length - 1;
  setReaderStatus(`${label} ${state.textPage + 1} из ${state.currentTextPages.length}`);
  updateReaderProgress((state.textPage + 1) / Math.max(1, state.currentTextPages.length) * 100, label === "Страница" ? "Позиция в книге" : label);
}

function renderTextPage() {
  const content = $("readerContent");
  const pre = document.createElement("pre");
  pre.textContent = state.currentTextPages[state.textPage] || "";
  content.replaceChildren(pre);
  updateTextNav();
  if (state.activeBook) {
    saveProgress(state.activeBook.id,
      (state.textPage + 1) / state.currentTextPages.length * 100,
      { page: state.textPage });
  }
}

function renderFB2Page() {
  const content = $("readerContent");
  content.classList.add("fb2-content");
  content.style.setProperty("--fb2-font-size", `${state.fontSize}px`);
  content.innerHTML = state.currentTextPages[state.textPage] || "";
  updateTextNav("Раздел");
  if (state.activeBook) {
    saveProgress(state.activeBook.id,
      (state.textPage + 1) / state.currentTextPages.length * 100,
      { page: state.textPage });
  }
}

async function openFB2(book, progress) {
  const html = fb2ToHTML(decodeFB2(book.data));
  const staging = document.createElement("div");
  staging.innerHTML = html;
  const topSections = [...staging.children].filter(node => node.tagName.toLowerCase() === "section");
  state.currentTextPages = topSections.length
    ? topSections.map(section => section.outerHTML)
    : [staging.innerHTML];
  state.textPage = Math.max(0, Math.min(Number(progress?.page) || 0, state.currentTextPages.length - 1));
  renderFB2Page();
}

async function openTXT(book, progress) {
  const text = decodeText(book.data);
  state.currentTextPages = splitText(text);
  state.textPage = Math.max(0, Math.min(Number(progress?.page) || 0, state.currentTextPages.length - 1));
  renderTextPage();
}

async function openHTML(book, progress) {
  $("readerContent").innerHTML = safeHTML(decodeText(book.data));
  state.currentTextPages = [];
  $("prevBtn").disabled = true;
  $("nextBtn").disabled = true;
  setReaderStatus("HTML-документ");
  updateReaderProgress(progress?.percent || 0, "Позиция в документе");
  await saveProgress(book.id, progress?.percent || 0, { page: progress?.page || 0 });
}

async function openEPUB(book, progress) {
  try {
    await ensureScript(() => !!window.ePub,
      "https://cdn.jsdelivr.net/npm/epubjs@0.3.93/dist/epub.min.js", "EPUB");
    const content = $("readerContent");
    content.replaceChildren();
    state.epub = window.ePub(book.data.slice ? book.data.slice(0) : book.data);
    state.rendition = state.epub.renderTo(content, {
      width: "100%", height: "100%", flow: "paginated",
      spread: "none", allowScriptedContent: false
    });
    state.rendition.on("relocated", location => {
      const percentage = location.start?.percentage || 0;
      saveProgress(book.id, percentage * 100, { cfi: location.start?.cfi || "" });
      const displayed = location.start?.displayed;
      const pageDetail = displayed?.total ? `Страница ${displayed.page} из ${displayed.total}` : "Позиция в EPUB";
      setReaderStatus(pageDetail);
      updateReaderProgress(percentage * 100, pageDetail);
    });
    await state.rendition.display(progress?.cfi || undefined);
    state.rendition.themes.fontSize(`${state.fontSize}px`);
    $("prevBtn").disabled = false;
    $("nextBtn").disabled = false;
    setReaderStatus("EPUB · полная версия");
  } catch (error) {
    console.warn("EPUB.js не открыл книгу; включаем резервный просмотр:", error);
    state.rendition?.destroy?.();
    state.rendition = null;
    state.epub = null;
    await openEPUBFallback(book, progress, error);
  }
}

function resolveArchivePath(baseFile, relativePath) {
  const clean = String(relativePath || "").split(/[?#]/)[0];
  const parts = String(baseFile || "").split("/");
  parts.pop();
  for (const part of clean.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

async function archiveImageData(zip, baseFile, source) {
  const path = resolveArchivePath(baseFile, source);
  const entry = zip.file(path);
  if (!entry) return "";
  const ext=path.split(".").pop().toLowerCase();
  const mimeByExt={jpg:"image/jpeg",jpeg:"image/jpeg",png:"image/png",gif:"image/gif",webp:"image/webp"};
  const mime=mimeByExt[ext];
  if(!mime)return "";
  const base64=await entry.async("base64");
  return base64?"data:"+mime+";base64,"+base64:"";
}

async function openEPUBFallback(book, progress, cause) {
  await ensureScript(() => !!window.JSZip,
    "https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js", "EPUB archive reader");
  const zip = await window.JSZip.loadAsync(book.data.slice ? book.data.slice(0) : book.data);
  const containerFile = zip.file("META-INF/container.xml");
  if (!containerFile) throw new Error("В EPUB отсутствует META-INF/container.xml.");
  const container = new DOMParser().parseFromString(await containerFile.async("string"), "application/xml");
  const opfPath = container.getElementsByTagNameNS("*", "rootfile")[0]?.getAttribute("full-path");
  if (!opfPath) throw new Error("В EPUB не найден путь к файлу package.opf.");
  const opfFile = zip.file(opfPath);
  if (!opfFile) throw new Error("Не найден файл описания книги EPUB.");
  const opf = new DOMParser().parseFromString(await opfFile.async("string"), "application/xml");
  if (opf.querySelector("parsererror")) throw new Error("Файл описания EPUB повреждён.");
  const manifest = new Map();
  [...opf.getElementsByTagNameNS("*", "item")].forEach(item => {
    const id=item.getAttribute("id"),href=item.getAttribute("href"),type=item.getAttribute("media-type");
    if(id&&href)manifest.set(id,{href,type});
  });
  const chapters=[];
  const spine=[...opf.getElementsByTagNameNS("*","itemref")];
  for(const itemref of spine){
    const item=manifest.get(itemref.getAttribute("idref"));
    if(!item||!/xhtml|html/i.test(item.type||""))continue;
    const chapterPath=resolveArchivePath(opfPath,item.href);
    const chapterFile=zip.file(chapterPath);
    if(!chapterFile)continue;
    const source=await chapterFile.async("string");
    const doc=new DOMParser().parseFromString(source,"text/html");
    doc.querySelectorAll("script,iframe,object,embed,form,video,audio").forEach(node=>node.remove());
    for(const image of [...doc.querySelectorAll("img, image")]){
      const src=image.getAttribute("src")||image.getAttribute("href")||image.getAttribute("xlink:href")||"";
      if(!src||/^(https?:|data:|#)/i.test(src)){if(/^https?:/i.test(src))image.removeAttribute("src");continue;}
      const data=await archiveImageData(zip,chapterPath,src);
      if(data)image.setAttribute("src",data);else image.remove();
    }
    const content=safeHTML(doc.body?.innerHTML||"");
    if(content.trim())chapters.push(content);
  }
  if(!chapters.length)throw new Error("В EPUB не удалось найти читаемые главы.");
  state.currentTextPages=chapters;
  state.textPage=Math.max(0,Math.min(Number(progress?.page)||0,chapters.length-1));
  state.epubText=chapters.map(html=>{const doc=new DOMParser().parseFromString(html,"text/html");return doc.body?.innerText||doc.body?.textContent||"";}).join("\n\n");
  renderEPUBFallbackPage();
  setReaderStatus("EPUB · резервный режим чтения");
}

function renderEPUBFallbackPage() {
  const content=$("readerContent");
  content.innerHTML=safeHTML(state.currentTextPages[state.textPage]||"");
  updateTextNav("Глава");
  if(state.activeBook)saveProgress(state.activeBook.id,(state.textPage+1)/state.currentTextPages.length*100,{page:state.textPage});
}

async function openPDF(book, progress) {
  state.pdfAnnotations = book.pdfAnnotations || {};
  state.pdfFormValues = book.pdfFormValues || {};
  state.pdfImageObjects = book.pdfImageObjects || {};
  state.pdfTextObjects = book.pdfTextObjects || {};
  state.pdfUndo = {};
  state.pdfEditTool = "view";
  const pdfjs = await import("https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build/pdf.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc =
    "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build/pdf.worker.mjs";
  const pdfBytes = book.data instanceof Uint8Array ? book.data.slice() : new Uint8Array(book.data).slice();
  state.pdf = await pdfjs.getDocument({
    data: pdfBytes,
    isEvalSupported: false,
    useWorkerFetch: false
  }).promise;
  state.pdfPage = Math.max(1, Math.min(Number(progress?.page) || 1, state.pdf.numPages));
  await renderPDFPage();
}

async function renderPDFPage() {
  if (!state.pdf) return;
  const renderVersion = ++state.pdfRenderVersion;
  if (state.pdfRenderTask) {
    try { state.pdfRenderTask.cancel(); } catch {}
    state.pdfRenderTask = null;
  }
  const page = await state.pdf.getPage(state.pdfPage);
  if (renderVersion !== state.pdfRenderVersion || !state.pdf) return;
  const base = page.getViewport({ scale: 1 });
  const readerContent = $("readerContent");
  const availableWidth = Math.max(220, Math.min(760, readerContent.clientWidth - 32));
  const availableHeight = Math.max(260, readerContent.clientHeight - 48);
  // Start with the complete page fitted inside the visible reader viewport.
  const fitScale = Math.min(availableWidth / base.width, availableHeight / base.height, 1.25);
  const scale = fitScale * Math.max(0.65, Math.min(3, state.pdfZoom || 1));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { alpha: false, willReadFrequently: false });
  if (!context) throw new Error("Браузер не смог создать Canvas для отображения PDF.");
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(viewport.width * pixelRatio);
  canvas.height = Math.floor(viewport.height * pixelRatio);
  canvas.style.width = `${Math.floor(viewport.width)}px`;
  canvas.style.height = `${Math.floor(viewport.height)}px`;
  const renderTask = page.render({
    canvasContext: context,
    viewport,
    transform: pixelRatio === 1 ? null : [pixelRatio, 0, 0, pixelRatio, 0, 0],
    intent: "display"
  });
  state.pdfRenderTask = renderTask;
  try { await renderTask.promise; }
  catch (error) {
    if (error?.name === "RenderingCancelledException" || renderVersion !== state.pdfRenderVersion) return;
    throw error;
  } finally {
    if (state.pdfRenderTask === renderTask) state.pdfRenderTask = null;
  }
  if (renderVersion !== state.pdfRenderVersion || !state.pdf) return;
  const wrapper = document.createElement("div");
  wrapper.className = "pdf-page-wrap";
  wrapper.style.width = Math.floor(viewport.width) + "px";
  wrapper.style.height = Math.floor(viewport.height) + "px";
  wrapper.append(canvas);
  const overlay = document.createElement("canvas");
  overlay.className = "pdf-annotation-layer";
  overlay.width = canvas.width; overlay.height = canvas.height;
  overlay.style.width = canvas.style.width; overlay.style.height = canvas.style.height;
  overlay.getContext("2d").setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  wrapper.append(overlay);
  const objectLayer=document.createElement("div");
  objectLayer.className="pdf-object-layer";objectLayer.id="pdfObjectLayer";
  wrapper.append(objectLayer);
  $("readerContent").replaceChildren(wrapper);
  state.pdfOverlay = overlay;
  state.pdfPageCanvas = canvas;
  await restorePDFAnnotationLayer(overlay, state.pdfAnnotations[state.pdfPage]);
  renderPDFImageObjects();
  attachPDFAnnotationEvents(overlay);
  ensurePDFNavigationControls();
  ensurePDFEditorControls();
  updatePDFToolButtons();
  $("prevBtn").disabled = state.pdfPage <= 1;
  $("nextBtn").disabled = state.pdfPage >= state.pdf.numPages;
  setReaderStatus(`Страница ${state.pdfPage} из ${state.pdf.numPages}`);
  updateReaderProgress(state.pdfPage / state.pdf.numPages * 100, `Страница ${state.pdfPage} из ${state.pdf.numPages}`);
  await saveProgress(state.activeBook.id, state.pdfPage / state.pdf.numPages * 100,
    { page: state.pdfPage });
}


function ensurePDFNavigationControls(){
  if($("pdfNavigationPanel")){
    $("pdfJumpPage").value=String(state.pdfPage);
    const zoomLabel=$("pdfZoomValue");if(zoomLabel)zoomLabel.textContent=Math.round((state.pdfZoom||1)*100)+"%";
    return;
  }
  const panel=document.createElement("section");panel.id="pdfNavigationPanel";panel.className="pdf-navigation-panel";
  const pageLabel=document.createElement("label");pageLabel.textContent="Перейти к странице ";
  const pageInput=document.createElement("input");pageInput.id="pdfJumpPage";pageInput.type="number";pageInput.min="1";pageInput.value=String(state.pdfPage);pageInput.inputMode="numeric";pageInput.setAttribute("aria-label","Номер страницы PDF");
  const go=document.createElement("button");go.type="button";go.className="secondary";go.textContent="Перейти";
  const goPage=async()=>{const value=Math.max(1,Math.min(state.pdf?.numPages||1,Number(pageInput.value)||1));state.pdfPage=value;await renderPDFPage();};
  go.onclick=goPage;pageInput.onkeydown=e=>{if(e.key==="Enter")goPage();};pageLabel.append(pageInput,go);
  const searchLabel=document.createElement("label");searchLabel.textContent="Поиск в PDF ";
  const searchInput=document.createElement("input");searchInput.id="pdfSearchQuery";searchInput.type="search";searchInput.placeholder="Слово или фраза";
  const searchBtn=document.createElement("button");searchBtn.type="button";searchBtn.className="secondary";searchBtn.textContent="Найти";
  const results=document.createElement("div");results.id="pdfSearchResults";results.className="pdf-search-results";
  searchBtn.onclick=async()=>{
    const query=searchInput.value.trim().toLocaleLowerCase();results.replaceChildren();if(!query||!state.pdf)return;
    searchBtn.disabled=true;searchBtn.textContent="Ищу…";
    try{
      const found=[];
      for(let pageNum=1;pageNum<=state.pdf.numPages;pageNum++){
        const page=await state.pdf.getPage(pageNum),content=await page.getTextContent(),text=content.items.map(item=>item.str||"").join(" ");
        const at=text.toLocaleLowerCase().indexOf(query);
        if(at>=0)found.push({page:pageNum,text:text.slice(Math.max(0,at-65),Math.min(text.length,at+query.length+100)).replace(/\s+/g," ").trim()});
      }
      const summary=document.createElement("small");summary.textContent="Найдено страниц с совпадением: "+found.length;results.append(summary);
      found.slice(0,100).forEach(item=>{
        const button=document.createElement("button");button.type="button";button.className="pdf-search-result secondary";
        button.textContent="Стр. "+item.page+": "+item.text;
        button.onclick=async()=>{state.pdfPage=item.page;await renderPDFPage();};results.append(button);
      });
      if(!found.length){const empty=document.createElement("small");empty.textContent="Совпадений не найдено. Возможно, PDF — скан и требуется OCR.";results.append(empty);}
    }catch(error){console.warn("PDF search",error);toast("Не удалось выполнить поиск в PDF: "+error.message);}
    finally{searchBtn.disabled=false;searchBtn.textContent="Найти";}
  };
  searchLabel.append(searchInput,searchBtn);
  const marksButton=document.createElement("button");marksButton.type="button";marksButton.className="secondary";marksButton.textContent="Закладки";
  const marks=document.createElement("div");marks.id="pdfBookmarksList";marks.className="pdf-bookmarks-list";marks.hidden=true;
  marksButton.onclick=async()=>{
    marks.hidden=!marks.hidden;if(marks.hidden)return;marks.replaceChildren();
    const list=(await getAll("bookmarks")).filter(mark=>mark.bookId===state.activeBook?.id).sort((a,b)=>a.page-b.page);
    if(!list.length){marks.textContent="Для этого документа закладок пока нет.";return;}
    list.forEach(mark=>{
      const row=document.createElement("div");row.className="pdf-bookmark-row";
      const jump=document.createElement("button");jump.type="button";jump.className="secondary";jump.textContent="Страница "+mark.page;jump.onclick=async()=>{state.pdfPage=mark.page;await renderPDFPage();};
      const removeBtn=document.createElement("button");removeBtn.type="button";removeBtn.className="secondary";removeBtn.textContent="Удалить";removeBtn.onclick=async()=>{await remove("bookmarks",mark.id);row.remove();toast("Закладка удалена");};
      row.append(jump,removeBtn);marks.append(row);
    });
  };
  const zoomGroup=document.createElement("div");zoomGroup.className="pdf-reader-zoom";
  const zoomTitle=document.createElement("span");zoomTitle.textContent="Масштаб страницы ";
  const zoomOut=document.createElement("button");zoomOut.type="button";zoomOut.className="secondary";zoomOut.textContent="−";zoomOut.setAttribute("aria-label","Уменьшить страницу PDF");
  const zoomValue=document.createElement("strong");zoomValue.id="pdfZoomValue";zoomValue.textContent=Math.round((state.pdfZoom||1)*100)+"%";
  const zoomIn=document.createElement("button");zoomIn.type="button";zoomIn.className="secondary";zoomIn.textContent="+";zoomIn.setAttribute("aria-label","Увеличить страницу PDF");
  const zoomFit=document.createElement("button");zoomFit.type="button";zoomFit.className="secondary";zoomFit.textContent="По ширине";
  const changeZoom=async(value)=>{state.pdfZoom=Math.max(0.65,Math.min(3,Math.round(value*100)/100));zoomValue.textContent=Math.round(state.pdfZoom*100)+"%";await renderPDFPage();};
  zoomOut.onclick=()=>changeZoom((state.pdfZoom||1)-0.2);
  zoomIn.onclick=()=>changeZoom((state.pdfZoom||1)+0.2);
  zoomFit.onclick=()=>changeZoom(1);
  zoomGroup.append(zoomTitle,zoomOut,zoomValue,zoomIn,zoomFit);
  panel.append(pageLabel,zoomGroup,searchLabel,marksButton,results,marks);$("readerMeta").append(panel);pageInput.value=String(state.pdfPage);
}

function ensurePDFEditorControls() {
  if ($("pdfEditorToolbar")) return;
  const toolbar=document.createElement("div");toolbar.id="pdfEditorToolbar";toolbar.className="pdf-editor-toolbar";
  const tools=[["view","Выбор"],["text","Текст"],["pen","Перо"],["highlight","Маркер"],["underline","Подчеркнуть"],["strike","Зачеркнуть"],["line","Линия"],["arrow","Стрелка"],["rect","Прямоугольник"],["ellipse","Овал"],["eraser","Ластик"],["cover","Белая плашка"]];
  tools.forEach(([tool,label])=>{const button=document.createElement("button");button.type="button";button.className="secondary pdf-tool";button.dataset.pdfTool=tool;button.textContent=label;button.onclick=()=>{state.pdfEditTool=tool;updatePDFToolButtons();};toolbar.append(button);});
  const colorLabel=document.createElement("label");colorLabel.className="pdf-editor-setting";colorLabel.textContent="Цвет линии";
  const color=document.createElement("input");color.id="pdfDrawColor";color.type="color";color.value="#d13d3d";colorLabel.append(color);
  const widthLabel=document.createElement("label");widthLabel.className="pdf-editor-setting";widthLabel.textContent="Толщина";
  const width=document.createElement("input");width.id="pdfDrawWidth";width.type="range";width.min="1";width.max="16";width.value="3";widthLabel.append(width);
  const sizeLabel=document.createElement("label");sizeLabel.className="pdf-editor-setting";sizeLabel.textContent="Размер текста";
  const sizeInput=document.createElement("input");sizeInput.id="pdfTextSize";sizeInput.type="number";sizeInput.min="8";sizeInput.max="72";sizeInput.value="18";sizeInput.inputMode="numeric";sizeLabel.append(sizeInput);
  const textColorLabel=document.createElement("label");textColorLabel.className="pdf-editor-setting";textColorLabel.textContent="Цвет текста";
  const textColor=document.createElement("input");textColor.id="pdfTextColor";textColor.type="color";textColor.value="#202020";textColorLabel.append(textColor);
  const fontLabel=document.createElement("label");fontLabel.className="pdf-editor-setting";fontLabel.textContent="Шрифт";
  const fontSelect=document.createElement("select");fontSelect.id="pdfObjectFont";
  [["Arial,sans-serif","Arial"],["Georgia,serif","Georgia"],["'Times New Roman',serif","Times New Roman"],["Verdana,sans-serif","Verdana"],["'Courier New',monospace","Courier New"]].forEach(([value,label])=>fontSelect.append(new Option(label,value)));fontLabel.append(fontSelect);
  const objectColorLabel=document.createElement("label");objectColorLabel.className="pdf-editor-setting";objectColorLabel.textContent="Цвет текста исправления";
  const objectColor=document.createElement("input");objectColor.type="color";objectColor.id="pdfObjectTextColor";objectColor.value="#202020";objectColorLabel.append(objectColor);
  const boldLabel=document.createElement("label");boldLabel.className="pdf-editor-setting";const bold=document.createElement("input");bold.type="checkbox";bold.id="pdfObjectBold";boldLabel.append(bold,document.createTextNode(" Жирный"));
  const italicLabel=document.createElement("label");italicLabel.className="pdf-editor-setting";const italic=document.createElement("input");italic.type="checkbox";italic.id="pdfObjectItalic";italicLabel.append(italic,document.createTextNode(" Курсив"));
  const backgroundLabel=document.createElement("label");backgroundLabel.className="pdf-editor-setting";backgroundLabel.textContent="Фон текста";
  const background=document.createElement("select");background.id="pdfObjectBackground";[["white","Белый"],["transparent","Прозрачный"]].forEach(([value,label])=>background.append(new Option(label,value)));backgroundLabel.append(background);
  [fontSelect,objectColor,bold,italic,background].forEach(control=>control.addEventListener("change",applyPDFTextObjectStyle));
  const imageButton=document.createElement("button");imageButton.type="button";imageButton.className="secondary";imageButton.textContent="＋ Изображение";imageButton.onclick=()=>{$("pdfImageInput").value="";$("pdfImageInput").click();};
  const imageInput=document.createElement("input");imageInput.id="pdfImageInput";imageInput.type="file";imageInput.accept="image/png,image/jpeg,image/webp";imageInput.hidden=true;imageInput.onchange=()=>insertPDFImage(imageInput.files?.[0]);
  const ocrEdit=document.createElement("button");ocrEdit.type="button";ocrEdit.className="secondary";ocrEdit.textContent="OCR строки";ocrEdit.onclick=recognizePDFPageLines;
  const undo=document.createElement("button");undo.type="button";undo.className="secondary";undo.textContent="↶ Отменить";undo.onclick=undoPDFAnnotation;
  const save=document.createElement("button");save.type="button";save.className="primary";save.textContent="Экспорт копии PDF";save.onclick=exportEditedPDF;
  const forms=document.createElement("button");forms.type="button";forms.className="secondary";forms.textContent="Заполнить форму PDF";forms.onclick=openPDFFormEditor;
  const sign=document.createElement("button");sign.type="button";sign.className="secondary";sign.textContent="✍ Подпись";sign.onclick=openPDFSignaturePad;
  const downloadLink=document.createElement("a");downloadLink.id="pdfExportDownloadLink";downloadLink.className="secondary";downloadLink.textContent="↓ Скачать PDF";downloadLink.hidden=true;
  const note=document.createElement("small");note.className="pdf-editor-note";note.textContent="Аннотации сохраняются отдельно; экспорт создаёт копию. Белая плашка только визуально закрывает фрагмент и не удаляет скрытые данные.";
  toolbar.append(colorLabel,widthLabel,sizeLabel,textColorLabel,fontLabel,objectColorLabel,boldLabel,italicLabel,backgroundLabel,imageButton,forms,sign,ocrEdit,undo,save,downloadLink,note);
  $("readerMeta").append(toolbar,imageInput);
  const extract=document.createElement("button");extract.id="pdfTextBtn";extract.className="secondary";extract.textContent="Извлечь текст / OCR";extract.onclick=extractPDFText;$("readerMeta").append(extract);
}
function updatePDFToolButtons(){
  document.querySelectorAll("[data-pdf-tool]").forEach(button=>{
    const active=button.dataset.pdfTool===state.pdfEditTool;
    button.classList.toggle("active",active);
    button.setAttribute("aria-pressed",String(active));
  });
  if(state.pdfOverlay)state.pdfOverlay.style.pointerEvents=state.pdfEditTool==="view"?"none":"auto";
}
async function restorePDFAnnotationLayer(canvas,dataUrl){
  const ctx=canvas.getContext("2d");
  const ratio=Math.min(window.devicePixelRatio||1,2);
  ctx.setTransform(1,0,0,1,0,0);
  ctx.clearRect(0,0,canvas.width,canvas.height);
  if(dataUrl){
    await new Promise(resolve=>{
      const image=new Image();
      image.onload=()=>{ctx.drawImage(image,0,0,canvas.width,canvas.height);resolve();};
      image.onerror=resolve;image.src=dataUrl;
    });
  }
  ctx.setTransform(ratio,0,0,ratio,0,0);
}
function snapshotPDFAnnotation(){
  if(!state.pdfOverlay||!state.pdf)return;
  const history=state.pdfUndo[state.pdfPage]||(state.pdfUndo[state.pdfPage]=[]);
  history.push(state.pdfOverlay.toDataURL("image/png"));
  if(history.length>30)history.shift();
}
async function persistPDFAnnotations(){
  if(!state.activeBook||!state.pdfOverlay)return;
  state.pdfAnnotations[state.pdfPage]=state.pdfOverlay.toDataURL("image/png");
  state.activeBook.pdfAnnotations=state.pdfAnnotations;
  await put("books",state.activeBook);
}
function attachPDFAnnotationEvents(canvas) {
  let drawing=false,last=null,startPoint=null,baseline=null;
  const ratio=Math.min(window.devicePixelRatio||1,2);
  const point=event=>{
    const rect=canvas.getBoundingClientRect();
    return {x:(event.clientX-rect.left)*canvas.width/rect.width/ratio,y:(event.clientY-rect.top)*canvas.height/rect.height/ratio};
  };
  const style=()=>({color:$("pdfDrawColor")?.value||"#d13d3d",width:Math.max(1,Number($("pdfDrawWidth")?.value)||3)});
  const drawShape=(ctx,tool,from,to)=>{
    const {color,width}=style(),dx=to.x-from.x,dy=to.y-from.y;
    ctx.save();ctx.lineCap="round";ctx.lineJoin="round";ctx.strokeStyle=color;ctx.fillStyle=color;ctx.lineWidth=width;
    if(tool==="cover"){ctx.fillStyle="#fff";ctx.fillRect(from.x,from.y,dx,dy);}
    else if(tool==="highlight"){ctx.strokeStyle="rgba(255,224,55,.42)";ctx.lineWidth=Math.max(12,width*5);ctx.beginPath();ctx.moveTo(from.x,from.y);ctx.lineTo(to.x,to.y);ctx.stroke();}
    else if(tool==="line"||tool==="underline"||tool==="strike"){
      const y=tool==="underline"?Math.max(from.y,to.y):tool==="strike"?(from.y+to.y)/2:to.y;
      ctx.beginPath();ctx.moveTo(from.x,tool==="line"?from.y:y);ctx.lineTo(to.x,tool==="line"?to.y:y);ctx.stroke();
    }else if(tool==="rect"){ctx.strokeRect(from.x,from.y,dx,dy);}
    else if(tool==="ellipse"){ctx.beginPath();ctx.ellipse(from.x+dx/2,from.y+dy/2,Math.abs(dx/2),Math.abs(dy/2),0,0,Math.PI*2);ctx.stroke();}
    else if(tool==="arrow"){
      const angle=Math.atan2(dy,dx),head=Math.max(10,width*4);
      ctx.beginPath();ctx.moveTo(from.x,from.y);ctx.lineTo(to.x,to.y);ctx.stroke();
      ctx.beginPath();ctx.moveTo(to.x,to.y);ctx.lineTo(to.x-head*Math.cos(angle-Math.PI/6),to.y-head*Math.sin(angle-Math.PI/6));ctx.lineTo(to.x-head*Math.cos(angle+Math.PI/6),to.y-head*Math.sin(angle+Math.PI/6));ctx.closePath();ctx.fill();
    }
    ctx.restore();
  };
  canvas.onpointerdown=event=>{
    if(state.pdfEditTool==="view")return;
    event.preventDefault();canvas.setPointerCapture?.(event.pointerId);snapshotPDFAnnotation();
    startPoint=point(event);last=startPoint;drawing=true;
    if(state.pdfEditTool==="text"){
      drawing=false;const value=prompt("Введите текст для добавления в PDF:");
      if(value?.trim()){
        const ctx=canvas.getContext("2d"),p=startPoint,size=Math.max(8,Math.min(72,Number($("pdfTextSize")?.value)||18));
        ctx.save();ctx.setTransform(ratio,0,0,ratio,0,0);ctx.font=size+"px Arial";ctx.fillStyle=$("pdfTextColor")?.value||style().color;ctx.textBaseline="top";
        value.split("\n").forEach((line,index)=>ctx.fillText(line,p.x,p.y+index*(size*1.25)));ctx.restore();
        persistPDFAnnotations().catch(error=>toast("Ошибка сохранения: "+error.message));
      }
      return;
    }
    baseline=canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height);
  };
  canvas.onpointermove=event=>{
    if(!drawing||!last)return;event.preventDefault();
    const next=point(event),ctx=canvas.getContext("2d"),tool=state.pdfEditTool;
    if(["line","arrow","rect","ellipse","underline","strike","cover","highlight"].includes(tool)){
      ctx.putImageData(baseline,0,0);ctx.setTransform(ratio,0,0,ratio,0,0);drawShape(ctx,tool,startPoint,next);
    }else{
      ctx.save();ctx.setTransform(ratio,0,0,ratio,0,0);
      if(tool==="eraser"){ctx.globalCompositeOperation="destination-out";ctx.lineWidth=24;}
      else{ctx.strokeStyle=style().color;ctx.lineWidth=style().width;}
      ctx.lineCap="round";ctx.lineJoin="round";ctx.beginPath();ctx.moveTo(last.x,last.y);ctx.lineTo(next.x,next.y);ctx.stroke();ctx.restore();
    }
    last=next;
  };
  const finish=()=>{
    if(!drawing)return;drawing=false;last=null;startPoint=null;baseline=null;
    persistPDFAnnotations().catch(error=>toast("Ошибка сохранения: "+error.message));
  };
  canvas.onpointerup=finish;canvas.onpointercancel=finish;canvas.onlostpointercapture=finish;
}
async function recognizePDFPageLines(){
  if(!state.pdfPageCanvas||!state.pdfOverlay)return;
  const button=[...document.querySelectorAll("#pdfEditorToolbar button")].find(item=>item.textContent==="Распознать строки для исправления");
  if(button){button.disabled=true;button.textContent="Распознавание…";}
  try{
    const Tesseract=await loadOCR();
    const worker=await Tesseract.createWorker("rus+eng",1);
    try{
      const result=await worker.recognize(state.pdfPageCanvas);
      const ratio=Math.min(window.devicePixelRatio||1,2);
      const lines=(result.data.lines||[]).filter(line=>(line.text||"").trim()&&line.confidence>=35)
        .map(line=>({text:line.text.trim(),x:line.bbox.x0/ratio,y:line.bbox.y0/ratio,
          width:(line.bbox.x1-line.bbox.x0)/ratio,height:(line.bbox.y1-line.bbox.y0)/ratio}));
      showPDFOCRLines(lines);
      toast(lines.length?("Распознано строк: "+lines.length+". Выберите строку для исправления."):"На странице не удалось распознать строки.");
    }finally{await worker.terminate();}
  }catch(error){console.error("PDF OCR editor:",error);toast("Ошибка OCR: "+(error.message||"не удалось распознать страницу"));}
  finally{if(button){button.disabled=false;button.textContent="Распознать строки для исправления";}}
}
function showPDFOCRLines(lines){
  let panel=$("pdfOCRLinePanel");
  if(!panel){panel=document.createElement("div");panel.id="pdfOCRLinePanel";panel.className="pdf-ocr-line-panel";$("readerMeta").append(panel);}
  panel.replaceChildren();
  const heading=document.createElement("strong");heading.textContent="Выберите распознанную строку:";
  const close=document.createElement("button");close.type="button";close.className="secondary";close.textContent="Скрыть список";
  close.onclick=()=>panel.classList.add("hidden");
  panel.append(heading,close);
  lines.forEach((line,index)=>{
    const item=document.createElement("button");item.type="button";item.className="secondary pdf-ocr-line";
    item.textContent=(index+1)+". "+line.text;
    item.onclick=()=>replacePDFOCRLine(line);
    panel.append(item);
  });
  panel.classList.toggle("hidden",!lines.length);
}
async function replacePDFOCRLine(line){
  const replacement=prompt("Исправьте распознанную строку:",line.text);
  if(replacement===null||!replacement.trim())return;
  snapshotPDFAnnotation();
  const canvas=state.pdfOverlay,ratio=Math.min(window.devicePixelRatio||1,2);
  const pageWidth=canvas.width/ratio,pageHeight=canvas.height/ratio;
  const ctx=canvas.getContext("2d");
  ctx.save();ctx.fillStyle="#ffffff";
  ctx.fillRect(Math.max(0,line.x-2),Math.max(0,line.y-1),line.width+5,line.height+3);
  ctx.restore();
  const list=state.pdfTextObjects[state.pdfPage]||(state.pdfTextObjects[state.pdfPage]=[]);
  list.push({id:makeId(),text:replacement.trim(),x:line.x/pageWidth,y:line.y/pageHeight,
    w:Math.min(.95,Math.max(line.width/pageWidth*1.25,.12)),
    h:Math.min(.15,Math.max(line.height/pageHeight*1.8,.025)),
    fontScale:Math.max(.008,Math.min(.04,line.height/pageHeight*.82)),
    color:$("pdfObjectTextColor")?.value||"#202020",
    fontFamily:$("pdfObjectFont")?.value||"Arial,sans-serif",
    bold:!!$("pdfObjectBold")?.checked,italic:!!$("pdfObjectItalic")?.checked,
    background:$("pdfObjectBackground")?.value!=="transparent",
    backgroundColor:"#ffffff"});
  state.activeBook.pdfTextObjects=state.pdfTextObjects;
  await persistPDFAnnotations();await put("books",state.activeBook);renderPDFImageObjects();
  toast("Текст заменён. Его можно перемещать и менять размер за угловой маркер.");
}
async function insertPDFImage(file){
  if(!file||!file.type.startsWith("image/")||!state.pdfOverlay)return;
  try{
    const dataUrl=await new Promise((resolve,reject)=>{
      const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(new Error("Не удалось прочитать файл"));reader.readAsDataURL(file);
    });
    const image=new Image();
    await new Promise((resolve,reject)=>{image.onload=resolve;image.onerror=()=>reject(new Error("Не удалось открыть изображение"));image.src=dataUrl;});
    const ratio=image.naturalWidth/image.naturalHeight;
    let w=.42,h=w/ratio;if(h>.55){h=.55;w=h*ratio;}
    const list=state.pdfImageObjects[state.pdfPage]||(state.pdfImageObjects[state.pdfPage]=[]);
    list.push({id:makeId(),src:dataUrl,x:(1-w)/2,y:(1-h)/2,w,h});
    state.activeBook.pdfImageObjects=state.pdfImageObjects;
    await put("books",state.activeBook);renderPDFImageObjects();
    toast("Изображение добавлено. Перетаскивайте его, а за угол — изменяйте размер.");
  }catch(error){toast("Не удалось вставить изображение: "+error.message);}
}
function selectPDFTextObject(id){
  state.selectedPDFTextObjectId=id;
  const object=(state.pdfTextObjects[state.pdfPage]||[]).find(item=>item.id===id);
  if(!object)return;
  if($("pdfObjectFont"))$("pdfObjectFont").value=object.fontFamily||"Arial,sans-serif";
  if($("pdfObjectTextColor"))$("pdfObjectTextColor").value=object.color||"#202020";
  if($("pdfObjectBold"))$("pdfObjectBold").checked=!!object.bold;
  if($("pdfObjectItalic"))$("pdfObjectItalic").checked=!!object.italic;
  if($("pdfObjectBackground"))$("pdfObjectBackground").value=object.background===false?"transparent":"white";
  document.querySelectorAll(".pdf-text-object").forEach(frame=>frame.classList.toggle("selected",frame===document.querySelector(".pdf-text-object")&&false));
  const layer=$("pdfObjectLayer");
  layer?.querySelectorAll(".pdf-text-object").forEach((frame,index)=>frame.classList.toggle("selected",(state.pdfTextObjects[state.pdfPage]||[])[index]?.id===id));
}
async function applyPDFTextObjectStyle(){
  const object=(state.pdfTextObjects[state.pdfPage]||[]).find(item=>item.id===state.selectedPDFTextObjectId);
  if(!object){toast("Сначала выберите исправленную строку на странице.");return;}
  object.fontFamily=$("pdfObjectFont").value;
  object.color=$("pdfObjectTextColor").value;
  object.bold=$("pdfObjectBold").checked;
  object.italic=$("pdfObjectItalic").checked;
  object.background=$("pdfObjectBackground").value!=="transparent";
  state.activeBook.pdfTextObjects=state.pdfTextObjects;
  renderPDFImageObjects();
  try{await put("books",state.activeBook);selectPDFTextObject(object.id);toast("Оформление текста сохранено.");}
  catch(error){toast("Не удалось сохранить оформление: "+error.message);}
}
function renderPDFImageObjects(){
  const layer=$("pdfObjectLayer");if(!layer)return;
  layer.replaceChildren();
  const objects=state.pdfImageObjects[state.pdfPage]||[];
  const textObjects=state.pdfTextObjects[state.pdfPage]||[];
  textObjects.forEach(object=>{
    const frame=document.createElement("div");frame.className="pdf-text-object";
    frame.classList.toggle("selected",object.id===state.selectedPDFTextObjectId);
    frame.textContent=object.text;
    frame.style.left=(object.x*100)+"%";frame.style.top=(object.y*100)+"%";
    frame.style.width=(object.w*100)+"%";frame.style.height=(object.h*100)+"%";
    frame.style.color=object.color||"#202020";
    frame.style.backgroundColor=object.background===false?"transparent":(object.backgroundColor||"#ffffff");
    frame.style.fontFamily=object.fontFamily||"Arial,sans-serif";
    frame.style.fontWeight=object.bold?"700":"400";
    frame.style.fontStyle=object.italic?"italic":"normal";
    frame.style.fontSize=(object.fontScale*layer.clientHeight)+"px";
    const handle=document.createElement("span");handle.className="pdf-image-resize";
    frame.append(handle);layer.append(frame);
    let mode="",start=null,origin=null;
    const begin=(event,kind)=>{
      event.preventDefault();event.stopPropagation();mode=kind;
      const rect=layer.getBoundingClientRect();
      start={x:event.clientX,y:event.clientY,width:rect.width,height:rect.height};
      origin={...object};frame.setPointerCapture?.(event.pointerId);
    };
    frame.onpointerdown=event=>{
      selectPDFTextObject(object.id);
      if(event.target===handle)return;
      begin(event,"move");
    };
    handle.onpointerdown=event=>begin(event,"resize");
    frame.onpointermove=event=>{
      if(!mode||!start)return;
      const dx=(event.clientX-start.x)/start.width,dy=(event.clientY-start.y)/start.height;
      if(mode==="move"){
        object.x=Math.max(0,Math.min(1-object.w,origin.x+dx));
        object.y=Math.max(0,Math.min(1-object.h,origin.y+dy));
      }else{
        object.w=Math.max(.06,Math.min(1-origin.x,origin.w+dx));
        object.h=Math.max(.015,Math.min(.25,origin.h+dy));
        object.fontScale=Math.max(.006,Math.min(.08,origin.fontScale+(dy*.45)));
      }
      frame.style.left=(object.x*100)+"%";frame.style.top=(object.y*100)+"%";
      frame.style.width=(object.w*100)+"%";frame.style.height=(object.h*100)+"%";
      frame.style.fontSize=(object.fontScale*layer.clientHeight)+"px";
    };
    const finish=async()=>{
      if(!mode)return;mode="";start=null;origin=null;
      state.activeBook.pdfTextObjects=state.pdfTextObjects;
      try{await put("books",state.activeBook);toast("Исправленный текст сохранён.");}
      catch(error){toast("Не удалось сохранить текст: "+error.message);}
    };
    frame.onpointerup=finish;frame.onpointercancel=finish;frame.onlostpointercapture=finish;
  });
  objects.forEach(object=>{
    const frame=document.createElement("div");frame.className="pdf-image-object";
    frame.style.left=(object.x*100)+"%";frame.style.top=(object.y*100)+"%";
    frame.style.width=(object.w*100)+"%";frame.style.height=(object.h*100)+"%";
    const image=document.createElement("img");image.src=object.src;image.alt="Вставленное изображение";
    const handle=document.createElement("span");handle.className="pdf-image-resize";handle.setAttribute("aria-label","Изменить размер");
    frame.append(image,handle);layer.append(frame);
    let mode="",start=null,origin=null;
    const begin=(event,kind)=>{
      event.preventDefault();event.stopPropagation();mode=kind;
      const rect=layer.getBoundingClientRect();
      start={x:event.clientX,y:event.clientY,width:rect.width,height:rect.height};
      origin={...object};frame.setPointerCapture?.(event.pointerId);
    };
    frame.onpointerdown=event=>{if(event.target===handle)return;begin(event,"move");};
    handle.onpointerdown=event=>begin(event,"resize");
    frame.onpointermove=event=>{
      if(!mode||!start)return;
      const dx=(event.clientX-start.x)/start.width,dy=(event.clientY-start.y)/start.height;
      if(mode==="move"){
        object.x=Math.max(0,Math.min(1-object.w,origin.x+dx));
        object.y=Math.max(0,Math.min(1-object.h,origin.y+dy));
      }else{
        object.w=Math.max(.06,Math.min(1-origin.x,origin.w+dx));
        object.h=Math.max(.06,Math.min(1-origin.y,origin.h+dy));
      }
      frame.style.left=(object.x*100)+"%";frame.style.top=(object.y*100)+"%";
      frame.style.width=(object.w*100)+"%";frame.style.height=(object.h*100)+"%";
    };
    const finish=async()=>{
      if(!mode)return;mode="";start=null;origin=null;
      state.activeBook.pdfImageObjects=state.pdfImageObjects;
      try{await put("books",state.activeBook);toast("Положение и размер изображения сохранены.");}
      catch(error){toast("Не удалось сохранить изображение: "+error.message);}
    };
    frame.onpointerup=finish;frame.onpointercancel=finish;frame.onlostpointercapture=finish;
  });
}
async function undoPDFAnnotation(){
  const history=state.pdfUndo[state.pdfPage]||[];
  if(!history.length||!state.pdfOverlay){toast("Пока нечего отменять");return;}
  const previous=history.pop();
  await restorePDFAnnotationLayer(state.pdfOverlay,previous);
  state.pdfAnnotations[state.pdfPage]=previous;
  state.activeBook.pdfAnnotations=state.pdfAnnotations;
  await put("books",state.activeBook);toast("Последнее действие отменено");
}
async function exportEditedPDF(){
  if(!state.activeBook||!state.pdf)return;
  try{
    await persistPDFAnnotations();
    await loadGlobalScript(()=>!!window.PDFLib?.PDFDocument,
      "https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js","редактор PDF");
    const PDFDocument=window.PDFLib.PDFDocument,output=await PDFDocument.load(state.activeBook.data.slice(0));
    const storedFormValues=state.pdfFormValues||state.activeBook.pdfFormValues||{};
    if(Object.keys(storedFormValues).length){
      const form=output.getForm();
      for(const field of form.getFields()){
        const name=field.getName(),value=storedFormValues[name];if(value===undefined)continue;
        try{
          if(field instanceof window.PDFLib.PDFTextField)field.setText(String(value));
          else if(field instanceof window.PDFLib.PDFCheckBox){value?field.check():field.uncheck();}
          else if(field instanceof window.PDFLib.PDFRadioGroup)field.select(String(value));
          else if(field instanceof window.PDFLib.PDFDropdown)field.select(String(value));
          else if(field instanceof window.PDFLib.PDFOptionList)Array.isArray(value)?field.select(value):field.select(String(value));
        }catch(error){console.warn("Skipping unsupported form field",name,error);}
      }
    }
    const editedPages=new Set([...Object.keys(state.pdfAnnotations),...Object.keys(state.pdfImageObjects),...Object.keys(state.pdfTextObjects)]);
    for(const pageNumber of editedPages){
      const index=Number(pageNumber)-1;if(index<0||index>=output.getPageCount())continue;
      const page=output.getPage(index),size=page.getSize();
      // Draw markup into a transparent overlay so the original PDF text/vector content remains intact.
      const pdfPage=await state.pdf.getPage(index+1),viewport=pdfPage.getViewport({scale:2});
      const overlay=document.createElement("canvas");overlay.width=Math.ceil(viewport.width);overlay.height=Math.ceil(viewport.height);
      const ctx=overlay.getContext("2d");
      const dataUrl=state.pdfAnnotations[pageNumber];
      if(dataUrl){
        const annotationImage=await new Promise((resolve,reject)=>{const image=new Image();image.onload=()=>resolve(image);image.onerror=()=>reject(new Error("Не удалось прочитать аннотации"));image.src=dataUrl;});
        ctx.drawImage(annotationImage,0,0,overlay.width,overlay.height);
      }
      for(const object of (state.pdfImageObjects[pageNumber]||[])){
        const image=await new Promise((resolve,reject)=>{const img=new Image();img.onload=()=>resolve(img);img.onerror=()=>reject(new Error("Не удалось открыть добавленное изображение"));img.src=object.src;});
        ctx.drawImage(image,object.x*overlay.width,object.y*overlay.height,object.w*overlay.width,object.h*overlay.height);
      }
      for(const object of (state.pdfTextObjects[pageNumber]||[])){
        ctx.save();
        if(object.background!==false){ctx.fillStyle=object.backgroundColor||"#ffffff";ctx.fillRect(object.x*overlay.width,object.y*overlay.height,object.w*overlay.width,object.h*overlay.height);}
        ctx.fillStyle=object.color||"#202020";
        ctx.font=`${object.italic?"italic ":""}${object.bold?"bold ":""}${Math.max(8,object.fontScale*overlay.height)}px ${object.fontFamily||"Arial"}`;
        ctx.textBaseline="top";ctx.fillText(object.text,object.x*overlay.width,object.y*overlay.height,object.w*overlay.width);ctx.restore();
      }
      if(overlay.width&&overlay.height){
        const png=await new Promise((resolve,reject)=>overlay.toBlob(blob=>blob?resolve(blob):reject(new Error("Не удалось подготовить аннотации")),"image/png"));
        const embedded=await output.embedPng(await png.arrayBuffer());
        page.drawImage(embedded,{x:0,y:0,width:size.width,height:size.height});
      }
      overlay.width=0;overlay.height=0;
    }
    const bytes=await output.save();
    if(!bytes||bytes.length<5||String.fromCharCode(...bytes.slice(0,5))!=="%PDF-")throw new Error("Редактор не сформировал корректный PDF-файл.");
    const base=state.activeBook.name.replace(/\.pdf$/i,""),name=base+"-edited.pdf";
    const data=bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength);
    const edited={id:makeId(),name,title:state.activeBook.title+" — редакция",author:state.activeBook.author||"",ext:"pdf",type:"application/pdf",data,addedAt:Date.now(),favorite:false,pdfAnnotations:{},pdfImageObjects:{},pdfTextObjects:{}};
    await put("books",edited);
    if(state.pdfExportUrl)URL.revokeObjectURL(state.pdfExportUrl);
    state.pdfExportUrl=URL.createObjectURL(new Blob([bytes],{type:"application/pdf"}));
    const downloadLink=$("pdfExportDownloadLink");
    if(downloadLink){downloadLink.href=state.pdfExportUrl;downloadLink.download=name;downloadLink.hidden=false;downloadLink.click();}
    await refresh();toast("Новая PDF-копия сохранена в библиотеке. Оригинальный текст и векторная графика сохранены, аннотации добавлены поверх.");
  }catch(error){console.error("PDF export:",error);toast("Не удалось сохранить PDF: "+(error.message||"ошибка экспорта"));}
}
async function loadGlobalScript(test,src,name){
 if(test())return;
 await new Promise((resolve,reject)=>{const el=document.createElement("script");el.src=src;el.onload=resolve;el.onerror=()=>reject(new Error("Не удалось загрузить модуль "+name+". Нужен интернет."));document.head.append(el);});
 if(!test())throw new Error("Модуль "+name+" недоступен.");
}
async function openDOCX(book){
 await loadGlobalScript(()=>!!window.mammoth,"https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.8.0/mammoth.browser.min.js","DOCX");
 const result=await window.mammoth.convertToHtml({arrayBuffer:book.data.slice(0)});$("readerContent").innerHTML=safeHTML(result.value);$("prevBtn").disabled=$("nextBtn").disabled=true;setReaderStatus("Документ Word");
}
async function openSpreadsheet(book){
 await loadGlobalScript(()=>!!window.XLSX,"https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js","Excel");
 const wb=window.XLSX.read(book.data,{type:"array"}),root=document.createElement("div");
 wb.SheetNames.forEach(name=>{const h=document.createElement("h3");h.textContent=name;root.append(h);const table=document.createElement("div");table.className="sheet-table";table.innerHTML=window.XLSX.utils.sheet_to_html(wb.Sheets[name]);root.append(table);});
 $("readerContent").replaceChildren(root);$("prevBtn").disabled=$("nextBtn").disabled=true;setReaderStatus("Таблица · "+wb.SheetNames.length+" лист(ов)");
}
async function loadOCR() {
  await loadGlobalScript(
    () => !!window.Tesseract?.createWorker,
    "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js",
    "OCR"
  );
  return window.Tesseract;
}

async function extractPDFText() {
  if (!state.pdf) return;

  const pdf = state.pdf;
  const pages = [];
  let worker = null;
  const button = $("pdfTextBtn");
  if (button) {
    button.disabled = true;
    button.textContent = "Распознавание…";
  }

  try {
    let Tesseract = null;
    for (let n = 1; n <= pdf.numPages; n++) {
      setReaderStatus(`Извлечение текста: ${n} / ${pdf.numPages}`);
      const page = await pdf.getPage(n);
      const textContent = await page.getTextContent();
      let value = textContent.items
        .map(item => typeof item.str === "string" ? item.str : "")
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();

      // Если в PDF нет полноценного текстового слоя — распознаём изображение страницы.
      if (value.length < 20) {
        if (!Tesseract) Tesseract = await loadOCR();
        if (!worker) {
          worker = await Tesseract.createWorker("rus+eng", 1, {
            logger: message => {
              if (message.status === "recognizing text") {
                const progress = Math.round((message.progress || 0) * 100);
                setReaderStatus(`OCR страницы ${n}: ${progress}%`);
              }
            }
          });
        }

        const baseViewport = page.getViewport({ scale: 1 });
        const scale = Math.min(2, 3200 / Math.max(baseViewport.width, baseViewport.height));
        const viewport = page.getViewport({ scale: Math.max(1, scale) });
        const canvas = document.createElement("canvas");
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) throw new Error("Не удалось создать область распознавания.");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);

        await page.render({ canvasContext: context, viewport }).promise;
        const result = await worker.recognize(canvas);
        value = (result.data.text || "").trim() || "[Текст на этой странице не распознан]";
        canvas.width = 0;
        canvas.height = 0;
      }

      pages.push(`Страница ${n}\\n${value}`);
    }

    const extractedText = pages.join("\n\n");
    if (!extractedText.trim()) throw new Error("В документе не удалось найти текст.");

    state.currentTextPages = splitText(extractedText);
    state.textPage = 0;
    state.pdf = null;
    renderTextPage();
    setReaderStatus("Текст PDF извлечён");

    const blob = new Blob([extractedText], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = (state.activeBook?.name || "document.pdf").replace(/\\.pdf$/i, "") + "-текст.txt";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    toast("Готово: текст извлечён и сохранён в TXT");
  } catch (error) {
    console.error("PDF OCR error:", error);
    setReaderStatus("Не удалось распознать PDF");
    toast("Ошибка OCR: " + (error?.message || "неизвестная ошибка"));
  } finally {
    if (worker) {
      try { await worker.terminate(); } catch (error) { console.warn("OCR worker cleanup:", error); }
    }
    if (button) {
      button.disabled = false;
      button.textContent = "Извлечь текст / OCR";
    }
  }
}

async function openImageBook(book){
  const blob=new Blob([book.data],{type:book.type||"image/"+book.ext});
  if(state.imageObjectUrl)URL.revokeObjectURL(state.imageObjectUrl);
  const url=URL.createObjectURL(blob);
  state.imageObjectUrl=url;
  const image=document.createElement("img");
  image.className="reader-image";
  image.alt=book.name||book.title;
  image.src=url;
  image.onload=()=>setReaderStatus(image.naturalWidth+" × "+image.naturalHeight);
  image.onerror=()=>{if(state.imageObjectUrl===url)state.imageObjectUrl=null;URL.revokeObjectURL(url);setReaderStatus("Не удалось открыть изображение");};
  $("readerContent").replaceChildren(image);
  $("prevBtn").disabled=true;$("nextBtn").disabled=true;
  setReaderStatus("Изображение");
  await saveProgress(book.id,100,{page:1});
}
async function openBook(bookId) {
  if(state.pdfExportUrl){URL.revokeObjectURL(state.pdfExportUrl);state.pdfExportUrl=null;}
  if(state.rendition){try{state.rendition.destroy();}catch(error){console.warn("EPUB rendition cleanup:",error);}}
  if(state.epub){try{state.epub.destroy?.();}catch(error){console.warn("EPUB book cleanup:",error);}}
  if(state.pdf){state.pdfRenderVersion++;if(state.pdfRenderTask){try{state.pdfRenderTask.cancel();}catch{}state.pdfRenderTask=null;}try{await state.pdf.destroy();}catch(error){console.warn("PDF document cleanup:",error);}}
  if(state.imageObjectUrl){URL.revokeObjectURL(state.imageObjectUrl);state.imageObjectUrl=null;}
  const book = await getOne("books", bookId);
  if (!book) return;
  state.activeBook = book;
  $("readerView").dataset.bookId = book.id;
  state.epub = null;
  state.rendition = null;
  state.epubText = "";
  state.pdf = null;
  state.pdfZoom = 1;
  state.pdfOverlay = null;
  state.pdfAnnotations = {};
  state.pdfUndo = {};
  state.currentTextPages = [];
  state.textPage = 0;

  $("libraryView").classList.add("hidden");
  $("readerView").classList.remove("hidden");
  document.querySelectorAll(".nav-item").forEach(item => item.classList.remove("active"));
  $("readerNavBtn")?.classList.add("active");
  $("readerBookTitle").textContent = book.title;
  $("readerMeta").replaceChildren(document.createTextNode(`${book.author || "Автор не указан"} · ${book.ext.toUpperCase()}`));
  $("readerContent").textContent = "Загружаем книгу…";
  $("readerContent").classList.remove("fb2-content");
  $("readerContent").style.fontSize = `${state.fontSize}px`;

  const progress = await getOne("progress", bookId);
  // Wait for the visible reader frame to receive its final mobile/desktop-mode dimensions.
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  try {
    if (book.ext === "epub") await openEPUB(book, progress);
    else if (book.ext === "pdf") await openPDF(book, progress);
    else if (book.ext === "fb2") await openFB2(book, progress);
    else if (book.ext === "txt" || book.ext === "csv") await openTXT(book, progress);
    else if (book.ext === "docx") await openDOCX(book);
    else if (["xlsx", "xls"].includes(book.ext)) await openSpreadsheet(book);
    else if (["html", "htm"].includes(book.ext)) await openHTML(book, progress);
    else if (["png", "jpg", "jpeg", "webp", "gif", "bmp"].includes(book.ext)) await openImageBook(book);
    else throw new Error("Этот формат пока не поддерживается.");
  } catch (error) {
    console.error(error);
    $("readerContent").textContent = `Не удалось открыть файл: ${error.message}`;
    $("prevBtn").disabled = true;
    $("nextBtn").disabled = true;
    toast("Ошибка чтения файла");
  }
}

$("prevBtn").onclick = async () => {
  if (state.rendition) { state.rendition.prev(); return; }
  if (state.pdf) {
    if (state.pdfPage > 1) { state.pdfPage--; await renderPDFPage(); }
    return;
  }
  if (state.textPage > 0) {
    state.textPage--;
    if (state.activeBook?.ext === "fb2") renderFB2Page();
    else if (state.activeBook?.ext === "epub" && !state.rendition) renderEPUBFallbackPage();
    else renderTextPage();
  }
};
$("nextBtn").onclick = async () => {
  if (state.rendition) { state.rendition.next(); return; }
  if (state.pdf) {
    if (state.pdfPage < state.pdf.numPages) { state.pdfPage++; await renderPDFPage(); }
    return;
  }
  if (state.textPage < state.currentTextPages.length - 1) {
    state.textPage++;
    if (state.activeBook?.ext === "fb2") renderFB2Page();
    else if (state.activeBook?.ext === "epub" && !state.rendition) renderEPUBFallbackPage();
    else renderTextPage();
  }
};
$("backBtn").onclick = async () => {
  if(state.pdfExportUrl){URL.revokeObjectURL(state.pdfExportUrl);state.pdfExportUrl=null;}
  state.pdfRenderVersion++;
  if(state.pdfRenderTask){try{state.pdfRenderTask.cancel();}catch{}state.pdfRenderTask=null;}
  state.rendition?.destroy?.();
  state.epub?.destroy?.();
  if(state.pdf){try{await state.pdf.destroy();}catch(error){console.warn("PDF document cleanup:",error);}}
  if(state.imageObjectUrl){URL.revokeObjectURL(state.imageObjectUrl);state.imageObjectUrl=null;}
  state.rendition = null;
  state.epub = null;
  state.pdf = null;
  state.activeBook = null;
  $("readerView").classList.add("hidden");
  $("documentStudioView")?.classList.add("hidden");
  $("libraryView").classList.remove("hidden");
  document.querySelectorAll(".nav-item").forEach(item => item.classList.remove("active"));
  $("libraryNavBtn")?.classList.add("active");
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  await refresh();
};
$("fontUp").onclick = () => {
  state.fontSize = Math.min(30, state.fontSize + 1);
  localStorage.setItem("mirror-font-size", String(state.fontSize));
  $("readerContent").style.fontSize = `${state.fontSize}px`;
  $("readerContent").style.setProperty("--fb2-font-size", `${state.fontSize}px`);
  state.rendition?.themes.fontSize(`${state.fontSize}px`);
};
$("fontDown").onclick = () => {
  state.fontSize = Math.max(13, state.fontSize - 1);
  localStorage.setItem("mirror-font-size", String(state.fontSize));
  $("readerContent").style.fontSize = `${state.fontSize}px`;
  $("readerContent").style.setProperty("--fb2-font-size", `${state.fontSize}px`);
  state.rendition?.themes.fontSize(`${state.fontSize}px`);
};
$("readerFontUpQuick").onclick = () => $("fontUp").click();
$("readerFontDownQuick").onclick = () => $("fontDown").click();
$("readerScaleDownBtn")?.addEventListener("click", async () => {
  if (state.pdf) { state.pdfZoom = Math.max(0.65, Math.round(((state.pdfZoom || 1) - 0.15) * 100) / 100); await renderPDFPage(); }
  else $("fontDown").click();
});
$("readerScaleUpBtn")?.addEventListener("click", async () => {
  if (state.pdf) { state.pdfZoom = Math.min(3, Math.round(((state.pdfZoom || 1) + 0.15) * 100) / 100); await renderPDFPage(); }
  else $("fontUp").click();
});
// Запоминаем выделение до нажатия кнопок меню: на мобильных браузерах
// фокус панели иногда снимает визуальное выделение раньше обработчика click.
let lastReaderSelection = "";
let lastReaderSelectionBookId = null;
function rememberReaderSelection() {
  const selected = getSelectedReaderText(false);
  if (selected) {
    lastReaderSelection = selected;
    lastReaderSelectionBookId = state.activeBook?.id ?? null;
  }
}
function getSelectedReaderText(useCache = true) {
  const root = $("readerContent");
  const selections = [document.getSelection?.()];
  // EPUB.js отображает книгу во вложенном iframe: выделение принадлежит его document.
  root.querySelectorAll("iframe").forEach(frame => {
    try { selections.push(frame.contentWindow?.getSelection?.()); } catch {}
  });
  for (const selection of selections) {
    const selected = selection?.toString().trim() || "";
    if (!selected || !selection.anchorNode) continue;
    const anchor = selection.anchorNode;
    const belongsToReader = root.contains(anchor) ||
      (anchor.ownerDocument?.defaultView?.frameElement && root.contains(anchor.ownerDocument.defaultView.frameElement));
    if (belongsToReader) return selected;
  }
  return useCache && lastReaderSelectionBookId === (state.activeBook?.id ?? null)
    ? lastReaderSelection : "";
}
document.addEventListener("selectionchange", rememberReaderSelection);
$("readerContent").addEventListener("pointerup", rememberReaderSelection);
$("readerContent").addEventListener("keyup", rememberReaderSelection);
["copySelectionBtn", "shareSelectionBtn"].forEach(id => {
  $(id).addEventListener("pointerdown", rememberReaderSelection);
  $(id).addEventListener("touchstart", rememberReaderSelection, { passive: true });
});
async function copySelectedText() {
  const selected = getSelectedReaderText();
  if (!selected) { toast("Сначала выделите текст в документе"); return; }
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(selected);
    else throw new Error("Clipboard API unavailable");
    toast("Выделенный текст скопирован — теперь его можно вставить в другое приложение");
  } catch {
    const area = document.createElement("textarea");
    area.value = selected;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch {}
    area.remove();
    toast(ok ? "Выделенный текст скопирован" : "Не удалось скопировать текст. Попробуйте системное меню выделения Android.");
  }
}
async function shareSelectedText() {
  const selected = getSelectedReaderText();
  if (!selected) { toast("Сначала выделите текст в документе"); return; }
  try {
    if (navigator.share) {
      await navigator.share({ title: state.activeBook?.title || "Текст из ©Mirror", text: selected });
    } else {
      await copySelectedText();
      toast("Если меню отправки недоступно, текст уже скопирован — вставьте его в нужное приложение");
    }
  } catch (error) {
    if (error.name !== "AbortError") {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(selected);
          toast("Меню отправки не открылось. Текст скопирован — вставьте его вручную.");
        } else toast("Не удалось открыть меню отправки");
      } catch { toast("Не удалось отправить или скопировать текст"); }
    }
  }
}
async function shareCurrentBook() {
  const book=state.activeBook;
  if(!book){toast("Сначала откройте книгу.");return;}
  try {
    const source=getBookDownloadInfo(book);
    if(!source.data){toast("Не удалось найти исходный файл книги.");return;}
    if(typeof File!=="undefined" && typeof navigator.share==="function"){
      const file=new File([source.data],source.name,{type:source.type||"application/octet-stream"});
      if(typeof navigator.canShare==="function" && navigator.canShare({files:[file]})){
        await navigator.share({title:book.title||source.name,text:"Файл из моей библиотеки ©Mirror",files:[file]});
        return;
      }
    }
    downloadBook(book);
    toast("Меню отправки файлов здесь недоступно. Книга скачана — прикрепите её в Telegram, WhatsApp или другом приложении.");
  } catch(error) {
    if(error?.name==="AbortError")return;
    console.warn("Share book:",error);
    downloadBook(book);
    toast("Не удалось открыть отправку файла. Книга скачана — прикрепите её в нужном приложении.");
  }
}
async function getCurrentPDFPageText() {
  if (!state.pdf) return "";
  const page = await state.pdf.getPage(state.pdfPage);
  const content = await page.getTextContent();
  return content.items.map(item => typeof item.str === "string" ? item.str + (item.hasEOL ? "\\n" : " ") : "")
    .join("").replace(/[ \\t]+/g, " ").trim();
}
async function copyPDFPageText() {
  if (!state.pdf) { toast("Эта команда доступна для PDF"); return; }
  try {
    const text = await getCurrentPDFPageText();
    if (!text) { toast("На странице нет текстового слоя. Если это скан, сначала выполните OCR в Студии документов."); return; }
    await navigator.clipboard.writeText(text);
    toast("Текст страницы PDF скопирован");
  } catch { toast("Не удалось скопировать текст страницы PDF"); }
}
async function sharePDFPageText() {
  if (!state.pdf) { toast("Эта команда доступна для PDF"); return; }
  try {
    const text = await getCurrentPDFPageText();
    if (!text) { toast("На странице нет текстового слоя. Для скана потребуется OCR."); return; }
    if (navigator.share) await navigator.share({title: `${state.activeBook?.title || "PDF"} — страница ${state.pdfPage}`, text});
    else {
      await navigator.clipboard.writeText(text);
      toast("Текст страницы скопирован — вставьте его в нужное приложение");
    }
  } catch (error) {
    if (error.name !== "AbortError") toast("Не удалось поделиться текстом страницы PDF");
  }
}
$("copySelectionBtn").onclick=copySelectedText;
$("shareSelectionBtn").onclick=shareSelectedText;
$("copyPDFPageTextBtn").onclick=copyPDFPageText;
$("sharePDFPageTextBtn").onclick=sharePDFPageText;
$("shareBookBtn").onclick=shareCurrentBook;
$("bookmarkBtn").onclick = async () => {
  if (!state.activeBook) return;
  const mark = {
    id: makeId(), bookId: state.activeBook.id,
    page: state.pdf ? state.pdfPage : state.textPage,
    cfi: state.rendition?.currentLocation()?.start?.cfi || "",
    percent: Number($("readerProgressRange")?.value || 0) / 10,
    label: $("pageStatus")?.textContent || "",
    createdAt: Date.now()
  };
  await put("bookmarks", mark);
  toast("Закладка сохранена");
};

$("chooseFiles").onclick = () => { pendingReaderOpenAfterUpload = false; $("fileInput").click(); };
$("addTopBtn").onclick = () => { pendingReaderOpenAfterUpload = false; $("fileInput").click(); };
$("emptyAddBtn").onclick = () => { pendingReaderOpenAfterUpload = false; $("fileInput").click(); };
$("fileInput").onchange = async event => {
  const files = [...event.target.files];
  const shouldOpenInReader = pendingReaderOpenAfterUpload;
  pendingReaderOpenAfterUpload = false;
  event.target.value = "";
  const addedIds = await importFiles(files);
  if (shouldOpenInReader && addedIds.length) await openBook(addedIds[0]);
};
$("fileInput").addEventListener("cancel", () => { pendingReaderOpenAfterUpload = false; });
$("searchInput").oninput = renderBooks;
$("readerLibraryClose").onclick = () => { readerPickerOpenAfterUpload = false; $("readerLibraryDialog").close(); };
$("readerLibraryDialog").addEventListener("close", () => { readerPickerOpenAfterUpload = false; });
$("readerLibrarySearch").oninput = renderReaderLibraryPicker;
$("libraryShelfBtn").onclick = () => openReaderLibraryPicker("reader");
$("studioShelfBtn").onclick = () => openReaderLibraryPicker("studio");
$("studioChooseFromLibrary").onclick = () => openReaderLibraryPicker("studio");
$("readerLibraryUploadTop").onclick = () => {
  pendingReaderOpenAfterUpload = readerLibraryTarget === "reader" && readerPickerOpenAfterUpload;
  $("readerLibraryDialog").close();
  if (readerLibraryTarget === "studio") $("studioPreviewFile").click();
  else $("fileInput").click();
};
$("readerLibraryUpload").onclick = () => {
  pendingReaderOpenAfterUpload = readerLibraryTarget === "reader" && readerPickerOpenAfterUpload;
  $("readerLibraryDialog").close();
  if (readerLibraryTarget === "studio") $("studioPreviewFile").click();
  else $("fileInput").click();
};
$("readerPickerCards").onclick = () => {
  $("readerPickerCards").classList.add("active"); $("readerPickerList").classList.remove("active");
  $("readerPickerCards").setAttribute("aria-pressed", "true"); $("readerPickerList").setAttribute("aria-pressed", "false");
  renderReaderLibraryPicker();
};
$("readerPickerList").onclick = () => {
  $("readerPickerList").classList.add("active"); $("readerPickerCards").classList.remove("active");
  $("readerPickerList").setAttribute("aria-pressed", "true"); $("readerPickerCards").setAttribute("aria-pressed", "false");
  renderReaderLibraryPicker();
};
$("cardsViewBtn")?.addEventListener("click", () => {
  state.libraryLayout = "cards";
  localStorage.setItem("mirror-library-layout", "cards");
  renderBooks();
});
$("listViewBtn")?.addEventListener("click", () => {
  state.libraryLayout = "list";
  localStorage.setItem("mirror-library-layout", "list");
  renderBooks();
});

function setActiveNav(button) {
  document.querySelectorAll(".nav-item").forEach(item => item.classList.remove("active"));
  button?.classList.add("active");
}
function setHash(view) {
  const next = view === "library" ? "" : "#" + view;
  if (location.hash !== next) history.replaceState(null, "", next || location.pathname + location.search);
}
function showLibraryView() {
  $("documentStudioView")?.classList.add("hidden");
  $("readerView")?.classList.add("hidden");
  $("libraryView")?.classList.remove("hidden");
  setActiveNav($("libraryNavBtn"));
  setHash("library");
  renderBooks();
}
function showReaderHome() {
  if (state.activeBook) {
    $("documentStudioView")?.classList.add("hidden");
    $("libraryView")?.classList.add("hidden");
    $("readerView")?.classList.remove("hidden");
    setActiveNav($("readerNavBtn"));
    setHash("reader");
    return;
  }
  $("documentStudioView")?.classList.add("hidden");
  $("libraryView").classList.add("hidden");
  $("readerView").classList.remove("hidden");
  setActiveNav($("readerNavBtn"));
  setHash("reader");
  $("readerBookTitle").textContent = "Читалка";
  $("readerMeta").textContent = "Ваша постоянная читалка";
  $("readerContent").innerHTML = '<div class="reader-empty-state"><div class="reader-empty-icon">📖</div><h2>Читалка</h2><p>Загрузите книгу с устройства или откройте уже добавленную в библиотеку.</p><div class="reader-empty-actions"><button id="readerChooseDeviceBtn" class="primary" type="button">＋ Загрузить с устройства</button><button id="readerChooseLibraryBtn" class="secondary" type="button">▦ Добавить из библиотеки</button></div></div>';
  $("prevBtn").disabled = true;
  $("nextBtn").disabled = true;
  $("pageStatus").textContent = "Готово к чтению";
  updateReaderProgress(0, "Прогресс чтения");
  $("readerChooseDeviceBtn").onclick = () => { pendingReaderOpenAfterUpload = true; $("fileInput").click(); };
  $("readerChooseLibraryBtn").onclick = () => openReaderLibraryPicker("reader", true);
}
function showStudioView() {
  $("libraryView")?.classList.add("hidden");
  $("readerView")?.classList.add("hidden");
  $("documentStudioView")?.classList.remove("hidden");
  setActiveNav($("openStudioBtn"));
  setHash("studio");
}
$("libraryNavBtn")?.addEventListener("click", showLibraryView);
$("readerNavBtn")?.addEventListener("click", showReaderHome);

document.querySelectorAll(".nav-item[data-filter]").forEach(button => {
  button.onclick = () => {
    showLibraryView();
    setActiveNav(button);
    state.filter = button.dataset.filter;
    renderBooks();
  };
});
const initialView = (location.hash || "").replace("#", "");
if (initialView === "reader") showReaderHome();
else if (initialView === "studio") $("openStudioBtn")?.click();

window.addEventListener("hashchange", () => {
  const view = (location.hash || "").replace("#", "");
  if (view === "reader") showReaderHome();
  else if (view === "studio") showStudioView();
  else showLibraryView();
});

const dropZone = $("dropZone");
["dragenter", "dragover"].forEach(type => dropZone.addEventListener(type, event => {
  event.preventDefault();
  dropZone.classList.add("dragging");
}));
["dragleave", "drop"].forEach(type => dropZone.addEventListener(type, event => {
  event.preventDefault();
  dropZone.classList.remove("dragging");
}));
dropZone.addEventListener("drop", event => importFiles([...event.dataTransfer.files]));
$("themeBtn").onclick=()=>{document.body.classList.toggle("dark");localStorage.setItem("mirror-theme",document.body.classList.contains("dark")?"dark":"light");};
if(localStorage.getItem("mirror-theme")==="dark")document.body.classList.add("dark");
const readerView = $("readerView");
const fullscreenButton = $("fullscreenBtn");
const bookModeButton = $("bookModeBtn");
function setBookMode(enabled) {
  readerView.classList.toggle("book-mode", enabled);
  bookModeButton?.setAttribute("aria-pressed", String(enabled));
  if (bookModeButton) bookModeButton.textContent = enabled ? "📖 Обычный вид" : "📖 Книжный режим";
  localStorage.setItem("mirror-book-mode", enabled ? "on" : "off");
  if (state.rendition) {
    requestAnimationFrame(() => {
      try { state.rendition.resize(); } catch (error) { console.warn("EPUB resize:", error); }
    });
  }
}
if (bookModeButton) {
  setBookMode(localStorage.getItem("mirror-book-mode") === "on");
  bookModeButton.addEventListener("click", () => setBookMode(!readerView.classList.contains("book-mode")));
}
window.addEventListener("resize", () => {
  if (state.rendition) {
    clearTimeout(window.__mirrorEpubResizeTimer);
    window.__mirrorEpubResizeTimer = setTimeout(() => {
      try { state.rendition.resize(); } catch (error) { console.warn("EPUB resize:", error); }
    }, 120);
  }
});
function syncReaderFullscreen() {
  const active = document.fullscreenElement === readerView || readerView.classList.contains("reader-fullscreen-fallback");
  fullscreenButton.textContent = active ? "⤢" : "⛶";
  fullscreenButton.title = active ? "Выйти из полноэкранного режима" : "На весь экран";
  fullscreenButton.setAttribute("aria-label", fullscreenButton.title);
  readerView.classList.toggle("reader-fullscreen", active);
  if(state.rendition)requestAnimationFrame(()=>{try{state.rendition.resize();}catch(error){console.warn("Reader fullscreen resize:",error);}});
}
fullscreenButton.onclick=async()=>{
  try {
    if(document.fullscreenElement === readerView) await document.exitFullscreen();
    else if(readerView.classList.contains("reader-fullscreen-fallback")) readerView.classList.remove("reader-fullscreen-fallback","reader-fullscreen");
    else if(readerView.requestFullscreen) await readerView.requestFullscreen();
    else readerView.classList.add("reader-fullscreen-fallback","reader-fullscreen");
  } catch(e) {
    readerView.classList.add("reader-fullscreen-fallback","reader-fullscreen");
    toast("Включён расширенный режим чтения.");
  }
  syncReaderFullscreen();
};
document.addEventListener("fullscreenchange", syncReaderFullscreen);
document.addEventListener("webkitfullscreenchange",syncReaderFullscreen);
window.addEventListener("orientationchange",()=>{if(readerView.classList.contains("reader-fullscreen"))setTimeout(syncReaderFullscreen,180);});
const readerMenuButton = $("readerMenuBtn");
const readerSettingsMenu = $("readerSettingsMenu");
function closeReaderMenu() {
  readerSettingsMenu.hidden = true;
  readerMenuButton.setAttribute("aria-expanded","false");
}
readerMenuButton.addEventListener("click", event => {
  event.stopPropagation();
  const opening = readerSettingsMenu.hidden;
  readerSettingsMenu.hidden = !opening;
  readerMenuButton.setAttribute("aria-expanded", String(opening));
});
readerSettingsMenu.addEventListener("click", event => {
  if(event.target.closest("button")) closeReaderMenu();
});
document.addEventListener("click", event => {
  if(!event.target.closest(".reader-menu-wrap")) closeReaderMenu();
});
document.addEventListener("keydown", event => {
  if(event.key === "Escape") { closeReaderMenu(); closeReaderActionsMenu(); }
});
$( "readerUploadBtn" ).addEventListener("click", () => { pendingReaderOpenAfterUpload = true; $("fileInput").click(); });
$("readerExitBtn").addEventListener("click", () => $("backBtn").click());
const readerActionsButton = $("readerActionsBtn");
const readerActionsMenu = $("readerActionsMenu");
function closeReaderActionsMenu() {
  readerActionsMenu.hidden = true;
  readerActionsButton.setAttribute("aria-expanded","false");
}
readerActionsButton.addEventListener("click", event => {
  event.stopPropagation();
  const opening = readerActionsMenu.hidden;
  readerActionsMenu.hidden = !opening;
  readerActionsButton.setAttribute("aria-expanded", String(opening));
});
readerActionsMenu.addEventListener("click", event => {
  const item = event.target.closest("[data-reader-action]");
  if (!item) return;
  const action = item.dataset.readerAction;
  closeReaderActionsMenu();
  if (action === "open-device") { pendingReaderOpenAfterUpload = true; $("fileInput").click(); }
  else if (action === "open-library") openReaderLibraryPicker("reader", true);
  else if (action === "library") $("backBtn").click();
  else if (!state.activeBook) toast("Сначала откройте книгу.");
  else if (action === "details") { showDetails(state.activeBook); $("detailsDialog").showModal(); }
  else if (action === "download") downloadBook(state.activeBook);
  else if (action === "share") shareCurrentBook();
  else if (action === "bookmark") $("bookmarkBtn").click();
});
document.addEventListener("click", event => {
  if(!event.target.closest(".reader-actions-wrap")) closeReaderActionsMenu();
});
let touchX=0,touchY=0;$("readerContent").addEventListener("touchstart",e=>{touchX=e.changedTouches[0].clientX;touchY=e.changedTouches[0].clientY;},{passive:true});$("readerContent").addEventListener("touchend",e=>{const dx=e.changedTouches[0].clientX-touchX,dy=e.changedTouches[0].clientY-touchY;if(Math.abs(dx)>55&&Math.abs(dx)>Math.abs(dy)*1.25){if(dx<0)$("nextBtn").click();else $("prevBtn").click();}},{passive:true});

if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./service-worker.js").catch(console.warn);
  });
}
refresh().catch(error => {
  console.error(error);
  toast("Браузер не разрешил локальное хранилище");
});


// Озвучивание книг средствами синтеза речи браузера (Web Speech API).
const tts = { utterance: null, voices: [], active: false, queue: [], token: 0 };
const ttsVoiceSelect = $("ttsVoice");
const ttsPlayButton = $("ttsPlayBtn");
const ttsPauseButton = $("ttsPauseBtn");
const ttsStopButton = $("ttsStopBtn");
const ttsRateSelect = $("ttsRate");
if (ttsRateSelect) {
  const savedRate = localStorage.getItem("mirror-tts-rate");
  if (savedRate && [...ttsRateSelect.options].some(option => option.value === savedRate)) ttsRateSelect.value = savedRate;
  ttsRateSelect.addEventListener("change", () => localStorage.setItem("mirror-tts-rate", ttsRateSelect.value));
}
ttsVoiceSelect?.addEventListener("change", () => localStorage.setItem("mirror-tts-voice", ttsVoiceSelect.value));

function loadTTSVoices() {
  if (!("speechSynthesis" in window) || !ttsVoiceSelect) return;
  tts.voices = window.speechSynthesis.getVoices() || [];
  const previous = localStorage.getItem("mirror-tts-voice") || ttsVoiceSelect.value;
  ttsVoiceSelect.replaceChildren(new Option("Автоматический голос", ""));
  tts.voices.forEach(voice => {
    const option = new Option(`${voice.name} — ${voice.lang}`, voice.voiceURI);
    ttsVoiceSelect.add(option);
  });
  if (previous && tts.voices.some(voice => voice.voiceURI === previous)) ttsVoiceSelect.value = previous;
  const status=$("ttsStatus");
  if(status)status.textContent=tts.voices.length?("Голоса доступны: "+tts.voices.length):"Системные голоса не обнаружены";
}
if ("speechSynthesis" in window) {
  loadTTSVoices();
  window.speechSynthesis.addEventListener?.("voiceschanged", loadTTSVoices);
  // Совместимость с браузерами, где voiceschanged поддерживается как свойство.
  window.speechSynthesis.onvoiceschanged = loadTTSVoices;
} else if (ttsPlayButton) {
  ttsPlayButton.disabled = true;
  ttsPlayButton.title = "Озвучивание не поддерживается этим браузером";
}

async function getCurrentSpeechText() {
  if (!state.activeBook) return "";
  const book=state.activeBook,decode=()=>decodeText(book.data||new ArrayBuffer(0));
  // Read the whole book/document instead of only the visible page.
  if(book.ext==="fb2"){
    const parsed=new DOMParser().parseFromString(decodeFB2(book.data||new ArrayBuffer(0)),"application/xml");
    return parsed.querySelector("body")?.textContent?.replace(/\s+/g," ").trim()||"";
  }
  if(book.ext==="txt") return decode().replace(/\s+/g," ").trim();
  if(["html","htm"].includes(book.ext)){
    const doc=new DOMParser().parseFromString(decode(),"text/html");
    doc.querySelectorAll("script,style,iframe,svg").forEach(node=>node.remove());
    return doc.body?.innerText||doc.body?.textContent||"";
  }
  if(book.ext==="pdf"&&state.pdf){
    const pages=[];
    for(let n=1;n<=state.pdf.numPages;n++){
      const page=await state.pdf.getPage(n),textContent=await page.getTextContent();
      const pageText=textContent.items.map(item=>typeof item.str==="string"?item.str+(item.hasEOL?"\n":" "):"").join("").replace(/[ \t]+/g," ").trim();
      if(pageText)pages.push(pageText);
    }
    return pages.join("\n\n");
  }
  if(state.epubText)return state.epubText;
  if(state.epub){
    try{
      const spine=state.epub.spine?.items||[],sections=[];
      for(const item of spine){
        try{
          const doc=await item.load(state.epub.load.bind(state.epub));
          const text=doc?.body?.innerText||doc?.body?.textContent||"";
          if(text.trim())sections.push(text.trim());
          item.unload?.();
        }catch(error){console.warn("EPUB chapter speech:",error);}
      }
      if(sections.length)return sections.join("\n\n");
    }catch(error){console.warn("EPUB speech extraction:",error);}
  }
  return $("readerContent")?.innerText?.trim()||$("readerContent")?.textContent?.trim()||"";
}
function splitSpeechText(text, maxLength = 1300) {
  const chunks = [];
  let remaining = text.replace(/\s+/g, " ").trim();
  while (remaining.length) {
    if (remaining.length <= maxLength) { chunks.push(remaining); break; }
    let cut = remaining.lastIndexOf(". ", maxLength);
    if (cut < maxLength * 0.55) cut = remaining.lastIndexOf(" ", maxLength);
    if (cut < 1) cut = maxLength;
    chunks.push(remaining.slice(0, cut + (remaining[cut] === "." ? 1 : 0)).trim());
    remaining = remaining.slice(cut + (remaining[cut] === "." ? 1 : 0)).trim();
  }
  return chunks;
}

function speakNextChunk(token) {
  if (token !== tts.token || !tts.queue.length) {
    if (token === tts.token) { tts.utterance = null; tts.active=false; updateTTSButtons(); }
    return;
  }
  const text = tts.queue.shift();
  const utterance = new SpeechSynthesisUtterance(text);
  const selectedVoice = ttsVoiceSelect?.value;
  const voice = tts.voices.find(item => item.voiceURI === selectedVoice);
  if (selectedVoice && voice) {
    utterance.voice = voice;
    utterance.lang = voice.lang || "ru-RU";
  } else {
    utterance.lang = /[А-Яа-яЁё]/.test(text) ? "ru-RU" : "en-US";
  }
  utterance.rate = Number($("ttsRate")?.value || 0.9);
  utterance.pitch = Math.max(0.5, Math.min(2, Number(localStorage.getItem("mirror-tts-pitch") || 1)));
  utterance.onstart = () => { tts.active=true; updateTTSButtons(); };
  utterance.onend = () => {
    if (token === tts.token) { tts.active=false; speakNextChunk(token); }
  };
  utterance.onerror = event => {
    if (token !== tts.token || event.error === "canceled" || event.error === "interrupted") return;
    tts.queue = [];
    tts.active=false;
    updateTTSButtons();
    toast("Озвучивание остановилось (" + event.error + "). Проверьте голос/движок синтеза в настройках устройства.");
  };
  tts.utterance = utterance;
  try { window.speechSynthesis.resume(); window.speechSynthesis.speak(utterance); }
  catch(error){console.error("Speech synthesis:",error);tts.queue=[];toast("Движок озвучивания не запустился.");}
  updateTTSButtons();
}
function updateTTSButtons() {
  if (!ttsPlayButton) return;
  const speaking = window.speechSynthesis?.speaking || false;
  const paused = window.speechSynthesis?.paused || false;
  const hasQueue = tts.queue?.length > 0;
  ttsPauseButton.disabled = !speaking && !paused && !hasQueue;
  ttsStopButton.disabled = !speaking && !paused && !hasQueue;
  ttsPauseButton.textContent = paused ? "▶ Продолжить" : "Ⅱ Пауза";
  ttsPlayButton.textContent = (speaking || hasQueue) && !paused ? "🔊 Читает…" : "🔊 Читать";
  const status=$("ttsStatus");
  if(status)status.textContent=paused?"Пауза":speaking?"Идёт озвучивание":tts.voices.length?"Голос готов":"Нет списка голосов";
}
function stopBookSpeech() {
  if (!("speechSynthesis" in window)) return;
  tts.token++;
  tts.active=false;
  tts.queue = [];
  window.speechSynthesis.cancel();
  tts.utterance = null;
  updateTTSButtons();
}
async function startBookSpeech() {
  if (!("speechSynthesis" in window)) {
    toast("В этом браузере нет Web Speech API. Попробуйте Chrome на Android и проверьте установленный движок синтеза речи.");
    return;
  }
  if (!state.activeBook) { toast("Сначала откройте книгу."); return; }
  stopBookSpeech();
  const playToken=tts.token;
  // Prime mobile engines directly during the user's tap.
  try {
    const unlock=new SpeechSynthesisUtterance(" ");
    unlock.volume=0;unlock.lang="ru-RU";
    window.speechSynthesis.speak(unlock);
    window.speechSynthesis.resume();
  } catch(e){console.warn("Speech unlock:",e);}
  let text="";
  try { text=await getCurrentSpeechText(); }
  catch(error){console.error("Не удалось извлечь текст для озвучивания:",error);toast("Не удалось извлечь текст из документа.");return;}
  if(playToken!==tts.token)return;
  text=String(text||"").replace(/\s+/g," ").trim();
  if(!text){
    toast(state.activeBook.ext==="pdf"?"В PDF не найден текстовый слой. Для сканированных страниц сначала запустите OCR.":"Не удалось получить текст этой книги для озвучивания.");
    stopBookSpeech();return;
  }
  window.speechSynthesis.cancel();
  tts.queue=splitSpeechText(text,1200);
  if(!tts.voices.length)loadTTSVoices();
  window.speechSynthesis.resume();
  speakNextChunk(playToken);
}
ttsPlayButton?.addEventListener("click", startBookSpeech);
ttsPauseButton?.addEventListener("click", () => {
  if (!("speechSynthesis" in window)) return;
  if (window.speechSynthesis.paused) window.speechSynthesis.resume();
  else window.speechSynthesis.pause();
  updateTTSButtons();
});
ttsStopButton?.addEventListener("click", stopBookSpeech);
$("backBtn")?.addEventListener("click", stopBookSpeech);
window.addEventListener("beforeunload", stopBookSpeech);
async function openPDFFormEditor(){
  if(!state.pdf||!state.activeBook)return;
  try{
    await loadGlobalScript(()=>!!window.PDFLib?.PDFDocument,"https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js","редактор PDF-форм");
    const doc=await window.PDFLib.PDFDocument.load(state.activeBook.data.slice(0)),form=doc.getForm(),fields=form.getFields();
    let panel=$("pdfFormPanel");if(!panel){panel=document.createElement("section");panel.id="pdfFormPanel";panel.className="pdf-form-panel";$("readerMeta").append(panel);}
    panel.replaceChildren();
    const title=document.createElement("h3");title.textContent="Интерактивные поля PDF";panel.append(title);
    if(!fields.length){const info=document.createElement("p");info.textContent="В этом документе не обнаружены интерактивные поля формы. Для подписи можно использовать инструмент «Перо» или добавить изображение подписи.";panel.append(info);panel.classList.remove("hidden");return;}
    const formValues=state.pdfFormValues||{},rows=[];
    fields.forEach(field=>{
      const name=field.getName(),type=field.constructor?.name||"Field",row=document.createElement("label");row.className="pdf-form-field";
      const label=document.createElement("span");label.textContent=name+" · "+type;row.append(label);
      let control,kind="text",value=formValues[name];
      if(field instanceof window.PDFLib.PDFTextField){
        control=document.createElement("textarea");control.rows=2;kind="text";if(value===undefined)value=field.getText()||"";
      }else if(field instanceof window.PDFLib.PDFCheckBox){
        control=document.createElement("input");control.type="checkbox";kind="checkbox";if(value===undefined)value=field.isChecked();
      }else if(field instanceof window.PDFLib.PDFRadioGroup){
        control=document.createElement("select");kind="radio";const options=field.getOptions();options.forEach(opt=>control.append(new Option(opt,opt)));if(value===undefined)value=field.getSelected()||"";
      }else if(field instanceof window.PDFLib.PDFDropdown||field instanceof window.PDFLib.PDFOptionList){
        control=document.createElement("select");kind=field instanceof window.PDFLib.PDFOptionList?"list":"dropdown";const opts=field.getOptions();if(kind==="list")control.multiple=!!field.isMultiselect?.();opts.forEach(opt=>control.append(new Option(opt,opt)));if(value===undefined)value=field.getSelected?.()||"";
      }else{
        const note=document.createElement("small");note.textContent="Тип поля не поддерживается для редактирования в этой панели.";row.append(note);panel.append(row);return;
      }
      control.dataset.fieldName=name;control.dataset.fieldKind=kind;
      if(kind==="checkbox")control.checked=!!value;
      else if(kind==="list"&&Array.isArray(value)){[...control.options].forEach(option=>option.selected=value.includes(option.value));}
      else if(value!==undefined)control.value=String(value);
      row.append(control);panel.append(row);rows.push(control);
    });
    const actions=document.createElement("div");actions.className="pdf-form-actions";
    const apply=document.createElement("button");apply.type="button";apply.className="primary";apply.textContent="Сохранить значения формы";
    apply.onclick=async()=>{
      const values={};
      rows.forEach(control=>{
        const name=control.dataset.fieldName,kind=control.dataset.fieldKind;
        values[name]=kind==="checkbox"?control.checked:kind==="list"?[...control.selectedOptions].map(option=>option.value):control.value;
      });
      state.pdfFormValues=values;state.activeBook.pdfFormValues=values;
      await put("books",state.activeBook);toast("Значения формы сохранены локально. При экспорте будут перенесены в PDF.");
    };
    const close=document.createElement("button");close.type="button";close.className="secondary";close.textContent="Скрыть";close.onclick=()=>panel.classList.add("hidden");
    actions.append(apply,close);panel.append(actions);panel.classList.remove("hidden");
  }catch(error){console.error("PDF form editor:",error);toast("Не удалось открыть PDF-форму: "+error.message);}
}

function openPDFSignaturePad(){
  if(!state.pdfOverlay||!state.activeBook){toast("Сначала откройте PDF.");return;}
  let panel=$("pdfSignaturePanel");
  if(!panel){
    panel=document.createElement("section");panel.id="pdfSignaturePanel";panel.className="pdf-signature-panel";
    const heading=document.createElement("h3");heading.textContent="Рукописная подпись";
    const instruction=document.createElement("p");instruction.textContent="Нарисуйте подпись пальцем или мышью. Затем добавьте её на текущую страницу — подпись можно будет перемещать и менять размер.";
    const canvas=document.createElement("canvas");canvas.id="pdfSignatureCanvas";canvas.width=900;canvas.height=280;
    canvas.className="pdf-signature-canvas";
    const actions=document.createElement("div");actions.className="pdf-form-actions";
    const clear=document.createElement("button");clear.type="button";clear.className="secondary";clear.textContent="Очистить";clear.onclick=()=>canvas.getContext("2d").clearRect(0,0,canvas.width,canvas.height);
    const place=document.createElement("button");place.type="button";place.className="primary";place.textContent="Вставить на страницу";
    place.onclick=async()=>{
      const signature=canvas.toDataURL("image/png");
      const blank=document.createElement("canvas");blank.width=canvas.width;blank.height=canvas.height;
      if(canvas.toDataURL()===blank.toDataURL()){toast("Сначала нарисуйте подпись.");return;}
      const image=new Image();image.src=signature;
      await new Promise(resolve=>image.onload=resolve);
      const ratio=image.width/image.height;let w=.38,h=w/ratio;if(h>.18){h=.18;w=h*ratio;}
      const list=state.pdfImageObjects[state.pdfPage]||(state.pdfImageObjects[state.pdfPage]=[]);
      list.push({id:makeId(),src:signature,x:.31,y:.72,w,h});
      state.activeBook.pdfImageObjects=state.pdfImageObjects;await put("books",state.activeBook);
      renderPDFImageObjects();panel.classList.add("hidden");toast("Подпись вставлена. Переместите её в нужное место и измените размер.");
    };
    const close=document.createElement("button");close.type="button";close.className="secondary";close.textContent="Закрыть";close.onclick=()=>panel.classList.add("hidden");
    actions.append(clear,place,close);panel.append(heading,instruction,canvas,actions);$("readerMeta").append(panel);
    let drawing=false,last=null;
    const point=e=>{const r=canvas.getBoundingClientRect();return{x:(e.clientX-r.left)*canvas.width/r.width,y:(e.clientY-r.top)*canvas.height/r.height};};
    canvas.onpointerdown=e=>{e.preventDefault();drawing=true;last=point(e);canvas.setPointerCapture(e.pointerId);};
    canvas.onpointermove=e=>{if(!drawing)return;const p=point(e),ctx=canvas.getContext("2d");ctx.strokeStyle="#171717";ctx.lineWidth=6;ctx.lineCap="round";ctx.lineJoin="round";ctx.beginPath();ctx.moveTo(last.x,last.y);ctx.lineTo(p.x,p.y);ctx.stroke();last=p;};
    const finish=()=>{drawing=false;last=null;};canvas.onpointerup=finish;canvas.onpointercancel=finish;
  }
  panel.classList.remove("hidden");
}

