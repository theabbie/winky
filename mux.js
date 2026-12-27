// Minimal fragmented-MP4 muxer with CENC ('cenc' AES-CTR) sample encryption, H.264 video only.

const enc = new TextEncoder();
const u16 = (n) => [(n >>> 8) & 255, n & 255];
const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u64 = (n) => [...u32(Math.floor(n / 2 ** 32)), ...u32(n >>> 0)];
const str = (s) => [...enc.encode(s)];
const zeros = (n) => new Array(n).fill(0);

function concat(parts) {
  const flat = parts.map((p) => (p instanceof Uint8Array ? p : typeof p === 'number' ? Uint8Array.of(p) : concat(p)));
  const out = new Uint8Array(flat.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of flat) { out.set(p, o); o += p.length; }
  return out;
}

const box = (type, ...payload) => {
  const body = concat(payload);
  return concat([u32(body.length + 8), str(type), body]);
};
const fullbox = (type, version, flags, ...payload) =>
  box(type, [version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255], ...payload);

export const hex = (s) => Uint8Array.from(s.match(/../g).map((b) => parseInt(b, 16)));
export const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

const MATRIX = [...u32(0x10000), ...zeros(12), ...u32(0x10000), ...zeros(12), ...u32(0x40000000)];

/** Init segment. avcC = raw avcC box payload (VideoDecoderConfig.description). */
export function initSegment({ width, height, timescale, avcC, keyId, psshBox }) {
  const sinf = box('sinf',
    box('frma', str('avc1')),
    fullbox('schm', 0, 0, str('cenc'), u32(0x10000)),
    box('schi', fullbox('tenc', 0, 0, [0, 0, 1, 8], keyId)));
  const encv = box('encv',
    zeros(6), u16(1), zeros(16), u16(width), u16(height),
    u32(0x480000), u32(0x480000), u32(0), u16(1), zeros(32), u16(0x18), u16(0xffff),
    box('avcC', avcC), sinf);
  const stbl = box('stbl',
    fullbox('stsd', 0, 0, u32(1), encv),
    fullbox('stts', 0, 0, u32(0)), fullbox('stsc', 0, 0, u32(0)),
    fullbox('stsz', 0, 0, u32(0), u32(0)), fullbox('stco', 0, 0, u32(0)));
  const minf = box('minf',
    fullbox('vmhd', 0, 1, zeros(8)),
    box('dinf', fullbox('dref', 0, 0, u32(1), fullbox('url ', 0, 1))),
    stbl);
  const mdia = box('mdia',
    fullbox('mdhd', 0, 0, u32(0), u32(0), u32(timescale), u32(0), u16(0x55c4), u16(0)),
    fullbox('hdlr', 0, 0, u32(0), str('vide'), zeros(12), str('VideoHandler\0')),
    minf);
  const trak = box('trak',
    fullbox('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(0), zeros(8), u16(0), u16(0), u16(0), u16(0),
      MATRIX, u32(width << 16), u32(height << 16)),
    mdia);
  return concat([
    box('ftyp', str('isom'), u32(0x200), str('isom'), str('iso6'), str('avc1'), str('cenc')),
    box('moov',
      fullbox('mvhd', 0, 0, u32(0), u32(0), u32(timescale), u32(0), u32(0x10000), u16(0x100), zeros(10),
        MATRIX, zeros(24), u32(2)),
      trak,
      box('mvex', fullbox('trex', 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0))),
      psshBox),
  ]);
}

/**
 * Split an AVCC sample into CENC subsamples: parameter-set / SEI NALs and each slice's length
 * prefix, NAL header and slice header stay clear; the rest of each slice NAL is encrypted.
 */
const SLICE_CLEAR = 32;
function subsamples(data) {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out = [];
  let clearRun = 0;
  for (let off = 0; off < data.length;) {
    const len = dv.getUint32(off);
    const type = data[off + 4] & 0x1f;
    if ((type === 1 || type === 5) && len > SLICE_CLEAR) {
      out.push([clearRun + 4 + SLICE_CLEAR, len - SLICE_CLEAR]);
      clearRun = 0;
    } else {
      clearRun += 4 + len;
    }
    off += 4 + len;
  }
  if (clearRun) out.push([clearRun, 0]);
  return out;
}

/** AES-128-CTR encrypt the encrypted ranges of one sample. IV is 8 bytes, counter block = IV || 0. */
async function encryptSample(cryptoKey, data, iv8) {
  const subs = subsamples(data);
  const out = data.slice();
  const ranges = [];
  let pos = 0;
  for (const [clear, encLen] of subs) {
    pos += clear;
    if (encLen) ranges.push([pos, encLen]);
    pos += encLen;
  }
  const total = ranges.reduce((a, r) => a + r[1], 0);
  const plain = new Uint8Array(total);
  let o = 0;
  for (const [s, l] of ranges) { plain.set(data.subarray(s, s + l), o); o += l; }
  const counter = new Uint8Array(16);
  counter.set(iv8);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CTR', counter, length: 64 }, cryptoKey, plain));
  o = 0;
  for (const [s, l] of ranges) { out.set(cipher.subarray(o, o + l), s); o += l; }
  return { data: out, subs };
}

export const importKey = (rawKey) => crypto.subtle.importKey('raw', rawKey, 'AES-CTR', false, ['encrypt']);

/**
 * Media segment (moof+mdat) for a run of samples.
 * samples: [{data: Uint8Array(AVCC), key: bool}], all of duration `duration` timescale units.
 */
export async function mediaSegment({ seq, baseTime, duration, samples, cryptoKey, ivCounter }) {
  const encrypted = [];
  for (let i = 0; i < samples.length; i++) {
    const iv = new Uint8Array(8);
    new DataView(iv.buffer).setUint32(4, (ivCounter + i) >>> 0);
    encrypted.push({ iv, ...(await encryptSample(cryptoKey, samples[i].data, iv)) });
  }
  const n = samples.length;
  const sencBody = encrypted.map((e) => [e.iv, u16(e.subs.length), ...e.subs.map(([c, p]) => [u16(c), u32(p)])]);
  const sizes = encrypted.map((e) => 8 + 2 + 6 * e.subs.length);

  const build = (dataOffset, saioOffset) => {
    const parts = [
      fullbox('tfhd', 0, 0x20000, u32(1)),
      fullbox('tfdt', 1, 0, u64(baseTime)),
      fullbox('trun', 0, 0x701, u32(n), u32(dataOffset),
        ...encrypted.map((e, i) => [u32(duration), u32(e.data.length), u32(samples[i].key ? 0x02000000 : 0x01010000)])),
      fullbox('saiz', 0, 0, [0], u32(n), sizes),
      fullbox('saio', 0, 0, u32(1), u32(saioOffset)),
      fullbox('senc', 0, 2, u32(n), sencBody),
    ];
    return parts;
  };
  const mfhd = fullbox('mfhd', 0, 0, u32(seq));
  const sizeOf = (arr) => arr.reduce((a, p) => a + p.length, 0);
  const probe = build(0, 0);
  const sencHeader = 8 + 4 + 4;
  const trafSize = 8 + sizeOf(probe);
  const moofSize = 8 + mfhd.length + trafSize;
  const saioOffset = 8 + mfhd.length + 8 + sizeOf(probe.slice(0, 5)) + sencHeader;
  const parts = build(moofSize + 8, saioOffset);
  const moof = box('moof', mfhd, box('traf', ...parts));
  const mdat = box('mdat', ...encrypted.map((e) => e.data));
  return concat([moof, mdat]);
}