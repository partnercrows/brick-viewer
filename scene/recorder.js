// Perekam video (docs/GAME_MODE_DESIGN.md §12): menyalin kanvas renderer yang dipotong sesuai
// bingkai 16:9 atau 9:16 ke kanvas keluaran, lalu merekamnya bersama suara kendaraan.
//
// Mengikuti pelajaran dari perekam di viewer: captureStream(0) memakai mode manual dan frame
// diminta pada jam tetap, supaya laju frame video rata (frame yang tidak rata terlihat
// patah-patah setelah di-encode). Bitrate dibuat eksplisit agar beban encoder terduga.

// AAC (mp4a.40.2) disebut eksplisit: tanpa itu Chrome memakai Opus di MP4 dan TikTok menolaknya.
const CANDIDATES = [
  'video/mp4;codecs=avc1.4d002a,mp4a.40.2',
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/mp4;codecs=avc1.4d002a',
  'video/mp4;codecs=avc1',
  'video/mp4',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
];

/** pref: 'auto' (MP4 dulu), 'mp4', atau 'webm'. */
export function pickMime(pref = 'auto') {
  const list = CANDIDATES.filter((c) => pref === 'auto' || c.startsWith(`video/${pref}`));
  return list.find((c) => window.MediaRecorder && MediaRecorder.isTypeSupported(c)) || '';
}

/** Ukuran keluaran genap untuk rasio dan resolusi (sisi pendek) yang dipilih. */
export function outputSize(aspect, res, viewW, viewH) {
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const [aw, ah] = aspect && aspect !== 'free' ? aspect.split(':').map(Number) : [viewW, viewH];
  return aw >= ah
    ? { w: even((res * aw) / ah), h: even(res) }
    : { w: even(res), h: even((res * ah) / aw) };
}

export class Recorder {
  constructor() {
    this.active = false;
    this.startedAt = 0;
  }

  /**
   * @param {{source:HTMLCanvasElement, getCrop:()=>{sx:number,sy:number,sw:number,sh:number},
   *   w:number, h:number, fps:number, mbps:number, audioStream?:MediaStream}} o
   */
  start(o) {
    if (!window.MediaRecorder) throw new Error('browser ini belum mendukung MediaRecorder');
    this.canvas = document.createElement('canvas');
    this.canvas.width = o.w;
    this.canvas.height = o.h;
    this.ctx2d = this.canvas.getContext('2d');
    const draw = () => {
      const c = o.getCrop();
      this.ctx2d.drawImage(o.source, c.sx, c.sy, c.sw, c.sh, 0, 0, o.w, o.h);
    };
    draw();
    const videoStream = this.canvas.captureStream(0);
    this.track = videoStream.getVideoTracks()[0];
    const audioTracks = o.audioStream ? o.audioStream.getAudioTracks() : [];
    this.stream = new MediaStream([this.track, ...audioTracks]);
    this.hasAudio = audioTracks.length > 0;
    const mime = pickMime(o.format || 'auto');
    this.mr = new MediaRecorder(this.stream, {
      ...(mime ? { mimeType: mime } : {}),
      videoBitsPerSecond: o.mbps * 1_000_000,
      audioBitsPerSecond: 160_000,
    });
    this.chunks = [];
    this.mr.ondataavailable = (e) => { if (e.data && e.data.size) this.chunks.push(e.data); };
    this.done = new Promise((resolve) => {
      this.mr.onstop = () => {
        const type = this.mr.mimeType || mime || 'video/webm';
        resolve({ blob: new Blob(this.chunks, { type }), mime: type, ms: performance.now() - this.startedAt });
      };
    });
    this.mr.start(1000);
    this.startedAt = performance.now();
    this.active = true;
    this.frames = 0;
    // Frame diambil SESUDAH tiap gambar selesai (lihat capture), bukan oleh timer yang tidak peduli apakah gambar baru sudah ada:
    // timer membuat frame ganda dan terlewat sehingga gerak tampak tersendat. Gambar dibatasi ke laju rekam supaya jaraknya rata.
    this.draw = draw;
    this.interval = 1000 / o.fps;
    this.last = this.startedAt;
  }

  /** Dipanggil tepat setelah satu frame selesai digambar; mengambil frame bila sudah waktunya. */
  capture(now) {
    if (!this.active || now - this.last < this.interval * 0.85) return;
    this.last = now - this.last > this.interval * 2 ? now : this.last + this.interval;
    this.draw();
    this.track.requestFrame();
    this.frames += 1;
  }

  get elapsed() { return this.active ? performance.now() - this.startedAt : 0; }

  async stop() {
    if (!this.active) return null;
    this.active = false;
    this.mr.stop();
    const result = await this.done;
    this.stream.getTracks().forEach((t) => { if (t.kind === 'video') t.stop(); });
    result.frames = this.frames;
    result.width = this.canvas.width;
    result.height = this.canvas.height;
    result.hasAudio = this.hasAudio;
    return result;
  }
}
