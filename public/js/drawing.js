/**
 * public/js/drawing.js
 * -----------------------------------------------------------------------------
 * The drawing canvas for drawing questions. Touch/mouse/stylus all go through
 * Pointer Events, so one code path covers phones, tablets and desktops.
 *
 * Mobile notes (the fiddly bits, in case you change this):
 *   - `touch-action: none` on the canvas (see styles.css) stops the browser
 *     scrolling or pinch-zooming the page while a finger is drawing.
 *   - the canvas has a FIXED logical resolution and is stretched with CSS, so
 *     the exported PNG is the same size regardless of screen, and pointer
 *     coordinates just need scaling by the displayed/logical ratio.
 *   - strokes are stored as data (not just painted) so Undo can repaint, and so
 *     a future feature could stream them live to the host.
 */
(function (Quiz) {
  const WIDTH = 900;
  const HEIGHT = 675; // 4:3
  const COLORS = ['#111827', '#ef4444', '#f59e0b', '#22c55e', '#3b82f6', '#a855f7'];
  const SIZES = [4, 12, 28];

  /**
   * Build a canvas + toolbar inside `container`.
   * @param {HTMLElement} container
   * @returns {{hasContent: Function, toDataURL: Function, clear: Function}}
   */
  function mount(container) {
    container.textContent = '';

    const wrap = Quiz.ui.el('div', { className: 'canvas-wrap' });
    const canvas = Quiz.ui.el('canvas', {
      attrs: { id: 'draw-canvas', width: WIDTH, height: HEIGHT },
    });
    wrap.appendChild(canvas);

    const tools = Quiz.ui.el('div', { className: 'draw-tools' });
    const ctx = canvas.getContext('2d');

    /** @type {Array<{color: string, size: number, points: Array<{x: number, y: number}>}>} */
    let strokes = [];
    let current = null;
    let color = COLORS[0];
    let size = SIZES[1];

    // --- toolbar ------------------------------------------------------------
    COLORS.forEach((swatchColor) => {
      const button = Quiz.ui.el('button', {
        className: 'swatch' + (swatchColor === color ? ' is-selected' : ''),
        attrs: { type: 'button', 'aria-label': `Colour ${swatchColor}`, style: `background:${swatchColor}` },
      });
      button.addEventListener('click', () => {
        color = swatchColor;
        tools.querySelectorAll('.swatch').forEach((s) => s.classList.remove('is-selected'));
        button.classList.add('is-selected');
      });
      tools.appendChild(button);
    });

    const sizeButton = Quiz.ui.el('button', {
      className: 'btn btn-ghost btn-sm',
      text: 'Brush: M',
      attrs: { type: 'button' },
    });
    sizeButton.addEventListener('click', () => {
      size = SIZES[(SIZES.indexOf(size) + 1) % SIZES.length];
      sizeButton.textContent = `Brush: ${['S', 'M', 'L'][SIZES.indexOf(size)]}`;
    });
    tools.appendChild(sizeButton);

    const eraserButton = Quiz.ui.el('button', {
      className: 'btn btn-ghost btn-sm',
      text: 'Eraser',
      attrs: { type: 'button' },
    });
    eraserButton.addEventListener('click', () => {
      // The canvas background is opaque white, so "erasing" is just painting
      // white. Simpler than compositing modes and it exports correctly.
      color = '#ffffff';
      tools.querySelectorAll('.swatch').forEach((s) => s.classList.remove('is-selected'));
    });
    tools.appendChild(eraserButton);

    const undoButton = Quiz.ui.el('button', {
      className: 'btn btn-ghost btn-sm',
      text: 'Undo',
      attrs: { type: 'button' },
    });
    undoButton.addEventListener('click', () => {
      strokes.pop();
      redraw();
    });
    tools.appendChild(undoButton);

    const clearButton = Quiz.ui.el('button', {
      className: 'btn btn-ghost btn-sm',
      text: 'Clear',
      attrs: { type: 'button' },
    });
    clearButton.addEventListener('click', () => {
      strokes = [];
      redraw();
    });
    tools.appendChild(clearButton);

    container.appendChild(wrap);
    container.appendChild(tools);

    // --- painting -----------------------------------------------------------
    function redraw() {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, WIDTH, HEIGHT);
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      strokes.forEach(drawStroke);
    }

    function drawStroke(stroke) {
      ctx.strokeStyle = stroke.color;
      ctx.lineWidth = stroke.size;
      ctx.beginPath();
      stroke.points.forEach((point, i) => {
        if (i === 0) ctx.moveTo(point.x, point.y);
        else ctx.lineTo(point.x, point.y);
      });
      // A single tap should still leave a dot.
      if (stroke.points.length === 1) {
        ctx.lineTo(stroke.points[0].x + 0.01, stroke.points[0].y);
      }
      ctx.stroke();
    }

    /** Screen coordinates -> canvas coordinates. */
    function pointFrom(event) {
      const rect = canvas.getBoundingClientRect();
      return {
        x: ((event.clientX - rect.left) / rect.width) * WIDTH,
        y: ((event.clientY - rect.top) / rect.height) * HEIGHT,
      };
    }

    canvas.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      canvas.setPointerCapture(event.pointerId);
      current = { color, size, points: [pointFrom(event)] };
      strokes.push(current);
      redraw();
    });

    canvas.addEventListener('pointermove', (event) => {
      if (!current) return;
      event.preventDefault();
      current.points.push(pointFrom(event));
      // Draw just the new segment rather than repainting everything -- keeps
      // drawing smooth on slower phones.
      const points = current.points;
      ctx.strokeStyle = current.color;
      ctx.lineWidth = current.size;
      ctx.beginPath();
      ctx.moveTo(points[points.length - 2].x, points[points.length - 2].y);
      ctx.lineTo(points[points.length - 1].x, points[points.length - 1].y);
      ctx.stroke();
    });

    function endStroke(event) {
      if (!current) return;
      if (event && canvas.hasPointerCapture(event.pointerId)) {
        canvas.releasePointerCapture(event.pointerId);
      }
      current = null;
    }
    canvas.addEventListener('pointerup', endStroke);
    canvas.addEventListener('pointercancel', endStroke);

    redraw();

    return {
      /** Has the player actually drawn anything? */
      hasContent() {
        return strokes.length > 0;
      },
      /** @returns {string} PNG data URL, ready to send to the server. */
      toDataURL() {
        return canvas.toDataURL('image/png');
      },
      clear() {
        strokes = [];
        redraw();
      },
    };
  }

  Quiz.drawing = { mount, WIDTH, HEIGHT };
})((window.Quiz = window.Quiz || {}));
