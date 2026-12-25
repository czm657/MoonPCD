// View-dependent, indexed surface for a single stationary LOD frame.
// Keep the entire routine serializable for a worker built from function source.
function buildLodMesh(xyz, width, height, zoom, secondary = false, originX = width / 2, originY = height * .48) {
  const n = xyz.length / 3;
  const scale = Math.min(width * .36, height * .60) * zoom;
  if (!Number.isInteger(n) || n > 65000) throw new RangeError('Invalid LOD vertex count');
  if (n < 3 || !(scale > 0 && Number.isFinite(scale))) return new Uint16Array();

  // Use integer subpixels for Delaunay predicates only. Keep the closest
  // original return when several points project to the same subpixel.
  const x = new Float64Array(n + 3), y = new Float64Array(n + 3);
  const source = new Uint16Array(n);
  const span = Math.max(width, height) + 64;
  const precision = Math.min(64, 1048576 / span);
  const bins = new Int32Array(256 * 256).fill(-1), next = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const sx = xyz[3 * i], sy = xyz[3 * i + 1];
    if (!(sx >= -32 && sx <= width + 32 && sy >= -32 && sy <= height + 32 &&
        Math.abs(xyz[3 * i + 2]) <= 2)) continue;
    source[i] = i;
    x[i] = Math.round(sx * precision);
    y[i] = Math.round(sy * precision);
    // Serpentine traversal keeps successive point-location walks local.
    const col = Math.floor((sx + 32) * 255 / span);
    const row = Math.floor((sy + 32) * 255 / span);
    const key = row * 256 + (row & 1 ? 255 - col : col);
    next[i] = bins[key];
    bins[key] = i;
  }

  // Incremental Delaunay. Edge e runs from vertex[e] to vertex[turn(e)].
  // The enclosing triangle is discarded before any geometric tests.
  const vertex = new Uint16Array(6 * n + 3);
  const twin = new Int32Array(vertex.length).fill(-1);
  const stack = new Int32Array(2 * n + 3);
  const extent = Math.ceil(precision * span) * 4;
  x[n] = -extent; y[n] = -extent;
  x[n + 1] = 2 * extent; y[n + 1] = -extent;
  x[n + 2] = -extent; y[n + 2] = 2 * extent;
  vertex.set([n, n + 1, n + 2]);
  let end = 3, start = 0;
  function turn(e) { return e % 3 === 2 ? e - 2 : e + 1; }
  function link(e, f) {
    twin[e] = f;
    if (f >= 0) twin[f] = e;
  }
  function insert(p) {
    const px = x[p], py = y[p];
    let t = start;
    // Find a containing face, crossing an edge facing away from p.
    for (let walks = 0; ; walks++) {
      if (walks > end / 3) return;
      let edge = t;
      for (; edge < t + 3; edge++) {
        const a = vertex[edge], b = vertex[turn(edge)];
        const ax = x[a] - px, ay = y[a] - py;
        if (ax === 0 && ay === 0) {
          if (xyz[3 * source[a] + 2] < xyz[3 * p + 2]) source[a] = p;
          return;
        }
        if (ax * (y[b] - py) < ay * (x[b] - px)) break;
      }
      if (edge === t + 3) break;
      t = twin[edge];
      if (t < 0) return;
      t -= t % 3;
    }

    // Split into a fan. In each new face p is last, so its opposite edge
    // is always at the start of a triple, even after a diagonal flip.
    const a = vertex[t], b = vertex[t + 1], c = vertex[t + 2];
    const bc = twin[t + 1], ca = twin[t + 2];
    vertex[t + 2] = p;
    vertex[end] = b; vertex[end + 1] = c; vertex[end + 2] = p;
    vertex[end + 3] = c; vertex[end + 4] = a; vertex[end + 5] = p;
    link(end, bc); link(end + 3, ca);
    link(t + 1, end + 2); link(t + 2, end + 4); link(end + 1, end + 5);
    stack[0] = t; stack[1] = end; stack[2] = end + 3;
    end += 6;
    start = t;
    let pending = 3;
    while (pending) {
      const e = stack[--pending], f = twin[e];
      if (f < 0) continue;
      const u = vertex[e], v = vertex[e + 1], g = turn(f), h = turn(g), q = vertex[h];
      const ux = x[u] - px, uy = y[u] - py, vx = x[v] - px, vy = y[v] - py;
      const qx = x[q] - px, qy = y[q] - py;
      // incircle(v,u,q,p), translated to p. Keep an existing diagonal
      // on exact ties. Strict convexity also guards near-collinear hulls.
      const uq = ux * qy - uy * qx, qv = qx * vy - qy * vx;
      if (uq <= 0 || qv <= 0 ||
          (vx * vx + vy * vy) * uq + (ux * ux + uy * uy) * qv <=
          (qx * qx + qy * qy) * (ux * vy - uy * vx)) continue;
      const other = f - f % 3, up = twin[e + 2], vp = twin[e + 1];
      const outsideU = twin[g], outsideV = twin[h];
      vertex[e + 1] = q;
      vertex[other] = q; vertex[other + 1] = v; vertex[other + 2] = p;
      link(e, outsideU); link(e + 2, up);
      link(other, outsideV); link(other + 1, vp); link(e + 1, other + 2);
      stack[pending++] = e;
      stack[pending++] = other;
    }
  }
  // Insert a sparse scaffold first. Otherwise each new scan line can
  // repeatedly retriangulate the entire preceding row of a planar grid.
  for (let k = 0; k < bins.length; k++) {
    if (bins[k] < 0 || (Math.imul(k, 0x6c8e9cf5) >>> 28) !== 0) continue;
    insert(bins[k]);
    bins[k] = next[bins[k]];
  }
  for (let k = 0; k < bins.length; k++) {
    for (let p = bins[k]; p >= 0; p = next[p]) insert(p);
  }

  // Inverse of cameraProjection, in camera coordinates scaled uniformly
  // by the focal length. All subsequent tests use the unsnapped samples.
  const z = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const d = xyz[3 * i + 2], w = 1 - .22 * d;
    x[i] = (xyz[3 * i] - originX) * w;
    y[i] = (xyz[3 * i + 1] - originY) * w;
    z[i] = d * scale;
  }
  for (let e = 0; e < end; e++) if (vertex[e] < n) vertex[e] = source[vertex[e]];

  // Estimate local sampling pitch from the two closest distinct edges
  // on the same layer. A single very close echo should not set the scale.
  const first = new Float32Array(n).fill(Infinity), pitch = new Float32Array(n).fill(Infinity);
  const side = new Int32Array(n), flat = new Uint32Array(n);
  const lengths = new Float32Array(end);
  for (let e = 0; e < end; e++) {
    const a = vertex[e], b = vertex[turn(e)];
    if (a >= n || b >= n) continue;
    const dx = xyz[3 * a] - xyz[3 * b], dy = xyz[3 * a + 1] - xyz[3 * b + 1];
    const d2 = dx * dx + dy * dy;
    if (d2 < .01 || d2 > 32 * 32) continue;
    const u = x[a] - x[b], v = y[a] - y[b], w = z[a] - z[b];
    if (Math.abs(w) < .14 * Math.sqrt(d2)) flat[a]++;
    if (Math.abs(w) > 2.35 && d2 < 64) side[a] += Math.sign(w);
    if (w * w > 3.24 * (u * u + v * v)) continue;
    lengths[e] = d2;
    if (d2 < first[a]) { pitch[a] = first[a]; first[a] = d2; }
    else if (d2 < pitch[a]) pitch[a] = d2;
  }
  const valid = new Uint8Array(end / 3), gap = new Uint8Array(end);
  for (let t = 0; t < end; t += 3) {
    const ab = lengths[t], bc = lengths[t + 1], ca = lengths[t + 2];
    if (!ab || !bc || !ca) continue;
    const a = vertex[t], b = vertex[t + 1], c = vertex[t + 2];
    // Do not turn two locally level patches into a ramp at a shallow step.
    if (Math.min(flat[a], flat[b], flat[c]) >= 2 && Math.max(flat[a], flat[b], flat[c]) >= 3 &&
        (Math.abs(z[a] - z[b]) > .4 * Math.sqrt(ab) ||
         Math.abs(z[a] - z[c]) > .4 * Math.sqrt(ca) ||
         Math.abs(z[b] - z[c]) > .4 * Math.sqrt(bc))) continue;
    const area = (xyz[3 * b] - xyz[3 * a]) * (xyz[3 * c + 1] - xyz[3 * a + 1]) -
      (xyz[3 * b + 1] - xyz[3 * a + 1]) * (xyz[3 * c] - xyz[3 * a]);
    const longest = Math.max(ab, bc, ca);
    if (area < .085 * longest) continue;
    const ux = x[b] - x[a], uy = y[b] - y[a], uz = z[b] - z[a];
    const vx = x[c] - x[a], vy = y[c] - y[a], vz = z[c] - z[a];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const tilt = nx * nx + ny * ny;
    if (tilt > 4 * nz * nz) continue;
    // Steep facets and long extrapolations require the plane to continue
    // across nearby edges. A thin strip between two levels fails this
    // test even when the step is too shallow for the slope cutoff.
    if (longest > 64 || tilt > 1.25 * nz * nz || (tilt > .42 * nz * nz && longest > 4 * Math.min(ab, bc, ca))) {
      let support = 0, adjacent = 0;
      for (let e = t; e < t + 3; e++) {
        const f = twin[e];
        if (f < 0) continue;
        const q = vertex[turn(turn(f))];
        if (q >= n) continue;
        adjacent++;
        const distance = nx * (x[q] - x[a]) + ny * (y[q] - y[a]) + nz * (z[q] - z[a]);
        const tolerance = longest > 64 ? .4 : .75;
        if (distance * distance <= tolerance * tolerance * (tilt + nz * nz)) support++;
      }
      if (support < 2 && !(support === 1 && adjacent === 1 && tilt < .64 * nz * nz)) continue;
    }
    valid[t / 3] = 1;
    for (let e = t; e < t + 3; e++) {
      const i = vertex[e], j = vertex[turn(e)];
      const limit = Math.min(1.72 * (pitch[i] + pitch[j]), 4.5 * Math.min(pitch[i], pitch[j]));
      if (lengths[e] > limit) gap[e] = 2;
      else if (lengths[e] > 1.25 * (pitch[i] + pitch[j])) gap[e] = 1;
    }
  }

  // Long diagonals may be evidence of a bounded dropout or of a slot.
  // Reject long chains. Beyond a short local reach (~7 CSS pixels) also
  // require an enclosing ring of supported faces.
  const seen = new Uint8Array(end / 3);
  for (let t = 0; t < end; t += 3) {
    if (!valid[t / 3] || seen[t / 3] || Math.max(gap[t], gap[t + 1], gap[t + 2]) < 2) continue;
    stack[0] = t;
    seen[t / 3] = 1;
    let count = 1, enclosed = true, span2 = 0;
    for (let k = 0; k < count; k++) {
      const face = stack[k];
      for (let e = face; e < face + 3; e++) {
        if (gap[e]) span2 = Math.max(span2, lengths[e]);
        const f = Math.floor(twin[e] / 3);
        if (!valid[f]) { enclosed = false; continue; }
        if (!gap[e] || seen[f]) continue;
        seen[f] = 1;
        stack[count++] = 3 * f;
      }
    }
    if ((!enclosed && span2 > 52) || count > 18) {
      for (let k = 0; k < count; k++) seen[stack[k] / 3] = 2;
    }
  }
  for (let i = 0; i < seen.length; i++) if (seen[i] === 2) valid[i] = 0;
  const output = new Uint16Array(end);
  let size = 0;
  for (let t = 0; t < end; t += 3) {
    if (!valid[t / 3]) continue;
    // Do not promote an isolated triple to a surface.
    if (!valid[Math.floor(twin[t] / 3)] && !valid[Math.floor(twin[t + 1] / 3)] &&
        !valid[Math.floor(twin[t + 2] / 3)]) continue;
    output[size++] = vertex[t]; output[size++] = vertex[t + 1]; output[size++] = vertex[t + 2];
  }
  // At occlusions, triangles on the front and back can block each other
  // in projection. Retry once per side of a local depth jump. Keep only
  // short faces with at least two previously unused vertices, so a retry
  // cannot reuse an existing edge. Draw overlaps with depth testing.
  if (!secondary && size && side.some(s => s)) {
    const used = new Uint8Array(n);
    for (let i = 0; i < size; i++) used[output[i]] = 1;
    const local = new Float64Array(3 * n), ids = new Uint16Array(n);
    // Each vertex participates in at most one retry. A planar triangulation
    // with m vertices has fewer than 2m faces.
    const extra = new Uint16Array(6 * n);
    let added = 0;
    const d2 = (a, b) => (xyz[3 * a] - xyz[3 * b]) ** 2 + (xyz[3 * a + 1] - xyz[3 * b + 1]) ** 2;
    for (const sign of [-1, 1]) {
      let count = 0;
      for (let i = 0; i < n; i++) if (sign * side[i] > 0) {
        ids[count] = i;
        for (let j = 0; j < 3; j++) local[3 * count + j] = xyz[3 * i + j];
        count++;
      }
      if (count < 4) continue;
      const layer = buildLodMesh(local.subarray(0, 3 * count), width, height, zoom, true, originX, originY);
      for (let t = 0; t < layer.length; t += 3) {
        const a = ids[layer[t]], b = ids[layer[t + 1]], c = ids[layer[t + 2]];
        if (used[a] + used[b] + used[c] >= 2) continue;
        if (Math.max(d2(a, b), d2(b, c), d2(a, c)) > 72) continue;
        extra[added++] = a; extra[added++] = b; extra[added++] = c;
      }
    }
    if (added) {
      const faces = new Uint16Array(size + added);
      faces.set(output.subarray(0, size));
      faces.set(extra.subarray(0, added), size);
      return faces;
    }
  }
  return output.slice(0, size);
}
