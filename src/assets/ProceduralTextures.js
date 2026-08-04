import * as THREE from 'three';
import { makeRNG } from '../core/Noise.js';

/**
 * Procedural texture generation.
 *
 * Every texture in the project is synthesised on a canvas at load time. That
 * choice buys three things: zero network requests, no licensing questions, and
 * seamless tiling by construction. The cost is a few hundred milliseconds of
 * canvas work at startup, which is hidden behind the loading screen.
 *
 * Every generator wraps its noise modulo the canvas size, so all outputs tile
 * without visible seams.
 */

const cache = new Map();

function canvas(size) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  return c;
}

function finish(c, { repeat = 1, srgb = false, aniso = 8 } = {}) {
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat, repeat);
  tex.anisotropy = aniso;
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Value noise on a wrapped lattice. Written inline rather than reusing the
 * simplex class because tileability requires integer-lattice wrapping, which
 * simplex does not give us for free.
 */
function tileableNoise(size, cells, seed) {
  const rng = makeRNG(seed);
  const grid = new Float32Array(cells * cells);
  for (let i = 0; i < grid.length; i++) grid[i] = rng();

  const out = new Float32Array(size * size);
  const scale = cells / size;
  const smooth = (t) => t * t * (3 - 2 * t);

  for (let y = 0; y < size; y++) {
    const fy = y * scale;
    const y0 = Math.floor(fy);
    const ty = smooth(fy - y0);
    const y0w = ((y0 % cells) + cells) % cells;
    const y1w = (y0w + 1) % cells;

    for (let x = 0; x < size; x++) {
      const fx = x * scale;
      const x0 = Math.floor(fx);
      const tx = smooth(fx - x0);
      const x0w = ((x0 % cells) + cells) % cells;
      const x1w = (x0w + 1) % cells;

      const a = grid[y0w * cells + x0w];
      const b = grid[y0w * cells + x1w];
      const c = grid[y1w * cells + x0w];
      const d = grid[y1w * cells + x1w];

      const top = a + (b - a) * tx;
      const bot = c + (d - c) * tx;
      out[y * size + x] = top + (bot - top) * ty;
    }
  }
  return out;
}

/** Sum several octaves of tileable noise. */
function tileableFbm(size, baseCells, octaves, seed, gain = 0.5) {
  const out = new Float32Array(size * size);
  let amp = 1;
  let norm = 0;
  let cells = baseCells;
  for (let o = 0; o < octaves; o++) {
    const layer = tileableNoise(size, cells, seed + o * 7919);
    for (let i = 0; i < out.length; i++) out[i] += layer[i] * amp;
    norm += amp;
    amp *= gain;
    cells *= 2;
  }
  for (let i = 0; i < out.length; i++) out[i] /= norm;
  return out;
}

/**
 * Derive a tangent-space normal map from a height field using Sobel gradients.
 * Cheaper and more consistent than authoring normals separately, and it
 * guarantees the normal always matches the albedo it was derived from.
 */
function heightToNormal(heights, size, strength = 2.4) {
  const c = canvas(size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const at = (x, y) => heights[(((y % size) + size) % size) * size + (((x % size) + size) % size)];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx =
        at(x - 1, y - 1) + 2 * at(x - 1, y) + at(x - 1, y + 1) -
        (at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1));
      const dy =
        at(x - 1, y - 1) + 2 * at(x, y - 1) + at(x + 1, y - 1) -
        (at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1));

      let nx = dx * strength;
      let ny = dy * strength;
      const nz = 1.0;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len;
      ny /= len;

      const i = (y * size + x) * 4;
      img.data[i] = (nx * 0.5 + 0.5) * 255;
      img.data[i + 1] = (ny * 0.5 + 0.5) * 255;
      img.data[i + 2] = (nz / len) * 255;
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

function writeRGB(size, fn) {
  const c = canvas(size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const col = { r: 0, g: 0, b: 0, a: 255 };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      col.a = 255;
      fn(x, y, col);
      const i = (y * size + x) * 4;
      img.data[i] = col.r;
      img.data[i + 1] = col.g;
      img.data[i + 2] = col.b;
      img.data[i + 3] = col.a;
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

/** Bark: vertical fibre streaks plus horizontal cracking. */
export function barkTextures(size = 512) {
  const key = `bark${size}`;
  if (cache.has(key)) return cache.get(key);

  // Stretched vertically: fibres run along the trunk.
  const fibre = tileableFbm(size, 26, 4, 4211);
  const rings = tileableFbm(size, 6, 3, 991);
  const h = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      // Sample fibre with a squashed y so streaks elongate.
      const fy = Math.floor(y * 0.18) % size;
      const f = fibre[fy * size + x];
      const r = rings[i];
      // Sharp valleys read as bark cracks.
      const crack = Math.pow(Math.abs(f - 0.5) * 2, 0.6);
      h[i] = crack * 0.75 + r * 0.25;
    }
  }

  const albedo = writeRGB(size, (x, y, c) => {
    const v = h[y * size + x];
    const deep = v * v;
    c.r = 60 + deep * 92;
    c.g = 48 + deep * 74;
    c.b = 38 + deep * 54;
    // Faint green tint in the crevices reads as algae on wet bark.
    const moss = Math.max(0, 0.4 - v) * 90;
    c.g += moss;
    c.r -= moss * 0.35;
  });

  const out = {
    map: finish(albedo, { repeat: 1, srgb: true }),
    normalMap: finish(heightToNormal(h, size, 3.0)),
    roughnessMap: finish(
      writeRGB(size, (x, y, c) => {
        const v = h[y * size + x];
        const rough = 190 + v * 55;
        c.r = c.g = c.b = rough;
      })
    ),
  };
  cache.set(key, out);
  return out;
}

/** Forest floor: dirt with leaf litter and scattered grit. */
export function groundTextures(size = 512) {
  const key = `ground${size}`;
  if (cache.has(key)) return cache.get(key);

  const dirt = tileableFbm(size, 9, 5, 7717);
  const grit = tileableFbm(size, 48, 3, 313);
  const litter = tileableFbm(size, 20, 3, 55501);
  const h = new Float32Array(size * size);
  for (let i = 0; i < h.length; i++) h[i] = dirt[i] * 0.6 + grit[i] * 0.4;

  const albedo = writeRGB(size, (x, y, c) => {
    const i = y * size + x;
    const d = dirt[i];
    const g = grit[i];
    const l = litter[i];
    // Base damp soil.
    //
    // Albedo is authored in sRGB, so these bytes are gamma-encoded: a value of
    // 46 decodes to roughly 0.026 linear, which is darker than real soil and
    // leaves almost no range for the shader's moss and litter blends to show
    // through. Real damp forest soil sits around 0.06-0.15 linear reflectance,
    // which is byte 70-110 encoded. The wider spread also gives the detile
    // pass something to work with.
    c.r = 76 + d * 62;
    c.g = 62 + d * 52;
    c.b = 47 + d * 36;
    // Leaf litter patches: warmer, lighter, only where the litter field peaks.
    const leafMask = Math.max(0, (l - 0.56) * 3.2);
    if (leafMask > 0) {
      c.r += leafMask * 74;
      c.g += leafMask * 50;
      c.b += leafMask * 16;
    }
    // Grit speckle keeps the surface from reading as flat mud.
    const speck = Math.max(0, (g - 0.72) * 3.0);
    c.r += speck * 40;
    c.g += speck * 38;
    c.b += speck * 34;
  });

  const out = {
    map: finish(albedo, { repeat: 1, srgb: true }),
    normalMap: finish(heightToNormal(h, size, 1.8)),
    roughnessMap: finish(
      writeRGB(size, (x, y, c) => {
        const v = dirt[y * size + x];
        c.r = c.g = c.b = 205 + v * 45;
      })
    ),
  };
  cache.set(key, out);
  return out;
}

/** Rock: hard fractured surface with sharp ridges. */
export function rockTextures(size = 512) {
  const key = `rock${size}`;
  if (cache.has(key)) return cache.get(key);

  const base = tileableFbm(size, 7, 5, 4099);
  const frac = tileableFbm(size, 15, 4, 9871);
  const h = new Float32Array(size * size);
  for (let i = 0; i < h.length; i++) {
    // Ridge transform gives fracture lines rather than lumps.
    const r = 1 - Math.abs(frac[i] * 2 - 1);
    h[i] = base[i] * 0.55 + r * r * 0.45;
  }

  const albedo = writeRGB(size, (x, y, c) => {
    const i = y * size + x;
    const v = h[i];
    const grey = 74 + v * 88;
    c.r = grey * 1.02;
    c.g = grey;
    c.b = grey * 0.97;
    // Lichen: green-grey blotches keyed off a different frequency.
    const lich = Math.max(0, (base[i] - 0.6) * 2.6);
    c.r -= lich * 18;
    c.g += lich * 26;
    c.b -= lich * 10;
  });

  const out = {
    map: finish(albedo, { repeat: 1, srgb: true }),
    normalMap: finish(heightToNormal(h, size, 3.4)),
    roughnessMap: finish(
      writeRGB(size, (x, y, c) => {
        c.r = c.g = c.b = 180 + h[y * size + x] * 60;
      })
    ),
  };
  cache.set(key, out);
  return out;
}

/** Moss: fine dense fuzz, used to blend rock and root bases into the ground. */
export function mossTexture(size = 256) {
  const key = `moss${size}`;
  if (cache.has(key)) return cache.get(key);
  // Two frequencies: fine fuzz for close-up texture, plus a coarser term so
  // large mossy areas are not a uniform green wash.
  const n = tileableFbm(size, 34, 4, 6151);
  const coarse = tileableFbm(size, 7, 3, 2287);
  const tex = finish(
    writeRGB(size, (x, y, c) => {
      const i = y * size + x;
      const v = n[i];
      const w = coarse[i];
      // Brightened for the same sRGB reason as the ground albedo: the previous
      // green of 66 decoded to ~0.055 linear, dark enough that blending it over
      // soil produced no visible colour shift at all. Live moss is one of the
      // brighter surfaces on a forest floor.
      c.r = 58 + v * 44 + w * 18;
      c.g = 104 + v * 82 + w * 30;
      c.b = 44 + v * 38 + w * 14;
    }),
    { srgb: true }
  );
  cache.set(key, tex);
  return tex;
}

/**
 * Leaf cluster billboard with alpha. Drawn as many small overlapping leaf
 * shapes rather than one blob, so the silhouette breaks up against the sky —
 * that silhouette is most of what sells a tree at distance.
 */
export function leafClusterTexture(size = 256, seed = 12345, hue = 0.28) {
  const key = `leaf${size}_${seed}_${hue.toFixed(3)}`;
  if (cache.has(key)) return cache.get(key);

  const c = canvas(size);
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, size, size);
  const rng = makeRNG(seed);

  const drawLeaf = (cx, cy, len, wid, ang, light) => {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(ang);
    const g = ctx.createLinearGradient(0, -len * 0.5, 0, len * 0.5);
    const h = hue + (rng() - 0.5) * 0.05;
    const s = 42 + rng() * 26;
    const l = 18 + light * 30;
    g.addColorStop(0, `hsl(${h * 360}, ${s}%, ${l * 0.75}%)`);
    g.addColorStop(0.5, `hsl(${h * 360}, ${s}%, ${l}%)`);
    g.addColorStop(1, `hsl(${h * 360 - 8}, ${s * 0.9}%, ${l * 0.6}%)`);
    ctx.fillStyle = g;
    ctx.beginPath();
    // Two mirrored quadratic curves form a pointed leaf.
    ctx.moveTo(0, -len * 0.5);
    ctx.quadraticCurveTo(wid * 0.5, 0, 0, len * 0.5);
    ctx.quadraticCurveTo(-wid * 0.5, 0, 0, -len * 0.5);
    ctx.fill();
    ctx.restore();
  };

  // Dense cluster, brighter toward the top where light would hit.
  const count = 150;
  for (let i = 0; i < count; i++) {
    const a = rng() * Math.PI * 2;
    // sqrt keeps the distribution area-uniform instead of centre-heavy.
    const r = Math.sqrt(rng()) * size * 0.44;
    const cx = size * 0.5 + Math.cos(a) * r;
    const cy = size * 0.5 + Math.sin(a) * r * 0.85;
    const light = 1 - cy / size;
    drawLeaf(cx, cy, 26 + rng() * 30, 12 + rng() * 14, rng() * Math.PI * 2, light);
  }

  const tex = finish(c, { srgb: true, aniso: 4 });
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  cache.set(key, tex);
  return tex;
}

/** Single grass blade billboard: tapered, with a soft alpha tip. */
export function grassBladeTexture(size = 64) {
  const key = `blade${size}`;
  if (cache.has(key)) return cache.get(key);
  const c = canvas(size);
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, size, size);
  const g = ctx.createLinearGradient(0, size, 0, 0);
  g.addColorStop(0, '#2c4a1e');
  g.addColorStop(0.55, '#4f7d2c');
  g.addColorStop(1, '#88ab48');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.moveTo(size * 0.5 - size * 0.16, size);
  ctx.quadraticCurveTo(size * 0.5 - size * 0.06, size * 0.45, size * 0.5, 0);
  ctx.quadraticCurveTo(size * 0.5 + size * 0.06, size * 0.45, size * 0.5 + size * 0.16, size);
  ctx.closePath();
  ctx.fill();
  const tex = finish(c, { srgb: true, aniso: 2 });
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  cache.set(key, tex);
  return tex;
}

/** Fern frond: a central rachis with tapering pinnae down both sides. */
export function fernTexture(size = 256) {
  const key = `fern${size}`;
  if (cache.has(key)) return cache.get(key);
  const c = canvas(size);
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, size, size);

  const baseX = size * 0.5;
  ctx.strokeStyle = '#3d6127';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(baseX, size);
  ctx.quadraticCurveTo(baseX + 8, size * 0.4, baseX + 2, size * 0.06);
  ctx.stroke();

  // Pinnae shorten toward the tip, which is what makes a frond read as a frond.
  for (let i = 0; i < 26; i++) {
    const t = i / 25;
    const y = size - t * size * 0.94;
    const x = baseX + Math.sin(t * 1.6) * 9;
    const len = (1 - t) * size * 0.3 + 6;
    const lightness = 26 + t * 22;
    ctx.strokeStyle = `hsl(${96 + t * 14}, 44%, ${lightness}%)`;
    ctx.lineWidth = 3.4 - t * 2.0;
    for (const dir of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.quadraticCurveTo(x + dir * len * 0.6, y - len * 0.1, x + dir * len, y - len * 0.42);
      ctx.stroke();
    }
  }

  const tex = finish(c, { srgb: true, aniso: 4 });
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  cache.set(key, tex);
  return tex;
}

/** Small radial sprite used for pollen, dust, spray and mist particles. */
export function softSprite(size = 64, inner = 'rgba(255,255,255,1)', outer = 'rgba(255,255,255,0)') {
  const key = `sprite${size}${inner}${outer}`;
  if (cache.has(key)) return cache.get(key);
  const c = canvas(size);
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, inner);
  g.addColorStop(0.35, inner.replace(/[\d.]+\)$/, '0.55)'));
  g.addColorStop(1, outer);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  cache.set(key, tex);
  return tex;
}

/** Water surface normals: two overlapping wave scales for a flowing look. */
export function waterNormalTexture(size = 512) {
  const key = `waternrm${size}`;
  if (cache.has(key)) return cache.get(key);
  const a = tileableFbm(size, 8, 4, 2027);
  const b = tileableFbm(size, 19, 3, 8081);
  const h = new Float32Array(size * size);
  for (let i = 0; i < h.length; i++) h[i] = a[i] * 0.65 + b[i] * 0.35;
  const tex = finish(heightToNormal(h, size, 1.4), { repeat: 1 });
  cache.set(key, tex);
  return tex;
}

/** Flat foam mask used along shorelines and at the waterfall base. */
export function foamTexture(size = 256) {
  const key = `foam${size}`;
  if (cache.has(key)) return cache.get(key);
  const n = tileableFbm(size, 12, 4, 3313);
  const tex = finish(
    writeRGB(size, (x, y, c) => {
      const v = n[y * size + x];
      // Threshold into blobs so foam reads as clumps, not a grey haze.
      const f = Math.max(0, (v - 0.48) * 3.4);
      const w = Math.min(255, f * 255);
      c.r = c.g = c.b = 255;
      c.a = w;
    }),
    { srgb: true }
  );
  cache.set(key, tex);
  return tex;
}

/** Release every cached GPU texture. Called on teardown. */
export function disposeTextures() {
  for (const v of cache.values()) {
    if (v && v.dispose) v.dispose();
    else if (v) for (const t of Object.values(v)) t?.dispose?.();
  }
  cache.clear();
}
