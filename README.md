# Forest

An explorable procedural forest rendered in the browser with Three.js. Terrain,
trees, undergrowth, water and weather are all generated from noise at load time —
there are no downloaded models or textures in the project.

![Waterfall pouring into the river, seen from the bank](docs/screenshots/waterfall.png)

![Mossy slope meeting the water, with ground clutter and canopy](docs/screenshots/forest-shore.png)

---

## Requirements

| | |
|---|---|
| **Node.js** | 18 or newer (developed on 24.16.0) |
| **npm** | 9 or newer |
| **Browser** | Any current Chrome, Edge, Firefox or Safari with **WebGL2** |
| **GPU** | Any GPU with working hardware acceleration in the browser |

Three.js r180 is WebGL2-only — there is no WebGL1 fallback. A software
rasteriser (SwiftShader, llvmpipe) will technically render the scene but at
single-digit frame rates, so a real GPU is the actual requirement. See
[Running on a GPU-enabled device](#running-on-a-gpu-enabled-device) below.

## Install

```bash
git clone https://github.com/george3232-foo/forest.git
cd forest
npm install
```

The only runtime dependency is `three`; `vite` is the only dev dependency.
No native modules, no build toolchain beyond Node, no asset downloads.

## Run

```bash
npm run dev      # dev server with HMR  → http://localhost:5173
npm run build    # production bundle    → dist/
npm run preview  # serve the built bundle
```

`npm run dev` binds to all interfaces (`server.host: true`), so it prints a
Network address that another machine or a phone on the same network can open.
That is the only way to check mobile performance honestly — desktop devtools
emulation tells you nothing about a real GPU's fill rate.

The built `dist/` is fully static. Any file server works:

```bash
npm run build
npx serve dist          # or python3 -m http.server -d dist
```

If you deploy to a subpath (GitHub Pages project sites, for example), set
`base: '/forest/'` in `vite.config.js` first — the default `base: '/'` produces
absolute asset URLs that 404 under a subdirectory.

## Running on a GPU-enabled device

**Read this first if you are moving the project to a GPU box.** Forest renders
client-side in WebGL. The GPU that matters is the one belonging to the machine
running the *browser*, not the machine running `npm run dev`. Serving the dev
server from a GPU host and opening it from a laptop renders entirely on the
laptop's GPU and gains you nothing.

To actually use a specific GPU, run the browser on that machine — on its own
display, or over a remote desktop that forwards a hardware-accelerated context
(VNC/RDP with GPU acceleration, Sunshine/Moonlight, NoMachine). Plain X11
forwarding over SSH falls back to software rendering and will not work.

There is no CUDA, ROCm, or compute-shader path here. "GPU-enabled" means
hardware-accelerated WebGL2, nothing more.

### Confirm the browser is using the GPU

- **Chrome / Edge** — open `chrome://gpu`. Under *Graphics Feature Status*,
  `WebGL2` must read **Hardware accelerated**. If it says *Software only*, the
  GPU is blocklisted or no driver is loaded.
- **Firefox** — open `about:support`, search for `WEBGL2_RENDERER`. It should
  name your GPU, not `llvmpipe` or `SwiftShader`.
- **In the app** — open the gear icon and enable the stats readout. If it never
  climbs past a handful of frames per second on a machine with a real GPU,
  acceleration is off.

### Linux driver checks

```bash
nvidia-smi                              # NVIDIA driver present and the GPU visible
glxinfo -B | grep -i "OpenGL renderer"  # should name the GPU, not llvmpipe
```

On hybrid-graphics laptops, launch the browser against the discrete GPU:

```bash
# NVIDIA Optimus
__NV_PRIME_RENDER_OFFLOAD=1 __GLX_VENDOR_LIBRARY_NAME=nvidia google-chrome
# AMD
DRI_PRIME=1 google-chrome
```

If Chrome has blocklisted an otherwise working driver:

```bash
google-chrome --ignore-gpu-blocklist --enable-gpu-rasterization
```

### Getting the most out of a strong GPU

Quality is adaptive and **starts conservative**, because the initial guess comes
from `navigator.hardwareConcurrency` and `deviceMemory`, which cannot tell a
workstation GPU from an integrated one. On a capable machine, open the gear icon
and set **Quality** to `ultra` — choosing an explicit tier turns the adaptive
manager off, so it will not demote you mid-session. Leave it on `auto` if you
want the frame-time controller in charge.

The app instance is exposed as `window.forest`, so the same thing works from the
console:

```js
forest.quality.setAuto(false);
forest.quality.setTier('ultra');
```

| Tier | Res. scale | Max DPR | View dist. | Shadows | SSAO | Bloom | God rays | AA |
|---|---|---|---|---|---|---|---|---|
| `low` | 0.75 | 1.25 | 2 chunks | off | off | off | off | none |
| `medium` | 0.9 | 1.5 | 3 chunks | 1024 | off | on | on | FXAA |
| `high` | 1.0 | 1.75 | 4 chunks | 2048 | on | on | on | FXAA |
| `ultra` | 1.0 | 2.0 | 5 chunks | 2048 | on | on | on | SMAA |

A chunk is 96 m, so `ultra` keeps roughly a 480 m radius resident. Grass, tree,
clutter and particle densities scale down alongside these — see
`QUALITY_TIERS` in `src/core/Config.js` for the full set.

### Troubleshooting

| Symptom | Cause |
|---|---|
| Black screen, console reports no WebGL2 context | Browser too old, or GPU acceleration disabled |
| 5–10 fps on a strong GPU | Software rendering — check `chrome://gpu` |
| Quality keeps dropping to `low` | Adaptive manager reacting to real frame times; pin a tier to override |
| Long pause before the world appears | Expected — textures are synthesised on a canvas at startup |
| Mouse look does nothing | Pointer lock was refused; click the canvas, or use the on-screen look area |

## Controls

**Desktop** — `W A S D` move, mouse look, `Shift` sprint, `Space` jump, `Esc`
release the cursor. Click *Enter* to begin; pointer lock is requested but not
required, so the world is still playable if the browser refuses it.

**Touch** — left half of the screen is a joystick that spawns wherever your
thumb lands, right half is look. `RUN` toggles sprint, `JUMP` jumps.

The gear icon opens graphics settings: quality tier, field of view, look
sensitivity, a stats readout and a head-bob toggle.

## What generates what

```
src/
  core/
    Config.js            tuning constants and the four quality tiers
    Noise.js             simplex, fbm, ridged, domain warp, seeded RNG
    QualityManager.js    measures frame time, moves between tiers
    PostProcessing.js    AO → god rays → bloom → grade → AA → output
  world/
    WorldSampler.js      the authority on height/moisture/biome at (x, z)
    Terrain.js           chunk streaming, LOD, crack-hiding skirts
    TerrainMaterial.js   triplanar rock, detiled dirt, moss blending
    Scatter.js           Poisson-disk sampling and per-species placement rules
  vegetation/
    TreeFactory.js       procedural trunks, branches, canopies, 3 LODs
    PropFactory.js       rocks, ferns, mushrooms, sticks, flowers, roots
    Vegetation.js        global instance pools with slot allocation
    GrassField.js        GPU grass that follows the player
  water/
    Water.js             depth-shaded river surface with shore foam
    Waterfall.js         falling sheet, spray, mist, base foam
  lighting/Lighting.js   sun, hemisphere fill, gradient sky, fog
  atmosphere/            pollen, drifting leaves, ground mist
  controls/              first-person controller, touch input
  shaders/Wind.js        one wind field shared by every plant
  assets/                canvas-generated albedo, normal and mask textures
  ui/                    loading screen, settings panel, HUD
```

### The world is one function

Every system that needs to know about the world calls `WorldSampler.height()`.
Terrain meshing, player collision, grass placement and the waterfall search all
go through it. Keeping a single source avoids the classic streaming bug where
trees hover because the collision heightfield and the render mesh disagree by an
epsilon.

Regions come from continuous fields rather than a biome grid — moisture,
temperature, rockiness and a clearing mask each vary at their own frequency, and
scatter rules weight against all of them at once. Ferns key off moisture and
suppress in clearings; grass does the inverse. Nothing switches at a boundary,
so the forest changes character as you walk without ever showing a seam.

### Instancing is per-world, not per-chunk

The obvious way to stream vegetation is to build an `InstancedMesh` per chunk as
it loads. That was the first implementation and it produced **4606 draw calls
for 93,000 instances** — about twenty instances per call, which defeats the
entire point of instancing.

Now each (object type, variant) owns one pool for the whole world. A chunk
allocates a contiguous slot range in the shared matrix buffer, and freeing a
range backfills from the tail so live instances stay packed at the front. Same
scene, **602 draw calls**.

### Ground clutter is distance-limited

Mushrooms, flowers, sticks and grass tufts stop being drawn past 65–95 m. At
that range they cover well under a pixel, so rendering them out to the full view
distance spends millions of triangles on nothing. There is 12 m of hysteresis on
the threshold so a chunk sitting on the boundary cannot load and unload every
frame.

Combined with cutting the mushroom cap from 123 triangles to a much smaller
dome, per-frame geometry dropped from **8.27 M triangles to 466 k**.

### Quality adapts, slowly and asymmetrically

Device detection is a starting guess; `hardwareConcurrency` cannot tell a
flagship phone from a budget one. The real signal is measured frame time, over a
90-frame window using the median (so one chunk-build spike does not trigger a
demotion) plus the 95th percentile (so sustained stutter does not hide behind a
good median).

Dropping quality is urgent, raising it is not, so the thresholds are asymmetric
and every past demotion raises the bar for climbing back. Without that penalty
a borderline device oscillates between two tiers forever.

On the Intel UHD 630 this was developed against, the scene starts at ultra and
settles at low after three demotions, holding **58 fps**.

### Wind is one field

`shaders/Wind.js` exposes a single set of uniforms that trees, grass, ferns and
flowers all read. Gusts travel across the world as advected noise, so a swell
visibly crosses the whole scene at once instead of each plant wobbling on its
own clock. Stiffness comes from a per-vertex attribute — zero at the anchored
base, one at the free tip — and the matching depth material applies the same
displacement so shadows bend in step with the geometry casting them.

### Everything is drawn on a canvas

Bark, ground, rock, moss, leaves, grass blades, ferns, foam and water normals
are all synthesised into `<canvas>` elements at startup and uploaded as textures.
Normal maps are derived from the same height fields as their albedo via Sobel
gradients, which guarantees they always agree. Noise is generated on a wrapped
integer lattice so every texture tiles seamlessly by construction.

This costs a few hundred milliseconds behind the loading screen and buys zero
network requests, no licensing questions, and no missing-asset failure mode.

## Known limits

- **No imported assets.** Everything is procedural, which sets a ceiling on
  detail that no amount of shader work removes. `assets/ProceduralTextures.js`
  is where KTX2/Draco glTF loading would slot in.
- **Screen-space god rays.** A depth-aware march would be more correct; this
  approximation is masked to bright pixels and runs on a phone.
- **No SSR, DOF, or caustics.** All were cut on cost/benefit for the target
  frame rates.
- **Water is a single plane** at `y = 0` with a depth texture, not a simulation.
  Rivers carve into the heightmap and the plane discards where the bed is above
  water level, which is what gives the banks their irregular shape.
- **Frustum culling is disabled on the instance pools**, since each pool spans
  the whole streamed area. The distance limits above do the culling instead.

## Tuning

Most of the art direction lives in two places. `core/Config.js` holds the sun
angle and colour, fog, player movement and the quality tiers.
`world/Scatter.js` holds the placement rules — spacing, slope limits, and the
weight function that decides how likely each species is at a given point. The
tree species themselves (height ranges, branch angles, canopy shape, leaf hue)
are defined at the top of `vegetation/TreeFactory.js`.

Changing `CONFIG.seed` regenerates the entire world.

## License

MIT — see [LICENSE](LICENSE).
