const NEIGHBORS = 18;
// Normal, first tangent, and three standard deviations.
export const STRIDE = 9;

// Eigenvalues of a real symmetric 3×3 matrix. Subtracting the mean and
// scaling by its Frobenius norm reduces the problem to cos(3 × theta).
function eigenvalues(xx, yy, zz, xy, xz, yz) {
  const mean = (xx + yy + zz) / 3;
  if (xy === 0 && xz === 0 && yz === 0) return [xx, yy, zz].sort((a, b) => a - b);
  const a = xx - mean, b = yy - mean, c = zz - mean;
  const scale = Math.sqrt((a * a + b * b + c * c + 2 * (xy * xy + xz * xz + yz * yz)) / 6);
  const det = a * (b * c - yz * yz) - xy * (xy * c - xz * yz) + xz * (xy * yz - xz * b);
  const theta = Math.acos(Math.min(1, Math.max(-1, det / (2 * scale ** 3)))) / 3;
  const high = mean + 2 * scale * Math.cos(theta);
  const low = Math.max(0, mean + 2 * scale * Math.cos(theta + 2 * Math.PI / 3));
  return [low, 3 * mean - high - low, high];
}

function tangentRadius(negative, positive, spacing, boundary) {
  const near = Math.min(negative, positive);
  const far = Math.max(negative, positive);
  // Bilateral support allows coverage between samples. A weakly supported
  // direction gets a narrower footprint even when its far neighbor is distant.
  const bilateral = far < 2.6 * near;
  const extent = bilateral ? .57 * (2 * near * far / (near + far)) : .40 * Math.min(near, spacing);
  const limit = spacing * (boundary ? .30 : .65);
  return Math.max(.00044, Math.min(.006, limit, extent));
}

export function estimate(xyz) {
  const count = xyz.length / 3;
  const result = new Float32Array(count * STRIDE);
  const radius = Math.max(.011, Math.min(.038, 9 / Math.sqrt(count)));
  const key = (x, y, z) => (x * 256 + y) * 256 + z;
  const bins = new Map();
  const cells = Int16Array.from(xyz, value => Math.floor(value / radius));
  for (let i = 0; i < count; i++) {
    const j = i * 3;
    const k = key(cells[j], cells[j + 1], cells[j + 2]);
    if (!bins.has(k)) bins.set(k, []);
    bins.get(k).push(j);
  }

  const neighbors = new Int32Array(NEIGHBORS);
  const distances = new Float64Array(NEIGHBORS);
  for (let i = 0; i < count; i++) {
    const idx = i * 3;
    const cellX = cells[idx], cellY = cells[idx + 1], cellZ = cells[idx + 2];
    const px = xyz[idx], py = xyz[idx + 1], pz = xyz[idx + 2];
    let n = 0;
    distances.fill(Infinity);
    for (let ring = 1; ring <= 2; ring++) {
      const cutoff = (radius * ring) ** 2;
      for (let x = -ring; x <= ring; x++) for (let y = -ring; y <= ring; y++) for (let z = -ring; z <= ring; z++) {
        const bin = bins.get(key(cellX + x, cellY + y, cellZ + z));
        if (!bin) continue;
        // Bound pathological duplicate bins while sampling the full bin order.
        const step = Math.ceil(bin.length / 72);
        for (let k = i % step; k < bin.length; k += step) {
          const j = bin[k];
          const d2 = (xyz[j] - px) ** 2 + (xyz[j + 1] - py) ** 2 + (xyz[j + 2] - pz) ** 2;
          if (d2 <= 1e-12 || d2 >= cutoff || d2 >= distances[NEIGHBORS - 1]) continue;
          let at = Math.min(n, NEIGHBORS - 1);
          while (at > 0 && d2 < distances[at - 1]) {
            distances[at] = distances[at - 1];
            neighbors[at] = neighbors[at - 1];
            at--;
          }
          distances[at] = d2;
          neighbors[at] = j;
          n = Math.min(n + 1, NEIGHBORS);
        }
      }
      if (n >= 12 || ring === 2) break;
      // The expanded search also admits points outside the first radius in
      // already visited cells. Rebuilding the shortlist avoids duplicates.
      n = 0;
      distances.fill(Infinity);
    }

    const out = i * STRIDE;
    const spacing = Math.sqrt(distances[Math.min(3, n - 1)] ?? 0);
    result[out + 8] = Math.max(.00046, Math.min(.00112, spacing * .33 || .00070));
    if (n < 12 || distances[3] * 10 < distances[n - 1]) continue;
    let sum = 0, sx = 0, sy = 0, sz = 0;
    let xx = 0, yy = 0, zz = 0, xy = 0, xz = 0, yz = 0;
    for (let k = 0; k < n; k++) {
      const j = neighbors[k];
      const x = xyz[j] - px, y = xyz[j + 1] - py, z = xyz[j + 2] - pz;
      const weight = 1 / (1 + distances[k] / distances[5]);
      sum += weight;
      sx += weight * x; sy += weight * y; sz += weight * z;
      xx += weight * x * x; yy += weight * y * y; zz += weight * z * z;
      xy += weight * x * y; xz += weight * x * z; yz += weight * y * z;
    }
    sx /= sum; sy /= sum; sz /= sum;
    xx = xx / sum - sx * sx; yy = yy / sum - sy * sy; zz = zz / sum - sz * sz;
    xy = xy / sum - sx * sy; xz = xz / sum - sx * sz; yz = yz / sum - sy * sz;
    const [low, mid, high] = eigenvalues(xx, yy, zz, xy, xz, yz);
    if (mid < high * .17 || low > (low + mid + high) * .036) continue;

    // A column of the adjugate of covariance − lambda I spans its nullspace.
    const lx = xx - low, ly = yy - low, lz = zz - low;
    const a = ly * lz - yz * yz, b = lx * lz - xz * xz, c = lx * ly - xy * xy;
    const d = xz * yz - xy * lz, e = xy * yz - xz * ly, f = xy * xz - yz * lx;
    const [x, y, z] = a >= b && a >= c ? [a, d, e] : b >= c ? [d, b, f] : [e, f, c];
    const length = Math.hypot(x, y, z);
    if (!length) continue;
    const nx = x / length, ny = y / length, nz = z / length;
    const offset = sx * nx + sy * ny + sz * nz;
    if (Math.abs(offset) > .33 * spacing) continue;
    let nearSupport = 0;
    for (let k = 0; k < 8; k++) {
      const j = neighbors[k];
      const residual = (xyz[j] - px) * nx + (xyz[j + 1] - py) * ny + (xyz[j + 2] - pz) * nz;
      if (Math.abs(residual) <= .40 * spacing) nearSupport++;
    }
    if (nearSupport < 7) continue;

    // Start with an orthonormal tangent frame. A one-sided centroid gives a
    // cross-boundary axis; otherwise diagonalize the 2D tangent covariance.
    let ux = Math.abs(nz) < .8 ? -ny : -nz, uy = Math.abs(nz) < .8 ? nx : 0;
    let uz = Math.abs(nz) < .8 ? 0 : nx;
    const norm = Math.hypot(ux, uy, uz);
    ux /= norm; uy /= norm; uz /= norm;
    let vx = ny * uz - nz * uy, vy = nz * ux - nx * uz, vz = nx * uy - ny * ux;
    const centroidU = sx * ux + sy * uy + sz * uz;
    const centroidV = sx * vx + sy * vy + sz * vz;
    const imbalance = Math.hypot(centroidU, centroidV) / spacing;
    const boundary = imbalance > .44;
    let angle;
    if (boundary) {
      angle = Math.atan2(centroidV, centroidU);
    } else {
      const cuX = xx * ux + xy * uy + xz * uz;
      const cuY = xy * ux + yy * uy + yz * uz;
      const cuZ = xz * ux + yz * uy + zz * uz;
      const cvX = xx * vx + xy * vy + xz * vz;
      const cvY = xy * vx + yy * vy + yz * vz;
      const cvZ = xz * vx + yz * vy + zz * vz;
      const uu = cuX * ux + cuY * uy + cuZ * uz;
      const vv = cvX * vx + cvY * vy + cvZ * vz;
      const uv = cuX * vx + cuY * vy + cuZ * vz;
      angle = .5 * Math.atan2(2 * uv, uu - vv);
    }
    const ca = Math.cos(angle), sa = Math.sin(angle);
    ux = ux * ca + vx * sa; uy = uy * ca + vy * sa; uz = uz * ca + vz * sa;
    vx = ny * uz - nz * uy; vy = nz * ux - nx * uz; vz = nx * uy - ny * ux;

    let uNegative = Infinity, uPositive = Infinity, vNegative = Infinity, vPositive = Infinity;
    let local = 0, opposite = 0, negativeSlope = 0, positiveSlope = 0;
    const localRadiusSquared = 2.40 * spacing * spacing;
    for (let k = 0; k < n; k++) {
      const j = neighbors[k];
      const x = xyz[j] - px, y = xyz[j + 1] - py, z = xyz[j + 2] - pz;
      if (Math.abs(x * nx + y * ny + z * nz) > .40 * spacing) continue;
      const u = x * ux + y * uy + z * uz, v = x * vx + y * vy + z * vz;
      if (Math.abs(u) > .58 * Math.abs(v)) {
        if (u < 0) uNegative = Math.min(uNegative, -u);
        else uPositive = Math.min(uPositive, u);
      }
      if (Math.abs(v) > .58 * Math.abs(u)) {
        if (v < 0) vNegative = Math.min(vNegative, -v);
        else vPositive = Math.min(vPositive, v);
      }
      if (boundary && distances[k] <= localRadiusSquared) {
        local++;
        if (u < -.18 * spacing) opposite++;
        if (v < 0) negativeSlope = Math.max(negativeSlope, u > 0 ? -v / u : Infinity);
        if (v > 0) positiveSlope = Math.max(positiveSlope, u > 0 ? v / u : Infinity);
      }
    }
    // A more distant point across a slit is not support within the local
    // footprint. At an acute corner the local arc is narrow in both tangents.
    const openSide = boundary && (imbalance > .52 && uNegative > 1.65 * uPositive ||
      local >= 5 && opposite === 0 && uNegative > 1.45 * spacing);
    const corner = openSide && local >= 5 && Math.atan(negativeSlope) + Math.atan(positiveSlope) < 2.04;
    let uScale = tangentRadius(uNegative, uPositive, spacing, openSide);
    let vScale = tangentRadius(vNegative, vPositive, spacing, corner);
    if (!openSide) {
      // A tiny projected neighbor can come from the same scan row. Keep a
      // lower bound on overall coverage where support is bilateral, while
      // retaining the shorter axis in the densely sampled direction.
      const reference = Math.min(.006, .49 * spacing);
      uScale = Math.max(uScale, .80 * reference);
      vScale = Math.max(vScale, .80 * reference);
      const balance = Math.max(1, reference / Math.sqrt(uScale * vScale));
      uScale = Math.min(.006, uScale * balance);
      vScale = Math.min(.006, vScale * balance);
    }
    const thinAxis = Math.min(uScale, vScale);
    result[out] = nx; result[out + 1] = ny; result[out + 2] = nz;
    result[out + 3] = ux; result[out + 4] = uy; result[out + 5] = uz;
    result[out + 6] = uScale; result[out + 7] = vScale;
    result[out + 8] = Math.min(thinAxis * .18, Math.max(thinAxis * .10, Math.sqrt(low) * .52));
  }
  return result;
}
