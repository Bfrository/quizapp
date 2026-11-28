/**
 * public/js/drawing.js
 * -----------------------------------------------------------------------------
 * The drawing board for drawing questions: canvas, tools, colours, brush size,
 * undo/redo. Self-contained -- the rest of the app only uses the small API
 * returned by `mount()` (hasContent / toDataURL / clear / destroy), and the
 * wire format is unchanged: one 900x675 PNG data URL, sent when the player
 * presses "Send drawing" (or automatically just before time runs out).
 *
 * HOW IT WORKS (read this before changing anything)
 *
 *   History, not pixels. Every action is an "op" in `ops`:
 *       { type: 'stroke', mode: 'draw'|'erase', color, size, points: [{x,y}] }
 *       { type: 'fill',   color, x, y }
 *       { type: 'clear' }
 *   Coordinates are NORMALISED (0..1) and sizes are in EXPORT pixels (relative
 *   to the 900px-wide PNG), so the same history can be replayed at any canvas
 *   resolution. `cursor` marks how many ops are live; undo/redo just move it.
 *   Clear is an op too, so it can be undone.
 *
 *   Two layers. The background colour is plain CSS behind a transparent ink
 *   canvas. The eraser therefore really erases (destination-out) instead of
 *   painting white, and the background can be toggled without touching ink.
 *   Export composites both into a 900x675 PNG.
 *
 *   Crisp + responsive. The ink canvas's backing store is sized to its
 *   on-screen size x devicePixelRatio. On resize/rotation (ResizeObserver) it
 *   is rebuilt at the new resolution and the history is replayed. Pointer
 *   positions are always mapped through getBoundingClientRect(), so input is
 *   correct at any size.
 *
 *   Smooth strokes. Points (including coalesced pointer events, which fast
 *   pens/mice generate between frames) are joined with quadratic curves
 *   through the midpoints of consecutive points, so fast strokes are neither
 *   gappy nor jagged. Live drawing and replay use the same segment function,
 *   so a replayed stroke looks identical to the one drawn.
 *
 *   Fill bucket is a pixel flood fill on the ink layer, done at the current
 *   resolution. Replaying fills is the expensive part of undo, so the state
 *   right after recent fills is cached (`checkpoints`) and replays start from
 *   the nearest one. Renders are coalesced to one per animation frame, so
 *   hammering undo/redo stays cheap.
 *
 *   Mobile. `touch-action: none` on the canvas (styles.css) stops scrolling
 *   and pinch-zoom while drawing. Only one pointer draws at a time (a second
 *   finger is ignored), pointer capture keeps a stroke alive when the finger
 *   slides off the canvas, and pointercancel/lostpointercapture end the stroke
 *   cleanly instead of leaving it "stuck".
 */
(function (Quiz) {
  // ==========================================================================
  // constants
  // ==========================================================================

  /** Exported PNG size. The server and the guess/review screens expect 4:3. */
  const EXPORT_WIDTH = 900;
  const EXPORT_HEIGHT = 675;
  const ASPECT = EXPORT_HEIGHT / EXPORT_WIDTH;

  /** Backing-store width limits (device pixels). Caps memory on huge screens. */
  const MIN_BACKING_WIDTH = 480;
  const MAX_BACKING_WIDTH = 2048;
  /** Rebuild the backing store only when the ideal size changes by > this. */
  const RESIZE_THRESHOLD = 0.12;

  /**
   * 16 bold, easy-to-tell-apart colours, including black, white and a range of
   * skin tones. Lower-case hex: colours are compared as strings.
   */
  const PALETTE = [
    { hex: '#000000', name: 'Black' },
    { hex: '#ffffff', name: 'White' },
    { hex: '#6b7280', name: 'Grey' },
    { hex: '#e11d48', name: 'Red' },
    { hex: '#f97316', name: 'Orange' },
    { hex: '#facc15', name: 'Yellow' },
    { hex: '#22c55e', name: 'Green' },
    { hex: '#15803d', name: 'Dark green' },
    { hex: '#06b6d4', name: 'Cyan' },
    { hex: '#2563eb', name: 'Blue' },
    { hex: '#7c3aed', name: 'Purple' },
    { hex: '#ec4899', name: 'Pink' },
    { hex: '#7c4a1e', name: 'Brown' },
    { hex: '#f5d0b0', name: 'Light skin' },
    { hex: '#c68642', name: 'Medium skin' },
    { hex: '#5c3a21', name: 'Dark skin' },
  ];

  const BRUSH_MIN = 2;
  const BRUSH_MAX = 40;
  const SIZE_PRESETS = [
    { label: 'S', size: 4 },
    { label: 'M', size: 10 },
    { label: 'L', size: 20 },
    { label: 'XL', size: 36 },
  ];

  const BACKGROUNDS = {
    light: { color: '#ffffff', label: 'White canvas' },
    dark: { color: '#1f2433', label: 'Dark canvas' },
  };

  const MAX_RECENT_COLORS = 8;
  const RECENT_STORAGE_KEY = 'quiz.drawing.recentColors';

  /** How many post-fill snapshots to keep for fast undo (memory-bound). */
  const MAX_CHECKPOINTS = 3;

  /** Flood-fill colour tolerance (sum of RGBA channel differences). */
  const FILL_TOLERANCE = 96;

  /** How long the "clear everything?" confirmation stays up. */
  const CLEAR_CONFIRM_MS = 4000;

  /** Inline SVG icons (static, trusted strings). 24x24, stroke = currentColor. */
  const ICONS = {
    pen: '<path d="M4 20l4-1L19 8a2 2 0 0 0-3-3L5 16l-1 4z"/><path d="M14 7l3 3"/>',
    eraser:
      '<path d="M8 20h12"/><path d="M4.5 14.5l8-8a2 2 0 0 1 3 0l3 3a2 2 0 0 1 0 3L12 19H8.5z"/><path d="M9 10l5 5"/>',
    fill:
      '<path d="M5 11l6-6 8 8-6 6a2 2 0 0 1-3 0l-5-5a2 2 0 0 1 0-3z"/><path d="M5 11h14"/><path d="M20 16s1.5 2 1.5 3a1.5 1.5 0 0 1-3 0c0-1 1.5-3 1.5-3z"/>',
    undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
    redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H9a5 5 0 0 0 0 10h3"/>',
    clear:
      '<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/>',
    background: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M20 4L4 20" />',
  };

  function icon(name) {
    return (
      '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" ' +
      'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      ICONS[name] +
      '</svg>'
    );
  }

  // ==========================================================================
  // recent colours (remembered across questions in localStorage)
  // ==========================================================================

  function loadRecentColors() {
    try {
      const list = JSON.parse(window.localStorage.getItem(RECENT_STORAGE_KEY) || '[]');
      return Array.isArray(list)
        ? list.filter((c) => /^#[0-9a-f]{6}$/.test(c)).slice(0, MAX_RECENT_COLORS)
        : [];
    } catch (err) {
      return []; // private mode / storage disabled: just don't remember
    }
  }

  function saveRecentColors(list) {
    try {
      window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(list));
    } catch (err) {
      /* ignore */
    }
  }

  // ==========================================================================
  // mount
  // ==========================================================================

  /**
   * Build the drawing board inside `container`.
   * @param {HTMLElement} container
   * @returns {{hasContent: Function, toDataURL: Function, clear: Function, destroy: Function}}
   */
  function mount(container) {
    const { el } = Quiz.ui;
    container.textContent = '';

    // ---- state ---------------------------------------------------------------
    /** @type {Array<object>} */
    let ops = [];
    let cursor = 0; // ops[0..cursor) are live; ops[cursor..] are redo-able
    let tool = 'pen'; // 'pen' | 'eraser' | 'fill'
    let color = PALETTE[0].hex;
    let size = SIZE_PRESETS[1].size;
    let background = 'light';
    let recentColors = loadRecentColors();

    /** The stroke being drawn right now (not yet in `ops`). */
    let active = null; // { op, pointerId }
    /** Map<opIndex, ImageData> -- ink layer state right after that op. */
    const checkpoints = new Map();
    let renderQueued = false;
    let pendingResize = false;
    let destroyed = false;

    // ---- DOM -----------------------------------------------------------------
    const board = el('div', { className: 'draw-board' });
    const wrap = el('div', { className: 'canvas-wrap' });
    const canvas = el('canvas', {
      attrs: { id: 'draw-canvas', 'aria-label': 'Drawing canvas', role: 'img' },
    });
    wrap.appendChild(canvas);
    // Not `willReadFrequently`: that forces a CPU canvas and slows every stroke
    // just to speed up the occasional fill.
    const ctx = canvas.getContext('2d');

    const toolbar = el('div', { className: 'draw-toolbar', attrs: { role: 'toolbar', 'aria-label': 'Drawing tools' } });

    board.appendChild(wrap);
    board.appendChild(toolbar);
    container.appendChild(board);

    // ---- toolbar: tools row ----------------------------------------------------
    function iconButton(name, label, onClick, extraClass) {
      const button = el('button', {
        className: 'tool-btn' + (extraClass ? ' ' + extraClass : ''),
        attrs: { type: 'button', 'aria-label': label, title: label },
      });
      button.innerHTML = icon(name);
      button.addEventListener('click', onClick);
      return button;
    }

    const toolButtons = {
      pen: iconButton('pen', 'Pen', () => setTool('pen')),
      eraser: iconButton('eraser', 'Eraser', () => setTool('eraser')),
      fill: iconButton('fill', 'Fill bucket', () => setTool('fill')),
    };
    const undoButton = iconButton('undo', 'Undo', undo);
    const redoButton = iconButton('redo', 'Redo', redo);
    const backgroundButton = iconButton('background', 'Switch canvas background', toggleBackground);
    const clearButton = iconButton('clear', 'Clear canvas', askClear, 'tool-btn-danger');

    const toolsRow = el('div', { className: 'draw-row draw-row-tools' }, [
      el('div', { className: 'tool-group' }, [toolButtons.pen, toolButtons.eraser, toolButtons.fill]),
      el('div', { className: 'tool-group' }, [undoButton, redoButton]),
      el('div', { className: 'tool-group' }, [backgroundButton, clearButton]),
    ]);

    // Inline confirm for "clear" (no blocking window.confirm on phones).
    const confirmYes = el('button', {
      className: 'btn btn-bad btn-sm',
      text: 'Clear it',
      attrs: { type: 'button' },
    });
    const confirmNo = el('button', {
      className: 'btn btn-ghost btn-sm',
      text: 'Keep',
      attrs: { type: 'button' },
    });
    const confirmRow = el('div', { className: 'draw-confirm', attrs: { role: 'alert' } }, [
      el('span', { text: 'Clear the whole drawing?' }),
      confirmYes,
      confirmNo,
    ]);
    confirmRow.hidden = true;
    let confirmTimer = null;
    confirmYes.addEventListener('click', () => {
      hideConfirm();
      clearCanvas();
    });
    confirmNo.addEventListener('click', hideConfirm);

    // ---- toolbar: colours ------------------------------------------------------
    const paletteRow = el('div', { className: 'draw-row swatch-strip', attrs: { 'aria-label': 'Colours' } });

    function swatchButton(hex, name) {
      const button = el('button', {
        className: 'swatch',
        attrs: {
          type: 'button',
          'data-color': hex,
          'aria-label': name || `Colour ${hex}`,
          title: name || hex,
          style: `--swatch:${hex}`,
        },
      });
      button.addEventListener('click', () => pickColor(hex));
      return button;
    }

    PALETTE.forEach((entry) => paletteRow.appendChild(swatchButton(entry.hex, entry.name)));

    // Custom colour: a real <input type="color"> inside a swatch-shaped label,
    // so tapping it opens the platform's full colour picker.
    const customInput = el('input', {
      className: 'swatch-custom-input',
      attrs: { type: 'color', value: '#ff00ff', 'aria-label': 'Custom colour' },
    });
    const customSwatch = el('label', {
      className: 'swatch swatch-custom',
      attrs: { title: 'Custom colour' },
    }, [customInput]);
    customInput.addEventListener('input', () => pickColor(customInput.value.toLowerCase()));
    paletteRow.appendChild(customSwatch);

    const recentRow = el('div', { className: 'draw-row swatch-strip swatch-strip-recent' });
    const recentLabel = el('span', { className: 'draw-label', text: 'Recent' });

    // ---- toolbar: brush size ---------------------------------------------------
    const preview = el('div', { className: 'brush-preview', attrs: { 'aria-hidden': 'true' } });
    const previewDot = el('span', { className: 'brush-preview-dot' });
    preview.appendChild(previewDot);

    const slider = el('input', {
      className: 'brush-slider',
      attrs: {
        type: 'range',
        min: String(BRUSH_MIN),
        max: String(BRUSH_MAX),
        step: '1',
        value: String(size),
        'aria-label': 'Brush size',
      },
    });
    slider.addEventListener('input', () => setSize(Number(slider.value)));

    const presetButtons = SIZE_PRESETS.map((preset) => {
      const button = el('button', {
        className: 'size-btn',
        text: preset.label,
        attrs: { type: 'button', 'aria-label': `Brush size ${preset.label}`, 'data-size': String(preset.size) },
      });
      button.addEventListener('click', () => setSize(preset.size));
      return button;
    });

    const sizeValue = el('span', { className: 'draw-label size-value' });
    const sizeRow = el('div', { className: 'draw-row draw-row-size' }, [
      preview,
      el('div', { className: 'size-slider-wrap' }, [slider, sizeValue]),
      el('div', { className: 'size-presets' }, presetButtons),
    ]);

    toolbar.appendChild(toolsRow);
    toolbar.appendChild(confirmRow);
    toolbar.appendChild(sizeRow);
    toolbar.appendChild(paletteRow);
    toolbar.appendChild(recentRow);

    // ==========================================================================
    // toolbar behaviour
    // ==========================================================================

    function setTool(next) {
      tool = next;
      syncToolbar();
    }

    function pickColor(hex) {
      color = hex.toLowerCase();
      // Picking a colour while erasing almost always means "draw with this".
      if (tool === 'eraser') tool = 'pen';
      syncToolbar();
    }

    function setSize(next) {
      size = Math.max(BRUSH_MIN, Math.min(BRUSH_MAX, Math.round(next)));
      syncToolbar();
    }

    function rememberColor(hex) {
      recentColors = [hex].concat(recentColors.filter((c) => c !== hex)).slice(0, MAX_RECENT_COLORS);
      saveRecentColors(recentColors);
      renderRecent();
    }

    function renderRecent() {
      recentRow.textContent = '';
      recentRow.hidden = recentColors.length === 0;
      if (recentRow.hidden) return;
      recentRow.appendChild(recentLabel);
      recentColors.forEach((hex) => recentRow.appendChild(swatchButton(hex, `Recent colour ${hex}`)));
      syncSelectedSwatches();
    }

    function syncSelectedSwatches() {
      toolbar.querySelectorAll('.swatch[data-color]').forEach((button) => {
        const selected = tool !== 'eraser' && button.dataset.color === color;
        button.classList.toggle('is-selected', selected);
        button.setAttribute('aria-pressed', selected ? 'true' : 'false');
      });
      const isCustom = !PALETTE.some((p) => p.hex === color);
      customSwatch.classList.toggle('is-selected', tool !== 'eraser' && isCustom);
      customSwatch.style.setProperty('--swatch', isCustom ? color : 'transparent');
      if (isCustom) customInput.value = color;
    }

    function syncToolbar() {
      Object.entries(toolButtons).forEach(([name, button]) => {
        button.classList.toggle('is-active', tool === name);
        button.setAttribute('aria-pressed', tool === name ? 'true' : 'false');
      });
      undoButton.disabled = cursor === 0;
      redoButton.disabled = cursor >= ops.length;
      clearButton.disabled = !hasContent();
      backgroundButton.classList.toggle('is-active', background === 'dark');
      backgroundButton.setAttribute(
        'aria-label',
        background === 'dark' ? 'Switch to white canvas' : 'Switch to dark canvas'
      );

      slider.value = String(size);
      sizeValue.textContent = `${size}px`;
      presetButtons.forEach((button) => {
        button.classList.toggle('is-active', Number(button.dataset.size) === size);
      });
      syncSelectedSwatches();
      syncPreview();

      canvas.dataset.tool = tool;
    }

    /**
     * The preview dot shows the brush at its real ON-SCREEN size (sizes are in
     * export pixels, so they scale with the canvas) in the current colour.
     */
    function syncPreview() {
      const displayWidth = canvas.getBoundingClientRect().width || EXPORT_WIDTH;
      const diameter = Math.max(2, size * (displayWidth / EXPORT_WIDTH));
      previewDot.style.width = `${diameter}px`;
      previewDot.style.height = `${diameter}px`;
      previewDot.classList.toggle('is-eraser', tool === 'eraser');
      previewDot.style.background = tool === 'eraser' ? 'transparent' : color;
      preview.style.background = BACKGROUNDS[background].color;
    }

    function toggleBackground() {
      background = background === 'light' ? 'dark' : 'light';
      wrap.style.background = BACKGROUNDS[background].color;
      syncToolbar();
    }

    function askClear() {
      if (!hasContent()) return;
      confirmRow.hidden = false;
      clearTimeout(confirmTimer);
      confirmTimer = setTimeout(hideConfirm, CLEAR_CONFIRM_MS);
    }

    function hideConfirm() {
      clearTimeout(confirmTimer);
      confirmRow.hidden = true;
    }

    // ==========================================================================
    // history
    // ==========================================================================

    /** Add a finished op, discarding anything that was undone. */
    function commit(op) {
      if (cursor < ops.length) {
        ops = ops.slice(0, cursor);
        for (const index of Array.from(checkpoints.keys())) {
          if (index >= cursor) checkpoints.delete(index);
        }
      }
      ops.push(op);
      cursor = ops.length;
      syncToolbar();
    }

    function undo() {
      if (active || cursor === 0) return;
      cursor -= 1;
      scheduleRender();
      syncToolbar();
    }

    function redo() {
      if (active || cursor >= ops.length) return;
      cursor += 1;
      scheduleRender();
      syncToolbar();
    }

    function clearCanvas() {
      if (!hasContent()) return;
      commit({ type: 'clear' });
      scheduleRender();
    }

    /** Is anything visible? (i.e. the latest live op isn't a 'clear'.) */
    function hasContent() {
      return cursor > 0 && ops[cursor - 1].type !== 'clear';
    }

    // ==========================================================================
    // rendering
    // ==========================================================================

    /** Device pixels per export pixel -- converts brush sizes. */
    function scale() {
      return canvas.width / EXPORT_WIDTH;
    }

    /** One render per frame, however many undo/redo taps arrive. */
    function scheduleRender() {
      if (renderQueued) return;
      renderQueued = true;
      window.requestAnimationFrame(() => {
        renderQueued = false;
        if (!destroyed) renderAll();
      });
    }

    /**
     * Repaint the ink layer to the state after ops[0..cursor), starting from
     * the best available checkpoint or the last 'clear'.
     */
    function renderAll() {
      let start = 0;
      let restored = false;

      // Nearest checkpoint at or before the live state.
      let best = -1;
      for (const index of checkpoints.keys()) {
        if (index < cursor && index > best) best = index;
      }
      // ...unless a 'clear' after it makes it irrelevant.
      let lastClear = -1;
      for (let i = cursor - 1; i >= 0; i -= 1) {
        if (ops[i].type === 'clear') {
          lastClear = i;
          break;
        }
      }

      if (best >= 0 && best > lastClear) {
        ctx.putImageData(checkpoints.get(best), 0, 0);
        start = best + 1;
        restored = true;
      }
      if (!restored) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        start = lastClear + 1;
      }

      for (let i = start; i < cursor; i += 1) applyOp(ops[i], i);
      syncPreview();
    }

    function applyOp(op, index) {
      if (op.type === 'clear') {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      } else if (op.type === 'stroke') {
        drawWholeStroke(op);
      } else if (op.type === 'fill') {
        floodFill(op);
        saveCheckpoint(index);
      }
    }

    function saveCheckpoint(index) {
      if (checkpoints.has(index)) return;
      checkpoints.set(index, ctx.getImageData(0, 0, canvas.width, canvas.height));
      // Keep only the most recent few (each is width*height*4 bytes).
      const keys = Array.from(checkpoints.keys()).sort((a, b) => a - b);
      while (keys.length > MAX_CHECKPOINTS) checkpoints.delete(keys.shift());
    }

    // ---- strokes ---------------------------------------------------------------

    function toCanvas(point) {
      return { x: point.x * canvas.width, y: point.y * canvas.height };
    }

    function prepareStroke(op) {
      ctx.globalCompositeOperation = op.mode === 'erase' ? 'destination-out' : 'source-over';
      ctx.strokeStyle = op.color;
      ctx.fillStyle = op.color;
      ctx.lineWidth = Math.max(1, op.size * scale());
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
    }

    function finishStrokeStyle() {
      ctx.globalCompositeOperation = 'source-over';
    }

    function mid(a, b) {
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }

    /**
     * Draw the piece of a stroke that point `i` completes. Calling this for
     * i = 0..n-1 and then `drawStrokeEnd` draws the whole smoothed stroke:
     *   i = 0      -> a dot (so a tap leaves a mark)
     *   i = 1      -> straight line p0 -> mid(p0,p1)
     *   i >= 2     -> curve mid(p[i-2],p[i-1]) -> mid(p[i-1],p[i]), control p[i-1]
     */
    function drawStrokeSegment(op, i) {
      const pts = op.points;
      if (i === 0) {
        const p = toCanvas(pts[0]);
        ctx.beginPath();
        ctx.arc(p.x, p.y, ctx.lineWidth / 2, 0, Math.PI * 2);
        ctx.fill();
        return;
      }
      ctx.beginPath();
      if (i === 1) {
        const a = toCanvas(pts[0]);
        const m = toCanvas(mid(pts[0], pts[1]));
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(m.x, m.y);
      } else {
        const start = toCanvas(mid(pts[i - 2], pts[i - 1]));
        const control = toCanvas(pts[i - 1]);
        const end = toCanvas(mid(pts[i - 1], pts[i]));
        ctx.moveTo(start.x, start.y);
        ctx.quadraticCurveTo(control.x, control.y, end.x, end.y);
      }
      ctx.stroke();
    }

    /** Close the gap between the last midpoint and the final point. */
    function drawStrokeEnd(op) {
      const pts = op.points;
      if (pts.length < 2) return;
      const m = toCanvas(mid(pts[pts.length - 2], pts[pts.length - 1]));
      const last = toCanvas(pts[pts.length - 1]);
      ctx.beginPath();
      ctx.moveTo(m.x, m.y);
      ctx.lineTo(last.x, last.y);
      ctx.stroke();
    }

    function drawWholeStroke(op) {
      prepareStroke(op);
      for (let i = 0; i < op.points.length; i += 1) drawStrokeSegment(op, i);
      drawStrokeEnd(op);
      finishStrokeStyle();
    }

    // ---- flood fill ------------------------------------------------------------

    function hexToRgba(hex) {
      const n = parseInt(hex.slice(1), 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 255];
    }

    /**
     * Scanline flood fill on the ink layer from the op's point. Fills every
     * connected pixel within FILL_TOLERANCE of the seed colour, then grows the
     * region by one pixel so anti-aliased stroke edges don't leave a halo.
     * @returns {boolean} whether anything changed
     */
    function floodFill(op) {
      const w = canvas.width;
      const h = canvas.height;
      const sx = Math.min(w - 1, Math.max(0, Math.floor(op.x * w)));
      const sy = Math.min(h - 1, Math.max(0, Math.floor(op.y * h)));
      const image = ctx.getImageData(0, 0, w, h);
      const data = image.data;
      const fill = hexToRgba(op.color);

      const seed = (sy * w + sx) * 4;
      const target = [data[seed], data[seed + 1], data[seed + 2], data[seed + 3]];
      const same =
        Math.abs(target[0] - fill[0]) +
          Math.abs(target[1] - fill[1]) +
          Math.abs(target[2] - fill[2]) +
          Math.abs(target[3] - fill[3]) <=
        8;
      if (same) return false;

      function matches(pixel) {
        const i = pixel * 4;
        return (
          Math.abs(data[i] - target[0]) +
            Math.abs(data[i + 1] - target[1]) +
            Math.abs(data[i + 2] - target[2]) +
            Math.abs(data[i + 3] - target[3]) <=
          FILL_TOLERANCE
        );
      }

      const mask = new Uint8Array(w * h);
      const stack = [sx, sy];
      while (stack.length) {
        const y = stack.pop();
        let x = stack.pop();
        // walk left to the start of this run
        while (x > 0 && !mask[y * w + x - 1] && matches(y * w + x - 1)) x -= 1;
        let spanUp = false;
        let spanDown = false;
        for (; x < w; x += 1) {
          const p = y * w + x;
          if (mask[p] || !matches(p)) break;
          mask[p] = 1;
          if (y > 0) {
            const up = p - w;
            const ok = !mask[up] && matches(up);
            if (ok && !spanUp) stack.push(x, y - 1);
            spanUp = ok;
          }
          if (y < h - 1) {
            const down = p + w;
            const ok = !mask[down] && matches(down);
            if (ok && !spanDown) stack.push(x, y + 1);
            spanDown = ok;
          }
        }
      }

      // Paint the region plus a 1px border into anti-aliased edges.
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const p = y * w + x;
          const inside =
            mask[p] ||
            (x > 0 && mask[p - 1]) ||
            (x < w - 1 && mask[p + 1]) ||
            (y > 0 && mask[p - w]) ||
            (y < h - 1 && mask[p + w]);
          if (!inside) continue;
          const i = p * 4;
          data[i] = fill[0];
          data[i + 1] = fill[1];
          data[i + 2] = fill[2];
          data[i + 3] = 255;
        }
      }
      ctx.putImageData(image, 0, 0);
      return true;
    }

    // ==========================================================================
    // input (Pointer Events: mouse, touch and stylus share one path)
    // ==========================================================================

    /**
     * Client coordinates -> normalised canvas coordinates. NOT clamped: when a
     * finger slides off the canvas mid-stroke (pointer capture keeps the events
     * coming) the line continues off the edge and is simply clipped, rather
     * than being smeared along the border.
     */
    function normalised(event) {
      const rect = canvas.getBoundingClientRect();
      return {
        x: (event.clientX - rect.left) / (rect.width || 1),
        y: (event.clientY - rect.top) / (rect.height || 1),
      };
    }

    /** If an undo/redo repaint is still queued, do it now before drawing on top. */
    function flushRender() {
      if (!renderQueued) return;
      renderQueued = false;
      renderAll();
    }

    function onPointerDown(event) {
      // Primary button / touch / pen only; ignore a second finger mid-stroke.
      if (event.button !== 0 || active) return;
      event.preventDefault();
      hideConfirm();
      flushRender();

      if (tool === 'fill') {
        const point = normalised(event);
        if (point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1) return;
        const op = { type: 'fill', color, x: point.x, y: point.y };
        if (floodFill(op)) {
          commit(op);
          saveCheckpoint(cursor - 1);
          rememberColor(color);
        }
        return;
      }

      try {
        canvas.setPointerCapture(event.pointerId);
      } catch (err) {
        /* capture can fail if the pointer is already gone; drawing still works */
      }
      const op = {
        type: 'stroke',
        mode: tool === 'eraser' ? 'erase' : 'draw',
        color,
        size,
        points: [normalised(event)],
      };
      active = { op, pointerId: event.pointerId };
      prepareStroke(op);
      drawStrokeSegment(op, 0);
      finishStrokeStyle();
    }

    function onPointerMove(event) {
      if (!active || event.pointerId !== active.pointerId) return;
      event.preventDefault();
      // Coalesced events recover the points the browser merged between
      // frames -- the main fix for gaps when drawing fast.
      const events =
        typeof event.getCoalescedEvents === 'function' ? event.getCoalescedEvents() : [];
      const list = events.length ? events : [event];

      const op = active.op;
      prepareStroke(op);
      const minDist = 0.75 / canvas.width; // skip sub-pixel jitter
      for (const e of list) {
        const point = normalised(e);
        const last = op.points[op.points.length - 1];
        if (Math.abs(point.x - last.x) < minDist && Math.abs(point.y - last.y) < minDist) continue;
        op.points.push(point);
        drawStrokeSegment(op, op.points.length - 1);
      }
      finishStrokeStyle();
    }

    /** pointerup / pointercancel / lostpointercapture all land here. */
    function onPointerEnd(event) {
      if (!active || (event && event.pointerId !== active.pointerId)) return;
      const op = active.op;
      active = null;
      if (event && canvas.hasPointerCapture && canvas.hasPointerCapture(event.pointerId)) {
        try {
          canvas.releasePointerCapture(event.pointerId);
        } catch (err) {
          /* already released */
        }
      }
      prepareStroke(op);
      drawStrokeEnd(op);
      finishStrokeStyle();
      commit(op);
      if (op.mode === 'draw') rememberColor(op.color);
      if (pendingResize) resizeBacking();
    }

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerEnd);
    canvas.addEventListener('pointercancel', onPointerEnd);
    canvas.addEventListener('lostpointercapture', onPointerEnd);
    // Safety net: if pointer capture failed, the pointerup may land outside the
    // canvas. Catch it at window level so a stroke can never get "stuck" on.
    // (With capture working, onPointerEnd simply runs once and the second call
    // is a no-op.)
    window.addEventListener('pointerup', onPointerEnd);
    window.addEventListener('pointercancel', onPointerEnd);
    // No long-press menu / image drag on the canvas.
    canvas.addEventListener('contextmenu', (event) => event.preventDefault());

    // Desktop shortcuts: Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl/Cmd+Y.
    function onKeyDown(event) {
      if (!(event.ctrlKey || event.metaKey)) return;
      const target = event.target;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if (!board.isConnected || board.closest('[hidden]')) return;
      const key = event.key.toLowerCase();
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault();
        undo();
      } else if ((key === 'z' && event.shiftKey) || key === 'y') {
        event.preventDefault();
        redo();
      }
    }
    document.addEventListener('keydown', onKeyDown);

    // ==========================================================================
    // sizing (crisp on high-DPI, rebuilt on resize / rotation)
    // ==========================================================================

    function idealBackingWidth() {
      const cssWidth = canvas.getBoundingClientRect().width || wrap.clientWidth || EXPORT_WIDTH;
      const dpr = window.devicePixelRatio || 1;
      return Math.round(
        Math.min(MAX_BACKING_WIDTH, Math.max(MIN_BACKING_WIDTH, cssWidth * dpr))
      );
    }

    function resizeBacking(force) {
      // Never swap the backing store mid-stroke; do it when the stroke ends.
      if (active) {
        pendingResize = true;
        return;
      }
      pendingResize = false;
      const width = idealBackingWidth();
      const change = Math.abs(width - canvas.width) / (canvas.width || 1);
      if (!force && change < RESIZE_THRESHOLD) {
        syncPreview();
        return;
      }
      canvas.width = width;
      canvas.height = Math.round(width * ASPECT);
      checkpoints.clear(); // they were taken at the old resolution
      renderAll();
    }

    let resizeObserver = null;
    let resizeFrame = null;
    function onResize() {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => {
        if (!destroyed) resizeBacking(false);
      });
    }
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(onResize);
      resizeObserver.observe(wrap);
    }
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);

    // ==========================================================================
    // initial paint
    // ==========================================================================

    wrap.style.background = BACKGROUNDS[background].color;
    canvas.width = MIN_BACKING_WIDTH;
    canvas.height = Math.round(MIN_BACKING_WIDTH * ASPECT);
    resizeBacking(true);
    renderRecent();
    syncToolbar();

    // ==========================================================================
    // public API (used by public/js/player.js)
    // ==========================================================================

    return {
      /** Has the player drawn anything that is still visible? */
      hasContent() {
        return hasContent() || Boolean(active);
      },

      /**
       * PNG data URL in the same 900x675 format as always: background colour
       * plus ink, scaled from whatever resolution the screen used.
       */
      toDataURL() {
        const out = document.createElement('canvas');
        out.width = EXPORT_WIDTH;
        out.height = EXPORT_HEIGHT;
        const octx = out.getContext('2d');
        octx.fillStyle = BACKGROUNDS[background].color;
        octx.fillRect(0, 0, EXPORT_WIDTH, EXPORT_HEIGHT);
        octx.imageSmoothingQuality = 'high';
        octx.drawImage(canvas, 0, 0, EXPORT_WIDTH, EXPORT_HEIGHT);
        return out.toDataURL('image/png');
      },

      /** Clear without confirmation (undoable). */
      clear() {
        clearCanvas();
      },

      /** Remove global listeners. Call when the board is thrown away. */
      destroy() {
        destroyed = true;
        hideConfirm();
        document.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('pointerup', onPointerEnd);
        window.removeEventListener('pointercancel', onPointerEnd);
        window.removeEventListener('resize', onResize);
        window.removeEventListener('orientationchange', onResize);
        if (resizeObserver) resizeObserver.disconnect();
        cancelAnimationFrame(resizeFrame);
        checkpoints.clear();
      },
    };
  }

  Quiz.drawing = {
    mount,
    WIDTH: EXPORT_WIDTH,
    HEIGHT: EXPORT_HEIGHT,
    PALETTE,
  };
})((window.Quiz = window.Quiz || {}));
