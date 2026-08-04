/**
 * Touch controls: virtual joystick for movement, drag-anywhere for look.
 *
 * Split by screen half rather than by fixed widgets: the left half is the
 * joystick zone (the stick spawns wherever the thumb lands, which is far more
 * comfortable than a fixed circle), the right half is the look zone. A sprint
 * toggle sits above the joystick.
 *
 * Multi-touch is tracked by pointerId so a look drag never steals the joystick's
 * touch, which is the most common failure in hand-rolled mobile controls.
 */

export class TouchControls {
  /**
   * @param {HTMLElement} container
   * @param {import('./PlayerController.js').PlayerController} player
   */
  constructor(container, player) {
    this.container = container;
    this.player = player;

    this.joystickId = null;
    this.lookId = null;

    this.joystickOrigin = { x: 0, y: 0 };
    this.joystickCurrent = { x: 0, y: 0 };
    this.lookLast = { x: 0, y: 0 };
    this.lookDelta = { x: 0, y: 0 };

    // Max thumb travel in CSS pixels for full deflection.
    this.joystickRange = 62;

    this.buildDom();
    this.bindEvents();
  }

  buildDom() {
    const root = document.createElement('div');
    root.className = 'touch-controls';
    root.innerHTML = `
      <div class="touch-joystick" hidden>
        <div class="touch-joystick-base"></div>
        <div class="touch-joystick-thumb"></div>
      </div>
      <button class="touch-sprint" type="button" aria-pressed="false" aria-label="Toggle sprint">RUN</button>
      <button class="touch-jump" type="button" aria-label="Jump">JUMP</button>
    `;
    this.container.appendChild(root);

    this.root = root;
    this.joystickEl = root.querySelector('.touch-joystick');
    this.thumbEl = root.querySelector('.touch-joystick-thumb');
    this.sprintBtn = root.querySelector('.touch-sprint');
    this.jumpBtn = root.querySelector('.touch-jump');

    this.sprintBtn.addEventListener('click', () => {
      this.player.input.sprint = !this.player.input.sprint;
      this.sprintBtn.setAttribute('aria-pressed', String(this.player.input.sprint));
      this.sprintBtn.classList.toggle('active', this.player.input.sprint);
    });

    // Jump on press rather than click so it responds without waiting for
    // touchend, and clear it next frame so a held button does not auto-bounce.
    this.jumpBtn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      this.player.input.jump = true;
      setTimeout(() => {
        this.player.input.jump = false;
      }, 90);
    });
  }

  bindEvents() {
    const surface = this.container;

    this._onPointerDown = (e) => {
      // Buttons handle their own input.
      if (e.target.closest('button')) return;
      const half = window.innerWidth * 0.5;

      if (e.clientX < half && this.joystickId === null) {
        this.joystickId = e.pointerId;
        this.joystickOrigin.x = e.clientX;
        this.joystickOrigin.y = e.clientY;
        this.joystickCurrent.x = e.clientX;
        this.joystickCurrent.y = e.clientY;
        this.joystickEl.hidden = false;
        this.joystickEl.style.left = `${e.clientX}px`;
        this.joystickEl.style.top = `${e.clientY}px`;
        this.updateThumb(0, 0);
      } else if (this.lookId === null) {
        this.lookId = e.pointerId;
        this.lookLast.x = e.clientX;
        this.lookLast.y = e.clientY;
      }
    };

    this._onPointerMove = (e) => {
      if (e.pointerId === this.joystickId) {
        this.joystickCurrent.x = e.clientX;
        this.joystickCurrent.y = e.clientY;

        let dx = e.clientX - this.joystickOrigin.x;
        let dy = e.clientY - this.joystickOrigin.y;
        const dist = Math.hypot(dx, dy);
        if (dist > this.joystickRange) {
          dx = (dx / dist) * this.joystickRange;
          dy = (dy / dist) * this.joystickRange;
        }
        this.updateThumb(dx, dy);

        // Normalised to -1..1. Screen Y is inverted relative to forward.
        this.player.input.touchRight = dx / this.joystickRange;
        this.player.input.touchForward = -dy / this.joystickRange;
      } else if (e.pointerId === this.lookId) {
        this.lookDelta.x += e.clientX - this.lookLast.x;
        this.lookDelta.y += e.clientY - this.lookLast.y;
        this.lookLast.x = e.clientX;
        this.lookLast.y = e.clientY;
      }
    };

    this._onPointerUp = (e) => {
      if (e.pointerId === this.joystickId) {
        this.joystickId = null;
        this.joystickEl.hidden = true;
        this.player.input.touchForward = 0;
        this.player.input.touchRight = 0;
      } else if (e.pointerId === this.lookId) {
        this.lookId = null;
      }
    };

    surface.addEventListener('pointerdown', this._onPointerDown);
    surface.addEventListener('pointermove', this._onPointerMove);
    surface.addEventListener('pointerup', this._onPointerUp);
    surface.addEventListener('pointercancel', this._onPointerUp);
    // Without this, a vertical drag scrolls the page instead of turning the view.
    surface.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
  }

  updateThumb(dx, dy) {
    this.thumbEl.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
  }

  /**
   * Flush accumulated look movement into the player. Called once per frame so
   * look speed does not depend on how many pointermove events fired.
   */
  update() {
    if (this.lookDelta.x !== 0 || this.lookDelta.y !== 0) {
      this.player.applyTouchLook(this.lookDelta.x, this.lookDelta.y);
      this.lookDelta.x = 0;
      this.lookDelta.y = 0;
    }
  }

  dispose() {
    const surface = this.container;
    surface.removeEventListener('pointerdown', this._onPointerDown);
    surface.removeEventListener('pointermove', this._onPointerMove);
    surface.removeEventListener('pointerup', this._onPointerUp);
    surface.removeEventListener('pointercancel', this._onPointerUp);
    this.root.remove();
  }
}
