// winky: client-side Widevine-protected video player.
// A live stream rendered in real time: a user function draws each frame as wall-clock time passes
// (and sees input events since the previous frame), frames are H.264-encoded (WebCodecs),
// CENC-encrypted and muxed to fMP4 in the page, and served to Shaka Player through an in-memory
// `winky://` URL scheme as a dynamic DASH stream. Shaka handles MSE, EME, license exchange, buffering and seeking. The only network call
// is the Widevine license request. Requires the global `shaka` (Shaka Player).

import { initSegment, mediaSegment, importKey, hex, b64 } from './mux.js';

const STYLE = `
.winky-root{position:relative;width:100%;height:100%;background:#000;overflow:hidden;-webkit-tap-highlight-color:transparent;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;touch-action:manipulation}
.winky-root video{width:100%;height:100%;object-fit:contain;display:block;pointer-events:none;outline:none}
`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Preference order: hardware DRM where the device has it, software otherwise. Pass drm.robustness as a
// single level (e.g. 'HW_SECURE_ALL') to refuse playback on devices that can't provide it.
const DEFAULT_ROBUSTNESS = ['HW_SECURE_ALL', 'SW_SECURE_DECODE'];
const SCHEME = 'winky';
const ORIGIN = `${SCHEME}://local/`;
const FRAME_DUR = 1000;

const bytesToB64 = (u8) => btoa(String.fromCharCode(...u8));

// availabilityTimeOffset: Shaka never assumes segments shorter than 1s (its maxSegmentDuration floor)
// and holds the live edge that far back; an offset of 1s cancels it for our chunked, sub-second segments.
function manifest({ width, height, fps, codec, segFrames, startTime, keyId, psshBox, latency }) {
  const kid = keyId.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
  return `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="dynamic" profiles="urn:mpeg:dash:profile:isoff-live:2011" availabilityStartTime="${new Date(startTime).toISOString()}" maxSegmentDuration="PT${segFrames / fps}S" timeShiftBufferDepth="PT30S" minimumUpdatePeriod="PT3600S" minBufferTime="PT${latency}S" suggestedPresentationDelay="PT${latency}S">
  <UTCTiming schemeIdUri="urn:mpeg:dash:utc:direct:2014" value="${new Date().toISOString()}"/>
  <Period id="1" start="PT0S">
    <AdaptationSet contentType="video" mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="${kid}"/>
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed">
        <cenc:pssh>${psshBox}</cenc:pssh>
      </ContentProtection>
      <SegmentTemplate timescale="${fps * FRAME_DUR}" duration="${segFrames * FRAME_DUR}" startNumber="1" availabilityTimeOffset="${Math.max(1, segFrames / fps)}" availabilityTimeComplete="false" initialization="init.mp4" media="seg-$Number$.m4s"/>
      <Representation id="v" codecs="${codec}" width="${width}" height="${height}" frameRate="${fps}" bandwidth="3000000"/>
    </AdaptationSet>
  </Period>
</MPD>`;
}

/**
 * @param {HTMLElement} container
 * @param {object} opts
 * @param {(ctx:CanvasRenderingContext2D, t:number, w:number, h:number, inputs:object[])=>void} opts.draw
 *   Called once per frame in real time. `inputs` are the input events ({type:'click', x, y} in
 *   frame pixels) received since the previous frame; they can only affect this and later frames.
 * @param {(e: {code?: number, message?: string})=>void} [opts.onerror]  playback/DRM failure (code 6001 = device can't provide the requested DRM level)
 * @param {(reason: string, hint: {scale: number})=>void} [opts.onstall]  stream needs a restart (stalled, too far behind live, tab was hidden, never loaded, encoder overloaded). Call destroy() and create a new player; if hint.scale < 1, create it at that fraction of the size.
 * @param {number} [opts.width=1280]  requested stream size; the stream may come out smaller if the device's encoder can't do it (draw() always gets the real w,h)
 * @param {number} [opts.fps=60]
 * @param {number} [opts.latency=0.1]  target live latency in seconds (click-to-display is ~0.25s in Chrome)
 * @param {number} [opts.segmentSeconds=0.1]
 * @param {number} [opts.bitrate]  bits/s, default 0.2 bits per pixel per frame
 * @param {object} opts.drm  {keySystem, licenseUrl, keyId, key, psshBox, robustness?: string | string[], headers?}
 */
export function createPlayer(container, opts) {
  const { shaka } = window;
  if (!shaka) throw new Error('winky needs Shaka Player loaded as global `shaka`');
  if (!window.VideoEncoder) throw new Error('winky needs WebCodecs VideoEncoder');
  shaka.polyfill.installAll();

  const { draw, drm, width: reqW = 1280, height: reqH = 720, fps = 60, onstatus = () => {}, onerror = () => {}, onstall = () => {}, latency = 0.1, segmentSeconds = 0.1 } = opts;
  let width = reqW, height = reqH; // actual stream size; may shrink to what the device's encoder supports (see pickEncoder)
  const bitrateFor = (w, h) => opts.bitrate ?? Math.round(w * h * fps * 0.2); // bits/s; too low and the encoder skips frames
  const codec = 'avc1.42E033';
  const segFrames = Math.max(1, Math.round(fps * segmentSeconds));
  const keyId = hex(drm.keyId);

  if (!document.getElementById('winky-style')) {
    document.head.appendChild(Object.assign(document.createElement('style'), { id: 'winky-style', textContent: STYLE }));
  }
  const root = Object.assign(document.createElement('div'), { className: 'winky-root' });
  const video = Object.assign(document.createElement('video'), { muted: true, playsInline: true, disablePictureInPicture: true });
  video.setAttribute('controlsList', 'nodownload noremoteplayback');
  root.appendChild(video);
  container.appendChild(root);

  // Hardware H.264 encoders have size limits (e.g. Android: 1920 on the long side) and Chrome refuses to
  // configure `prefer-hardware` beyond them instead of falling back, so probe: hardware first, shrinking
  // the frame in steps, and software only if hardware can't be used at any size.
  const SCALES = [1, 0.9, 0.8, 0.7, 0.6, 0.5];
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  async function pickEncoder() {
    for (const hw of ['prefer-hardware', 'prefer-software']) {
      for (const k of SCALES) {
        const w = even(reqW * k), h = even(reqH * k);
        const cfg = { codec, width: w, height: h, bitrate: bitrateFor(w, h), framerate: fps, avc: { format: 'avc' }, latencyMode: 'realtime', hardwareAcceleration: hw };
        let ok = false;
        try { ok = (await VideoEncoder.isConfigSupported(cfg)).supported; } catch { /* unsupported */ }
        if (ok) {
          width = w; height = h;
          onstatus(`encoder: ${hw} ${w}x${h}${k < 1 ? ` (requested ${reqW}x${reqH})` : ''}`);
          return cfg;
        }
      }
    }
    throw new Error(`no supported H.264 encoder configuration for ${reqW}x${reqH}`);
  }
  let canvas, ctx, encoderConfig;
  const setup = pickEncoder().then((cfg) => {
    encoderConfig = cfg;
    canvas = Object.assign(document.createElement('canvas'), { width, height });
    ctx = canvas.getContext('2d');
  });
  let setupFailed = false;
  setup.catch((e) => { setupFailed = true; onstatus('encoder setup failed: ' + e.message); onerror({ code: 'ENCODER', message: e.message }); });
  const keyPromise = importKey(hex(drm.key));

  // --- live pipeline ---------------------------------------------------------------------
  const startTime = Date.now();
  const inputs = [];
  // Each segment is a list of per-frame fragments (moof+mdat) that can be streamed to the player
  // while the segment is still being produced (CMAF chunked delivery).
  const segments = new Map(); // segment number -> {frags: Promise<Uint8Array>[], done, changed, notify}
  const slot = (num) => {
    if (!segments.has(num)) {
      const sl = { frags: [], done: false };
      const arm = () => (sl.changed = new Promise((r) => (sl.wake = r)));
      arm();
      sl.notify = () => { const w = sl.wake; arm(); w(); };
      segments.set(num, sl);
    }
    return segments.get(num);
  };
  async function readSegment(num, onChunk) {
    const sl = slot(num);
    for (let i = 0; ;) {
      if (i < sl.frags.length) { const t = performance.now(); await onChunk(await sl.frags[i++]); ema('deliverMs', performance.now() - t); }
      else if (sl.done) return;
      else await sl.changed;
    }
  }
  let resolveInit;
  const initPromise = new Promise((r) => (resolveInit = r));
  let stopped = false;
  const stats = { encodeMs: 0, encryptMs: 0, deliverMs: 0 }; // rolling averages, per frame
  const ema = (k, v) => (stats[k] = stats[k] ? stats[k] * 0.9 + v * 0.1 : v);
  const drawnAt = new Map();

  async function produce() {
    await setup;
    const cryptoKey = await keyPromise;
    let outN = 0;
    const encoder = new VideoEncoder({
      error: (e) => onstatus('encoder error: ' + e.message),
      output: (chunk, meta) => {
        if (meta?.decoderConfig?.description) {
          resolveInit(initSegment({ width, height, timescale: fps * FRAME_DUR, keyId, psshBox: b64(drm.psshBox),
            avcC: new Uint8Array(meta.decoderConfig.description) }));
        }
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        const n = outN++;
        ema('encodeMs', performance.now() - drawnAt.get(n));
        drawnAt.delete(n);
        const outAt = performance.now();
        const num = Math.floor(n / segFrames) + 1;
        const sl = slot(num);
        sl.frags.push(mediaSegment({
          seq: n + 1, baseTime: n * FRAME_DUR, duration: FRAME_DUR, samples: [{ data, key: chunk.type === 'key' }],
          cryptoKey, ivCounter: n + 1,
        }).then((u8) => { ema('encryptMs', performance.now() - outAt); sl.deliveredAt = performance.now(); return u8; }));
        if (n % segFrames === segFrames - 1) sl.done = true;
        sl.notify();
        segments.delete(num - 60); // keep ~30s
      },
    });
    encoder.configure(encoderConfig);

    const t0 = performance.now();
    for (let n = 0; !stopped; n++) {
      if (document.hidden) { await sleep(250); continue; } // timers are throttled in hidden tabs; the watchdog restarts the stream on return
      const wait = t0 + (n * 1000) / fps - performance.now();
      if (wait > 0) await sleep(wait);
      const d0 = performance.now();
      draw(ctx, n / fps, width, height, inputs.splice(0));
      const d1 = performance.now();
      drawnAt.set(n, d1);
      const frame = new VideoFrame(canvas, { timestamp: Math.round((n * 1e6) / fps) });
      const d2 = performance.now();
      encoder.encode(frame, { keyFrame: n % segFrames === 0 });
      frame.close();
      ema('drawMs', d1 - d0); ema('frameMs', d2 - d1); ema('submitMs', performance.now() - d2);
      stats.queue = encoder.encodeQueueSize;
    }
    encoder.close();
  }
  produce().catch((e) => onstatus('producer error: ' + e.message));

  // Pointer -> frame coordinates (video is letterboxed with object-fit: contain).
  const toFrame = (e) => {
    const r = video.getBoundingClientRect();
    const scale = Math.min(r.width / width, r.height / height);
    const x = (e.clientX - r.left - (r.width - width * scale) / 2) / scale;
    const y = (e.clientY - r.top - (r.height - height * scale) / 2) / scale;
    return x >= 0 && y >= 0 && x < width && y < height ? { x, y } : null;
  };
  root.addEventListener('contextmenu', (e) => e.preventDefault()); // no long-press / right-click menu on the stream
  root.addEventListener('pointerdown', (e) => {
    const p = toFrame(e);
    if (p) inputs.push({ type: 'click', ...p, time: performance.now() });
  });
  root.addEventListener('pointermove', (e) => {
    const p = toFrame(e);
    if (!p) return;
    const last = inputs[inputs.length - 1];
    if (last?.type === 'move') Object.assign(last, p); // only the latest position matters per frame
    else inputs.push({ type: 'move', ...p });
  });
  const onKey = (e) => inputs.push({ type: 'key', key: e.key, time: performance.now() });
  addEventListener('keydown', onKey);

  async function resource(path, request) {
    if (path === 'manifest.mpd') {
      await setup;
      return new TextEncoder().encode(manifest({ width, height, fps, codec, segFrames, startTime, latency, keyId: drm.keyId, psshBox: drm.psshBox }));
    }
    if (path === 'init.mp4') return initPromise;
    const num = Number(/^seg-(\d+)\.m4s$/.exec(path)?.[1]);
    if (!num) throw new Error('unknown winky resource ' + path);
    if (request.streamDataCallback) {
      await readSegment(num, request.streamDataCallback);
      return new Uint8Array(0);
    }
    const parts = [];
    await readSegment(num, (u8) => parts.push(u8));
    return Uint8Array.from(parts.flatMap((p) => [...p]));
  }

  shaka.net.NetworkingEngine.registerScheme(SCHEME, (uri, request, type) => shaka.util.AbortableOperation.notAbortable(
    resource(uri.slice(ORIGIN.length), request).then((u8) => ({
      uri, originalUri: uri, data: u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength), headers: {},
    })),
  ));

  const player = new shaka.Player();
  player.configure({
    streaming: { lowLatencyMode: true, bufferingGoal: latency, rebufferingGoal: 0.05, liveSync: { enabled: true, targetLatency: latency, targetLatencyTolerance: 0.2, minPlaybackRate: 0.9, maxPlaybackRate: 1.1 } },
    manifest: { defaultPresentationDelay: latency },
    drm: {
      servers: { [drm.keySystem]: drm.licenseUrl },
      advanced: { [drm.keySystem]: { videoRobustness: [].concat(drm.robustness ?? DEFAULT_ROBUSTNESS) } },
    },
  });
  if (drm.headers) {
    player.getNetworkingEngine().registerRequestFilter((type, req) => {
      if (type === shaka.net.NetworkingEngine.RequestType.LICENSE) Object.assign(req.headers, drm.headers);
    });
  }
  player.addEventListener('error', (e) => { onstatus('shaka error: ' + e.detail.code + ' ' + (e.detail.message || '')); onerror(e.detail); });
  player.addEventListener('drmsessionupdate', () => onstatus('license installed'));

  // Highest level in the preference list this device supports, i.e. the one Shaka selects. (Shaka's own
  // player.drmInfo() reports the first candidate in the list, not the selected one, so it can't be used.)
  async function robustness() {
    const mime = `video/mp4; codecs="${codec}"`;
    for (const level of [].concat(drm.robustness ?? DEFAULT_ROBUSTNESS)) {
      try {
        await navigator.requestMediaKeySystemAccess(drm.keySystem, [{ initDataTypes: ['cenc'], videoCapabilities: [{ contentType: mime, robustness: level }] }]);
        return level;
      } catch { /* try next */ }
    }
    return null;
  }

  const loaded = setup.then(() => player.attach(video)).then(() => player.load(`${ORIGIN}manifest.mpd`, null, 'application/dash+xml'))
    .then(() => { loadedOk = true; return robustness().then((r) => onstatus(`loaded, drm: ${player.keySystem()}, robustness: ${r}`)); })
    .catch((e) => { onstatus('load failed: ' + (e.message || e.code)); onerror(e); throw e; });

  // --- watchdog: a starved or stalled stream (hidden tab, background load, slow device) can't recover
  // by itself because the live timeline is tied to the wall clock, so ask the host to restart it. ------
  const createdAt = performance.now();
  let hiddenAt = document.hidden ? createdAt : null, lastTime = -1, lastAdvance = createdAt, lateChecks = 0, overload = 0, fired = false, loadedOk = false;
  const stall = (why, scale = 1) => { if (!fired && !stopped) { fired = true; onstatus('restart needed: ' + why); onstall(why, { scale }); } };
  const onVisibility = () => {
    if (document.hidden) { hiddenAt = performance.now(); return; }
    if (hiddenAt !== null && performance.now() - hiddenAt > 1500) stall('tab was hidden');
    hiddenAt = null;
  };
  document.addEventListener('visibilitychange', onVisibility);
  const watchdog = setInterval(() => {
    if (stopped || fired || setupFailed) return; // an unsupported device won't be fixed by restarting
    const now = performance.now();
    if (document.hidden) { lastAdvance = now; return; }
    if (!loadedOk) { if (now - createdAt > 12000) stall('did not load'); return; }
    if (video.currentTime > lastTime + 0.05) { lastTime = video.currentTime; lastAdvance = now; }
    if (!video.paused && now - lastAdvance > 4000) return stall('playback stalled');
    // The device's encoder can't sustain this size and frame rate: frames pile up and latency grows without bound.
    overload = stats.queue > 20 ? overload + 1 : 0; // ~1/3s of frames backed up, 3 checks in a row (a real overload was 100+; brief encoder warm-up blips are not)
    if (overload >= 3) return stall('encoder overloaded', 0.75);
    const live = player.getStats().liveLatency;
    lateChecks = live > 3 ? lateChecks + 1 : 0;
    if (lateChecks >= 3) stall('too far behind live');
  }, 1000);

  return {
    video,
    player,
    stats,
    loaded,
    /** Resolves to the DRM robustness level in use (first supported level of drm.robustness), e.g. 'SW_SECURE_DECODE'. */
    robustness,
    async play() { await loaded; await video.play(); },
    async destroy() {
      stopped = true;
      // Release requests Shaka is waiting on (segments that will never be produced now), or its destroy() hangs.
      for (const sl of segments.values()) { sl.done = true; sl.notify(); }
      resolveInit(new Uint8Array(0));
      clearInterval(watchdog); document.removeEventListener('visibilitychange', onVisibility); removeEventListener('keydown', onKey);
      await player.destroy();
      root.remove();
    },
  };
}