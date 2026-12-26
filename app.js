/* PDF Редактор — веб-версия (pdf.js + pdf-lib, правки не покидают браузер) */
(function () {
  "use strict";

  pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdf.worker.min.js";

  const $ = (id) => document.getElementById(id);

  const els = {
    btnOpen: $("btnOpen"), btnSave: $("btnSave"),
    btnPencil: $("btnPencil"), btnEraser: $("btnEraser"),
    btnImage: $("btnImage"), btnMove: $("btnMove"), btnSelect: $("btnSelect"),
    btnDelete: $("btnDelete"),
    btnUndo: $("btnUndo"),
    btnColor: $("btnColor"), colorInput: $("colorInput"),
    widthRange: $("widthRange"), widthValue: $("widthValue"),
    btnPrev: $("btnPrev"), btnNext: $("btnNext"), pageLabel: $("pageLabel"),
    btnZoomOut: $("btnZoomOut"), btnZoomIn: $("btnZoomIn"), zoomLabel: $("zoomLabel"),
    status: $("status"), viewer: $("viewer"), placeholder: $("placeholder"),
    pageWrap: $("pageWrap"), pageCanvas: $("pageCanvas"), overlayCanvas: $("overlayCanvas"),
    pdfInput: $("pdfInput"), imageInput: $("imageInput"),
  };

  const state = {
    doc: null,
    pdfBytes: null,
    fileName: "document.pdf",
    pageNum: 0,
    numPages: 0,
    zoom: 1.5,
    minZoom: 0.5, maxZoom: 4.0,
    mode: "pencil",
    color: "#ff0000",
    width: 3,
    busy: false,
    // Правки по страницам: индекс -> { strokes, erasers, stickers }
    edits: new Map(),
    // Сквозной номер правки: правки рисуются по порядку их создания
    orderNext: 0,
    undoStack: [],
    maxUndo: 100,
    // Текущее действие
    curStroke: null,
    curEraser: null,
    dragSticker: null,
    dragOffset: null,
    resizeSticker: null,
    resizeStart: null,
    baseW: 0, baseH: 0,
    // Контур кисти под курсором: [x, y] в координатах страницы
    hover: null,
    // Выделение рамкой: { x1, y1, x2, y2 } в координатах страницы
    selection: null,
    selectDrag: null,
    selectCur: null,
  };

  function setStatus(text, isError) {
    els.status.textContent = text || "";
    els.status.classList.toggle("error", !!isError);
  }

  function pageEdits(idx) {
    let ed = state.edits.get(idx);
    if (!ed) {
      ed = { strokes: [], erasers: [], stickers: [] };
      state.edits.set(idx, ed);
    }
    return ed;
  }

  function hasEdits(ed) {
    return ed && (ed.strokes.length || ed.erasers.length || ed.stickers.length);
  }

  // ---------- Отмена ----------

  function cloneEdits(ed) {
    if (!ed) return { strokes: [], erasers: [], stickers: [] };
    return {
      strokes: ed.strokes.map((s) => ({ pts: s.pts.map((p) => [p[0], p[1]]), color: s.color, width: s.width, o: s.o })),
      erasers: ed.erasers.map((e) => ({ pts: e.pts.map((p) => [p[0], p[1]]), width: e.width, o: e.o })),
      stickers: ed.stickers.map((s) => ({ ...s })),
    };
  }

  function pushUndo() {
    if (state.undoStack.length >= state.maxUndo) state.undoStack.shift();
    state.undoStack.push({ page: state.pageNum, edits: cloneEdits(state.edits.get(state.pageNum)) });
    updateButtons();
  }

  async function undo() {
    if (state.busy || !state.doc || !state.undoStack.length) return;
    const entry = state.undoStack.pop();
    state.selection = null;
    state.selectDrag = null;
    state.edits.set(entry.page, entry.edits);
    if (entry.page !== state.pageNum) {
      state.pageNum = entry.page;
      await renderPage();
    } else {
      drawOverlay();
    }
    updatePageLabel();
    updateButtons();
    setStatus("Действие отменено.");
  }

  // ---------- Кнопки ----------

  function selectionHasItems() {
    if (!state.selection) return false;
    const ed = state.edits.get(state.pageNum);
    if (!ed) return false;
    const r = state.selection;
    return ed.strokes.some((s) => strokeInRect(s, r)) ||
      ed.erasers.some((e) => strokeInRect(e, r)) ||
      ed.stickers.some((s) => stickerInRect(s, r));
  }

  function updateButtons() {
    const hasDoc = !!state.doc;
    els.btnSave.disabled = !hasDoc || state.busy;
    els.btnImage.disabled = !hasDoc || state.busy;
    els.btnUndo.disabled = !hasDoc || state.busy || !state.undoStack.length;
    els.btnDelete.disabled = !hasDoc || state.busy || state.mode !== "select" || !selectionHasItems();
    els.btnPrev.disabled = !hasDoc || state.pageNum <= 0;
    els.btnNext.disabled = !hasDoc || state.pageNum >= state.numPages - 1;
    els.btnZoomOut.disabled = !hasDoc || state.zoom <= state.minZoom + 1e-6;
    els.btnZoomIn.disabled = !hasDoc || state.zoom >= state.maxZoom - 1e-6;
  }

  function updatePageLabel() {
    els.pageLabel.textContent = `Стр: ${state.doc ? state.pageNum + 1 : 0}/${state.numPages}`;
    els.zoomLabel.textContent = `Масштаб: ${Math.round(state.zoom * 100)}%`;
  }

  function setMode(mode) {
    state.mode = mode;
    state.selection = null;
    state.selectDrag = null;
    state.selectCur = null;
    if (mode !== "pencil" && mode !== "eraser") state.hover = null;
    els.btnPencil.classList.toggle("active", mode === "pencil");
    els.btnEraser.classList.toggle("active", mode === "eraser");
    els.btnMove.classList.toggle("active", mode === "move");
    els.btnSelect.classList.toggle("active", mode === "select");
    // В режимах рисования системный курсор скрыт, вместо него рисуется контур кисти
    els.overlayCanvas.style.cursor = mode === "move" ? "move" : (mode === "select" ? "crosshair" : "none");
    updateButtons();
    if (state.doc) drawOverlay();
  }

  // ---------- Отрисовка ----------

  async function renderPage() {
    if (!state.doc) return;
    const page = await state.doc.getPage(state.pageNum + 1);
    const vp1 = page.getViewport({ scale: 1 });
    state.baseW = vp1.width;
    state.baseH = vp1.height;
    const dpr = window.devicePixelRatio || 1;
    const vp = page.getViewport({ scale: state.zoom * dpr });

    const pc = els.pageCanvas;
    pc.width = Math.max(1, Math.round(vp.width));
    pc.height = Math.max(1, Math.round(vp.height));
    const oc = els.overlayCanvas;
    oc.width = pc.width;
    oc.height = pc.height;

    const cssW = Math.round(state.baseW * state.zoom);
    const cssH = Math.round(state.baseH * state.zoom);
    els.pageWrap.style.width = cssW + "px";
    els.pageWrap.style.height = cssH + "px";
    for (const c of [pc, oc]) {
      c.style.width = cssW + "px";
      c.style.height = cssH + "px";
    }

    els.placeholder.hidden = true;
    els.pageWrap.hidden = false;
    updatePageLabel();
    updateButtons();

    const ctx = pc.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, pc.width, pc.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    drawOverlay();
  }

  function drawPath(ctx, pts, scale) {
    if (!pts.length) return;
    if (pts.length === 1) {
      const [x, y] = pts[0];
      ctx.beginPath();
      ctx.arc(x * scale, y * scale, ctx.lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(pts[0][0] * scale, pts[0][1] * scale);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0] * scale, pts[i][1] * scale);
      ctx.stroke();
    }
  }

  function drawSticker(ctx, scale, st) {
    ctx.drawImage(st.img, st.x * scale, st.y * scale, st.w * scale, st.h * scale);
  }

  // Все правки страницы в порядке создания: старый ластик не стирает то, что нарисовано позже
  function orderedEdits(ed) {
    const items = [];
    for (const s of ed.stickers) items.push({ o: s.o || 0, kind: 0, it: s });
    for (const s of ed.strokes) items.push({ o: s.o || 0, kind: 1, it: s });
    for (const e of ed.erasers) items.push({ o: e.o || 0, kind: 2, it: e });
    items.sort((a, b) => a.o - b.o);
    return items;
  }

  function drawEdits(ctx, scale, ed) {
    // scale: пикселей на единицу viewport (scale 1)
    for (const item of orderedEdits(ed)) {
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      if (item.kind === 0) {
        drawSticker(ctx, scale, item.it);
      } else if (item.kind === 1) {
        const st = item.it;
        ctx.strokeStyle = st.color;
        ctx.fillStyle = st.color;
        ctx.lineWidth = Math.max(1, st.width * scale);
        drawPath(ctx, st.pts, scale);
      } else {
        // Ластик стирает только правки, созданные до него
        const e = item.it;
        ctx.globalCompositeOperation = "destination-out";
        ctx.strokeStyle = "#000";
        ctx.fillStyle = "#000";
        ctx.lineWidth = Math.max(1, e.width * scale);
        drawPath(ctx, e.pts, scale);
      }
      ctx.restore();
    }
  }

  function normRect(a, b) {
    return {
      x1: Math.min(a.x, b.x), y1: Math.min(a.y, b.y),
      x2: Math.max(a.x, b.x), y2: Math.max(a.y, b.y),
    };
  }

  function strokeInRect(st, r) {
    for (const p of st.pts) {
      if (p[0] >= r.x1 && p[0] <= r.x2 && p[1] >= r.y1 && p[1] <= r.y2) return true;
    }
    return false;
  }

  function stickerInRect(st, r) {
    return st.x < r.x2 && st.x + st.w > r.x1 && st.y < r.y2 && st.y + st.h > r.y1;
  }

  function drawHoverRing(ctx) {
    if (!state.doc || !state.hover) return;
    if (state.mode !== "pencil" && state.mode !== "eraser") return;
    const dpr = window.devicePixelRatio || 1;
    const scale = state.zoom * dpr;
    const cx = state.hover[0] * scale;
    const cy = state.hover[1] * scale;
    const size = state.mode === "eraser" ? Math.max(12, state.width * 3) : state.width;
    const radius = Math.max(1.5, (size / 2) * dpr);
    ctx.save();
    // Тёмное кольцо, чтобы контур был виден на светлом фоне
    ctx.beginPath();
    ctx.arc(cx, cy, radius + 1.5 * dpr, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(0, 0, 0, 0.75)";
    ctx.lineWidth = 2 * dpr;
    ctx.stroke();
    // Светлое кольцо, чтобы контур был виден на тёмном фоне
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.strokeStyle = state.mode === "eraser" ? "#ffcc00" : state.color;
    ctx.lineWidth = Math.max(1, 1.5 * dpr);
    ctx.setLineDash([4 * dpr, 3 * dpr]);
    ctx.stroke();
    ctx.restore();
  }

  function drawOverlay() {
    const oc = els.overlayCanvas;
    const ctx = oc.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, oc.width, oc.height);
    if (!state.doc) return;
    const dpr = window.devicePixelRatio || 1;
    const scale = state.zoom * dpr;
    const ed = state.edits.get(state.pageNum);
    if (ed) drawEdits(ctx, scale, ed);

    if (state.mode === "move" && ed && ed.stickers.length) {
      const hs = 6 * dpr;
      for (const st of ed.stickers) {
        const hx = (st.x + st.w) * scale;
        const hy = (st.y + st.h) * scale;
        ctx.fillStyle = "#ffffff";
        ctx.strokeStyle = "#0066ff";
        ctx.lineWidth = 2 * dpr;
        ctx.fillRect(hx - hs, hy - hs, hs * 2, hs * 2);
        ctx.strokeRect(hx - hs, hy - hs, hs * 2, hs * 2);
      }
    }

    // Рамка выделения
    if (state.mode === "select") {
      let sel = state.selection;
      if (state.selectDrag && state.selectCur) sel = normRect(state.selectDrag, state.selectCur);
      if (sel) {
        const x = sel.x1 * scale, y = sel.y1 * scale;
        const w = Math.max(1, (sel.x2 - sel.x1) * scale);
        const h = Math.max(1, (sel.y2 - sel.y1) * scale);
        ctx.save();
        ctx.fillStyle = "rgba(59, 130, 246, 0.12)";
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = "#0066ff";
        ctx.lineWidth = Math.max(1, 1.5 * dpr);
        ctx.setLineDash([6 * dpr, 4 * dpr]);
        ctx.strokeRect(x, y, w, h);
        ctx.restore();
      }
    }

    drawHoverRing(ctx);
  }

  // ---------- Открытие файла ----------

  async function openPdfFile(file) {
    if (!file) return;
    setStatus("Открываю файл…");
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const task = pdfjsLib.getDocument({ data: bytes.slice() });
      task.onPassword = (updatePassword, reason) => {
        const pwd = window.prompt(reason === 1 ? "Введите пароль для PDF:" : "Неверный пароль. Введите пароль ещё раз:");
        if (pwd === null) task.destroy();
        else updatePassword(pwd);
      };
      const doc = await task.promise;
      state.doc = doc;
      state.pdfBytes = bytes;
      state.fileName = file.name || "document.pdf";
      state.pageNum = 0;
      state.numPages = doc.numPages;
      state.edits = new Map();
      state.undoStack = [];
      state.orderNext = 0;
      state.selection = null;
      state.selectDrag = null;
      state.selectCur = null;
      state.hover = null;
      await renderPage();
      updateButtons();
      setStatus(`Открыт файл: ${state.fileName} (страниц: ${doc.numPages})`);
      els.viewer.scrollTop = 0;
      els.viewer.scrollLeft = 0;
    } catch (e) {
      console.error(e);
      setStatus("Не удалось открыть файл: " + (e && e.message ? e.message : e), true);
    }
  }

  // ---------- Мышь / касание ----------

  function toPageCoords(ev) {
    const r = els.overlayCanvas.getBoundingClientRect();
    return [(ev.clientX - r.left) / state.zoom, (ev.clientY - r.top) / state.zoom];
  }

  function onPointerDown(ev) {
    if (!state.doc || state.busy || ev.button > 0) return;
    ev.preventDefault();
    try { els.overlayCanvas.setPointerCapture(ev.pointerId); } catch (_) { /* синтетические события */ }
    const [x, y] = toPageCoords(ev);

    if (state.mode === "pencil") {
      state.hover = [x, y];
      pushUndo();
      state.curStroke = { pts: [[x, y]], color: state.color, width: state.width / state.zoom, o: state.orderNext++ };
    } else if (state.mode === "eraser") {
      state.hover = [x, y];
      pushUndo();
      state.curEraser = { pts: [[x, y]], width: Math.max(12, state.width * 3) / state.zoom, o: state.orderNext++ };
    } else if (state.mode === "select") {
      state.selection = null;
      state.selectDrag = { x, y };
      state.selectCur = { x, y };
      drawOverlay();
      updateButtons();
    } else if (state.mode === "move") {
      const ed = pageEdits(state.pageNum);
      const tol = 12 / state.zoom;
      for (let i = ed.stickers.length - 1; i >= 0; i--) {
        const st = ed.stickers[i];
        if (Math.abs(x - (st.x + st.w)) <= tol && Math.abs(y - (st.y + st.h)) <= tol) {
          pushUndo();
          state.resizeSticker = st;
          state.resizeStart = { x: st.x, y: st.y, aspect: st.w / st.h, ew: ev, pw: ev.pointerId };
          state.resizeBase = st.img;
          return;
        }
        if (x >= st.x && x < st.x + st.w && y >= st.y && y < st.y + st.h) {
          pushUndo();
          state.dragSticker = st;
          state.dragOffset = [x - st.x, y - st.y];
          return;
        }
      }
    }
  }

  function onPointerMove(ev) {
    if (!state.doc || state.busy) return;
    const [x, y] = toPageCoords(ev);

    if (state.mode === "pencil" || state.mode === "eraser") {
      state.hover = [x, y];
    }

    if (state.mode === "pencil" && state.curStroke) {
      const s = state.curStroke;
      const last = s.pts[s.pts.length - 1];
      s.pts.push([x, y]);
      // быстрая дорисовка отрезка на слое
      const oc = els.overlayCanvas;
      const ctx = oc.getContext("2d");
      const dpr = window.devicePixelRatio || 1;
      const scale = state.zoom * dpr;
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = Math.max(1, s.width * scale);
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(last[0] * scale, last[1] * scale);
      ctx.lineTo(x * scale, y * scale);
      ctx.stroke();
      ctx.restore();
      drawHoverRing(ctx);
    } else if ((state.mode === "pencil" || state.mode === "eraser") && !state.curStroke && !state.curEraser) {
      drawOverlay();
    } else if (state.mode === "select" && state.selectDrag) {
      state.selectCur = { x, y };
      drawOverlay();
    } else if (state.mode === "eraser" && state.curEraser) {
      const e = state.curEraser;
      const last = e.pts[e.pts.length - 1];
      e.pts.push([x, y]);
      drawOverlay();
    } else if (state.mode === "move" && state.resizeSticker) {
      const st = state.resizeSticker;
      const tol = 24;
      let newW = Math.max(tol, x - state.resizeStart.x);
      let newH = newW / state.resizeStart.aspect;
      if (state.resizeStart.y + newH > state.baseH) {
        newH = Math.max(tol, state.baseH - state.resizeStart.y);
        newW = newH * state.resizeStart.aspect;
      }
      if (state.resizeStart.x + newW > state.baseW) {
        newW = Math.max(tol, state.baseW - state.resizeStart.x);
        newH = newW / state.resizeStart.aspect;
      }
      st.w = newW;
      st.h = newH;
      drawOverlay();
    } else if (state.mode === "move" && state.dragSticker) {
      const st = state.dragSticker;
      st.x = x - state.dragOffset[0];
      st.y = y - state.dragOffset[1];
      drawOverlay();
    }
  }

  function onPointerUp(ev) {
    if (state.mode === "pencil" && state.curStroke) {
      pageEdits(state.pageNum).strokes.push(state.curStroke);
      state.curStroke = null;
      drawOverlay();
    } else if (state.mode === "eraser" && state.curEraser) {
      pageEdits(state.pageNum).erasers.push(state.curEraser);
      state.curEraser = null;
      drawOverlay();
    } else if (state.mode === "select" && state.selectDrag) {
      const [x, y] = toPageCoords(ev);
      const r = normRect(state.selectDrag, { x, y });
      state.selectDrag = null;
      state.selectCur = null;
      // Совсем маленькая рамка (щелчок) сбрасывает выделение
      if ((r.x2 - r.x1) * state.zoom < 4 && (r.y2 - r.y1) * state.zoom < 4) {
        state.selection = null;
        setStatus("Рамка выделения сброшена.");
      } else {
        state.selection = r;
        const ed = state.edits.get(state.pageNum);
        const ns = ed ? ed.strokes.filter((s) => strokeInRect(s, r)).length : 0;
        const ne = ed ? ed.erasers.filter((e) => strokeInRect(e, r)).length : 0;
        const ni = ed ? ed.stickers.filter((s) => stickerInRect(s, r)).length : 0;
        setStatus(`Выделено: штрихов ${ns}, стираний ${ne}, рисунков ${ni}. Нажмите Delete или «Удалить выделенное».`);
      }
      drawOverlay();
      updateButtons();
    }
    state.dragSticker = null;
    state.resizeSticker = null;
    updateButtons();
  }

  function deleteSelected() {
    if (!state.doc || state.busy || state.mode !== "select" || !state.selection) return;
    const r = state.selection;
    const ed = state.edits.get(state.pageNum);
    const strokes = ed ? ed.strokes.filter((s) => strokeInRect(s, r)) : [];
    const erasers = ed ? ed.erasers.filter((e) => strokeInRect(e, r)) : [];
    const stickers = ed ? ed.stickers.filter((s) => stickerInRect(s, r)) : [];
    if (!strokes.length && !erasers.length && !stickers.length) {
      setStatus("В выделенной области нет правок.");
      return;
    }
    pushUndo();
    ed.strokes = ed.strokes.filter((s) => !strokeInRect(s, r));
    ed.erasers = ed.erasers.filter((e) => !strokeInRect(e, r));
    ed.stickers = ed.stickers.filter((s) => !stickerInRect(s, r));
    state.selection = null;
    drawOverlay();
    updateButtons();
    setStatus(`Удалено: штрихов ${strokes.length}, стираний ${erasers.length}, рисунков ${stickers.length}.`);
  }

  // ---------- Вставка рисунка ----------

  function insertImageFile(file) {
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const maxSide = 250;
      const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * k));
      const h = Math.max(1, Math.round(img.naturalHeight * k));
      pushUndo();
      pageEdits(state.pageNum).stickers.push({ img, x: 50, y: 50, w, h, o: state.orderNext++ });
      setMode("move");
      drawOverlay();
      setStatus("Рисунок вставлен. Двигайте его мышью, тяните за синий уголок справа снизу, чтобы изменить размер.");
      updateButtons();
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      setStatus("Не удалось открыть рисунок.", true);
    };
    img.src = url;
  }

  // ---------- Масштаб и страницы ----------

  async function setZoom(value) {
    if (!state.doc || state.busy) return;
    value = Math.max(state.minZoom, Math.min(state.maxZoom, value));
    if (Math.abs(value - state.zoom) < 1e-6) return;
    state.zoom = value;
    state.selection = null;
    state.selectDrag = null;
    state.selectCur = null;
    await renderPage();
  }

  async function gotoPage(delta) {
    if (!state.doc || state.busy) return;
    const next = state.pageNum + delta;
    if (next < 0 || next >= state.numPages) return;
    state.selection = null;
    state.selectDrag = null;
    state.selectCur = null;
    state.hover = null;
    state.pageNum = next;
    await renderPage();
  }

  // ---------- Сохранение ----------

  function canvasToPngBytes(canvas) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (!blob) return reject(new Error("Не удалось собрать картинку правок"));
        blob.arrayBuffer().then((b) => resolve(new Uint8Array(b)), reject);
      }, "image/png");
    });
  }

  async function savePdf() {
    if (!state.doc || state.busy) return;
    state.busy = true;
    updateButtons();
    setStatus("Сохраняю PDF…");
    try {
      const PDFLib = window.PDFLib;
      const outDoc = await PDFLib.PDFDocument.load(state.pdfBytes.slice(), { ignoreEncryption: true });
      const EXPORT_SCALE = 2;

      // Копируем список правок, чтобы не менять его при сдвиге страниц
      const entries = [...state.edits.entries()].filter(([, ed]) => hasEdits(ed));
      // Сначала обрабатываем страницы с конца, чтобы вставка новых страниц не сбивала индексы
      entries.sort((a, b) => b[0] - a[0]);

      for (const [idx, ed] of entries) {
        const pages = outDoc.getPages();
        if (idx >= pages.length) continue;
        const pageProxy = await state.doc.getPage(idx + 1);
        const vp1 = pageProxy.getViewport({ scale: 1 });
        const rotation = ((pageProxy.rotate || 0) % 360 + 360) % 360;
        const W = vp1.width;
        const H = vp1.height;

        if (rotation === 0) {
          const c = document.createElement("canvas");
          c.width = Math.max(1, Math.round(W * EXPORT_SCALE));
          c.height = Math.max(1, Math.round(H * EXPORT_SCALE));
          const ctx = c.getContext("2d");
          drawEdits(ctx, EXPORT_SCALE, ed);
          const png = await canvasToPngBytes(c);
          const img = await outDoc.embedPng(png);
          pages[idx].drawImage(img, { x: 0, y: 0, width: pages[idx].getWidth(), height: pages[idx].getHeight() });
        } else {
          // Повёрнутая страница: заменяем её на картинку в том виде, как она показана
          const vp = pageProxy.getViewport({ scale: EXPORT_SCALE });
          const c = document.createElement("canvas");
          c.width = Math.max(1, Math.round(vp.width));
          c.height = Math.max(1, Math.round(vp.height));
          const ctx = c.getContext("2d");
          ctx.fillStyle = "#fff";
          ctx.fillRect(0, 0, c.width, c.height);
          await pageProxy.render({ canvasContext: ctx, viewport: vp }).promise;
          const editsCanvas = document.createElement("canvas");
          editsCanvas.width = c.width;
          editsCanvas.height = c.height;
          drawEdits(editsCanvas.getContext("2d"), EXPORT_SCALE, ed);
          ctx.drawImage(editsCanvas, 0, 0);
          const png = await canvasToPngBytes(c);
          const img = await outDoc.embedPng(png);
          const newW = c.width / EXPORT_SCALE;
          const newH = c.height / EXPORT_SCALE;
          const newPage = outDoc.insertPage(idx + 1, [newW, newH]);
          newPage.drawImage(img, { x: 0, y: 0, width: newW, height: newH });
          outDoc.removePage(idx);
        }
      }

      const outBytes = await outDoc.save();
      const blob = new Blob([outBytes], { type: "application/pdf" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = state.fileName.replace(/\.pdf$/i, "") + "-edited.pdf";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      setStatus("Готово! Файл сохранён: " + a.download);
    } catch (e) {
      console.error(e);
      setStatus("Не удалось сохранить файл: " + (e && e.message ? e.message : e), true);
    } finally {
      state.busy = false;
      updateButtons();
    }
  }

  // ---------- События ----------

  els.btnOpen.addEventListener("click", () => els.pdfInput.click());
  els.pdfInput.addEventListener("change", async () => {
    const f = els.pdfInput.files[0];
    els.pdfInput.value = "";
    await openPdfFile(f);
  });

  els.btnSave.addEventListener("click", savePdf);
  els.btnPencil.addEventListener("click", () => setMode("pencil"));
  els.btnEraser.addEventListener("click", () => setMode("eraser"));
  els.btnMove.addEventListener("click", () => setMode("move"));
  els.btnSelect.addEventListener("click", () => setMode("select"));
  els.btnDelete.addEventListener("click", deleteSelected);
  els.btnImage.addEventListener("click", () => els.imageInput.click());
  els.imageInput.addEventListener("change", () => {
    const f = els.imageInput.files[0];
    els.imageInput.value = "";
    insertImageFile(f);
  });
  els.btnUndo.addEventListener("click", undo);

  els.btnColor.addEventListener("click", () => els.colorInput.click());
  els.colorInput.addEventListener("input", () => {
    state.color = els.colorInput.value;
    els.btnColor.style.background = state.color;
    els.btnColor.style.color = "#fff";
  });
  els.widthRange.addEventListener("input", () => {
    state.width = Math.max(1, parseInt(els.widthRange.value, 10) || 1);
    els.widthValue.textContent = state.width;
    if (state.doc && state.hover) drawOverlay();
  });

  els.btnPrev.addEventListener("click", () => gotoPage(-1));
  els.btnNext.addEventListener("click", () => gotoPage(1));
  els.btnZoomIn.addEventListener("click", () => setZoom(state.zoom * 1.25));
  els.btnZoomOut.addEventListener("click", () => setZoom(state.zoom / 1.25));

  els.overlayCanvas.addEventListener("pointerdown", onPointerDown);
  els.overlayCanvas.addEventListener("pointermove", onPointerMove);
  els.overlayCanvas.addEventListener("pointerup", onPointerUp);
  els.overlayCanvas.addEventListener("pointercancel", onPointerUp);
  els.overlayCanvas.addEventListener("pointerleave", () => {
    if (state.curStroke || state.curEraser || state.selectDrag) return;
    if (state.hover) {
      state.hover = null;
      drawOverlay();
    }
  });

  els.viewer.addEventListener("wheel", (ev) => {
    if (ev.ctrlKey && state.doc) {
      ev.preventDefault();
      setZoom(state.zoom * (ev.deltaY < 0 ? 1.1 : 1 / 1.1));
    }
  }, { passive: false });

  window.addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z") {
      ev.preventDefault();
      undo();
    } else if ((ev.key === "Delete" || ev.key === "Backspace") && state.mode === "select" && state.selection) {
      ev.preventDefault();
      deleteSelected();
    } else if (ev.key === "Escape" && state.mode === "select" && state.selection) {
      state.selection = null;
      drawOverlay();
      updateButtons();
    }
  });

  // Перетаскивание файла на страницу
  document.addEventListener("dragover", (ev) => ev.preventDefault());
  document.addEventListener("drop", (ev) => {
    ev.preventDefault();
    const f = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
    if (!f) return;
    if (/\.pdf$/i.test(f.name) || f.type === "application/pdf") openPdfFile(f);
    else if (/^image\//.test(f.type) && state.doc) insertImageFile(f);
  });

  setMode("pencil");
  updatePageLabel();
  updateButtons();
})();
