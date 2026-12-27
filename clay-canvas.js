// Host for a Clay-based wasm UI (see quiz/quiz.c): feeds winky input events to the wasm module and
// paints the flat render-command buffer it returns onto a canvas. Independent of winky itself;
// the returned function matches winky's `draw(ctx, t, w, h, inputs)`.
//
// Wasm contract: exports init(w,h) pointer_move(x,y) pointer_click(x,y) key(code) frame(dt)->count
// commands()->ptr (21x4-byte records, see Cmd in quiz.c), take_link()->id (0 none), cursor()->1 if over something
// clickable; imports env.measure(ptr,len,size,fontId)->width.

const FONT = (size, id) => `${id === 1 ? 600 : 400} ${size}px Inter, system-ui, -apple-system, "Segoe UI", sans-serif`;
const KEYS = { ArrowLeft: 1, ArrowRight: 2, Enter: 3, '1': 11, '2': 12, '3': 13, '4': 14, a: 11, b: 12, c: 13, d: 14 };
const WORDS = 21;
// GitHub mark, 24x24 viewBox (Simple Icons, CC0)
const GITHUB = new Path2D('M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12');

/**
 * @param {object} o
 * @param {string} o.wasmUrl
 * @param {number} o.width   logical UI width (the canvas may be larger; it is scaled to fit)
 * @param {number} o.height  logical UI height; call draw.resize(w, h) to change both later
 * @param {Object<number,string>} [o.links]  link id (from the wasm module) -> URL, opened in the same tab when clicked
 * @param {(cursor: 'pointer'|'default')=>void} [o.onCursor]  called when the pointer moves on/off something clickable
 */
export async function createClayCanvas({ wasmUrl, width, height, links = {}, onCursor }) {
  const text = new TextDecoder();
  const measureCtx = new OffscreenCanvas(1, 1).getContext('2d');
  let mem;
  const str = (ptr, len) => text.decode(new Uint8Array(mem.buffer, ptr, len));

  const { instance } = await WebAssembly.instantiateStreaming(fetch(wasmUrl), {
    env: {
      measure(ptr, len, size, fontId) {
        measureCtx.font = FONT(size, fontId);
        return measureCtx.measureText(str(ptr, len)).width;
      },
    },
  });
  const x = instance.exports;
  mem = x.memory;
  const err = x.init(width, height);
  if (err) throw new Error(`clay arena too small, needs ${-err} bytes`);

  let last = null, lastCursor = 'default';
  draw.resize = (w, h) => { width = w; height = h; x.resize(w, h); };
  return draw;

  function draw(ctx, t, w, h, inputs) {
    const s = w / width;
    for (const e of inputs) {
      if (e.type === 'move') x.pointer_move(e.x / s, e.y / s);
      else if (e.type === 'click') x.pointer_click(e.x / s, e.y / s);
      else if (e.type === 'key' && KEYS[e.key] !== undefined) x.key(KEYS[e.key]);
    }
    const n = x.frame(last === null ? 1 / 60 : t - last);
    last = t;
    const link = x.take_link();
    if (link && links[link]) location.assign(links[link]); // same-tab navigation
    const cursor = x.cursor() ? 'pointer' : 'default';
    if (cursor !== lastCursor) { lastCursor = cursor; onCursor?.(cursor); }

    const dv = new DataView(mem.buffer);
    const base = x.commands();
    ctx.setTransform(s, 0, 0, s, 0, 0);
    ctx.clearRect(0, 0, width, height);
    for (let i = 0; i < n; i++) {
      const o = base + i * WORDS * 4;
      const f = (k) => dv.getFloat32(o + k * 4, true);
      const d = (k) => dv.getInt32(o + k * 4, true);
      const type = d(0), bx = f(1), by = f(2), bw = f(3), bh = f(4);
      const color = `rgba(${f(5)},${f(6)},${f(7)},${f(8) / 255})`;
      const radii = [f(9), f(10), f(11), f(12)];
      if (type === 1) {
        ctx.fillStyle = color;
        ctx.beginPath(); ctx.roundRect(bx, by, bw, bh, radii); ctx.fill();
      } else if (type === 2) {
        const bwid = d(17);
        ctx.strokeStyle = color; ctx.lineWidth = bwid;
        ctx.beginPath(); ctx.roundRect(bx + bwid / 2, by + bwid / 2, bw - bwid, bh - bwid, radii.map((r) => Math.max(0, r - bwid / 2))); ctx.stroke();
      } else if (type === 3) {
        ctx.font = FONT(d(15), d(16));
        ctx.fillStyle = color; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
        ctx.fillText(str(d(13), d(14)), bx, by + bh / 2);
      } else if (type === 7) {
        ctx.save(); ctx.translate(bx, by); ctx.scale(bw / 24, bh / 24); ctx.fillStyle = color; ctx.fill(GITHUB); ctx.restore();
      } else if (type === 5) {
        ctx.save(); ctx.beginPath(); ctx.rect(bx, by, bw, bh); ctx.clip();
      } else if (type === 6) {
        ctx.restore();
      }
    }
  }
}
