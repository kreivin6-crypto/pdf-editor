import tkinter as tk
from tkinter import filedialog, messagebox, colorchooser
import fitz  # PyMuPDF
from PIL import Image, ImageTk, ImageDraw
import io


class PDFEditor:
    def __init__(self, root):
        self.root = root
        self.root.title("PDF Редактор")
        self.root.geometry("950x750")

        self.doc = None
        self.pdf_path = None
        self.page_num = 0
        self.zoom = 1.5
        self.min_zoom, self.max_zoom = 0.5, 4.0
        self.mode = "pencil"  # pencil, eraser, move
        self.brush_color = (255, 0, 0)
        self.brush_width = 3

        self.last_x, self.last_y = None, None
        self.current_page_img = None
        self.overlay_img = None
        self.overlay_draw = None
        self.overlay_dirty = False
        self.modified = False
        self.tk_img = None

        # Правки текущей страницы (координаты в пикселях холста)
        self.strokes = []
        self.erasers = []
        self.stickers = []
        # Сквозной номер правки: правки рисуются по порядку их создания
        self.order_next = 0
        self.current_stroke = None
        self.current_eraser = None
        self.drag_sticker = None
        self.drag_offset = (0, 0)
        self.resize_sticker = None
        self.resize_base = None
        self.resize_aspect = 1.0

        # Контур кисти под курсором и выделение рамкой
        self.hover_pos = None
        self.selection = None
        self.select_start = None

        # История для отмены (Ctrl+Z)
        self.undo_stack = []
        self.max_undo = 50

        # Панель инструментов
        toolbar = tk.Frame(root, bg="#e0e0e0", pady=5)
        toolbar.pack(side=tk.TOP, fill=tk.X)

        tk.Button(toolbar, text="📂 Открыть PDF", command=self.open_pdf).pack(side=tk.LEFT, padx=5)
        tk.Button(toolbar, text="💾 Сохранить PDF", command=self.save_pdf).pack(side=tk.LEFT, padx=5)
        tk.Button(toolbar, text="✏️ Карандаш", command=lambda: self.set_mode("pencil")).pack(side=tk.LEFT, padx=5)
        tk.Button(toolbar, text="🧹 Ластик", command=lambda: self.set_mode("eraser")).pack(side=tk.LEFT, padx=5)
        tk.Button(toolbar, text="🖼️ Вставить рисунок", command=self.insert_image).pack(side=tk.LEFT, padx=5)
        tk.Button(toolbar, text="✋ Двигать рисунок", command=lambda: self.set_mode("move")).pack(side=tk.LEFT, padx=5)
        tk.Button(toolbar, text="🔲 Выделить", command=lambda: self.set_mode("select")).pack(side=tk.LEFT, padx=5)
        tk.Button(toolbar, text="🗑️ Удалить выделенное", command=self.delete_selected).pack(side=tk.LEFT, padx=5)
        tk.Button(toolbar, text="↩️ Отменить", command=self.undo).pack(side=tk.LEFT, padx=5)

        tk.Button(toolbar, text="◀ Пред.", command=self.prev_page).pack(side=tk.RIGHT, padx=5)
        self.page_label = tk.Label(toolbar, text="Стр: 0/0", bg="#e0e0e0")
        self.page_label.pack(side=tk.RIGHT, padx=5)
        tk.Button(toolbar, text="След. ▶", command=self.next_page).pack(side=tk.RIGHT, padx=5)

        # Вторая панель: цвет, толщина, масштаб
        toolbar2 = tk.Frame(root, bg="#e0e0e0", pady=3)
        toolbar2.pack(side=tk.TOP, fill=tk.X)

        self.color_btn = tk.Button(toolbar2, text="🎨 Цвет", command=self.choose_color)
        self.color_btn.pack(side=tk.LEFT, padx=5)
        tk.Label(toolbar2, text="Толщина:", bg="#e0e0e0").pack(side=tk.LEFT, padx=(10, 0))
        self.width_scale = tk.Scale(
            toolbar2, from_=1, to=30, orient=tk.HORIZONTAL, length=140,
            bg="#e0e0e0", highlightthickness=0, command=self.on_width_change
        )
        self.width_scale.set(self.brush_width)
        self.width_scale.pack(side=tk.LEFT)

        tk.Button(toolbar2, text="🔍 −", command=self.zoom_out).pack(side=tk.RIGHT, padx=5)
        self.zoom_label = tk.Label(toolbar2, text="Масштаб: 150%", bg="#e0e0e0")
        self.zoom_label.pack(side=tk.RIGHT, padx=5)
        tk.Button(toolbar2, text="🔍 +", command=self.zoom_in).pack(side=tk.RIGHT, padx=5)

        # Холст с прокруткой
        frame = tk.Frame(root)
        frame.pack(fill=tk.BOTH, expand=True)

        yscroll = tk.Scrollbar(frame, orient=tk.VERTICAL)
        xscroll = tk.Scrollbar(frame, orient=tk.HORIZONTAL)
        self.canvas = tk.Canvas(
            frame, bg="#808080", cursor="cross",
            yscrollcommand=yscroll.set, xscrollcommand=xscroll.set
        )
        yscroll.config(command=self.canvas.yview)
        xscroll.config(command=self.canvas.xview)
        yscroll.pack(side=tk.RIGHT, fill=tk.Y)
        xscroll.pack(side=tk.BOTTOM, fill=tk.X)
        self.canvas.pack(side=tk.LEFT, fill=tk.BOTH, expand=True)

        self.canvas.bind("<Button-1>", self.on_press)
        self.canvas.bind("<B1-Motion>", self.on_drag)
        self.canvas.bind("<ButtonRelease-1>", self.on_release)
        self.canvas.bind("<MouseWheel>", self.on_mousewheel)
        self.canvas.bind("<Control-MouseWheel>", self.on_ctrl_mousewheel)
        self.canvas.bind("<Motion>", self.on_motion)
        self.canvas.bind("<Leave>", self.on_leave)
        self.root.bind("<Control-z>", self.undo)
        self.root.bind("<Control-Z>", self.undo)
        self.root.bind("<Delete>", self.delete_selected)
        self.root.bind("<BackSpace>", self.delete_selected)
        self.root.bind("<Escape>", self.clear_selection)

    # ---------- Инструменты ----------

    def set_mode(self, mode):
        self.mode = mode
        self.selection = None
        self.select_start = None
        # В режимах рисования системный курсор скрыт, вместо него рисуется контур кисти
        cursor = {"pencil": "none", "eraser": "none", "move": "fleur", "select": "crosshair"}.get(mode, "cross")
        self.canvas.config(cursor=cursor)
        self.canvas.delete("brushcur")
        self.canvas.delete("selrect")
        if self.doc:
            self.update_canvas()

    def choose_color(self):
        color = colorchooser.askcolor(initialcolor=self.brush_color, title="Цвет карандаша")
        if color and color[0]:
            self.brush_color = tuple(int(c) for c in color[0])
            self.color_btn.config(bg="#%02x%02x%02x" % self.brush_color,
                                  activebackground="#%02x%02x%02x" % self.brush_color)
            if self.doc and self.hover_pos:
                self.show_brush_cursor(*self.hover_pos)

    def on_width_change(self, value):
        self.brush_width = max(1, int(float(value)))
        if self.doc and self.hover_pos:
            self.show_brush_cursor(*self.hover_pos)

    def zoom_in(self):
        self.set_zoom(self.zoom * 1.25)

    def zoom_out(self):
        self.set_zoom(self.zoom / 1.25)

    def set_zoom(self, value):
        if not self.doc:
            return
        value = max(self.min_zoom, min(self.max_zoom, value))
        if abs(value - self.zoom) < 1e-6:
            return
        self.apply_changes_to_page()
        self.zoom = value
        self.load_page()

    def on_ctrl_mousewheel(self, event):
        if event.delta > 0:
            self.zoom_in()
        elif event.delta < 0:
            self.zoom_out()
        return "break"

    def on_mousewheel(self, event):
        if event.delta:
            self.canvas.yview_scroll(int(-event.delta / 120), "units")

    # ---------- Работа с документом ----------

    def open_pdf(self):
        path = filedialog.askopenfilename(filetypes=[("PDF файлы", "*.pdf")])
        if not path:
            return
        try:
            self.doc = fitz.open(path)
        except Exception as e:
            messagebox.showerror("Ошибка", f"Не удалось открыть файл:\n{e}")
            return
        self.pdf_path = path
        self.page_num = 0
        self.modified = False
        self.order_next = 0
        self.undo_stack = []
        self.load_page()

    # ---------- Отмена действий ----------

    def push_undo(self, doc_bytes=None):
        if len(self.undo_stack) >= self.max_undo:
            self.undo_stack.pop(0)
        self.undo_stack.append({
            "page": self.page_num,
            "doc_bytes": doc_bytes,
            "strokes": [{**s, "pts": list(s["pts"])} for s in self.strokes],
            "erasers": [{**e, "pts": list(e["pts"])} for e in self.erasers],
            "stickers": [dict(st) for st in self.stickers],
        })

    def undo(self, event=None):
        if not self.doc or not self.undo_stack:
            return "break"
        entry = self.undo_stack.pop()
        self.selection = None
        self.select_start = None
        try:
            if entry["doc_bytes"] is not None:
                self.doc = fitz.open(stream=entry["doc_bytes"], filetype="pdf")
            self.page_num = entry["page"]
            self.load_page(clear_history=False)
            self.strokes = entry["strokes"]
            self.erasers = entry["erasers"]
            self.stickers = entry["stickers"]
            self.rebuild_overlay()
            self.overlay_dirty = bool(self.strokes or self.erasers or self.stickers)
            self.modified = True
        except Exception as e:
            messagebox.showerror("Ошибка", f"Не удалось отменить действие:\n{e}")
        return "break"

    def reset_overlay(self, size):
        self.overlay_img = Image.new("RGBA", size, (0, 0, 0, 0))
        self.overlay_draw = ImageDraw.Draw(self.overlay_img)
        self.overlay_dirty = False
        self.strokes = []
        self.erasers = []
        self.stickers = []
        self.current_stroke = None
        self.current_eraser = None
        self.drag_sticker = None
        self.resize_sticker = None
        self.resize_base = None
        self.selection = None
        self.select_start = None

    def render_page(self):
        page = self.doc[self.page_num]
        pix = page.get_pixmap(matrix=fitz.Matrix(self.zoom, self.zoom))
        self.current_page_img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)

    def load_page(self, clear_history=True):
        if not self.doc:
            return
        if clear_history:
            self.undo_stack = []
        self.render_page()
        self.reset_overlay(self.current_page_img.size)
        self.update_canvas()
        self.page_label.config(text=f"Стр: {self.page_num + 1}/{len(self.doc)}")
        self.zoom_label.config(text=f"Масштаб: {int(round(self.zoom * 100))}%")

    def update_canvas(self):
        combined = self.current_page_img.convert("RGBA")
        combined = Image.alpha_composite(combined, self.overlay_img)
        self.tk_img = ImageTk.PhotoImage(combined)
        self.canvas.delete("all")
        self.canvas.create_image(0, 0, anchor=tk.NW, image=self.tk_img)
        # Уголок для изменения размера рисунка
        if self.mode == "move":
            for st in self.stickers:
                hx = st["x"] + st["img"].size[0]
                hy = st["y"] + st["img"].size[1]
                self.canvas.create_rectangle(
                    hx - 6, hy - 6, hx + 6, hy + 6,
                    outline="#0066ff", width=2, fill="#ffffff"
                )
        # Рамка выделения
        if self.mode == "select" and self.selection:
            x1, y1, x2, y2 = self.selection
            self.canvas.create_rectangle(x1, y1, x2, y2, outline="#0066ff", width=2,
                                         dash=(6, 4), tags="selrect")
        # Контур кисти под курсором
        if self.mode in ("pencil", "eraser") and self.hover_pos:
            self.show_brush_cursor(*self.hover_pos)
        self.canvas.config(scrollregion=self.canvas.bbox("all"))

    # ---------- Контур кисти и выделение ----------

    def show_brush_cursor(self, x, y):
        self.canvas.delete("brushcur")
        if self.mode not in ("pencil", "eraser") or not self.doc:
            return
        size = max(12, int(self.brush_width * 3)) if self.mode == "eraser" else int(self.brush_width)
        r = max(3, size / 2.0)
        self.canvas.create_oval(x - r - 1, y - r - 1, x + r + 1, y + r + 1,
                                outline="black", width=2, tags="brushcur")
        color = "#ffcc00" if self.mode == "eraser" else "#%02x%02x%02x" % self.brush_color
        self.canvas.create_oval(x - r, y - r, x + r, y + r,
                                outline=color, width=1, dash=(4, 3), tags="brushcur")

    def on_motion(self, event):
        if not self.doc or self.mode not in ("pencil", "eraser"):
            return
        x = self.canvas.canvasx(event.x)
        y = self.canvas.canvasy(event.y)
        self.hover_pos = (x, y)
        self.show_brush_cursor(x, y)

    def on_leave(self, event):
        self.hover_pos = None
        self.canvas.delete("brushcur")

    def clear_selection(self, event=None):
        self.selection = None
        self.select_start = None
        self.canvas.delete("selrect")
        return "break"

    def _stroke_in_rect(self, stroke, rect):
        x1, y1, x2, y2 = rect
        for px, py in stroke["pts"]:
            if x1 <= px <= x2 and y1 <= py <= y2:
                return True
        return False

    def _sticker_in_rect(self, st, rect):
        x1, y1, x2, y2 = rect
        w, h = st["img"].size
        return st["x"] < x2 and st["x"] + w > x1 and st["y"] < y2 and st["y"] + h > y1

    def delete_selected(self, event=None):
        if not self.doc or self.mode != "select" or not self.selection:
            return "break"
        rect = self.selection
        strokes = [s for s in self.strokes if self._stroke_in_rect(s, rect)]
        erasers = [e for e in self.erasers if self._stroke_in_rect(e, rect)]
        stickers = [st for st in self.stickers if self._sticker_in_rect(st, rect)]
        if not strokes and not erasers and not stickers:
            self.root.bell()
            return "break"
        self.push_undo()
        self.strokes = [s for s in self.strokes if not self._stroke_in_rect(s, rect)]
        self.erasers = [e for e in self.erasers if not self._stroke_in_rect(e, rect)]
        self.stickers = [st for st in self.stickers if not self._sticker_in_rect(st, rect)]
        self.selection = None
        self.modified = True
        self.rebuild_overlay()
        return "break"

    # ---------- Слой правок ----------

    def _draw_shape(self, draw, pts, fill, width, erase=False):
        width = max(1, int(width))
        r = width / 2.0
        if len(pts) == 1:
            x, y = pts[0]
            draw.ellipse([x - r, y - r, x + r, y + r], fill=fill)
            return
        draw.line(pts, fill=fill, width=width, joint="curve")
        for x, y in (pts[0], pts[-1]):
            draw.ellipse([x - r, y - r, x + r, y + r], fill=fill)

    def rebuild_overlay(self):
        if not self.current_page_img:
            return
        ov = Image.new("RGBA", self.current_page_img.size, (0, 0, 0, 0))
        d = ImageDraw.Draw(ov)
        # Все правки в порядке создания: старый ластик не стирает то, что сделано позже
        items = []
        for st in self.stickers:
            items.append((st.get("order", 0), 0, st))
        for s in self.strokes:
            items.append((s.get("order", 0), 1, s))
        for e in self.erasers:
            items.append((e.get("order", 0), 2, e))
        items.sort(key=lambda t: t[0])
        for _, kind, obj in items:
            if kind == 0:
                ov.paste(obj["img"], (int(obj["x"]), int(obj["y"])), obj["img"])
            elif kind == 1:
                self._draw_shape(d, obj["pts"], obj["color"] + (255,), obj["width"])
            else:
                # Ластик стирает только правки, созданные до него
                self._draw_shape(d, obj["pts"], (0, 0, 0, 0), obj["width"], erase=True)
        self.overlay_img = ov
        self.overlay_draw = d
        self.overlay_dirty = True
        self.update_canvas()

    def insert_image(self):
        if not self.doc or not self.overlay_img:
            return
        img_path = filedialog.askopenfilename(filetypes=[("Изображения", "*.png *.jpg *.jpeg")])
        if not img_path:
            return
        try:
            img = Image.open(img_path).convert("RGBA")
        except Exception as e:
            messagebox.showerror("Ошибка", f"Не удалось открыть рисунок:\n{e}")
            return
        img.thumbnail((250, 250))
        self.push_undo()
        self.stickers.append({"img": img, "x": 50, "y": 50, "order": self.order_next})
        self.order_next += 1
        self.set_mode("move")
        self.modified = True
        self.rebuild_overlay()

    # ---------- Мышь ----------

    def on_press(self, event):
        if not self.doc:
            return
        x = self.canvas.canvasx(event.x)
        y = self.canvas.canvasy(event.y)
        self.last_x, self.last_y = x, y

        if self.mode == "pencil":
            self.push_undo()
            self.current_stroke = {
                "pts": [(x, y)],
                "color": self.brush_color,
                "width": self.brush_width,
                "order": self.order_next,
            }
            self.order_next += 1
            self.overlay_dirty = True
            self.modified = True
        elif self.mode == "eraser":
            self.push_undo()
            self.current_eraser = {
                "pts": [(x, y)],
                "width": max(12, int(self.brush_width * 3)),
                "order": self.order_next,
            }
            self.order_next += 1
            self.overlay_dirty = True
            self.modified = True
        elif self.mode == "select":
            self.selection = None
            self.select_start = (x, y)
            self.hover_pos = (x, y)
            self.canvas.delete("selrect")
        elif self.mode == "move":
            for st in reversed(self.stickers):
                w, h = st["img"].size
                # Уголок (правый нижний) — изменение размера
                if abs(x - (st["x"] + w)) <= 8 and abs(y - (st["y"] + h)) <= 8:
                    self.push_undo()
                    self.resize_sticker = st
                    self.resize_base = st["img"]
                    self.resize_aspect = w / float(h)
                    self.modified = True
                    break
                if st["x"] <= x < st["x"] + w and st["y"] <= y < st["y"] + h:
                    self.push_undo()
                    self.drag_sticker = st
                    self.drag_offset = (x - st["x"], y - st["y"])
                    self.modified = True
                    break

    def on_drag(self, event):
        if not self.doc or self.last_x is None:
            return
        x = self.canvas.canvasx(event.x)
        y = self.canvas.canvasy(event.y)
        dx, dy = x - self.last_x, y - self.last_y

        if self.mode == "pencil" and self.current_stroke is not None:
            color = self.current_stroke["color"] + (255,)
            width = int(self.current_stroke["width"])
            self.overlay_draw.line([self.last_x, self.last_y, x, y], fill=color, width=width)
            if width > 2:
                r = width / 2.0
                self.overlay_draw.ellipse([x - r, y - r, x + r, y + r], fill=color)
            self.current_stroke["pts"].append((x, y))
            self.overlay_dirty = True
            self.update_canvas()
        elif self.mode == "eraser" and self.current_eraser is not None:
            width = int(self.current_eraser["width"])
            self.overlay_draw.line([self.last_x, self.last_y, x, y], fill=(0, 0, 0, 0), width=width)
            r = width / 2.0
            self.overlay_draw.ellipse([x - r, y - r, x + r, y + r], fill=(0, 0, 0, 0))
            self.current_eraser["pts"].append((x, y))
            self.overlay_dirty = True
            self.update_canvas()
        elif self.mode == "select" and self.select_start is not None:
            sx, sy = self.select_start
            self.canvas.delete("selrect")
            self.canvas.create_rectangle(min(sx, x), min(sy, y), max(sx, x), max(sy, y),
                                         outline="#0066ff", width=2, dash=(6, 4), tags="selrect")
        elif self.mode == "move" and self.resize_sticker is not None:
            st = self.resize_sticker
            new_w = max(24, int(x - st["x"]))
            new_h = max(24, int(round(new_w / self.resize_aspect)))
            # Не даём рисунку выйти за страницу
            page_w, page_h = self.overlay_img.size
            if st["x"] + new_w > page_w:
                new_w = max(24, int(page_w - st["x"]))
                new_h = max(24, int(round(new_w / self.resize_aspect)))
            if st["y"] + new_h > page_h:
                new_h = max(24, int(page_h - st["y"]))
                new_w = max(24, int(round(new_h * self.resize_aspect)))
            st["img"] = self.resize_base.resize((new_w, new_h), Image.LANCZOS)
            self.modified = True
            self.rebuild_overlay()
        elif self.mode == "move" and self.drag_sticker is not None:
            self.drag_sticker["x"] += dx
            self.drag_sticker["y"] += dy
            self.modified = True
            self.rebuild_overlay()

        if self.mode in ("pencil", "eraser"):
            self.hover_pos = (x, y)
            self.show_brush_cursor(x, y)

        self.last_x, self.last_y = x, y

    def on_release(self, event):
        if self.mode == "select" and self.select_start is not None:
            x = self.canvas.canvasx(event.x)
            y = self.canvas.canvasy(event.y)
            sx, sy = self.select_start
            self.select_start = None
            self.last_x, self.last_y = None, None
            self.canvas.delete("selrect")
            if abs(x - sx) < 4 and abs(y - sy) < 4:
                self.selection = None
            else:
                self.selection = (min(sx, x), min(sy, y), max(sx, x), max(sy, y))
                self.update_canvas()
            return
        if self.current_stroke is not None:
            self.strokes.append(self.current_stroke)
            self.current_stroke = None
        if self.current_eraser is not None:
            self.erasers.append(self.current_eraser)
            self.current_eraser = None
        self.drag_sticker = None
        self.resize_sticker = None
        self.resize_base = None
        self.last_x, self.last_y = None, None
        if self.doc and self.overlay_dirty:
            self.rebuild_overlay()

    # ---------- Перенос правок в PDF ----------

    def _to_page(self, x, y):
        """Переводит точку холста в координаты страницы PDF."""
        page = self.doc[self.page_num]
        p = fitz.Point(x / self.zoom, y / self.zoom)
        if page.rotation:
            p = p * page.derotation_matrix
        return p.x, p.y

    def apply_changes_to_page(self):
        if not self.doc or not self.overlay_img or not self.overlay_dirty:
            return
        # Запоминаем состояние до переноса правок в страницу, чтобы работала отмена
        self.push_undo(doc_bytes=self.doc.tobytes())
        page = self.doc[self.page_num]
        try:
            # Настоящее стирание: ластик удаляет текст, рисунки и линии под собой
            if self.erasers:
                for e in self.erasers:
                    hw = (e["width"] / 2.0) / self.zoom
                    pts = e["pts"]
                    if len(pts) == 1:
                        px, py = self._to_page(*pts[0])
                        page.add_redact_annot(fitz.Rect(px - hw, py - hw, px + hw, py + hw), fill=False)
                        continue
                    for i in range(1, len(pts)):
                        ax, ay = self._to_page(*pts[i - 1])
                        bx, by = self._to_page(*pts[i])
                        rect = fitz.Rect(
                            min(ax, bx) - hw, min(ay, by) - hw,
                            max(ax, bx) + hw, max(ay, by) + hw,
                        )
                        page.add_redact_annot(rect, fill=False)
                page.apply_redactions(
                    images=fitz.PDF_REDACT_IMAGE_PIXELS,
                    graphics=fitz.PDF_REDACT_LINE_ART_REMOVE_IF_TOUCHED,
                )

            img_byte_arr = io.BytesIO()
            self.overlay_img.save(img_byte_arr, format="PNG")
            page.insert_image(page.rect, stream=img_byte_arr.getvalue(), overlay=True)
        except Exception as e:
            messagebox.showerror("Ошибка", f"Не удалось применить правки:\n{e}")
            return

        # Правки уже в странице: очищаем слой, чтобы не нанести их повторно
        self.render_page()
        self.reset_overlay(self.current_page_img.size)
        self.update_canvas()

    def prev_page(self):
        if self.doc and self.page_num > 0:
            self.apply_changes_to_page()
            self.page_num -= 1
            self.load_page()

    def next_page(self):
        if self.doc and self.page_num < len(self.doc) - 1:
            self.apply_changes_to_page()
            self.page_num += 1
            self.load_page()

    def save_pdf(self):
        if not self.doc:
            return
        self.apply_changes_to_page()
        save_path = filedialog.asksaveasfilename(
            defaultextension=".pdf",
            initialfile=self.pdf_path.split("/")[-1].split("\\")[-1] if self.pdf_path else "document.pdf",
            filetypes=[("PDF файлы", "*.pdf")],
        )
        if not save_path:
            return
        try:
            # Пишем через буфер: так можно перезаписать и исходный файл
            data = self.doc.tobytes()
            with open(save_path, "wb") as f:
                f.write(data)
        except Exception as e:
            messagebox.showerror("Ошибка", f"Не удалось сохранить файл:\n{e}")
            return
        self.pdf_path = save_path
        self.modified = False
        messagebox.showinfo("Готово", "Файл успешно сохранён!")


if __name__ == "__main__":
    root = tk.Tk()
    app = PDFEditor(root)
    root.mainloop()
