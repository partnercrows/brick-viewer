// Pure geometry helpers for validating an AI-generated part plan before it's assembled
// into LDraw text. Deliberately dependency-free (no import of ROTATION_MATRICES or the
// parts catalog) — callers pass in plain numbers so this stays independently testable.
//
// Every rotation preset in ROTATION_MATRICES (app.js) is a signed permutation matrix
// (each row has exactly one nonzero entry, ±1), so a part's world-space bounding box is
// always axis-aligned after rotation — just with permuted/absolute-valued extents. That's
// what makes a single generic computeAABB() correct for all 10 rotation presets instead of
// needing a per-rotation lookup table.

// `position` is the part's bottom-center reference point (per the system instruction given
// to the AI): the part's local geometric center sits at local (0, -heightLDU/2, 0) relative
// to `position`, then rotated by `matrix` (flat row-major 3x3) before being added as a world
// offset.
export function computeAABB(position, matrix, studsX, studsZ, heightLDU) {
  const hx = (studsX * 20) / 2;
  const hz = (studsZ * 20) / 2;
  const hy = heightLDU / 2;
  const localOffset = [0, -hy, 0];
  const worldOffset = [0, 1, 2].map(
    (row) => matrix[row * 3] * localOffset[0] + matrix[row * 3 + 1] * localOffset[1] + matrix[row * 3 + 2] * localOffset[2]
  );
  const center = {
    x: position.x + worldOffset[0],
    y: position.y + worldOffset[1],
    z: position.z + worldOffset[2],
  };
  const local = [hx, hy, hz];
  const half = [0, 1, 2].map(
    (row) => Math.abs(matrix[row * 3]) * local[0] + Math.abs(matrix[row * 3 + 1]) * local[1] + Math.abs(matrix[row * 3 + 2]) * local[2]
  );
  return {
    minX: center.x - half[0], maxX: center.x + half[0],
    minY: center.y - half[1], maxY: center.y + half[1],
    minZ: center.z - half[2], maxZ: center.z + half[2],
  };
}

export function boxesOverlap(a, b, eps = 2) {
  return (
    a.minX < b.maxX - eps && a.maxX > b.minX + eps &&
    a.minY < b.maxY - eps && a.maxY > b.minY + eps &&
    a.minZ < b.maxZ - eps && a.maxZ > b.minZ + eps
  );
}

// Fraction of the smaller footprint (in the X/Z plane only) that's covered by the overlap
// with the other box — used to decide whether a lateral overlap is "substantial" (worth
// escalating to a corrective AI round) vs. incidental edge noise.
export function xzOverlapFraction(a, b) {
  const overlapX = Math.max(0, Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX));
  const overlapZ = Math.max(0, Math.min(a.maxZ, b.maxZ) - Math.max(a.minZ, b.minZ));
  const overlapArea = overlapX * overlapZ;
  const areaA = (a.maxX - a.minX) * (a.maxZ - a.minZ);
  const areaB = (b.maxX - b.minX) * (b.maxZ - b.minZ);
  const smaller = Math.min(areaA, areaB) || 1;
  return overlapArea / smaller;
}

export function detectOverlaps(boxes, eps = 2) {
  const pairs = [];
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      if (boxesOverlap(boxes[i], boxes[j], eps)) pairs.push({ i, j });
    }
  }
  return pairs;
}

// Y is LDraw's down axis: larger Y = physically lower. A part's "bottom" (the face closest
// to the ground) is therefore its box's maxY, not minY.
export function detectFloating(boxes, groundY = 0, tol = 4) {
  const floating = [];
  boxes.forEach((box, i) => {
    const bottomY = box.maxY;
    if (Math.abs(bottomY - groundY) <= tol) return; // resting on the floor
    const supported = boxes.some((other, j) => {
      if (j === i) return false;
      const xzOverlap = other.minX < box.maxX && other.maxX > box.minX && other.minZ < box.maxZ && other.maxZ > box.minZ;
      return xzOverlap && Math.abs(other.minY - bottomY) <= tol;
    });
    if (!supported) floating.push(i);
  });
  return floating;
}

// Y-coordinate this part's bottom (maxY) should snap to: the top surface (minY — smaller Y
// is physically higher, since Y increases downward) of the tallest other box whose footprint
// overlaps this one, or the ground if nothing does. Ignores the floating part's own current
// (broken) Y entirely rather than trying to constrain by it.
export function findRestingSurfaceY(index, boxes, groundY = 0) {
  const box = boxes[index];
  let bestSupportY = groundY;
  boxes.forEach((other, j) => {
    if (j === index) return;
    const xzOverlap = other.minX < box.maxX && other.maxX > box.minX && other.minZ < box.maxZ && other.maxZ > box.minZ;
    if (!xzOverlap) return;
    if (other.minY < bestSupportY) bestSupportY = other.minY;
  });
  return bestSupportY;
}
