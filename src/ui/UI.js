/**
 * UI: loading screen, settings panel, HUD and stats.
 *
 * Deliberately plain DOM. A UI framework would be a dependency and a build-size
 * cost for what amounts to a dozen elements, and DOM overlays cost nothing at
 * render time compared to drawing them in-canvas.
 */

export class UI {
  constructor(container) {
    this.container = container;
    this.build();
    this.fpsSamples = [];
    this.lastStatsUpdate = 0;
  }

  build() {
    const root = document.createElement('div');
    root.className = 'ui-root';
    root.innerHTML = `
      <div class="loading" id="loading">
        <div class="loading-inner">
          <h1>FOREST</h1>
          <div class="loading-bar"><div class="loading-fill" id="loadingFill"></div></div>
          <p class="loading-status" id="loadingStatus">Preparing…</p>
        </div>
      </div>

      <div class="start-prompt" id="startPrompt" hidden>
        <div class="start-inner">
          <h2>Walk the forest</h2>
          <p class="controls-hint desktop-only">
            <strong>W A S D</strong> move &nbsp;·&nbsp; <strong>Mouse</strong> look &nbsp;·&nbsp;
            <strong>Shift</strong> sprint &nbsp;·&nbsp; <strong>Space</strong> jump &nbsp;·&nbsp;
            <strong>Esc</strong> release cursor
          </p>
          <p class="controls-hint touch-only">
            <strong>Left half</strong> move &nbsp;·&nbsp; <strong>Right half</strong> look
          </p>
          <button class="start-button" id="startButton" type="button">Enter</button>
          <p class="hint-small">Find the waterfall.</p>
        </div>
      </div>

      <div class="hud" id="hud" hidden>
        <div class="crosshair"></div>
        <div class="stats" id="stats" hidden>
          <span id="statFps">— fps</span>
          <span id="statTier">—</span>
          <span id="statDraws">—</span>
          <span id="statTris">—</span>
        </div>
      </div>

      <button class="settings-toggle" id="settingsToggle" type="button" aria-label="Settings" hidden>⚙</button>

      <div class="settings-panel" id="settingsPanel" hidden>
        <h3>Graphics</h3>
        <label class="setting-row">
          <span>Quality</span>
          <select id="qualitySelect">
            <option value="auto">Auto</option>
            <option value="ultra">Ultra</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </select>
        </label>
        <label class="setting-row">
          <span>Field of view</span>
          <input type="range" id="fovSlider" min="60" max="100" step="1" value="72" />
          <output id="fovValue">72</output>
        </label>
        <label class="setting-row">
          <span>Look sensitivity</span>
          <input type="range" id="sensSlider" min="0.5" max="3" step="0.1" value="1" />
          <output id="sensValue">1.0</output>
        </label>
        <label class="setting-row checkbox">
          <span>Show stats</span>
          <input type="checkbox" id="statsToggle" />
        </label>
        <label class="setting-row checkbox">
          <span>Head bob</span>
          <input type="checkbox" id="bobToggle" checked />
        </label>
        <p class="settings-note" id="settingsNote"></p>
        <button class="settings-close" id="settingsClose" type="button">Close</button>
      </div>
    `;
    this.container.appendChild(root);
    this.root = root;

    this.el = {
      loading: root.querySelector('#loading'),
      loadingFill: root.querySelector('#loadingFill'),
      loadingStatus: root.querySelector('#loadingStatus'),
      startPrompt: root.querySelector('#startPrompt'),
      startButton: root.querySelector('#startButton'),
      hud: root.querySelector('#hud'),
      stats: root.querySelector('#stats'),
      statFps: root.querySelector('#statFps'),
      statTier: root.querySelector('#statTier'),
      statDraws: root.querySelector('#statDraws'),
      statTris: root.querySelector('#statTris'),
      settingsToggle: root.querySelector('#settingsToggle'),
      settingsPanel: root.querySelector('#settingsPanel'),
      settingsClose: root.querySelector('#settingsClose'),
      settingsNote: root.querySelector('#settingsNote'),
      qualitySelect: root.querySelector('#qualitySelect'),
      fovSlider: root.querySelector('#fovSlider'),
      fovValue: root.querySelector('#fovValue'),
      sensSlider: root.querySelector('#sensSlider'),
      sensValue: root.querySelector('#sensValue'),
      statsToggle: root.querySelector('#statsToggle'),
      bobToggle: root.querySelector('#bobToggle'),
    };

    this.el.settingsToggle.addEventListener('click', () => this.toggleSettings(true));
    this.el.settingsClose.addEventListener('click', () => this.toggleSettings(false));
  }

  setProgress(fraction, status) {
    this.el.loadingFill.style.width = `${Math.round(fraction * 100)}%`;
    if (status) this.el.loadingStatus.textContent = status;
  }

  hideLoading() {
    this.el.loading.classList.add('fade-out');
    setTimeout(() => {
      this.el.loading.hidden = true;
    }, 700);
    this.el.startPrompt.hidden = false;
    this.el.settingsToggle.hidden = false;
  }

  showStartPrompt(show) {
    this.el.startPrompt.hidden = !show;
    this.el.hud.hidden = show;
    this.el.settingsToggle.hidden = !show && this.isTouch ? false : !show;
    // Keep the settings button reachable in both states.
    this.el.settingsToggle.hidden = false;
  }

  toggleSettings(show) {
    this.el.settingsPanel.hidden = !show;
    if (show && this.onSettingsOpen) this.onSettingsOpen();
  }

  setStatsVisible(visible) {
    this.el.stats.hidden = !visible;
  }

  /**
   * Update the stats readout. Throttled to 4Hz: a per-frame DOM write is both
   * unreadable and a measurable cost at high frame rates.
   */
  updateStats(now, frameMs, tierName, renderInfo) {
    this.fpsSamples.push(frameMs);
    if (this.fpsSamples.length > 30) this.fpsSamples.shift();
    if (now - this.lastStatsUpdate < 250) return;
    this.lastStatsUpdate = now;

    const avg = this.fpsSamples.reduce((a, b) => a + b, 0) / this.fpsSamples.length;
    const fps = avg > 0 ? Math.round(1000 / avg) : 0;

    this.el.statFps.textContent = `${fps} fps`;
    this.el.statTier.textContent = tierName;
    this.el.statDraws.textContent = `${renderInfo.render.calls} draws`;
    this.el.statTris.textContent = `${(renderInfo.render.triangles / 1000).toFixed(0)}k tris`;
  }

  setNote(text) {
    this.el.settingsNote.textContent = text;
  }

  dispose() {
    this.root.remove();
  }
}
