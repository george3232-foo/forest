import * as THREE from 'three';
import { CONFIG } from '../core/Config.js';
import { clamp } from '../core/Noise.js';

/**
 * First-person player controller.
 *
 * Handles look (pointer lock or touch), movement with acceleration and damping,
 * gravity and jumping, terrain following, slope limiting, cylinder collision
 * against trees and boulders, and head bob.
 *
 * Movement is integrated with a fixed sub-step. Variable-timestep integration
 * makes acceleration and gravity feel different at 40fps than at 144fps, and on
 * a project that explicitly targets both, that inconsistency is unacceptable.
 */

const FIXED_STEP = 1 / 120;
const MAX_SUBSTEPS = 8;

export class PlayerController {
  /**
   * @param {THREE.Camera} camera
   * @param {HTMLElement} domElement
   * @param {import('../world/WorldSampler.js').WorldSampler} sampler
   * @param {import('../vegetation/Vegetation.js').Vegetation} vegetation
   */
  constructor(camera, domElement, sampler, vegetation) {
    this.camera = camera;
    this.dom = domElement;
    this.sampler = sampler;
    this.vegetation = vegetation;

    const p = CONFIG.player;
    this.eyeHeight = p.eyeHeight;
    this.walkSpeed = p.walkSpeed;
    this.sprintSpeed = p.sprintSpeed;
    this.gravity = p.gravity;
    this.jumpVelocity = p.jumpVelocity;
    this.accel = p.accel;
    this.damping = p.damping;
    this.maxSlopeCos = p.maxSlopeCos;

    // Feet position; the camera sits eyeHeight above this.
    this.position = new THREE.Vector3(0, 0, 0);
    this.velocity = new THREE.Vector3();
    this.onGround = false;
    this.radius = 0.35; // player collision cylinder

    // Look angles, kept as explicit yaw/pitch rather than a quaternion so pitch
    // clamping is trivial and roll can never leak in.
    this.yaw = 0;
    this.pitch = 0;
    this.lookSensitivity = 0.0022;

    this.input = {
      forward: 0,
      right: 0,
      sprint: false,
      jump: false,
      // Touch joystick contribution, -1..1, added to keyboard input.
      touchForward: 0,
      touchRight: 0,
    };

    this.headBobTime = 0;
    this.headBobAmount = 0;
    this.enabled = false;

    // Scratch vectors: this runs up to 8 times per frame.
    this._forward = new THREE.Vector3();
    this._right = new THREE.Vector3();
    this._wish = new THREE.Vector3();
    this._nrm = { x: 0, y: 1, z: 0 };
    this._accumulator = 0;

    this.bindEvents();
    this.spawn();
  }

  /**
   * Place the player on reasonable ground: walkable, above water, not inside a
   * tree. Searched outward from the origin.
   */
  spawn() {
    const golden = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < 400; i++) {
      const r = Math.sqrt(i / 400) * 120;
      const a = i * golden;
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      const h = this.sampler.height(x, z);
      if (h < this.sampler.waterLevel + 1.2) continue;
      if (this.sampler.slope(x, z) > 0.28) continue;
      this.position.set(x, h, z);
      // Face roughly toward the waterfall so the focal point is discoverable.
      const wf = this.sampler.findWaterfallSite();
      this.yaw = Math.atan2(wf.x - x, wf.z - z);
      return;
    }
    this.position.set(0, this.sampler.height(0, 0), 0);
  }

  bindEvents() {
    this._onKeyDown = (e) => {
      switch (e.code) {
        case 'KeyW':
        case 'ArrowUp':
          this.input.forward = 1;
          break;
        case 'KeyS':
        case 'ArrowDown':
          this.input.forward = -1;
          break;
        case 'KeyA':
        case 'ArrowLeft':
          this.input.right = -1;
          break;
        case 'KeyD':
        case 'ArrowRight':
          this.input.right = 1;
          break;
        case 'ShiftLeft':
        case 'ShiftRight':
          this.input.sprint = true;
          break;
        case 'Space':
          this.input.jump = true;
          e.preventDefault();
          break;
        default:
          break;
      }
    };

    this._onKeyUp = (e) => {
      switch (e.code) {
        case 'KeyW':
        case 'ArrowUp':
          if (this.input.forward === 1) this.input.forward = 0;
          break;
        case 'KeyS':
        case 'ArrowDown':
          if (this.input.forward === -1) this.input.forward = 0;
          break;
        case 'KeyA':
        case 'ArrowLeft':
          if (this.input.right === -1) this.input.right = 0;
          break;
        case 'KeyD':
        case 'ArrowRight':
          if (this.input.right === 1) this.input.right = 0;
          break;
        case 'ShiftLeft':
        case 'ShiftRight':
          this.input.sprint = false;
          break;
        case 'Space':
          this.input.jump = false;
          break;
        default:
          break;
      }
    };

    this._onMouseMove = (e) => {
      if (!this.enabled) return;
      this.yaw -= e.movementX * this.lookSensitivity;
      this.pitch -= e.movementY * this.lookSensitivity;
      // Just short of straight up/down: exactly ±90° makes the view basis
      // degenerate and the camera flips.
      this.pitch = clamp(this.pitch, -Math.PI * 0.49, Math.PI * 0.49);
    };

    this._onPointerLockChange = () => {
      this.enabled = document.pointerLockElement === this.dom;
      if (this.onLockChange) this.onLockChange(this.enabled);
      // Release held keys on unlock, or the player keeps walking while the
      // menu is open.
      if (!this.enabled) {
        this.input.forward = 0;
        this.input.right = 0;
        this.input.sprint = false;
        this.input.jump = false;
      }
    };

    document.addEventListener('keydown', this._onKeyDown);
    document.addEventListener('keyup', this._onKeyUp);
    document.addEventListener('mousemove', this._onMouseMove);
    document.addEventListener('pointerlockchange', this._onPointerLockChange);
  }

  requestLock() {
    this.dom.requestPointerLock?.();
  }

  /** Applied by the touch controls each frame. */
  applyTouchLook(dx, dy) {
    // Touch look wants a higher gain than mouse: the drag distance available on
    // a phone screen is far smaller.
    this.yaw -= dx * this.lookSensitivity * 1.9;
    this.pitch -= dy * this.lookSensitivity * 1.9;
    this.pitch = clamp(this.pitch, -Math.PI * 0.49, Math.PI * 0.49);
  }

  /**
   * Resolve horizontal collisions by pushing the player out of overlapping
   * cylinders. Two iterations handle the common case of being wedged between
   * two trunks without the cost of a full solver.
   */
  resolveCollisions() {
    const colliders = this.vegetation.getNearbyColliders(
      this.position.x,
      this.position.z,
      this.radius + 3
    );
    if (colliders.length === 0) return;

    for (let iter = 0; iter < 2; iter++) {
      let moved = false;
      for (const c of colliders) {
        const dx = this.position.x - c.x;
        const dz = this.position.z - c.z;
        const minDist = c.radius + this.radius;
        const distSq = dx * dx + dz * dz;
        if (distSq >= minDist * minDist) continue;

        const dist = Math.sqrt(distSq);
        if (dist < 1e-5) {
          // Exactly concentric: pick an arbitrary direction rather than
          // dividing by zero.
          this.position.x += minDist;
          moved = true;
          continue;
        }
        const push = (minDist - dist) / dist;
        this.position.x += dx * push;
        this.position.z += dz * push;

        // Remove the velocity component heading into the obstacle so the player
        // slides along it instead of grinding to a stop.
        const nx = dx / dist;
        const nz = dz / dist;
        const into = this.velocity.x * nx + this.velocity.z * nz;
        if (into < 0) {
          this.velocity.x -= nx * into;
          this.velocity.z -= nz * into;
        }
        moved = true;
      }
      if (!moved) break;
    }
  }

  /** One fixed physics step. */
  step(dt) {
    // --- desired direction from input --------------------------------------
    const fwd = clamp(this.input.forward + this.input.touchForward, -1, 1);
    const rgt = clamp(this.input.right + this.input.touchRight, -1, 1);

    this._forward.set(Math.sin(this.yaw), 0, Math.cos(this.yaw));
    this._right.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw));

    this._wish.set(0, 0, 0);
    this._wish.addScaledVector(this._forward, fwd);
    this._wish.addScaledVector(this._right, rgt);
    const wishLen = this._wish.length();
    if (wishLen > 1e-4) this._wish.divideScalar(wishLen);

    const targetSpeed = this.input.sprint ? this.sprintSpeed : this.walkSpeed;
    // Analogue joystick magnitude scales speed; keyboard always reads as 1.
    const inputMag = Math.min(1, wishLen);

    // --- horizontal acceleration -------------------------------------------
    const desiredVx = this._wish.x * targetSpeed * inputMag;
    const desiredVz = this._wish.z * targetSpeed * inputMag;

    // Reduced air control: full steering mid-jump feels floaty and arcade.
    const control = this.onGround ? 1.0 : 0.28;
    this.velocity.x += (desiredVx - this.velocity.x) * Math.min(1, this.accel * control * dt);
    this.velocity.z += (desiredVz - this.velocity.z) * Math.min(1, this.accel * control * dt);

    // Damping when there is no input, so the player settles rather than drifts.
    if (wishLen < 1e-4 && this.onGround) {
      const d = Math.max(0, 1 - this.damping * dt);
      this.velocity.x *= d;
      this.velocity.z *= d;
    }

    // --- jump / gravity -----------------------------------------------------
    if (this.input.jump && this.onGround) {
      this.velocity.y = this.jumpVelocity;
      this.onGround = false;
    }
    this.velocity.y += this.gravity * dt;
    // Terminal velocity: keeps a long fall from tunnelling through terrain.
    this.velocity.y = Math.max(this.velocity.y, -55);

    // --- integrate ----------------------------------------------------------
    const prevX = this.position.x;
    const prevZ = this.position.z;
    this.position.x += this.velocity.x * dt;
    this.position.z += this.velocity.z * dt;
    this.position.y += this.velocity.y * dt;

    // --- slope limiting -----------------------------------------------------
    // Check the destination before committing: if the ground there is too
    // steep to stand on, refuse the horizontal move.
    this.sampler.normal(this.position.x, this.position.z, 0.6, this._nrm);
    if (this._nrm.y < this.maxSlopeCos && this.onGround) {
      const groundHere = this.sampler.height(this.position.x, this.position.z);
      const groundPrev = this.sampler.height(prevX, prevZ);
      // Only block uphill movement into the steep face — sliding down is fine.
      if (groundHere > groundPrev + 0.02) {
        this.position.x = prevX;
        this.position.z = prevZ;
        // Project velocity onto the slope so the player slides across rather
        // than sticking.
        const nx = this._nrm.x;
        const nz = this._nrm.z;
        const len = Math.hypot(nx, nz) || 1;
        const tx = -nz / len;
        const tz = nx / len;
        const along = this.velocity.x * tx + this.velocity.z * tz;
        this.velocity.x = tx * along * 0.6;
        this.velocity.z = tz * along * 0.6;
      }
    }

    this.resolveCollisions();

    // --- ground contact -----------------------------------------------------
    const groundY = this.sampler.height(this.position.x, this.position.z);
    if (this.position.y <= groundY) {
      this.position.y = groundY;
      // Preserve a little downward velocity so the ground check stays stable
      // when walking downhill; zeroing it causes a visible stutter.
      this.velocity.y = 0;
      this.onGround = true;
    } else if (this.position.y - groundY < 0.08 && this.velocity.y <= 0) {
      // Snap to ground over small gaps: without this, walking down a gentle
      // slope alternates between grounded and airborne every frame and head
      // bob stutters.
      this.position.y = groundY;
      this.velocity.y = 0;
      this.onGround = true;
    } else {
      this.onGround = false;
    }

    // --- head bob -----------------------------------------------------------
    const horizSpeed = Math.hypot(this.velocity.x, this.velocity.z);
    if (this.onGround && horizSpeed > 0.4) {
      // Bob frequency tracks speed so footfalls match the stride.
      this.headBobTime += dt * horizSpeed * 1.65;
      const target = Math.min(1, horizSpeed / this.sprintSpeed);
      this.headBobAmount += (target - this.headBobAmount) * Math.min(1, 6 * dt);
    } else {
      this.headBobAmount += (0 - this.headBobAmount) * Math.min(1, 5 * dt);
    }
  }

  /** Advance the simulation and write the camera transform. */
  update(dt) {
    // Clamp the frame delta: a tab switch produces a multi-second dt that
    // would launch the player through the terrain.
    this._accumulator += Math.min(dt, 0.25);
    let steps = 0;
    while (this._accumulator >= FIXED_STEP && steps < MAX_SUBSTEPS) {
      this.step(FIXED_STEP);
      this._accumulator -= FIXED_STEP;
      steps++;
    }
    // Drop any leftover time if we hit the substep cap, rather than
    // accumulating a debt that never clears.
    if (steps === MAX_SUBSTEPS) this._accumulator = 0;

    // --- camera -------------------------------------------------------------
    // Vertical bob on the stride, lateral sway at half frequency: the sway is
    // what makes walking feel weighted rather than like a bouncing ball.
    const bobY = Math.sin(this.headBobTime * 2.0) * 0.045 * this.headBobAmount;
    const bobX = Math.cos(this.headBobTime) * 0.035 * this.headBobAmount;
    const bobRoll = Math.cos(this.headBobTime) * 0.008 * this.headBobAmount;

    this._right.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw));

    this.camera.position.set(
      this.position.x + this._right.x * bobX,
      this.position.y + this.eyeHeight + bobY,
      this.position.z + this._right.z * bobX
    );

    this.camera.rotation.set(0, 0, 0);
    this.camera.rotateY(this.yaw);
    this.camera.rotateX(this.pitch);
    this.camera.rotateZ(bobRoll);
  }

  get speed() {
    return Math.hypot(this.velocity.x, this.velocity.z);
  }

  dispose() {
    document.removeEventListener('keydown', this._onKeyDown);
    document.removeEventListener('keyup', this._onKeyUp);
    document.removeEventListener('mousemove', this._onMouseMove);
    document.removeEventListener('pointerlockchange', this._onPointerLockChange);
  }
}
