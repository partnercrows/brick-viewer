// Kamera mode Play (docs/GAME_MODE_DESIGN.md §8): TPS ala GTA, bumper, kokpit, orbit,
// terbang bebas, dan kamera tetap yang disimpan di scene. Tiap perpindahan (mode atau
// kendaraan) dilewatkan transisi halus, bukan lompatan, supaya hasil rekaman enak ditonton.
import * as THREE from 'three';

const UP = new THREE.Vector3(0, 1, 0);
const TRANSITION = 0.7;      // detik
const MIN_HEIGHT = 12;       // kamera tidak boleh masuk ke tanah
const IDLE_BEFORE_RECENTER = 1.2;

export const BASE_MODES = ['tps', 'side', 'top', 'bumper', 'cockpit', 'orbit', 'fly'];
const LABELS = {
  tps: 'TPS (belakang)', side: 'Samping', top: 'Dari atas', bumper: 'Bumper', cockpit: 'Kokpit', orbit: 'Orbit', fly: 'Terbang bebas',
};

const _m = new THREE.Matrix4();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _q = new THREE.Quaternion();

const lookQuat = (pos, look, out) => out.setFromRotationMatrix(_m.lookAt(pos, look, UP));
const smooth = (t) => t * t * (3 - 2 * t);

export class CameraRig {
  constructor(camera) {
    this.camera = camera;
    this.mode = 'tps';
    this.baseFov = camera.fov;
    this.zoom = 1;
    this.look = { yaw: 0, pitch: 0, idle: 0 };          // mouse look TPS/bumper/kokpit
    this.orbit = { yaw: 0.7, pitch: 0.4 };               // orbit: menetap
    this.fly = { pos: new THREE.Vector3(), yaw: 0, pitch: -0.3, speed: 500, init: false };
    this.sm = { pos: new THREE.Vector3(), look: new THREE.Vector3(), init: false, fov: 45 };
    this.trans = null;
    this.sens = 1;             // pengali sensitivitas seret mouse
    this.zoomMul = 1;          // pengali langkah zoom roda mouse
    this.moveMul = 1;          // pengali kecepatan kamera terbang (WASD)
    this.pend = { x: 0, y: 0 };   // seretan mouse yang belum diterapkan (dihaluskan di update)
    this.zoomTo = 1;
    this.clipT = 1;            // pecahan jarak kamera yang dipakai setelah dipotong bangunan
  }

  /** Daftar mode yang bisa dipilih, termasuk satu per kamera tetap. */
  modes(fixed) { return [...BASE_MODES, ...fixed.map((_, i) => `fixed:${i}`)]; }

  labelOf(id) { return LABELS[id] || id; }

  label(fixed) {
    if (this.mode.startsWith('fixed:')) {
      const c = fixed[Number(this.mode.slice(6))];
      return c ? `Kamera: ${c.name}` : 'Kamera tetap';
    }
    return LABELS[this.mode];
  }

  /** Dipanggil saat Play dimulai: mulai dari sudut pandang kamera yang sedang dipakai. */
  reset() {
    this.mode = 'tps';
    this.zoom = 1; this.zoomTo = 1;
    this.pend.x = 0; this.pend.y = 0;
    this.look = { yaw: 0, pitch: 0, idle: 0 };
    this.sm.init = false;
    this.fly.init = false;
    this.startTransition();
  }

  startTransition() {
    this.trans = {
      t: 0, pos: this.camera.position.clone(), quat: this.camera.quaternion.clone(), fov: this.camera.fov,
    };
    this.sm.init = false;
  }

  setMode(id, fixed) {
    if (!this.modes(fixed).includes(id) || id === this.mode) return;
    this.mode = id;
    this.look.yaw = 0; this.look.pitch = 0;
    this.fly.init = false;
    this.startTransition();
  }

  cycle(fixed, dir = 1) {
    const list = this.modes(fixed);
    const i = list.indexOf(this.mode);
    this.setMode(list[(i + dir + list.length) % list.length], fixed);
  }

  /** Seret mouse (piksel). */
  drag(dx, dy) {
    this.pend.x += dx * this.sens;
    this.pend.y += dy * this.sens;
  }

  applyDrag(dx, dy) {
    const k = 0.005;
    if (this.mode === 'orbit') {
      this.orbit.yaw -= dx * k;
      this.orbit.pitch = THREE.MathUtils.clamp(this.orbit.pitch + dy * k, -0.2, 1.4);
    } else if (this.mode === 'fly') {
      this.fly.yaw -= dx * k;
      this.fly.pitch = THREE.MathUtils.clamp(this.fly.pitch - dy * k, -1.5, 1.5);
    } else if (!this.mode.startsWith('fixed:')) {
      const lim = this.mode === 'tps' ? Math.PI : 1.2;
      this.look.yaw = THREE.MathUtils.clamp(this.look.yaw - dx * k, -lim, lim);
      this.look.pitch = THREE.MathUtils.clamp(this.look.pitch + dy * k, -0.6, 1.0);
      this.look.idle = 0;
    }
  }

  wheel(deltaY) {
    if (this.mode === 'fly') this.fly.speed = THREE.MathUtils.clamp(this.fly.speed * (deltaY > 0 ? 0.88 : 1.14), 50, 4000);
    else this.zoomTo = THREE.MathUtils.clamp(this.zoomTo * (deltaY > 0 ? 1 + 0.1 * this.zoomMul : 1 / (1 + 0.1 * this.zoomMul)), 0.4, 3);
  }

  /**
   * ctx: { center:{x,z}, fwd:Vector3(satu, mendatar), span, height, halfLen, speedFrac, steer,
   *        keys:Set, fixed:[], clip:(from,to)=>number(0..1) }
   */
  update(dt, ctx) {
    const { center, fwd, span, height } = ctx;
    const pos = _a;
    const look = _b;
    let fov = this.baseFov;
    let smoothed = false;
    let topUp = null;       // vektor 'atas layar' untuk kamera tampak atas
    const focus = new THREE.Vector3(center.x, height * 0.5, center.z);

    // Seretan mouse dan zoom dihaluskan: sebagian sisa diterapkan tiap frame (tidak patah saat mouse berhenti mendadak).
    const eat = 1 - Math.exp(-16 * dt);
    if (Math.abs(this.pend.x) > 0.01 || Math.abs(this.pend.y) > 0.01) {
      const dx = this.pend.x * eat;
      const dy = this.pend.y * eat;
      this.pend.x -= dx; this.pend.y -= dy;
      this.applyDrag(dx, dy);
    }
    this.zoom += (this.zoomTo - this.zoom) * (1 - Math.exp(-10 * dt));
    this.look.idle += dt;
    if (this.look.idle > IDLE_BEFORE_RECENTER) {
      const k = Math.exp(-3 * dt);
      this.look.yaw *= k; this.look.pitch *= k;
    }

    const mode = this.mode;
    if (mode === 'tps') {
      const dist = span * 1.25 * this.zoom + 120;
      const back = fwd.clone().negate().applyAxisAngle(UP, this.look.yaw);
      pos.set(center.x, 0, center.z).addScaledVector(back, dist);
      pos.y = height * 1.1 + 60 * this.zoom + this.look.pitch * dist * 0.9;
      look.set(center.x, height * 0.45, center.z).addScaledVector(fwd, span * 0.35);
      fov = this.baseFov + 12 * ctx.speedFrac;
      smoothed = true;
    } else if (mode === 'side') {
      // Kamera di sisi kiri kendaraan, sejajar dengannya, melacak seperti kamera tayangan balap.
      const right = new THREE.Vector3().crossVectors(fwd, UP).normalize();
      const dist = span * 1.1 * this.zoom + 160;
      const dir = right.clone().multiplyScalar(-1).applyAxisAngle(UP, this.look.yaw);
      pos.set(center.x, height * 0.55 + this.look.pitch * dist * 0.7, center.z).addScaledVector(dir, dist).addScaledVector(fwd, span * 0.15);
      look.set(center.x, height * 0.4, center.z).addScaledVector(fwd, span * 0.1);
      fov = this.baseFov + 6 * ctx.speedFrac;
      smoothed = true;
    } else if (mode === 'top') {
      // Tampak atas mengikuti kendaraan; atas layar = arah depan kendaraan (seperti peta GPS).
      const h = span * 1.9 * this.zoom + 380;
      pos.set(center.x, h, center.z).addScaledVector(fwd, -span * 0.2 * this.zoom);
      look.set(center.x, 0, center.z).addScaledVector(fwd, span * 0.15);
      fov = this.baseFov;
      smoothed = true;
      topUp = fwd.clone().applyAxisAngle(UP, this.look.yaw);
    } else if (mode === 'bumper' || mode === 'cockpit') {
      const cockpit = mode === 'cockpit';
      const eye = ctx.eye || { f: 0.25, h: 0.68 };
      pos.set(center.x, height * (cockpit ? eye.h : 0.28), center.z)
        .addScaledVector(fwd, cockpit ? ctx.halfLen * eye.f : ctx.halfLen + 10);
      // Pandangan sedikit condong ke arah belokan dan bisa digeser dengan mouse.
      const dir = fwd.clone().applyAxisAngle(UP, this.look.yaw + ctx.steer * 0.35);
      dir.y = Math.tan(this.look.pitch * 0.8);
      look.copy(pos).addScaledVector(dir.normalize(), 500);
      fov = cockpit ? 68 : 72;
    } else if (mode === 'orbit') {
      const o = this.orbit;
      const dist = span * 1.6 * this.zoom + 100;
      const c = new THREE.Vector3(center.x, height * 0.4, center.z);
      pos.set(Math.sin(o.yaw) * Math.cos(o.pitch), Math.sin(o.pitch), Math.cos(o.yaw) * Math.cos(o.pitch))
        .multiplyScalar(dist).add(c);
      look.copy(c);
    } else if (mode === 'fly') {
      const f = this.fly;
      if (!f.init) {
        // Mulai dari sudut pandang sekarang supaya tidak melompat.
        const e = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'YXZ');
        f.pos.copy(this.camera.position); f.yaw = e.y; f.pitch = e.x; f.init = true;
      }
      const dirv = new THREE.Vector3(0, 0, -1).applyEuler(new THREE.Euler(f.pitch, f.yaw, 0, 'YXZ'));
      const right = new THREE.Vector3().crossVectors(dirv, UP).normalize();
      const k = ctx.keys;
      const v = f.speed * this.moveMul * (k.has('shift') ? 3 : 1) * dt;
      if (k.has('w')) f.pos.addScaledVector(dirv, v);
      if (k.has('s')) f.pos.addScaledVector(dirv, -v);
      if (k.has('d')) f.pos.addScaledVector(right, v);
      if (k.has('a')) f.pos.addScaledVector(right, -v);
      if (k.has('e')) f.pos.y += v;
      if (k.has('q')) f.pos.y -= v;
      pos.copy(f.pos);
      look.copy(pos).add(dirv);
    } else {
      const cam = ctx.fixed[Number(mode.slice(6))];
      if (!cam) { this.mode = 'tps'; return; }
      pos.fromArray(cam.pos);
      if (cam.follow) look.set(center.x, height * 0.4, center.z); else look.fromArray(cam.target);
      fov = cam.fov || 50;
    }

    // Orang yang melompat: kamera ikut naik sebagian (ditunda oleh peredaman di bawah), bumper/kokpit penuh.
    const lift = ctx.lift || 0;
    if (lift > 0.5) {
      if (mode === 'bumper' || mode === 'cockpit') { pos.y += lift; look.y += lift; }
      else if (mode === 'tps' || mode === 'side' || mode === 'orbit') { pos.y += lift * (ctx.liftFull ? 0.95 : 0.55); look.y += lift * (ctx.liftFull ? 1 : 0.85); }
    }

    if (smoothed) {
      const s = this.sm;
      if (!s.init) { s.pos.copy(pos); s.look.copy(look); s.fov = fov; s.init = true; } else {
        s.pos.lerp(pos, 1 - Math.exp(-4 * dt));
        s.look.lerp(look, 1 - Math.exp(-7 * dt));
        s.fov += (fov - s.fov) * (1 - Math.exp(-3 * dt));
      }
      pos.copy(s.pos); look.copy(s.look); fov = s.fov;
    }

    // Tidak tembus bangunan: majukan kamera ke titik tabrak pertama pada garis dari kendaraan.
    // Pemotongan dihaluskan: mendekat ke kendaraan cepat (supaya tidak menembus dinding), tetapi
    // kembali menjauh perlahan. Tanpa itu kamera melompat setiap melewati sudut bangunan dan gerak
    // terasa patah-patah.
    if (mode === 'tps' || mode === 'orbit') {
      const t = ctx.clip(focus, pos);
      const target = t < 1 ? Math.max(0.12, t - 0.03) : 1;
      const rate = target < this.clipT ? 22 : 2.2;
      this.clipT += (target - this.clipT) * (1 - Math.exp(-rate * dt));
      if (this.clipT < 0.999) pos.copy(focus.clone().lerp(pos.clone(), this.clipT));
    } else {
      this.clipT = 1;
    }
    if (pos.y < MIN_HEIGHT) pos.y = MIN_HEIGHT;

    const quat = topUp ? _q.setFromRotationMatrix(_m.lookAt(pos, look, topUp)) : lookQuat(pos, look, _q);
    if (this.trans) {
      const tr = this.trans;
      tr.t = Math.min(1, tr.t + dt / TRANSITION);
      const e = smooth(tr.t);
      this.camera.position.copy(tr.pos).lerp(pos, e);
      this.camera.quaternion.copy(tr.quat).slerp(quat, e);
      this.camera.fov = tr.fov + (fov - tr.fov) * e;
      if (tr.t >= 1) this.trans = null;
    } else {
      this.camera.position.copy(pos);
      this.camera.quaternion.copy(quat);
      this.camera.fov = fov;
    }
    this.camera.updateProjectionMatrix();
  }
}
