import * as THREE from 'three';
import { CONFIG, IS_TOUCH } from './core/Config.js';
import { QualityManager } from './core/QualityManager.js';
import { PostProcessing } from './core/PostProcessing.js';
import { WorldSampler } from './world/WorldSampler.js';
import { Terrain } from './world/Terrain.js';
import { Vegetation } from './vegetation/Vegetation.js';
import { GrassField } from './vegetation/GrassField.js';
import { Water } from './water/Water.js';
import { Waterfall } from './water/Waterfall.js';
import { Lighting } from './lighting/Lighting.js';
import { Atmosphere } from './atmosphere/Atmosphere.js';
import { PlayerController } from './controls/PlayerController.js';
import { TouchControls } from './controls/TouchControls.js';
import { UI } from './ui/UI.js';
import { updateWind } from './shaders/Wind.js';
import { disposeTextures } from './assets/ProceduralTextures.js';

/**
 * Application root.
 *
 * Owns the renderer, the frame loop, and the lifecycle of every subsystem.
 * Startup is staged across animation frames so the loading bar actually moves
 * and the browser never appears hung — building the tree library and the first
 * chunks takes a noticeable moment on a phone.
 */

class ForestApp {
  constructor(container) {
    this.container = container;
    this.clock = new THREE.Clock();
    this.elapsed = 0;
    this.running = false;
    this.ready = false;
    this.lastFrameTime = performance.now();

    this.ui = new UI(container);
    this.ui.isTouch = IS_TOUCH;
    this.quality = new QualityManager();

    this.initRenderer();
    this.initScene();
    this.bindEvents();
  }

  initRenderer() {
    const canvas = document.createElement('canvas');
    canvas.className = 'render-canvas';
    this.container.appendChild(canvas);
    this.canvas = canvas;

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      // AA is handled in the post chain; the composer's target would ignore
      // this anyway, and requesting it wastes memory.
      antialias: false,
      powerPreference: 'high-performance',
      stencil: false,
      depth: true,
    });

    this.renderer.setPixelRatio(this.quality.getPixelRatio());
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = this.quality.quality.shadows;
    // VSM gives softer, more natural shadow edges than PCF for foliage, at
    // roughly the same cost, and does not suffer PCF's harsh acne on slopes.
    this.renderer.shadowMap.type = THREE.VSMShadowMap;
    // ACES is the reference filmic curve; it is what makes the highlights roll
    // off instead of clipping to white.
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.info.autoReset = false;
  }

  initScene() {
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(
      72,
      window.innerWidth / window.innerHeight,
      0.1,
      1200
    );
    this.sampler = new WorldSampler(CONFIG.seed);
  }

  /**
   * Staged startup. Each stage yields to the browser so the loading bar paints.
   */
  async load() {
    const q = this.quality.quality;
    const stage = async (fraction, label, fn) => {
      this.ui.setProgress(fraction, label);
      // Two frames: one to paint the label, one to let it settle before we
      // block the main thread again.
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return fn();
    };

    await stage(0.05, 'Raising the sun…', () => {
      this.lighting = new Lighting(this.scene, q);
    });

    await stage(0.18, 'Shaping the land…', () => {
      this.terrain = new Terrain(this.scene, this.sampler, q);
    });

    await stage(0.34, 'Growing trees…', () => {
      this.vegetation = new Vegetation(this.scene, this.sampler, q);
      // Wire streaming callbacks now that both systems exist.
      this.terrain.onChunkBuilt = (chunk) => this.vegetation.populateChunk(chunk);
      this.terrain.onChunkReleased = (chunk) => this.vegetation.releaseChunk(chunk);
    });

    await stage(0.52, 'Seeding the undergrowth…', () => {
      this.grass = new GrassField(this.scene, this.sampler, q);
    });

    await stage(0.66, 'Filling the river…', () => {
      this.water = new Water(this.scene, this.sampler, q);
    });

    await stage(0.76, 'Finding the falls…', () => {
      this.waterfall = new Waterfall(this.scene, this.sampler, q);
    });

    await stage(0.85, 'Stirring the air…', () => {
      this.atmosphere = new Atmosphere(this.scene, this.sampler, q);
    });

    await stage(0.9, 'Waking up…', () => {
      this.player = new PlayerController(
        this.camera,
        this.canvas,
        this.sampler,
        this.vegetation
      );
      this.player.onLockChange = (locked) => this.onLockChange(locked);

      if (IS_TOUCH) {
        this.touch = new TouchControls(this.container, this.player);
      }
    });

    await stage(0.94, 'Building the view…', () => {
      this.post = new PostProcessing(this.renderer, this.scene, this.camera, q);
    });

    // Stream the chunks immediately around the spawn before revealing the
    // scene, so the player never sees the world assemble itself.
    await stage(0.97, 'Growing the forest…', () => {
      for (let i = 0; i < 30; i++) {
        this.terrain.update(this.player.position, 8);
      }
      this.grass.update(this.player.position);
      this.water.update(0, this.player.position);
    });

    await stage(1.0, 'Ready', () => {
      this.pushLighting();
      this.ready = true;
    });

    this.ui.hideLoading();
    this.bindUI();
    this.running = true;
    this.clock.start();
    this.renderer.setAnimationLoop(() => this.frame());
  }

  /** Distribute lighting values into the hand-lit custom shaders. */
  pushLighting() {
    const l = this.lighting;
    const fogNear = l.fogNear;
    const fogFar = l.fogFar;

    this.grass?.setLighting(
      l.sunDirection,
      l.sunColor,
      new THREE.Color(CONFIG.sun.ambientColor),
      l.fogColor,
      fogNear,
      fogFar
    );
    this.water?.setLighting(l.sunDirection, l.sunColor, l.skyColor, l.fogColor, fogNear, fogFar);
    this.waterfall?.setLighting(l.sunColor, l.skyColor, l.fogColor, fogNear, fogFar);
    this.atmosphere?.setLighting(l.sunColor, l.fogColor, fogFar);
  }

  bindEvents() {
    this._onResize = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setPixelRatio(this.quality.getPixelRatio());
      this.renderer.setSize(w, h);
      this.post?.setSize(w, h);
    };
    window.addEventListener('resize', this._onResize);

    // Orientation change on mobile fires before the viewport settles, so the
    // resize is deferred a beat.
    window.addEventListener('orientationchange', () => setTimeout(this._onResize, 250));

    this._onVisibility = () => {
      if (document.hidden) {
        this.clock.stop();
      } else {
        this.clock.start();
        // Reset the frame timer so the quality manager does not see the
        // hidden interval as one enormous frame.
        this.lastFrameTime = performance.now();
      }
    };
    document.addEventListener('visibilitychange', this._onVisibility);
  }

  bindUI() {
    const el = this.ui.el;

    el.startButton.addEventListener('click', () => {
      // Enter the world immediately. Pointer lock is requested as an
      // enhancement, not a precondition: browsers can refuse it (denied
      // permission, unsupported context, an already-pending request), and if
      // the overlay only lifted on lock success the player would be stuck
      // staring at a blurred menu with no way through.
      this.enterWorld();
      if (!IS_TOUCH) this.player.requestLock();
    });

    el.qualitySelect.addEventListener('change', (e) => {
      const v = e.target.value;
      if (v === 'auto') {
        this.quality.setAuto(true);
        this.ui.setNote('Quality adapts to measured frame time.');
      } else {
        this.quality.setAuto(false);
        this.quality.setTier(v);
      }
    });

    el.fovSlider.addEventListener('input', (e) => {
      const fov = Number(e.target.value);
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
      el.fovValue.textContent = String(fov);
    });

    el.sensSlider.addEventListener('input', (e) => {
      const mult = Number(e.target.value);
      this.player.lookSensitivity = 0.0022 * mult;
      el.sensValue.textContent = mult.toFixed(1);
    });

    el.statsToggle.addEventListener('change', (e) => {
      this.ui.setStatsVisible(e.target.checked);
    });

    el.bobToggle.addEventListener('change', (e) => {
      this.bobEnabled = e.target.checked;
      if (!e.target.checked) this.player.headBobAmount = 0;
    });
    this.bobEnabled = true;

    // Applying a quality change touches the renderer, the post chain, shadows
    // and every density-dependent system.
    this.quality.onChange = (quality) => this.applyQuality(quality);
    this.ui.setNote('Quality adapts to measured frame time.');
  }

  /**
   * Apply a new quality tier.
   *
   * Renderer-level settings and the post chain update in place. Density-driven
   * systems (grass, particles) are rebuilt because their instance counts are
   * baked into their buffers. Vegetation is not rebuilt: re-scattering every
   * resident chunk would stall for hundreds of milliseconds, and the visible
   * difference is small since tree density mostly affects newly streamed
   * chunks, which pick up the new value automatically.
   */
  applyQuality(quality) {
    this.renderer.setPixelRatio(this.quality.getPixelRatio());
    this.renderer.shadowMap.enabled = quality.shadows;
    this.renderer.shadowMap.needsUpdate = true;

    this.lighting.applyQuality(quality);
    this.post?.applyQuality(quality);
    // Instance pools outlive tier changes, so their shadow flags need updating
    // in place — see Vegetation.applyQuality.
    this.vegetation?.applyQuality(quality);
    this.terrain.viewDistance = quality.viewDistance;

    // Rebuild grass at the new density and radius.
    if (this.grass) {
      const oldGrass = this.grass;
      this.grass = new GrassField(this.scene, this.sampler, quality);
      this.grass.update(this.player.position);
      oldGrass.dispose();
    }

    if (this.atmosphere) {
      const old = this.atmosphere;
      this.atmosphere = new Atmosphere(this.scene, this.sampler, quality);
      old.dispose();
    }

    this.pushLighting();
    this.ui.setNote(`Quality: ${quality.name}`);
  }

  /** Dismiss the overlay and hand control to the player. */
  enterWorld() {
    this.inWorld = true;
    this.player.enabled = true;
    this.ui.showStartPrompt(false);
  }

  /** Return to the overlay, releasing control. */
  exitWorld() {
    this.inWorld = false;
    this.player.enabled = false;
    this.ui.showStartPrompt(true);
  }

  /**
   * Pointer lock changed. Losing lock (Esc) returns to the menu on desktop, but
   * gaining it is not what grants control — enterWorld() already did that.
   */
  onLockChange(locked) {
    if (locked) {
      this.inWorld = true;
      this.ui.showStartPrompt(false);
    } else if (!IS_TOUCH && this.inWorld) {
      this.exitWorld();
      this.ui.toggleSettings(false);
    }
  }

  frame() {
    if (!this.ready) return;

    const now = performance.now();
    const frameMs = now - this.lastFrameTime;
    this.lastFrameTime = now;

    const dt = Math.min(this.clock.getDelta(), 0.1);
    this.elapsed += dt;

    // --- simulation -------------------------------------------------------
    updateWind(this.elapsed);

    this.touch?.update();
    this.player.update(this.bobEnabled ? dt : dt);
    if (!this.bobEnabled) this.player.headBobAmount = 0;

    const pos = this.player.position;
    const camPos = this.camera.position;

    // Chunk budget scales with headroom: stream aggressively when frames are
    // cheap, back off when they are not, so streaming never causes the hitch
    // that makes the player notice it.
    const budget = frameMs < 20 ? 3 : frameMs < 33 ? 2 : 1;
    this.terrain.update(pos, budget);
    this.vegetation.update(camPos);
    this.grass.update(camPos);
    this.water.update(this.elapsed, camPos);
    this.waterfall.update(
      this.elapsed,
      this.renderer.getPixelRatio(),
      this.renderer.domElement.height
    );
    this.atmosphere.update(camPos, this.renderer.getPixelRatio());
    this.lighting.update(camPos);

    // --- render -----------------------------------------------------------
    this.renderer.info.reset();
    this.post.updateSun(this.lighting.sunDirection, this.lighting.sunColor);
    this.post.render(dt);

    // --- adaptive quality + stats -----------------------------------------
    this.quality.update(frameMs);
    this.ui.updateStats(now, frameMs, this.quality.tierName, this.renderer.info);
  }

  dispose() {
    this.running = false;
    this.renderer.setAnimationLoop(null);
    window.removeEventListener('resize', this._onResize);
    document.removeEventListener('visibilitychange', this._onVisibility);

    this.player?.dispose();
    this.touch?.dispose();
    this.atmosphere?.dispose();
    this.waterfall?.dispose();
    this.water?.dispose();
    this.grass?.dispose();
    this.vegetation?.dispose();
    this.terrain?.dispose();
    this.lighting?.dispose();
    this.post?.dispose();
    disposeTextures();
    this.renderer.dispose();
    this.ui.dispose();
  }
}

// --- boot -----------------------------------------------------------------

const container = document.getElementById('app');
const app = new ForestApp(container);
app.load().catch((err) => {
  console.error('Forest failed to start:', err);
  const status = document.getElementById('loadingStatus');
  if (status) {
    status.textContent = 'Failed to start. Check the console.';
    status.style.color = '#e08080';
  }
});

// Expose for debugging from the console.
window.forest = app;
