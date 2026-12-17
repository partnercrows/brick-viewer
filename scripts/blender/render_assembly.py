"""Render animasi rakit dari ekspor aplikasi (scene.glb + anim.json) dengan Blender Cycles.

Jalankan (Blender 3.6+ / 4.x):
  blender -b -P scripts/blender/render_assembly.py -- --scene <folder-ekspor> --out <folder-frame> [opsi]

Opsi:
  --res 1080x1350     resolusi (default 1080x1350, 4:5)
  --samples 16        sampel Cycles per frame (denoise OptiX menutup sisanya; 12-16 sudah bersih)
  --frames 0-120      rentang frame yang dirender (default: semua); --still 60 untuk satu frame
  --engine CYCLES     CYCLES (default; punya Bevel + bayangan akurat) atau BLENDER_EEVEE
  --frame auto|final|all   auto (default): model jadi + antrian terdekat; final: bingkai model jadi, antrian boleh keluar frame; all: memuat antrian + model jadi (model jadi lebih kecil)
  --margin 1.15       kelonggaran bingkai kamera terhadap model jadi (besar = lebih banyak ruang untuk keping terbang)
  --azimuth -35 --elevation 28   sudut kamera (derajat)
  --instant 12        mode Instant Snap: N still (hard cut, sudut kamera berbeda, bottom-up) + orbit showcase; tulis instant.json
  --zoom 2.0          zoom halus ke model jadi di akhir rakitan penuh (detik; 0 = mati); --zoomfill 1.3 = seberapa rapat
  --orbit 2.0         durasi orbit showcase akhir (detik, 0 = tanpa orbit) untuk --instant
  --palette purple|grey|white   pintasan: purple = lantai ungu studio (disukai), grey = abu terang glossy (default), white = latar putih + bayangan
  --look studio|white studio (default): lantai abu gradasi glossy memantulkan model, pinggir lebih gelap; white: putih polos
  --floornear #a894f7 --floorfar #3a1794   warna lantai studio (pusat -> pinggir); contoh ungu seperti referensi F-15
  --exposure 0.35     eksposur (stop); studio default +0.35
  --nocatcher         matikan shadow catcher (±40% lebih cepat, tanpa bayangan lantai)
  --nobevel           matikan sudut membulat
  --bounces 8 --transbounces 8   batas pantulan (turunkan untuk kecepatan)
  --dof               aktifkan depth of field halus
  --bg 1.0            kecerahan latar (1.0 = putih murni)
  --ambient 0.45      kekuatan cahaya latar ke model relatif terhadap yang dilihat kamera

Hasil: <out>/frame_00000.png ... (frame yang sudah ada dilewati, jadi bisa dilanjutkan).
Rakit jadi video:  ffmpeg -framerate 30 -i <out>/frame_%05d.png -c:v libx264 -pix_fmt yuv420p -crf 14 out.mp4
"""
import bpy, sys, os, json, math, re
from mathutils import Matrix, Vector

argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
def opt(name, default=None, flag=False):
    k = '--' + name
    if k in argv:
        return True if flag else argv[argv.index(k) + 1]
    return False if flag else default

scene_dir = opt('scene'); out_dir = opt('out')
if not scene_dir or not out_dir:
    sys.exit(__doc__)
res_x, res_y = [int(v) for v in opt('res', '1080x1350').split('x')]
samples = int(opt('samples', 16)); engine = opt('engine', 'CYCLES').upper()
margin = float(opt('margin', 1.0)); az = math.radians(float(opt('azimuth', -35))); el = math.radians(float(opt('elevation', 34)))
bg = float(opt('bg', 1.0)); use_dof = opt('dof', flag=True)
palette = opt('palette', None)   # purple | grey | white : pintasan tampilan yang sudah disetujui
if palette == 'purple':
    argv += ['--floornear', '#a894f7', '--floorfar', '#3a1794']
elif palette == 'white':
    argv += ['--look', 'white']
look = opt('look', 'studio')   # studio: lantai gradasi glossy + pantulan (gaya foto produk); white: latar putih + bayangan saja
use_bevel = not opt('nobevel', flag=True); use_catcher = not opt('nocatcher', flag=True)
max_b = int(opt('bounces', 8)); trans_b = int(opt('transbounces', 8))

anim = json.load(open(os.path.join(scene_dir, 'anim.json')))
frames = anim['frames']; n_parts = anim['parts']
os.makedirs(out_dir, exist_ok=True)

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=os.path.join(scene_dir, 'scene.glb'))

# --- koordinat: glTF Y-atas -> Blender Z-atas; 1 LDU = 0.01 unit Blender -------------------------------
C = Matrix.Rotation(math.radians(90), 4, 'X'); Cinv = C.inverted()
S = Matrix.Scale(0.01, 4)
def to_blender(m):
    W = Matrix(((m[0], m[4], m[8], m[12]), (m[1], m[5], m[9], m[13]), (m[2], m[6], m[10], m[14]), (0, 0, 0, 1)))
    return S @ C @ W @ Cinv

roots = [bpy.data.objects.get('P%d' % i) for i in range(n_parts)]
missing = [i for i, o in enumerate(roots) if o is None]
if missing:
    sys.exit('objek keping tidak ditemukan di glb: %s' % missing[:10])
for o in roots:
    o.parent = None   # matriks dunia diatur langsung

def set_hidden(o, hidden):
    # hide_render pada induk TIDAK menyembunyikan anak-anaknya di Blender: mesh keping adalah anak objek P<i>.
    for ch in [o] + list(o.children_recursive):
        ch.hide_render = hidden
        ch.hide_viewport = hidden

def pose(fi):
    f = frames[fi]
    for o, m, v in zip(roots, f['m'], f['v']):
        o.matrix_world = to_blender(m)
        set_hidden(o, not v)
    bpy.context.view_layer.update()

# --- material: plastik ABS (clearcoat + bevel) dan kaca untuk keping bening ---------------------------
def sock(node, *names):
    for n in names:
        if n in node.inputs:
            return node.inputs[n]
    return None

def rebuild_material(mat):
    mat.use_nodes = True
    nt = mat.node_tree
    base = (0.8, 0.8, 0.8, 1.0); alpha = 1.0
    old = next((n for n in nt.nodes if n.type == 'BSDF_PRINCIPLED'), None)
    if old:
        base = tuple(old.inputs['Base Color'].default_value); alpha = old.inputs['Alpha'].default_value
    nt.nodes.clear()
    out = nt.nodes.new('ShaderNodeOutputMaterial'); bsdf = nt.nodes.new('ShaderNodeBsdfPrincipled')
    nt.links.new(bsdf.outputs['BSDF'], out.inputs['Surface'])
    bsdf.inputs['Base Color'].default_value = base
    clear = alpha < 0.95
    if clear:
        sock(bsdf, 'Transmission Weight', 'Transmission').default_value = 1.0
        bsdf.inputs['Roughness'].default_value = 0.03
        bsdf.inputs['IOR'].default_value = 1.45
        mat.blend_method = 'HASHED' if hasattr(mat, 'blend_method') else None
    else:
        bsdf.inputs['Roughness'].default_value = 0.2
        cw = sock(bsdf, 'Coat Weight', 'Clearcoat'); cw.default_value = 0.5
        cr = sock(bsdf, 'Coat Roughness', 'Clearcoat Roughness'); cr.default_value = 0.05
        sp = sock(bsdf, 'Specular IOR Level', 'Specular'); sp.default_value = 0.5
    # sudut membulat halus lewat node Bevel (hanya Cycles): inilah yang memberi sorotan tipis di tepi brick
    if engine == 'CYCLES' and use_bevel:
        bev = nt.nodes.new('ShaderNodeBevel'); bev.inputs['Radius'].default_value = 0.02; bev.samples = 6
        nt.links.new(bev.outputs['Normal'], bsdf.inputs['Normal'])

for mat in bpy.data.materials:
    rebuild_material(mat)

# --- render ------------------------------------------------------------------------------------------
sc = bpy.context.scene
if engine == 'CYCLES':
    sc.render.engine = 'CYCLES'
else:   # EEVEE: mesin raster real-time (jauh lebih cepat dari Cycles, kualitas pantulan/bayangan sedikit di bawahnya)
    ids = [e.identifier for e in bpy.types.RenderSettings.bl_rna.properties['engine'].enum_items]
    sc.render.engine = 'BLENDER_EEVEE_NEXT' if 'BLENDER_EEVEE_NEXT' in ids else 'BLENDER_EEVEE'
    ev = sc.eevee
    for attr, val in (('taa_render_samples', samples), ('use_raytracing', True), ('use_shadows', True),
                      ('use_soft_shadows', True), ('use_gtao', True), ('use_ssr', True), ('use_ssr_refraction', True)):
        if hasattr(ev, attr):
            try: setattr(ev, attr, val)
            except Exception: pass
    if hasattr(ev, 'ray_tracing_method'):
        try: ev.ray_tracing_method = 'SCREEN'
        except Exception: pass
sc.render.resolution_x, sc.render.resolution_y = res_x, res_y
sc.render.resolution_percentage = 100
sc.render.image_settings.file_format = 'PNG'
sc.view_settings.view_transform = 'Standard'   # putih tetap putih; bayangan abu-abu lembut
sc.view_settings.look = 'None'
sc.view_settings.exposure = float(opt('exposure', 0.35 if look == 'studio' else 0.0))
if sc.render.engine == 'CYCLES':
    cy = sc.cycles
    cy.samples = samples; cy.use_denoising = True
    cy.max_bounces = max_b; cy.transmission_bounces = trans_b; cy.glossy_bounces = min(4, max_b)
    cy.use_adaptive_sampling = True; cy.adaptive_threshold = 0.02
    try:
        prefs = bpy.context.preferences.addons['cycles'].preferences
        for t in ('OPTIX', 'CUDA', 'HIP', 'METAL', 'NONE'):
            try:
                prefs.compute_device_type = t
                prefs.get_devices()
                if t != 'NONE' and any(d.type == t for d in prefs.devices):
                    for d in prefs.devices: d.use = True
                    cy.device = 'GPU'; print('GPU:', t); break
            except Exception:
                continue
    except Exception as e:
        print('GPU tidak dipakai:', e)

# dunia putih
w = bpy.data.worlds.new('W'); sc.world = w; w.use_nodes = True
nt_w = w.node_tree
for n in list(nt_w.nodes): nt_w.nodes.remove(n)
wo = nt_w.nodes.new('ShaderNodeOutputWorld')
b_cam = nt_w.nodes.new('ShaderNodeBackground')
if look == 'studio':
    # Latar yang dilihat kamera = warna pinggir lantai, supaya garis horizon lantai menyatu dengan latar.
    _h = opt('floorfar', '#808086').lstrip('#'); _l = lambda v: ((v + 0.055) / 1.055) ** 2.4 if v > 0.04045 else v / 12.92
    b_cam.inputs['Color'].default_value = tuple(_l(int(_h[i:i + 2], 16) / 255) for i in (0, 2, 4)) + (1,)
    b_cam.inputs['Strength'].default_value = bg
else:
    b_cam.inputs['Strength'].default_value = bg * float(opt('camgain', 1.12))   # putih murni untuk kamera
b_lit = nt_w.nodes.new('ShaderNodeBackground'); b_lit.inputs['Strength'].default_value = bg * float(opt('ambient', 0.45))  # cahaya ke model: lebih redup
lp = nt_w.nodes.new('ShaderNodeLightPath'); mix = nt_w.nodes.new('ShaderNodeMixShader')
nt_w.links.new(lp.outputs['Is Camera Ray'], mix.inputs['Fac'])
nt_w.links.new(b_lit.outputs['Background'], mix.inputs[1]); nt_w.links.new(b_cam.outputs['Background'], mix.inputs[2])
nt_w.links.new(mix.outputs['Shader'], wo.inputs['Surface'])

# Batas untuk membingkai kamera: gabungan pose awal (antrian keping) dan pose akhir (model jadi), supaya keping yang
# antre dan terbang tidak terpotong. --frame final = hanya model jadi (model lebih besar di frame, antrian bisa terpotong).
pts = []
def collect(fi):
    pose(fi)
    for o in roots:
        if o.hide_render:
            continue
        for ch in [o] + list(o.children_recursive):
            if ch.type == 'MESH':
                pts.extend(ch.matrix_world @ Vector(c) for c in ch.bound_box)
frame_mode = opt('frame', 'auto')
collect(len(frames) - 1)
fin_pts = list(pts)   # model jadi saja (untuk zoom akhir)
floor_z = min(p.z for p in pts)   # lantai di dasar MODEL JADI, bukan di titik terendah antrian
if frame_mode == 'all':
    for fi in range(0, len(frames), max(1, len(frames) // 12)):
        collect(fi)
elif frame_mode == 'auto':
    # Model jadi + keping antrian yang DEKAT (dalam 1.9x jari-jari model jadi); keping yang tersebar jauh tidak ikut menentukan
    # bingkai, jadi model tetap besar tetapi antrian di sampingnya tidak terpotong.
    _lo = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
    _hi = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
    _c = (_lo + _hi) / 2; _r = (_hi - _lo).length / 2
    near = []
    for fi in (0, len(frames) // 4):
        pts_before = len(pts); collect(fi)
        extra = pts[pts_before:]; del pts[pts_before:]
        near += [q for q in extra if (q - _c).length <= _r * 1.9]
    pts += near
lo = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
hi = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
center = (lo + hi) / 2; radius = (hi - lo).length / 2

bpy.ops.mesh.primitive_plane_add(size=radius * 400, location=(center.x, center.y, floor_z))
floor = bpy.context.active_object; floor.name = 'Floor'
fm = bpy.data.materials.new('FloorMat'); fm.use_nodes = True
ftree = fm.node_tree
fb = ftree.nodes['Principled BSDF']
if look == 'studio':
    # Lantai glossy: abu terang di bawah model, memudar ke abu lebih gelap menjauhi pusat (vinyet), memantulkan model.
    tc = ftree.nodes.new('ShaderNodeTexCoord'); mp = ftree.nodes.new('ShaderNodeMapping')
    mp.inputs['Scale'].default_value = (1 / (radius * 14), 1 / (radius * 14), 1)
    mp.inputs['Location'].default_value = (-center.x / (radius * 14), -center.y / (radius * 14), 0)
    grad = ftree.nodes.new('ShaderNodeTexGradient'); grad.gradient_type = 'SPHERICAL'
    ramp = ftree.nodes.new('ShaderNodeValToRGB')
    def hexcol(h):
        h = h.lstrip('#'); lin = lambda v: ((v + 0.055) / 1.055) ** 2.4 if v > 0.04045 else v / 12.92
        return tuple(lin(int(h[i:i + 2], 16) / 255) for i in (0, 2, 4)) + (1,)
    ramp.color_ramp.elements[0].position = 0.0;  ramp.color_ramp.elements[0].color = hexcol(opt('floornear', '#f5f5f7'))
    ramp.color_ramp.elements[1].position = 0.55; ramp.color_ramp.elements[1].color = hexcol(opt('floorfar', '#808086'))
    ftree.links.new(tc.outputs['Object'], mp.inputs['Vector'])
    ftree.links.new(mp.outputs['Vector'], grad.inputs['Vector'])
    ftree.links.new(grad.outputs['Fac'], ramp.inputs['Fac'])
    ftree.links.new(ramp.outputs['Color'], fb.inputs['Base Color'])
    fb.inputs['Roughness'].default_value = float(opt('floorrough', 0.16))
    sp = sock(fb, 'Specular IOR Level', 'Specular'); sp.default_value = 0.6
else:
    fb.inputs['Base Color'].default_value = (0.82, 0.82, 0.82, 1); fb.inputs['Roughness'].default_value = 1.0
floor.data.materials.append(fm)
# Shadow catcher hanya untuk look putih (lantai tak terlihat, hanya bayangannya)
if engine == 'CYCLES' and use_catcher and look == 'white':
    floor.is_shadow_catcher = True

def area(name, loc, energy, size, color=(1, 1, 1)):
    d = bpy.data.lights.new(name, 'AREA'); d.energy = energy; d.size = size; d.color = color
    o = bpy.data.objects.new(name, d); sc.collection.objects.link(o)
    o.location = loc
    aim = o.constraints.new('TRACK_TO'); aim.target = tgt; aim.track_axis = 'TRACK_NEGATIVE_Z'; aim.up_axis = 'UP_Y'
tgt = bpy.data.objects.new('Target', None); tgt.location = center; sc.collection.objects.link(tgt)
r = max(radius, 0.01)
area('Top', center + Vector((0, 0, r * 4)), (95 if look == 'studio' else 45) * r * r, r * 5)
area('Key', center + Vector((-r * 3, -r * 3, r * 3)), (620 if look == 'studio' else 160) * r * r, r * (1.6 if look == 'studio' else 3), (1.0, 0.96, 0.9))
area('Fill', center + Vector((r * 4, -r * 1.5, r * 1.5)), (130 if look == 'studio' else 50) * r * r, r * 4, (0.92, 0.96, 1.0))

cam_d = bpy.data.cameras.new('Cam'); cam = bpy.data.objects.new('Cam', cam_d); sc.collection.objects.link(cam); sc.camera = cam
cam_d.lens = 70; cam_d.sensor_fit = 'HORIZONTAL'
hfov = 2 * math.atan(cam_d.sensor_width / 2 / cam_d.lens)
dist = radius * margin / math.sin(hfov / 2)
dirv = Vector((math.cos(el) * math.sin(az), -math.cos(el) * math.cos(az), math.sin(el)))
cam.location = center + dirv * dist
aim = cam.constraints.new('TRACK_TO'); aim.target = tgt; aim.track_axis = 'TRACK_NEGATIVE_Z'; aim.up_axis = 'UP_Y'
if use_dof:
    cam_d.dof.use_dof = True; cam_d.dof.focus_distance = dist; cam_d.dof.aperture_fstop = 9.0

# ---------------------------------------------------------------------------------------------------------
# Mode Instant Snap: still-still (bukan animasi). Urutan keping = urutan mendarat dari planner aplikasi (bottom-up).
# Tiap potongan menambah sekelompok keping di tempat jadinya, dengan sudut kamera berbeda; di akhir orbit showcase.
n_snaps = int(opt('instant', 0))
if n_snaps:
    sc.render.use_persistent_data = True
    fps_out = anim['fps']
    last = len(frames) - 1
    # peringkat pendaratan tiap keping: frame terakhir yang posenya masih berbeda dari pose akhir
    final_m = frames[last]['m']
    land_idx = []
    for pi in range(n_parts):
        fm = final_m[pi]; k = -1
        for fi in range(last, -1, -1):
            if max(abs(a - b) for a, b in zip(frames[fi]['m'][pi], fm)) > 0.05:
                k = fi; break
        land_idx.append(k)
    # Urutan potongan: BAWAH KE ATAS, dengan aturan keras "tidak boleh melayang": sebuah keping baru boleh muncul hanya bila
    # menyentuh lantai atau keping yang SUDAH terpasang (kotak batas diperlebar sedikit). Di antara kandidat yang sah dipilih
    # yang dasarnya paling rendah (dikuantisasi satu lapis plate = 0.08), lalu urutan mendarat dari planner.
    pose(last)
    pbox = []
    for i in range(n_parts):
        q = [(ch.matrix_world @ Vector(c)) for ch in [roots[i]] + list(roots[i].children_recursive)
             if ch.type == 'MESH' for c in ch.bound_box]
        if q:
            pbox.append((Vector((min(v.x for v in q), min(v.y for v in q), min(v.z for v in q))),
                         Vector((max(v.x for v in q), max(v.y for v in q), max(v.z for v in q)))))
        else:
            pbox.append((Vector((0, 0, 0)), Vector((0, 0, 0))))
    EPS = 0.015   # 1.5 LDU
    def touches(i, j):
        a_, b_ = pbox[i], pbox[j]
        return all(a_[0][k] <= b_[1][k] + EPS and b_[0][k] <= a_[1][k] + EPS for k in range(3))
    ground_z = min(bx[0].z for bx in pbox)
    def grounded(i):
        return pbox[i][0].z <= ground_z + 0.04
    if '--probe' in sys.argv:   # diagnosa: keping yang tidak terhubung ke lantai lewat sentuhan kotak batas
        def gap(i, j):
            a_, b_ = pbox[i], pbox[j]
            return max(max(a_[0][k] - b_[1][k], b_[0][k] - a_[1][k], 0.0) for k in range(3))
        seen = set(i for i in range(n_parts) if grounded(i)); stack = list(seen)
        while stack:
            u = stack.pop()
            for v in range(n_parts):
                if v not in seen and touches(u, v):
                    seen.add(v); stack.append(v)
        lost = [i for i in range(n_parts) if i not in seen]
        print('PROBE terhubung %d dari %d; terpisah %d' % (len(seen), n_parts, len(lost)))
        for i in lost[:40]:
            g = min(gap(i, j) for j in range(n_parts) if j != i)
            sz = pbox[i][1] - pbox[i][0]
            print('PROBE keping %d ukuran(LDU) %.1f x %.1f x %.1f  celah terdekat %.2f LDU' % (i, sz.x * 100, sz.y * 100, sz.z * 100, g * 100))
        sys.exit(0)
    pref = sorted(range(n_parts), key=lambda i: (round(pbox[i][0].z / 0.08), land_idx[i], i))
    order, placed, rest = [], [], list(pref)
    while rest:
        pick = next((i for i in rest if grounded(i) or any(touches(i, j) for j in placed)), None)
        if pick is None:
            pick = rest[0]   # model tidak terhubung ke lantai (mis. bagian terpisah): ambil yang terendah
            print('PERINGATAN: keping %d tidak menyentuh apa pun yang sudah terpasang' % pick)
        rest.remove(pick); order.append(pick); placed.append(pick)
    def floating(vis):
        vs = list(vis); seen = set(i for i in vs if grounded(i)); stack = list(seen)
        while stack:
            u = stack.pop()
            for v in vs:
                if v not in seen and touches(u, v):
                    seen.add(v); stack.append(v)
        return len(vs) - len(seen)
    # kelompok sama besar; potongan pertama minimal beberapa keping supaya tidak terasa kosong
    cuts = [max(1, round((k + 1) * n_parts / n_snaps)) for k in range(n_snaps)]
    cuts[0] = max(cuts[0], min(n_parts, 4))
    azs = [-40, 30, -62, 12, 55, -20, 42, -52, 20, -32, 58, -8, 36, -46, 24]
    els = [28, 24, 34, 26, 38, 24, 30, 36, 25, 32, 27, 24, 35, 25, 29]
    def bbox_pts(visible):
        pose(last)
        for i, o in enumerate(roots):
            set_hidden(o, i not in visible)
        bpy.context.view_layer.update()
        q = []
        for i in visible:
            for ch in [roots[i]] + list(roots[i].children_recursive):
                if ch.type == 'MESH':
                    q.extend(ch.matrix_world @ Vector(c) for c in ch.bound_box)
        return q
    def aim_camera(q, az_deg, el_deg, tight):
        lo_ = Vector((min(p.x for p in q), min(p.y for p in q), min(p.z for p in q)))
        hi_ = Vector((max(p.x for p in q), max(p.y for p in q), max(p.z for p in q)))
        c_ = (lo_ + hi_) / 2; r_ = max((hi_ - lo_).length / 2, 0.01)
        a_ = math.radians(az_deg); e_ = math.radians(el_deg)
        d_ = r_ * tight / math.sin(hfov / 2)
        cam.location = c_ + Vector((math.cos(e_) * math.sin(a_), -math.cos(e_) * math.cos(a_), math.sin(e_))) * d_
        tgt.location = c_
        bpy.context.view_layer.update()
    manifest = {'fps': fps_out, 'snaps': [], 'orbit': []}
    for k in range(n_snaps):
        vis = set(order[:cuts[k]])
        q = bbox_pts(vis)
        close = (k % 5 == 3)                                   # sesekali close-up
        aim_camera(q, azs[k % len(azs)], els[k % len(els)], 0.75 if close else 1.0 + float(opt('snapmargin', 0.12)))
        fn = os.path.join(out_dir, 'snap_%02d.png' % k)
        if not os.path.exists(fn):
            sc.render.filepath = fn
            bpy.ops.render.render(write_still=True)
        fl = floating(vis)
        manifest['snaps'].append({'file': fn, 'parts': len(vis), 'floating': fl, 'hold': round(0.7 + 0.1 * ((k * 5) % 3), 2)})
        print('snap %d/%d (%d keping, %d melayang) -> %s' % (k + 1, n_snaps, len(vis), fl, fn))
    orbit_s = float(opt('orbit', 2.0)); n_or = int(round(orbit_s * fps_out))
    if n_or:
        q = bbox_pts(set(range(n_parts)))
        a0 = azs[(n_snaps - 1) % len(azs)]
        for j in range(n_or):
            u = j / max(1, n_or - 1); e = u * u * (3 - 2 * u)   # smoothstep: mulai dan berhenti halus
            aim_camera(q, a0 + 110 * e, 26 + 6 * e, (1.0 + float(opt('snapmargin', 0.12))) * (1 - 0.2 * e))
            fn = os.path.join(out_dir, 'orbit_%05d.png' % j)
            if not os.path.exists(fn):
                sc.render.filepath = fn
                bpy.ops.render.render(write_still=True)
            manifest['orbit'].append(fn)
        print('orbit %d frame' % n_or)
    json.dump(manifest, open(os.path.join(out_dir, 'instant.json'), 'w'), indent=1)
    sys.exit(0)

rng = opt('frames'); still = opt('still')
if still is not None:
    todo = [int(still)]
elif rng:
    a, b = rng.split('-'); todo = list(range(int(a), min(int(b), len(frames) - 1) + 1))
else:
    todo = list(range(len(frames)))

# Satu panggilan render animasi (bukan satu panggilan per frame): sesi Cycles/OptiX tetap hidup antar frame. Memanggil
# bpy.ops.render.render() per frame memuat ulang kernel tiap kali (menit per frame di GTX 1650, padahal render aslinya detik).
sc.render.use_persistent_data = True
sc.render.use_overwrite = False          # frame yang sudah ada dilewati: render terputus bisa dilanjutkan
sc.render.use_placeholder = False
sc.render.image_settings.file_format = 'PNG'
if still is not None:
    sc.render.use_overwrite = True
sc.frame_start, sc.frame_end = todo[0], todo[-1]
# Zoom halus ke model jadi di akhir: mulai tepat setelah keping terakhir mendarat (saat Fairy Dust berbunyi), bertahan di
# bingkai rapat. --zoom detik (default 2.0, 0 = mati), --zoomfill seberapa penuh model di frame (default 1.3 x jari-jari).
# titik tengah = rata-rata titik sudut keping, radius = persentil ke-92 jarak (keping kecil di tepi tidak ikut menarik bingkai)
fin_c = sum(fin_pts, Vector((0, 0, 0))) / len(fin_pts)
_ds = sorted((p - fin_c).length for p in fin_pts)
fin_r = max(_ds[int(len(_ds) * 0.92)], 0.01)
fin_d = fin_r * float(opt('zoomfill', 1.0)) / math.sin(hfov / 2)
land_last = max((fi for fi in range(len(frames) - 1) if max(abs(a - b) for pm, fm in zip(frames[fi]['m'], frames[-1]['m']) for a, b in zip(pm, fm)) > 0.05), default=-1) + 1
zoom_start = land_last / anim['fps']
zoom_dur = min(float(opt('zoom', 2.0)), max(0.0, anim['duration'] - zoom_start))
def _pose_handler(scene, *_):
    fi = max(0, min(scene.frame_current, len(frames) - 1))
    pose(fi)
    if zoom_dur > 0 and fin_d < dist:
        u = max(0.0, min(1.0, (fi / anim['fps'] - zoom_start) / zoom_dur)); e = u * u * (3 - 2 * u)   # smoothstep
        c = center * (1 - e) + fin_c * e
        cam.location = c + dirv * (dist * (1 - e) + fin_d * e)
        tgt.location = c
        bpy.context.view_layer.update()
bpy.app.handlers.frame_change_pre.clear()
bpy.app.handlers.frame_change_pre.append(_pose_handler)
sc.render.filepath = os.path.join(out_dir, 'frame_#####')
if still is not None:
    sc.frame_set(todo[0])
    sc.render.filepath = os.path.join(out_dir, 'frame_%05d.png' % todo[0])
    bpy.ops.render.render(write_still=True)
else:
    bpy.ops.render.render(animation=True)
print('selesai:', out_dir)
