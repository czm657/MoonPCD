// Optional estimates for bounded gaps in one stationary view. Keep everything
// inside the function so the worker can use its source without a module loader.
function inferLodSurfaces(xyz, rgb, width, height, zoom, edgeColor = true, largeGaps = true, stitch = true,
    originX = width / 2, originY = height * .48, { continuity = true, tone = continuity, rim = null } = {}) {
  const n = xyz.length / 3;
  const scale = Math.min(width * .36, height * .60) * zoom;
  const empty = () => ({ vertices: new Float32Array(), indices: new Uint32Array(), patches: 0 });
  if (!Number.isInteger(n) || n > 65000 || rgb.length !== xyz.length) throw new RangeError('Invalid LOD samples');
  if (n < 16 || !(width >= 8 && height >= 8 && scale >= 1 && scale < 1e12)) return empty();

  // Estimate density over the samples' extent so a large empty margin
  // cannot coarsen a small scan enough to hide a narrow opening.
  const minStep = Math.max(1, width / 512, height / 512);
  if (minStep > 8) return empty();
  let step = Math.max(2, minStep);
  if (!rim?.crop && step < 4 && .36 * width * height > n * step * step) {
    let x0 = width, x1 = 0, y0 = height, y1 = 0;
    for (let i = 0; i < n; i++) {
      const x = xyz[3 * i], y = xyz[3 * i + 1];
      if (!(x >= 0 && x < width && y >= 0 && y < height && Math.abs(xyz[3 * i + 2]) <= 2)) continue;
      x0 = Math.min(x, x0); x1 = Math.max(x, x1);
      y0 = Math.min(y, y0); y1 = Math.max(y, y1);
    }
    step = Math.max(minStep, Math.min(4, .6 * Math.sqrt((x1 - x0) * (y1 - y0) / n)));
  }
  const cols = Math.ceil(width / step), rows = Math.ceil(height / step), size = cols * rows;
  const sample = new Int32Array(size).fill(-1), z = new Float64Array(n);
  const measured = rim?.fringeStart ?? n;
  // Preserve all layers for the short-range test. A nearer return must
  // not hide contradictory depths in the same cell.
  const head = largeGaps && step === 2 && !rim?.crop ? new Int32Array(size).fill(-1) : null;
  // The broad gap grid coarsens with canvas size. Keep the steep test in
  // CSS pixels. A five-cell window spans at most four adjacent 8px tiles.
  const tileCols = Math.ceil(width / 8), tileRows = Math.ceil(height / 8);
  const tiles = largeGaps && step > 2 && !rim?.crop ? new Int32Array(tileCols * tileRows).fill(-1) : null;
  const counts = tiles && new Uint16Array(tiles.length);
  const links = tiles && new Int32Array(measured);
  const next = head || tiles ? new Int32Array(measured) : null;
  for (let i = 0; i < measured; i++) {
    const x = xyz[3 * i], y = xyz[3 * i + 1], d = xyz[3 * i + 2];
    if (!(x >= 0 && x < width && y >= 0 && y < height && Math.abs(d) <= 2)) continue;
    if (!(rgb[3 * i] >= 0 && rgb[3 * i] <= 1 && rgb[3 * i + 1] >= 0 &&
        rgb[3 * i + 1] <= 1 && rgb[3 * i + 2] >= 0 && rgb[3 * i + 2] <= 1)) continue;
    const k = Math.floor(y / step) * cols + Math.floor(x / step);
    // A plane in camera space is affine in these coordinates. Undo the
    // perspective divide again at output so the renderer gets actual depth.
    z[i] = scale * d / (1 - .22 * d);
    if (head) { next[i] = head[k]; head[k] = i; }
    if (tiles) {
      const t = Math.floor(y / 8) * tileCols + Math.floor(x / 8);
      links[i] = tiles[t]; tiles[t] = i;
      counts[t]++;
    }
    if (sample[k] < 0 || z[i] > z[sample[k]]) sample[k] = i;
  }

  // Dilate each sample by its local spacing. Ignore isolated returns when
  // deciding whether a gap is sealed. Use the second neighbour to tolerate
  // close pairs, and cap the search in very sparse regions.
  const blocked = new Uint8Array(size), pitch = new Float32Array(size);
  for (let k = 0; k < size; k++) {
    const i = sample[k];
    if (i < 0) continue;
    const x = k % cols, y = Math.floor(k / cols);
    let first = Infinity, second = Infinity;
    // A point beyond ring r is at least r grid steps away in one axis.
    // Visit rings inside out and keep nearly equal distances for rounding
    // at a cell boundary. Only the second distance is used, not its ID.
    const sx = xyz[3 * i], sy = xyz[3 * i + 1], depth = z[i];
    // Unvisited cells start one more margin away from this point.
    const fx = sx - x * step, fy = sy - y * step;
    const margin = Math.min(fx, fy, step - fx, step - fy);
    for (let ring = 1; ring <= 4; ring++) {
      const low = Math.max(0, y - ring), high = Math.min(rows - 1, y + ring);
      for (let v = low; v <= high; v++) {
        const stride = Math.abs(v - y) === ring ? 1 : 2 * ring;
        for (let u = x - ring; u <= x + ring; u += stride) {
          if (u < 0 || u >= cols) continue;
          const j = sample[v * cols + u];
          if (j < 0) continue;
          const dx = xyz[3 * j] - sx, dy = xyz[3 * j + 1] - sy;
          const dd = dx * dx + dy * dy;
          if (dd >= second || (z[j] - depth) ** 2 > 5 * dd) continue;
          if (dd < first) { second = first; first = dd; }
          else second = dd;
        }
      }
      if (second < (ring * step + margin) ** 2 * (1 - 1e-10)) break;
    }
    if (second > 16 * step * step) continue;
    pitch[k] = Math.sqrt(second);
    const radius = Math.max(1.6 * step, 1.25 * pitch[k]);
    const r = Math.ceil(radius / step);
    for (let v = Math.max(0, y - r); v <= Math.min(rows - 1, y + r); v++) {
      for (let u = Math.max(0, x - r); u <= Math.min(cols - 1, x + r); u++) {
        const dx = (u + .5) * step - xyz[3 * i], dy = (v + .5) * step - xyz[3 * i + 1];
        if (dx * dx + dy * dy <= radius * radius) blocked[v * cols + u] = 1;
      }
    }
  }

  const vertices = [], indices = [], queue = new Int32Array(size);
  const visited = new Int32Array(size), filled = new Uint8Array(size);
  // Each sheet can contribute one vertex per grid corner, including at
  // a depth discontinuity where different sheets occupy adjacent cells.
  const corner = new Int32Array(2 * size), owner = new Int32Array(2 * size);
  const turns = new Int32Array(n);
  function encloses(start, ring, spacing, stamp = start + 1, limit = 1.20 * spacing) {
    // On a regular scan, dilation can close a one-row exit. Test winding
    // around an empty seed using short edges, excluding even the diagonal
    // across a missing row. Irregular scans have no reliable row pitch.
    const px = (start % cols + .5) * step, py = (Math.floor(start / cols) + .5) * step;
    // Only two cached samples can form a longer link. From a selected
    // sample skip distant cells, allowing for rounding at grid edges.
    const first = rim?.crop ? rim.first : n;
    const link = rim?.link ?? 0;
    const outside = Math.ceil(Math.max(limit, link) / step);
    const normal = Math.min(outside, Math.ceil(limit / step + 1e-10));
    const stack = [];
    for (const i of ring) turns[i] = 0;
    for (const seed of ring) {
      if (turns[seed]) continue;
      turns[seed] = n + 1;
      stack.push(seed);
      while (stack.length) {
        const i = stack.pop(), x = xyz[3 * i], y = xyz[3 * i + 1];
        const cached = i >= first, cells = cached ? outside : normal;
        const col = Math.floor(x / step), row = Math.floor(y / step);
        for (let v = Math.max(0, row - cells); v <= Math.min(rows - 1, row + cells); v++) {
          for (let u = Math.max(0, col - cells); u <= Math.min(cols - 1, col + cells); u++) {
            const k = v * cols + u;
            if (visited[k] !== stamp || !pitch[k]) continue;
            const j = sample[k], dx = xyz[3 * j] - x, dy = xyz[3 * j + 1] - y;
            const dd = dx * dx + dy * dy;
            if (cached && j >= first && dd > link ** 2) continue;
            if (dd > limit * limit) {
              if (!cached || j < first ||
                  dd > (1.8 * Math.max(pitch[k], pitch[row * cols + col])) ** 2 ||
                  (z[i] - z[j]) ** 2 > 4 * dd) continue;
            }
            let t = turns[i];
            if ((y > py) !== (xyz[3 * j + 1] > py) && x + dx * (py - y) / dy > px) t += Math.sign(dy);
            // Two paths to the same point with different crossing counts
            // give a closed walk winding around the seed.
            if (turns[j] && turns[j] !== t) return true;
            if (!turns[j]) { turns[j] = t; stack.push(j); }
          }
        }
      }
    }
    return false;
  }
  const neighbours = [-1, 1, -cols, cols, -cols - 1, -cols + 1, cols - 1, cols + 1];
  const offsets = new Float64Array(n);
  const onRim = edgeColor ? new Int32Array(n) : null;
  let colors;
  // Bound the number of residual and colour evaluations even on pathological
  // inputs containing thousands of tiny cavities or convoluted boundaries.
  let patches = 0, budget = 24000000, extra = 10000000;
  // Work on rejected components only. Defer emission until the ordinary
  // meshes have claimed their collars and keep their budgets independent.
  const deferred = [], wide = [];
  let nearRim;
  let wideBudget = 7500000;
  // A bright bank can bias the opposite side even after a plane is
  // established. Correct only nearby colours, after geometry is final.
  function shadeRim(target, first, ids, plane, cx, cy, spacing) {
    if (!edgeColor || !tone || !rim?.crop || !ids || ids.length > 2048 || !(rim.tones instanceof Float32Array) ||
        !rim.tones.length || rim.tones.length % 4 || rim.tones.length > 65536) return;
    const {a,b,c,tol} = plane, s2 = spacing*spacing, data = rim.tones;
    const anchors = [];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let k=first; k<target.length; k+=6) {
      minX = Math.min(minX,target[k]); maxX = Math.max(maxX,target[k]);
      minY = Math.min(minY,target[k+1]); maxY = Math.max(maxY,target[k+1]);
    }
    for (const i of ids) {
      if (i >= rim.first) continue;
      const x = xyz[3*i], y = xyz[3*i+1];
      if (Math.abs(z[i]-c-a*(x-cx)-b*(y-cy)) <= .65*tol) anchors.push(i);
    }
    // Put each return into only the tiles its radius can reach, preserving
    // source order even when the same return contributes to adjacent tiles.
    const tile = 10*spacing, cols = 1+Math.floor((maxX-minX)/tile);
    const rows = 1+Math.floor((maxY-minY)/tile);
    if (!(cols > 0 && rows > 0 && cols*rows <= 4096)) return;
    const bins = new Array(cols*rows);
    let work = 1600000, count = 0;
    for (let i=0; i<data.length; i+=4) {
      const x = data[i]-rim.x, y = data[i+1]-rim.y, d = data[i+2], value = data[i+3];
      if (!(x >= minX-5*spacing && x <= maxX+5*spacing && y >= minY-5*spacing && y <= maxY+5*spacing &&
          Math.abs(d) <= 2 && Number.isInteger(value) && value >= 0 && value <= 0xffffff)) continue;
      if (Math.abs(scale*d/(1-.22*d)-c-a*(x-cx)-b*(y-cy)) > .65*tol) continue;
      const r = (value>>16)/255, g = ((value>>8)&255)/255, blue = (value&255)/255;
      // A fixed return needs two distinct agreeing inliers from this bank.
      let prior = -1;
      for (const j of anchors) {
        if (--work < 0) return;
        const dist = (xyz[3*j]-x)**2 + (xyz[3*j+1]-y)**2;
        if (dist < .25*s2 || dist > 16*s2 || Math.max(Math.abs(r-rgb[3*j]),
            Math.abs(g-rgb[3*j+1]),Math.abs(blue-rgb[3*j+2])) > .08) continue;
        if (prior < 0) { prior=j; continue; }
        if ((xyz[3*j]-xyz[3*prior])**2 + (xyz[3*j+1]-xyz[3*prior+1])**2 < .25*s2) continue;
        const u = (x-minX)/tile, v = (y-minY)/tile;
        for (let t=Math.max(0,Math.floor(v-.5)); t<rows && t<=v+.5; t++) {
          for (let s=Math.max(0,Math.floor(u-.5)); s<cols && s<=u+.5; s++) {
            (bins[t*cols+s] ??= []).push(x,y,r,g,blue);
          }
        }
        count++;
        break;
      }
    }
    // Check all work before the first colour write. A partial pass would
    // produce a visible seam at the traversal cutoff.
    if (!count || (target.length-first)/6 * count > work) return;
    for (let k=first; k<target.length; k+=6) {
      const x = target[k], y = target[k+1];
      const points = bins[Math.floor((y-minY)/tile)*cols + Math.floor((x-minX)/tile)];
      if (!points) continue;
      let r=0,g=0,blue=0,sum=0;
      for (let j=0; j<points.length; j+=5) {
        const d = ((x-points[j])**2 + (y-points[j+1])**2) / s2;
        if (d >= 25) continue;
        const w = (1-d/25)**2/(1+d);
        sum += w;
        r += w*points[j+2]; g += w*points[j+3]; blue += w*points[j+4];
      }
      if (!sum) continue;
      const dr = r/sum-target[k+3], dg = g/sum-target[k+4], db = blue/sum-target[k+5];
      const delta = Math.max(Math.abs(dr),Math.abs(dg),Math.abs(db));
      if (delta <= 3/255) continue;
      // Retain small deviations, limit a strong correction to 8 levels
      // and use one coefficient for all channels to preserve hue.
      const t = Math.min(1,4*sum) * Math.min(delta-3/255,8/255) / delta;
      target[k+3] += t*dr; target[k+4] += t*dg; target[k+5] += t*db;
    }
  }
  let localBudget = 3000000;
  // Scan actual component heads only. In the crop the unique seed's
  // component cannot start beyond its own row-major index.
  if (rim?.crop && (!Number.isInteger(rim.seed) || blocked[rim.seed] !== 0)) return empty();
  let scan = rim?.crop ? rim.seed + 1 : size;
  for (let cursor = 0; cursor < scan;) {
    while (cursor < scan && blocked[cursor]) cursor++;
    if (cursor >= scan) break;
    const start = cursor++;
    queue[0] = start;
    blocked[start] = 2;
    let count = 1, left = cols, right = 0, top = rows, bottom = 0;
    for (let j = 0; j < count; j++) {
      const k = queue[j], x = k % cols, y = Math.floor(k / cols);
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      for (const delta of neighbours) {
        const p = k + delta;
        if (blocked[p] !== 0 || Math.abs(p % cols - x) > 1) continue;
        blocked[p] = 2;
        queue[count++] = p;
      }
    }
    const oversized = Math.max(right - left, bottom - top) * step > 256 || count * step * step > 16000;
    if (rim?.crop) {
      // Reject everything except the original seed. In particular the
      // normal boundary and maximum-area checks below still apply.
      if (blocked[rim.seed] !== 2) continue;
      scan = 0;
      // Retain just the current crop's grid until the ordinary result is
      // known. No new rows or off-screen triangles enter the visible budget.
      if (rim.capture && !rim.shift && !rim.inner && step === 2 &&
          (rim.x < 0 || rim.x+width > rim.w) && (rim.y < 0 || rim.y+height > rim.h)) {
        rim.capture.grid = { cols, rows, blocked, sample, pitch, xyz, rgb, scale, z, measured,
          allowed: rim.allowed, start, visited, encloses, rim, count, left, right, top, bottom,
          queue, hull, ox: originX, oy: originY, get work() { return extra; } };
      }
      if (!rim.shift && !rim.inner && measured < n && count > 7000 && left && top &&
          right < cols - 1 && bottom < rows - 1 && Math.max(right - left, bottom - top) * step <= 384 &&
          count <= 7000 + right - left + bottom - top + 2) rim.retry = true;
      if (!oversized || count > 7000) continue;
    } else if (rim && step === 2 && largeGaps && oversized && count >= 1750 && count <= 7000 &&
        count > (rim.cells?.length ?? 0) && Math.min(right - left, bottom - top) >= 12 &&
        Math.max(right - left, bottom - top) <= 192 && (!left || !top || right === cols - 1 || bottom === rows - 1)) {
      // Retain at most one rejected component. Neither the flood fill
      // nor the ordinary in-view fitting and emission budgets change.
      rim.cells = queue.slice(0, count);
      rim.cols = cols;
      // The empty component may continue outside the canvas. Leave room
      // for its winding test as well, only along the clipped axes.
      rim.box = [(left - (left ? 48 : 64)) * 2, (top - (top ? 48 : 64)) * 2,
        (right + (right === cols - 1 ? 65 : 49)) * 2, (bottom + (bottom === rows - 1 ? 65 : 49)) * 2];
    }
    if (count < 9 || !left || !top || right === cols - 1 || bottom === rows - 1 ||
        (oversized && !largeGaps) || Math.max(right - left, bottom - top) * step > 384 || count * step * step > 28000) continue;

    // Collect a band outside the actual boundary, including its corners.
    let end = count, begin = 0;
    const ring = [];
    let total = 0, squared = 0;
    for (let pass = 0; pass < 6; pass++) {
      const stop = end;
      for (; begin < stop; begin++) {
        const k = queue[begin];
        for (const delta of neighbours) {
          const p = k + delta;
          if (blocked[p] !== 1 || visited[p] === start + 1 || Math.abs(p % cols - k % cols) > 1) continue;
          visited[p] = start + 1;
          queue[end++] = p;
          if (pitch[p]) { ring.push(sample[p]); total += pitch[p]; squared += pitch[p] ** 2; }
        }
      }
    }
    const m = ring.length, spacing = total / m;
    const cx = (left + right + 1) * step / 2, cy = (top + bottom + 1) * step / 2;
    const rx = (right - left + 1) * step / 2, ry = (bottom - top + 1) * step / 2;
    if (m < 16 || count < .12 * rx * ry / (step * step)) continue;
    if (oversized) { queueWide(); continue; }
    if (Math.max(rx, ry) > 40 * spacing || Math.min(rx, ry) > 20 * spacing) {
      const prior = deferred.length;
      if (largeGaps && m >= 80 && m * 100 < localBudget &&
          count * step * step > 100 * spacing ** 2 && squared / m - spacing ** 2 >= (.15 * spacing) ** 2) {
        localBudget -= m * 100;
        const plane = fit(ring, 96);
        if (plane) {
          const tiles = localModels(plane);
          const work = tiles && (tiles.length + 800) * count;
          if (tiles && sealed(plane) && work < localBudget) {
            localBudget -= work;
            deferred.push({ cells: queue.slice(0, count), tiles, spacing, cx, cy, plane });
          }
        }
      }
      if (prior === deferred.length) queueWide();
      continue;
    }
    if (m * 100 > budget) continue;
    budget -= m * 100;
    if (squared / m - spacing ** 2 < (.15 * spacing) ** 2 && !encloses(start, ring, spacing)) continue;

    // A magnified cavity can outgrow the regular kernel while a coherent
    // sheet still wraps around both ends and one side. The opposite rim
    // may lie far in front of or behind the sheet. It can close the
    // projected outline, but is never a source of colour or depth here.
    function queueWide() {
      if (!largeGaps || Math.max(rx, ry) < 100 || count * step * step < 7000 ||
          m < 140 || m * 256 > wideBudget || Math.min(rx, ry) < 10 * spacing) return;
      wideBudget -= m * 256;
      // The shifted grid may group a different set of returns. Demand
      // agreement within one measured pitch on this second attempt.
      const tolerance = Math.min((rim?.shift ? 1 : 1.2) * spacing, .025 * Math.max(rx, ry));
      const plane = fit(ring, 192, tolerance);
      if (!plane) return;
      const { a, b, c, tol } = plane;
      const margin = Math.abs(a) * (rx + step * 3) + Math.abs(b) * (ry + step * 3) + 2 * tol;
      if (a * a + b * b > 1 || c + margin > 2 * scale / .56 || c - margin < -2 * scale / 1.44) return;
      const support = [], sides = new Uint32Array(12);
      let noise = 0, near = 0, nx = 0, ny = 0;
      for (const i of ring) {
        const dx = xyz[3 * i] - cx, dy = xyz[3 * i + 1] - cy;
        const err = z[i] - c - a * dx - b * dy;
        if (Math.abs(err) > tol) {
          if (Math.abs(err) < 5 * tol) near++;
          nx += dx / rx;
          ny += dy / ry;
          continue;
        }
        noise += err * err;
        sides[Math.floor(6 + Math.atan2(dy / ry, dx / rx) * 6 / Math.PI) % 12]++;
        support.push(i);
      }
      if (support.length > .86 * m || noise > support.length * (.37 * tol) ** 2 ||
          near > .01 * m || sides.filter(n => n >= 2).length < 9) return;
      if (support.length < .36 * m) {
        // A grid phase can merge nearby returns on one bank. Never use
        // this failed fit for interpolation. Try the existing half-cell
        // grid once, and only as a cross-check for a clipped local bank.
        if (rim?.crop && !rim.shift && !rim.inner && measured < n &&
            (rim.x < 0 || rim.x + width > rim.w) && (rim.y < 0 || rim.y + height > rim.h)) {
          for (let j = 0; j < count; j++) {
            const i = sample[queue[j]];
            if (i >= 0 && Math.abs(z[i] - c - a*(xyz[3*i]-cx) - b*(xyz[3*i+1]-cy)) > tol) return;
          }
          rim.reference = { x: cx + rim.x, y: cy + rim.y, a, b, c, tol };
          rim.retry = true;
        }
        return;
      }
      if (rim?.crop) {
        const outside = support.filter(i => i >= rim.first);
        if (support.length - outside.length < 80) return;
        // Demand independent evidence for the continuation on the far side.
        let distance = 0;
        for (const i of outside) {
          const dx = xyz[3*i] + rim.x, dy = xyz[3*i+1] + rim.y;
          distance = Math.max(distance, -dx, -dy, dx - rim.w, dy - rim.h);
        }
        if (rim.inner) {
          // Here the original, uncut fit already passed. The wider view
          // must independently agree with it over the whole footprint.
          const p = rim.inner;
          const center = p.c + p.a * (cx + rim.x - p.x) + p.b * (cy + rim.y - p.y);
          if (Math.abs(center - c) + rx * Math.abs(p.a - a) + ry * Math.abs(p.b - b) >
              .4 * Math.min(tol, p.tol)) return;
        } else if (outside.length < 8 || distance < 3 * spacing) return;
        if (rim.reference) {
          const p = rim.reference;
          const center = p.c + p.a*(cx + rim.x - p.x) + p.b*(cy + rim.y - p.y);
          if (Math.abs(center - c) + rx*Math.abs(p.a - a) + ry*Math.abs(p.b - b) >
              .4 * Math.min(tol, p.tol)) return;
          rim.localOnly = true;
        }
      }
      // Accept an occluder on just one side. Reject returns from a
      // competing layer that also reaches around the other side.
      let scattered = 0;
      const axis = Math.hypot(nx, ny);
      for (const i of ring) {
        const dx = xyz[3 * i] - cx, dy = xyz[3 * i + 1] - cy;
        if (Math.abs(z[i] - c - a * dx - b * dy) > tol && dx / rx * nx + dy / ry * ny <= .2 * axis) scattered++;
      }
      if (scattered > .01 * m) {
        if (!rim?.crop || rim.inner || rim.shift || !axis) return;
        // An elongated rim can overweight one densely sampled corner.
        // Bound each vote by the unit ellipse. Only reconsider marginal
        // votes well outside the image, never a visible competing sheet.
        let ax = 0, ay = 0;
        for (const i of ring) {
          const dx = xyz[3*i] - cx, dy = xyz[3*i+1] - cy;
          if (Math.abs(z[i] - c - a*dx - b*dy) <= tol) continue;
          const u = dx / rx, v = dy / ry, r = Math.max(1, Math.hypot(u, v));
          ax += u / r; ay += v / r;
        }
        const length = Math.hypot(ax, ay);
        if (!length || Math.hypot(ax / length - nx / axis, ay / length - ny / axis) > .1) return;
        scattered = 0;
        for (const i of ring) {
          const x = xyz[3*i], y = xyz[3*i+1], dx = x - cx, dy = y - cy;
          if (Math.abs(z[i] - c - a*dx - b*dy) <= tol) continue;
          const u = x + rim.x, v = y + rim.y;
          const far = Math.max(-u, -v, u - rim.w, v - rim.h) >= 10 * spacing;
          if (dx / rx * ax + dy / ry * ay <= .2 * length ||
              (!far && dx / rx * nx + dy / ry * ny <= .2 * axis)) scattered++;
        }
        if (scattered > .01 * m) return;
        rim.recheck = true;
      }
      // Interleaved refits must agree over the full extent of the gap.
      for (let parity = 0; parity < 2; parity++) {
        const test = fit(support.filter((_, i) => i % 2 === parity), 64, tolerance);
        if (!test || Math.abs(test.c - c) + rx * Math.abs(test.a - a) + ry * Math.abs(test.b - b) > .4 * tol) return;
      }
      // A real narrow exit must remain open. Test winding on actual
      // samples in a wider band before clipping the surface to its hull.
      const pad = Math.ceil((rim?.crop ? 20 : 16) * spacing / step), stamp = -1 - start;
      const cost = (right - left + 2 * pad + 1) * (bottom - top + 2 * pad + 1) * 28;
      if (cost > wideBudget) return;
      wideBudget -= cost;
      const all = [];
      for (let y = Math.max(0, top - pad); y <= Math.min(rows - 1, bottom + pad); y++) {
        for (let x = Math.max(0, left - pad); x <= Math.min(cols - 1, right + pad); x++) {
          const k = y * cols + x;
          if (!pitch[k]) continue;
          visited[k] = stamp;
          all.push(sample[k]);
        }
      }
      if (rim?.crop) {
        // Require a second band of observed, co-planar points beyond the
        // viewport. Preserve one-row openings in densely sampled rims.
        const gaps = [], foreground = [];
        let close = 0, far = 0;
        for (const i of all) {
          if (i < rim.first) continue;
          const x = xyz[3 * i], y = xyz[3 * i + 1];
          const err = z[i] - c - a * (x - cx) - b * (y - cy);
          if (err > 5 * tol && (x - cx) / rx * nx + (y - cy) / ry * ny <= .5 * axis) foreground.push(i);
          if (Math.abs(err) > tol) continue;
          // A fully visible rim can end six pitches before the viewport.
          // Require support on the far side in the inner half of the band.
          if (rim.inner && Math.abs(x - cx) < rx + 10 * spacing && Math.abs(y - cy) < ry + 10 * spacing) {
            close++;
            const u = x + rim.x, v = y + rim.y;
            if (Math.max(-u, -v, u - rim.w, v - rim.h) >= 3 * spacing) far++;
          }
          gaps.push(pitch[Math.floor(y / step) * cols + Math.floor(x / step)]);
        }
        if (gaps.length < 32 || (rim.inner && (close < 16 || far < 8))) return;
        // Only a small foreground cluster away from the main occluding
        // bank qualifies. Require two nearby links on that same layer.
        if (foreground.length >= 3 && foreground.length < 32) {
          function linked(u, v, d, j) {
            const r2 = (u - xyz[3*j]) ** 2 + (v - xyz[3*j+1]) ** 2;
            return r2 <= (2 * spacing) ** 2 && (d - z[j]) ** 2 <= 5 * r2;
          }
          const cluster = foreground.filter(i => {
            let links = 0;
            for (const j of foreground) {
              if (i !== j && linked(xyz[3*i], xyz[3*i+1], z[i], j) && ++links === 2) return true;
            }
            return false;
          });
          if (cluster.length) rim.occluder = (x, y, depth) => {
            const u = x - rim.x, v = y - rim.y, d = scale * depth / (1 - .22 * depth);
            return d - c - a * (u - cx) - b * (v - cy) > 5 * tol && cluster.some(j => linked(u, v, d, j));
          };
        }
        gaps.sort((u, v) => u - v);
        const median = gaps[gaps.length >> 1];
        rim.regular = median < 1.5 * step && squared / m - spacing ** 2 < (.25 * spacing) ** 2;
        rim.link = median < 1.5 * step ? 1.25 * median : Math.min(9, (rim.inner ? 2 : 2.5) * median);
        // A separate tree observation can resolve a sampling gap only
        // where nearby measured points agree with this same sheet.
        if (!rim.inner && !rim.regular && !rim.occluder) rim.backed = (x, y, depth) => {
          const u = x - rim.x, v = y - rim.y, d = scale * depth / (1 - .22 * depth);
          if (Math.abs(d - c - a * (u - cx) - b * (v - cy)) > .5 * tol) return false;
          const col = Math.floor(u / step), row = Math.floor(v / step);
          // Use the same four-cell search and distance cap as pitch.
          let seen = 0, sx = 0, sy = 0, nearest = Infinity;
          for (let r = Math.max(0, row - 4); r <= Math.min(rows - 1, row + 4); r++) {
            for (let t = Math.max(0, col - 4); t <= Math.min(cols - 1, col + 4); t++) {
              const k = r * cols + t, i = sample[k];
              if (i < rim.first) continue;
              const dx = xyz[3*i] - u, dy = xyz[3*i+1] - v, dd = dx*dx + dy*dy;
              if (dd > 16 * step * step) continue;
              if (dd === 0 || Math.abs(z[i] - c - a * (u + dx - cx) - b * (v + dy - cy)) > tol) return false;
              if (!pitch[k]) continue;
              const dist = Math.sqrt(dd);
              sx += dx / dist; sy += dy / dist;
              nearest = Math.min(nearest, dist);
              seen++;
            }
          }
          return seen >= 3 && nearest <= 1.25 * spacing && sx*sx + sy*sy <= .5 * seen * seen;
        };
      }
      // Only a failed winding check may consult measured points from the
      // same view's window margins. Keep them out of fitting and colour.
      const edgeLimit = Math.min(3.8, 1.75 * spacing);
      function measuredCycle(parity) {
        if (measured >= n || !rim?.crop || rim.inner || rim.regular || rim.occluder) return false;
        const old = all.length, touched = [];
        for (let i = measured; i < n; i++) {
          const x = xyz[3*i], y = xyz[3*i+1], d = xyz[3*i+2];
          // Require independent closures on opposite colours of the 4px
          // sample grid. A lone observation cannot seal a real opening.
          if (((Math.floor((x + rim.x) / 4) + Math.floor((y + rim.y) / 4)) & 1) !== parity) continue;
          const col = Math.floor(x / step), row = Math.floor(y / step), k = row * cols + col;
          if (sample[k] >= 0 || col < left - pad || col > right + pad || row < top - pad || row > bottom + pad) continue;
          z[i] = scale * d / (1 - .22 * d);
          if (Math.abs(z[i] - c - a * (x-cx) - b * (y-cy)) > .5 * tol) continue;
          let first = Infinity, second = Infinity;
          for (let v = Math.max(0, row - 4); v <= Math.min(rows - 1, row + 4); v++) {
            for (let u = Math.max(0, col - 4); u <= Math.min(cols - 1, col + 4); u++) {
              const p = v * cols + u, j = sample[p];
              if (visited[p] !== stamp || j < rim.first || j >= measured || !pitch[p]) continue;
              const dx = xyz[3*j] - x, dy = xyz[3*j+1] - y, dd = dx*dx + dy*dy;
              if (dd > rim.link ** 2 || (z[j] - z[i]) ** 2 > 4 * dd ||
                  Math.abs(z[j] - c - a * (x + dx - cx) - b * (y + dy - cy)) > tol) continue;
              if (dd < first) { second = first; first = dd; }
              else if (dd < second) second = dd;
            }
          }
          if (second > 16 * step * step) continue;
          touched.push([k, visited[k]]);
          sample[k] = i; pitch[k] = Math.sqrt(second); visited[k] = stamp;
          all.push(i);
        }
        const ok = all.length > old && encloses(start, all, spacing, stamp, edgeLimit);
        if (ok && parity) rim.proof = true;
        for (const [k, tag] of touched) { sample[k] = -1; pitch[k] = 0; visited[k] = tag; }
        all.length = old;
        return ok;
      }
      const closed = encloses(start, all, spacing, stamp, edgeLimit);
      // An already closed shifted grid previously never tested the two
      // independent margin observations. Require both and allow only a
      // local fit in this case. The whole shifted sheet stays rejected.
      if (closed && rim?.shift && measuredCycle(0) && measuredCycle(1)) rim.localOnly = true;
      if (!closed && !(measuredCycle(0) && measuredCycle(1))) {
        // The gap may still be in view while the surrounding observations
        // needed for a cycle already fall off screen. Actual edge components
        // take precedence. On dense or nearly regular scans a failed cycle
        // may describe a missing row. Never route it via a sparser cache.
        if (rim && !rim.crop && !rim.box && oversized && step === 2 &&
            spacing >= 1.25 * step && squared / m - spacing ** 2 >= (.30 * spacing) ** 2 &&
            count > (nearRim?.cells.length ?? 0) && Math.min(right - left, bottom - top) >= 12 &&
            Math.min(left, top, cols - right - 1, rows - bottom - 1) * step <= 6 * spacing) {
          nearRim = { cells: queue.slice(0, count), cols, inner: { x: cx, y: cy, a, b, c, tol, spacing },
            box: [(left - 48) * 2, (top - 48) * 2, (right + 49) * 2, (bottom + 49) * 2] };
        }
        return;
      }
      const outline = hull(support);
      // Real returns inside the eroded component must belong to this sheet.
      for (let j = 0; j < count; j++) {
        const i = sample[queue[j]];
        if (i < 0) continue;
        const x = xyz[3*i], y = xyz[3*i+1];
        const dz = z[i] - c - a*(x-cx) - b*(y-cy);
        if (Math.abs(dz) <= tol) continue;
        // A foreground bank can have a single detached tip inside the
        // eroded mask. The full surface remains forbidden. Require
        // measured neighbours on that bank and exclude the tip too.
        if (!rim?.crop || rim.inner || rim.shift || rim.tip !== undefined ||
            i >= rim.first || !(dz > 5*tol) || !axis ||
            (x-cx)*nx/rx + (y-cy)*ny/ry <= .5*axis) return;
        let links = 0;
        for (const j of ring) {
          if (j >= rim.first || Math.abs(z[j]-z[i]) > 2*tol) continue;
          const u = xyz[3*j], v = xyz[3*j+1];
          const dd = (x-u)**2 + (y-v)**2;
          if (dd <= (4*spacing)**2 && (z[j]-z[i])**2 <= dd &&
              z[j] - c - a*(u-cx) - b*(v-cy) > 5*tol) links++;
        }
        if (links < 3) return;
        rim.tip = i;
        rim.localOnly = true;
      }
      // Bucket only the colour support. The full inlier set determines
      // the plane and convex hull, irrespective of the colour budget.
      const bins = new Map(), side = 2 * Math.max(spacing, step);
      for (const i of support) {
        if (rim?.crop && i >= rim.first) continue; // Geometry only, never a colour source.
        const x = xyz[3 * i], y = xyz[3 * i + 1];
        const key = Math.floor(y / side) * cols + Math.floor(x / side);
        if (!bins.has(key)) bins.set(key, { x: 0, y: 0, r: 0, g: 0, blue: 0, n: 0 });
        const t = bins.get(key);
        t.x += x; t.y += y; t.n++;
        t.r += rgb[3 * i]; t.g += rgb[3 * i + 1]; t.blue += rgb[3 * i + 2];
      }
      const samples = Array.from(bins.values());
      for (const t of samples) { t.x /= t.n; t.y /= t.n; }
      const work = (right - left + 8) * (bottom - top + 8) * (samples.length + outline.length);
      if (work > wideBudget) return;
      wideBudget -= work;
      const cut = ambiguousEdge(plane, support, count, outline);
      // Share the original cap across the ordinary and strict corner attempts.
      let bankBudget = 4000000;
      if (rim?.crop && (!rim.shift || rim.localOnly) && !rim.inner && !rim.occluder && !rim.regular &&
          !cut && spacing >= 1.25 * step && squared / m - spacing ** 2 >= (.30 * spacing) ** 2) rim.refitBanks = (lines, mask, local = false) => {
        // Only the old coverage mask and its geometry veto survive. Fit
        // depth on each side independently, including two disjoint
        // replicas. Interpolate inside all three hulls, without collars.
        const vertices = [], indices = [];
        let patches = 0;
        bankBudget -= (local ? 832 : 512) * m;
        if (local && bankBudget <= 0) return;
        // The full rim failed. Intersect only half-planes with strong
        // in-view support. Each line excludes the entire potential exit.
        const walls = [];
        function visibleRow(i) {
          if (i >= rim.first) return false;
          const x = xyz[3*i] + rim.x, y = xyz[3*i+1] + rim.y;
          return x >= 0 && x < rim.w && y >= 0 && y < rim.h;
        }
        if (local) {
          if (!lines.length || !axis) return;
          for (const t of lines) {
            let vote = 0;
            for (const i of support) if (visibleRow(i)) {
              const x = xyz[3*i], y = xyz[3*i+1];
              vote += Math.sign(t.a*x + t.b*y - t.c);
            }
            if (!vote) return;
            const sign = Math.sign(vote);
            walls.push({ a: sign*t.a, b: sign*t.b, c: sign*t.c + t.radius });
          }
          // All visible conflicts on the rim must lie beyond a
          // separating line, with a guard band on the fitted side.
          const candidates = ring.filter(i => visibleRow(i) && walls.every(t =>
            t.a*xyz[3*i] + t.b*xyz[3*i+1] > t.c));
          const obstacles = ring.filter(i => i < rim.first &&
            Math.abs(z[i] - c - a*(xyz[3*i]-cx) - b*(xyz[3*i+1]-cy)) > tol);
          if (obstacles.length < 16) return;
          if (rim.tip !== undefined) obstacles.push(rim.tip);
          let best = 0, wall;
          for (let j = 0; j < 32; j++) {
            const u = Math.cos(j * Math.PI / 16), v = Math.sin(j * Math.PI / 16);
            let edge = Infinity, votes = 0;
            for (const i of obstacles) edge = Math.min(edge, u*xyz[3*i] + v*xyz[3*i+1]);
            for (const i of candidates) if (u*xyz[3*i] + v*xyz[3*i+1] < edge - 3 * spacing) votes++;
            if (votes > best) { best = votes; wall = { a: -u, b: -v, c: -edge }; }
          }
          if (best < 96) return;
          walls.push(wall);
        }
        for (const side of local ? [1] : [-1, 1]) {
          function clear(x, y, margin) {
            if (local) return walls.every(t => t.a*x + t.b*y >= t.c + margin);
            for (const t of lines) {
              const u = (t.axis ? y : x) - t.edge, v = (t.axis ? x : y) - t.center;
              if (side * (v - t.slope * u) < margin * t.norm) return false;
            }
            return true;
          }
          function model(points) {
            // A local patch seldom spans the full rim. Include one
            // well-separated triple, still subject to the original area test.
            let basis;
            if (local) {
              const far = score => points.reduce((i,j) => score(i) >= score(j) ? i : j);
              const distance = i => far(j =>
                (xyz[3*j]-xyz[3*i])**2 + (xyz[3*j+1]-xyz[3*i+1])**2);
              const i = distance(points[0]), j = distance(i);
              const u = xyz[3*j] - xyz[3*i], v = xyz[3*j+1] - xyz[3*i+1];
              const k = far(t => Math.abs(u*(xyz[3*t+1]-xyz[3*i+1]) - v*(xyz[3*t]-xyz[3*i])));
              basis = [i,j,k];
            }
            const p = fit(points, 192, tolerance, basis);
            if (!p || p.a*p.a + p.b*p.b > 1) return;
            const inliers = [];
            let error = 0;
            for (const i of points) {
              const dz = z[i] - p.c - p.a * (xyz[3*i] - cx) - p.b * (xyz[3*i+1] - cy);
              if (Math.abs(dz) > p.tol) continue;
              inliers.push(i);
              error += dz*dz;
            }
            if (inliers.length < .75 * points.length || error > inliers.length * (.37 * p.tol) ** 2) return;
            return { p, inliers, border: hull(inliers) };
          }
          const samples = ring.filter(i => (!local || visibleRow(i)) &&
            clear(xyz[3*i], xyz[3*i+1], Math.max(8, 2.5 * spacing)));
          if (samples.length < 96) continue;
          const all = model(samples);
          if (!all) continue;
          const visible = all.inliers.filter(i => i < rim.first);
          if (local ? visible.length < 96 || visible.length !== samples.length :
              visible.length < 80 || all.inliers.length - visible.length < 8) continue;
          let even = model(samples.filter((_, i) => !(i & 1)));
          let odd = model(samples.filter((_, i) => i & 1));
          // Flood order can strand both tips of a bank in one half.
          // Stratify by position only on failure. Test the new disjoint
          // halves against one another with the original area threshold.
          if (local && (!even || !odd)) {
            bankBudget -= samples.length * 288;
            if (bankBudget <= 0) return;
            samples.sort((i, j) => xyz[3*i] - xyz[3*j] || xyz[3*i+1] - xyz[3*j+1]);
            even = model(samples.filter((_, i) => !(i & 1)));
            odd = model(samples.filter((_, i) => i & 1));
          }
          if (!even || !odd) continue;
          if (local) {
            // Test each disjoint fit against the measurements it never saw.
            for (const [parity, model] of [even, odd].entries()) {
              const { a, b, c, tol } = model.p;
              let error = 0, points = 0;
              for (let j = 1 - parity; j < samples.length; j += 2) {
                const i = samples[j], dz = z[i] - c - a*(xyz[3*i]-cx) - b*(xyz[3*i+1]-cy);
                if (Math.abs(dz) > tol) return;
                error += dz*dz;
                points++;
              }
              if (error > points * (.37 * tol)**2) return;
            }
          }
          const models = [all, even, odd], mapping = new Int32Array(mask.vertices.length / 6).fill(-1);
          bankBudget -= mapping.length * (walls.length + visible.length + models.reduce((a, r) => a + r.border.length, 0));
          if (bankBudget < 0) return;
          const start = indices.length, colorStart = vertices.length;
          function point(i) {
            if (mapping[i] !== -1) return mapping[i];
            mapping[i] = -2;
            const x = mask.vertices[6*i], y = mask.vertices[6*i+1];
            if (!clear(x, y, Math.max(8, 3 * spacing))) return -2;
            const dx = x - cx, dy = y - cy;
            const d = all.p.c + all.p.a * dx + all.p.b * dy;
            if (Math.abs(d - c - a*dx - b*dy) > tol) return -2;
            let lo = d, hi = d;
            for (const { p, border } of models) {
              const t = p.c + p.a * dx + p.b * dy;
              lo = Math.min(lo, t); hi = Math.max(hi, t);
              let j = border[border.length - 1];
              for (const k of border) {
                const u = xyz[3*j], v = xyz[3*j+1];
                if ((xyz[3*k] - u) * (y - v) < (xyz[3*k+1] - v) * (x - u)) return -2;
                j = k;
              }
            }
            if (hi - lo > .4 * all.p.tol) return -2;
            let n = 0, sum = 0, r = 0, g = 0, blue = 0;
            for (const j of visible) {
              const dist = (xyz[3*j] - x)**2 + (xyz[3*j+1] - y)**2;
              if (dist > (20 * spacing)**2) continue;
              const w = 1 / (dist + spacing*spacing)**2;
              sum += w; n++;
              r += w * rgb[3*j]; g += w * rgb[3*j+1]; blue += w * rgb[3*j+2];
            }
            if (n < 3) return -2;
            mapping[i] = vertices.length / 6;
            vertices.push(x, y, d / (scale + .22*d), r / sum, g / sum, blue / sum);
            return mapping[i];
          }
          for (let i = 0; i < mask.indices.length; i += 6) {
            const k = 6 * mask.indices[i];
            if (!rim.allowed[mask.vertices[k+1] / step * cols + mask.vertices[k] / step]) continue;
            const p = point(mask.indices[i]), q = point(mask.indices[i+1]);
            if (p < 0 || q < 0) continue;
            const r = point(mask.indices[i+2]), s = point(mask.indices[i+5]);
            if (r >= 0 && s >= 0) indices.push(p, q, r, p, r, s);
          }
          if (local && indices.length > start) {
            // The side may itself have an exit. Project its own observations
            // through a half-turn. The tangent distance bounds how far a pair
            // can separate between tested directions. Remove whole 2px cells
            // that could meet a 3px slit, not just the nearest test ray.
            const steps = 256, half = Math.PI / (2 * steps);
            // A boundary several samples deep can resolve projection
            // gaps. Use only selected rows with local neighbours on this
            // side that agree with all three fits. They never move the hull.
            const x = visible.map(i => xyz[3*i]), y = visible.map(i => xyz[3*i+1]);
            const band = 2.5 * spacing, used = new Set(visible);
            const left = Math.min(...x) - band, right = Math.max(...x) + band;
            const top = Math.min(...y) - band, bottom = Math.max(...y) + band;
            for (let i = 0; i < rim.first; i++) {
              const u = xyz[3*i], v = xyz[3*i+1];
              if (!(u >= left && u <= right && v >= top && v <= bottom) || !visibleRow(i) || used.has(i)) continue;
              const k = Math.floor(v/step)*cols + Math.floor(u/step);
              // An upper lip and a deeper return can share a screen cell.
              // Its frontmost representative alone cannot certify the gap.
              // Keep estimates away from a return rejected by all three fits.
              if (sample[k] >= 0 && sample[k] !== i && clear(u, v, spacing) &&
                  models.every(({p}) => Math.abs(z[i] - p.c - p.a*(u-cx) - p.b*(v-cy)) > p.tol)) {
                budget -= indices.length / 6;
                if (budget < 0) return;
                let kept = 0;
                for (let j = 0; j < indices.length; j += 6) {
                  const q = 6 * indices[j];
                  const dx = Math.max(0, Math.abs(vertices[q] + 1 - u) - 1);
                  const dy = Math.max(0, Math.abs(vertices[q+1] + 1 - v) - 1);
                  if (dx*dx + dy*dy <= 4 * spacing * spacing) continue;
                  if (kept !== j) for (let h = 0; h < 6; h++) indices[kept+h] = indices[j+h];
                  kept += 6;
                }
                if (!kept) return;
                indices.length = kept;
              }
              if (!pitch[k] || sample[k] !== i || !clear(u, v, 2*spacing)) continue;
              if (models.every(({p}) => Math.abs(z[i] - p.c - p.a*(u-cx) - p.b*(v-cy)) <= .5*p.tol)) {
                x.push(u); y.push(v);
              }
            }
            bankBudget -= steps * x.length * Math.ceil(Math.log2(x.length));
            if (bankBudget < 0) return;
            const pad = half * Math.hypot(Math.max(...x) - Math.min(...x), Math.max(...y) - Math.min(...y));
            const order = Int32Array.from(x.keys()), q = new Float64Array(x.length);
            for (let j = 0; j < steps; j++) {
              const u = Math.cos(j*Math.PI/steps), v = Math.sin(j*Math.PI/steps);
              for (let i = 0; i < x.length; i++) q[i] = u*x[i] + v*y[i];
              order.sort((a, b) => q[a] - q[b]);
              const margin = Math.abs(u) + Math.abs(v) + pad;
              for (let i = 1; i < x.length; i++) {
                const l = order[i-1], r = order[i];
                const reach = Math.abs(v*(x[l]-x[r]) - u*(y[l]-y[r]));
                if (q[r] - q[l] + half*reach < 3) continue;
                bankBudget -= indices.length / 6;
                if (bankBudget < 0) return;
                let kept = 0;
                for (let k = 0; k < indices.length; k += 6) {
                  const p = 6*indices[k], t = u*(vertices[p]+1) + v*(vertices[p+1]+1);
                  if (t >= q[l]-margin && t <= q[r]+margin) continue;
                  if (k !== kept) for (let h = 0; h < 6; h++) indices[kept+h] = indices[k+h];
                  kept += 6;
                }
                if (!kept) return;
                indices.length = kept;
              }
            }
          }
          if (indices.length > start) {
            if (local) shadeRim(vertices, colorStart, visible, all.p, cx, cy, spacing);
            patches++;
          }
        }
        if (patches) return { patches, indices: Uint32Array.from(indices), vertices: Float32Array.from(vertices) };
      };
      wide.push({ cells: queue.slice(0, count), cx, cy, plane, spacing, samples, outline, cut,
        support: rim?.crop && rim.tones && !cut ? support : null });
    }
    function fit(points, trials, broad = 0, basis) {
      // Deterministic consensus fit. Never average a foreground occluder
      // into a background sheet merely because both bound the same void.
      let tol = Math.max(broad, .55 * spacing + .3);
      // Preserve subpixel steps between smooth plates at sparse pitches.
      const tight = Math.min(.1, .025 * spacing);
      let precise = 0, exactPlane;
      let seed = 13, best = 0, a = 0, b = 0, c = 0;
      function pick() {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return points[Math.floor(seed / 4294967296 * points.length)];
      }
      const cap = rim?.crop && trials === 192 && 64 * points.length <= wideBudget ? trials + 64 : trials;
      for (let trial = 0; trial < cap; trial++) {
        // If the fixed sample missed a consensus on the exposed rim,
        // continue the same sequence. Never replace an accepted fit.
        if (trial === trials) {
          if (best >= .30 * points.length) break;
          wideBudget -= 64 * points.length;
        }
        let i = pick(), j = pick(), l = pick();
        if (!trial && basis) [i, j, l] = basis;
        const x = xyz[3 * i], y = xyz[3 * i + 1];
        const u = xyz[3 * j] - x, v = xyz[3 * j + 1] - y;
        const s = xyz[3 * l] - x, t = xyz[3 * l + 1] - y;
        const det = u * t - s * v;
        if (Math.abs(det) < .25 * rx * ry) continue;
        const dx = ((z[j] - z[i]) * t - (z[l] - z[i]) * v) / det;
        const dy = ((z[l] - z[i]) * u - (z[j] - z[i]) * s) / det;
        if (dx * dx + dy * dy > 4) continue;
        const center = z[i] - dx * (x - cx) - dy * (y - cy);
        let score = 0, fine = 0;
        for (const q of points) {
          const e = z[q] - center - dx * (xyz[3 * q] - cx) - dy * (xyz[3 * q + 1] - cy);
          if (Math.abs(e) < tol) score += 1 - (e / tol) ** 2;
          if (Math.abs(e) < tight) fine += 1 - (e / tight) ** 2;
        }
        if (fine > precise) { precise = fine; exactPlane = [dx, dy, center]; }
        if (score > best) { best = score; a = dx; b = dy; c = center; }
      }
      if (best < .30 * points.length) return null;
      // Two very smooth plates can masquerade as a gently sloping ramp
      // within the noise tolerance. Prefer the precise fit in this case.
      if (precise > .32 * points.length) {
        [a, b, c] = exactPlane;
        tol = 2 * tight;
      }
      // Refit on the consensus rather than extrapolating from three points.
      for (let iter = 0; iter < 2; iter++) {
        let sum = 0, sx = 0, sy = 0, sz = 0, xx = 0, yy = 0, xy = 0, xz = 0, yz = 0;
        for (const i of points) {
          const x = xyz[3 * i] - cx, y = xyz[3 * i + 1] - cy;
          const e = (z[i] - c - a * x - b * y) / tol;
          if (Math.abs(e) >= 1) continue;
          const w = 1 - e * e;
          sum += w; sx += w * x; sy += w * y; sz += w * z[i];
          xx += w * x * x; yy += w * y * y; xy += w * x * y;
          xz += w * x * z[i]; yz += w * y * z[i];
        }
        xx -= sx * sx / sum; yy -= sy * sy / sum; xy -= sx * sy / sum;
        xz -= sx * sz / sum; yz -= sy * sz / sum;
        const det = xx * yy - xy * xy;
        if (!(det > .01 * xx * yy)) break;
        a = (xz * yy - yz * xy) / det;
        b = (yz * xx - xz * xy) / det;
        c = (sz - a * sx - b * sy) / sum;
      }
      // Inverse projection gives X=(sx-originX)*(1-.22*d), likewise Y,
      // Z=scale*d. Express the screen fit as a camera-space normal and
      // reject near edge-on surfaces, especially far from the optical axis.
      const nz = 1 + .22 * (c + a * (originX - cx) + b * (originY - cy)) / scale;
      if (a * a + b * b > 4 * nz * nz) return null;
      return { a, b, c, tol };
    }
    function sealed(plane) {
      // Dilation may have sealed a slit. Look for a real same-sheet
      // cycle around the core using original sample coordinates. Search
      // farther along the measured surface, never lengthen the links
      // to bridge an apparent exit. The negative tag is private to this
      // rejected component and cannot match an ordinary rim stamp.
      const pad = Math.ceil(10 * spacing / step);
      const cost = (right - left + 1 + 2 * pad) * (bottom - top + 1 + 2 * pad) * 26;
      if (cost > localBudget) return false;
      localBudget -= cost;
      const points = [], stamp = -1 - start;
      for (let v = Math.max(0, top - pad); v <= Math.min(rows - 1, bottom + pad); v++) {
        for (let u = Math.max(0, left - pad); u <= Math.min(cols - 1, right + pad); u++) {
          const k = v * cols + u, i = sample[k];
          if (!pitch[k]) continue;
          const e = z[i] - plane.c - plane.a * (xyz[3 * i] - cx) - plane.b * (xyz[3 * i + 1] - cy);
          if (Math.abs(e) > Math.min(plane.tol, .45 * spacing)) continue;
          visited[k] = stamp;
          points.push(i);
        }
      }
      return encloses(start, points, spacing, stamp, Math.min(3.8, 1.75 * spacing));
    }
    function localModels(plane) {
      const margin = (Math.abs(plane.a) + Math.abs(plane.b)) * (Math.max(rx, ry) + 4 * step) + 2 * spacing;
      if (plane.c + margin > 2 * scale / .56 || plane.c - margin < -2 * scale / 1.44) return;
      for (let j = 0; j < end; j++) {
        const i = sample[queue[j]];
        if (i < 0) continue;
        // Isolated returns do not vote, but a conflicting one is a veto.
        const e = z[i] - plane.c - plane.a * (xyz[3 * i] - cx) - plane.b * (xyz[3 * i + 1] - cy);
        if (Math.abs(e) > Math.min(plane.tol, .45 * spacing)) return;
      }
      // Windows and long straight cuts can have a perfectly planar rim.
      // Require a re-entrant boundary: the core must leave a substantial
      // fraction of its own convex hull outside the component.
      const path = [], order = Array.from(queue.subarray(0, count)).sort((i, j) => i - j);
      for (let side = 0; side < 2; side++) {
        const first = path.length;
        for (const k of order) {
          while (path.length > first + 1) {
            const p = path[path.length - 2], q = path[path.length - 1];
            if ((q % cols - p % cols) * (k - p) > (k % cols - p % cols) * (q - p)) break;
            path.pop();
          }
          path.push(k);
        }
        path.pop();
        order.reverse();
      }
      let area = 0, prev = path[path.length - 1];
      for (const k of path) {
        area += (prev % cols * k - k % cols * prev) / cols;
        prev = k;
      }
      if (area < 2.4 * count) return;

      // Independent tangents fitted to disjoint tiles. All returns must
      // agree with the coarse sheet before local prediction is permitted.
      const bins = new Map(), tile = 7 * spacing;
      let mean = 0;
      for (const i of ring) {
        const x = xyz[3 * i], y = xyz[3 * i + 1];
        const e = z[i] - plane.c - plane.a * (x - cx) - plane.b * (y - cy);
        if (Math.abs(e) > Math.min(plane.tol, .45 * spacing)) return;
        mean += e * e;
        const key = Math.floor(y / tile) * (1 + Math.ceil(width / tile)) + Math.floor(x / tile);
        if (!bins.has(key)) bins.set(key, []);
        bins.get(key).push(i);
      }
      if (mean > m * (.12 * spacing) ** 2) return;
      const tiles = [];
      let covered = 0;
      for (const points of bins.values()) {
        const len = points.length;
        if (len < 8) continue;
        let x = 0, y = 0, d = 0, r = 0, g = 0, blue = 0;
        for (const i of points) {
          x += xyz[3 * i]; y += xyz[3 * i + 1]; d += z[i];
          r += rgb[3 * i]; g += rgb[3 * i + 1]; blue += rgb[3 * i + 2];
        }
        x /= len; y /= len; d /= len; r /= len; g /= len; blue /= len;
        let xx = 0, yy = 0, xy = 0, xd = 0, yd = 0, dd = 0, variance = 0;
        for (const i of points) {
          const u = xyz[3 * i] - x, v = xyz[3 * i + 1] - y, w = z[i] - d;
          xx += u * u; yy += v * v; xy += u * v; xd += u * w; yd += v * w; dd += w * w;
          variance += (rgb[3 * i] - r) ** 2 + (rgb[3 * i + 1] - g) ** 2 + (rgb[3 * i + 2] - blue) ** 2;
        }
        const det = xx * yy - xy * xy;
        if (det <= len * (.55 * spacing) ** 2 * (xx + yy) || variance > .024 * len) continue;
        const a = (yy * xd - xy * yd) / det, b = (xx * yd - xy * xd) / det;
        if (dd - xd * a - yd * b > len * (.10 * spacing) ** 2 ||
            (a - plane.a) ** 2 + (b - plane.b) ** 2 > .08 ** 2) continue;
        tiles.push({ x, y, d, a, b, r, g, blue });
        covered += len;
      }
      if (tiles.length >= 8 && covered >= .65 * m) return tiles;
    }
    const main = fit(ring, 96);
    if (!main) continue;
    const { a, b, c, tol } = main;
    const support = [];
    const sectors = new Uint32Array(12);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const i of ring) {
      const x = xyz[3 * i] - cx, y = xyz[3 * i + 1] - cy;
      if (Math.abs(z[i] - c - a * x - b * y) > tol) continue;
      minX = Math.min(x, minX); maxX = Math.max(x, maxX);
      minY = Math.min(y, minY); maxY = Math.max(y, maxY);
      sectors[Math.floor(6 + Math.atan2(y / ry, x / rx) * 6 / Math.PI) % 12]++;
      support.push(i);
    }
    // Allow one occluded side. Neither a pair of disconnected ends nor
    // support confined to one half of the rim is enough.
    let run = 0, missing = 0, occupied = 0;
    for (let k = 0; k < 24; k++) {
      if (sectors[k % 12] >= 2) { run = 0; if (k < 12) occupied++; }
      else missing = Math.max(missing, ++run);
    }
    if (missing > 3 || occupied < 8 || support.length < Math.max(16, .36 * m) ||
        minX > -.6 * rx || maxX < .6 * rx || minY > -.6 * ry || maxY < .6 * ry) continue;
    // A closed wire can surround a void without supporting a surface.
    // Require local spread in two independent directions on the same
    // plane, not just a well-conditioned fit across the entire perimeter.
    function hasArea(points, plane) {
      const { a, b, c, tol } = plane;
      let broad = 0;
      // Separate structure tensors for the two sheets. Colour never feeds
      // back into plane fitting, area checks, layer assignment or depth.
      let gxx = 0, gxy = 0, gyy = 0;
      const radius = 2 * spacing, reachCells = Math.ceil(radius / step);
      for (const i of points) {
        const x = Math.floor(xyz[3 * i] / step), y = Math.floor(xyz[3 * i + 1] / step);
        let xx = 0, xy = 0, yy = 0, nearby = 0;
        let xl = 0, yl = 0, clean = edgeColor;
        for (let v = Math.max(0, y - reachCells); v <= Math.min(rows - 1, y + reachCells); v++) {
          for (let u = Math.max(0, x - reachCells); u <= Math.min(cols - 1, x + reachCells); u++) {
            const j = sample[v * cols + u];
            if (j < 0 || i === j) continue;
            const dx = xyz[3 * j] - xyz[3 * i], dy = xyz[3 * j + 1] - xyz[3 * i + 1];
            if (dx * dx + dy * dy > radius * radius ||
                Math.abs(z[j] - c - a * (xyz[3 * j] - cx) - b * (xyz[3 * j + 1] - cy)) > tol) continue;
            xx += dx * dx; xy += dx * dy; yy += dy * dy;
            // At a crossing, a secondary neighbourhood may contain a primary
            // inlier. Skip that gradient vote without changing the area test.
            if (clean && plane !== main && Math.abs(residual(j, main)) <= Math.max(main.tol, spacing)) clean = false;
            if (clean) {
              const dl = .25 * (rgb[3 * j] - rgb[3 * i]) + .625 * (rgb[3 * j + 1] - rgb[3 * i + 1]) +
                .125 * (rgb[3 * j + 2] - rgb[3 * i + 2]);
              xl += dx * dl; yl += dy * dl;
            }
            nearby++;
          }
        }
        if (nearby >= 3 && 4 * (xx * yy - xy * xy) > .25 * (xx + yy) ** 2) {
          broad++;
          if (clean) {
            const factor = spacing / (xx * yy - xy * xy);
            const gx = factor * (yy * xl - xy * yl), gy = factor * (xx * yl - xy * xl);
            const weight = 1 / (1 + 25 * (gx * gx + gy * gy));
            gxx += weight * gx * gx; gxy += weight * gx * gy; gyy += weight * gy * gy;
          }
        }
      }
      if (edgeColor) plane.gradient = { gxx, gxy, gyy };
      return broad >= .35 * points.length;
    }
    if (!hasArea(support, main)) continue;

    // The dilated mask can split one open slit into small apparent holes.
    // Trace the real rim samples with short links, allowing a detour on
    // the measured side of the rim. Two distinct banks that each account
    // for a substantial part of the rim are evidence of a through-channel.
    function splitRim() {
      // Broad cavities can have several distinct rim segments, especially
      // where the second-layer fit below is possible. Only test these if
      // the core is too narrow to contain a 3x3 interior. On one smooth
      // sheet allow up to a 5x5 interior before ruling out a curved slit.
      const mixed = m - support.length >= Math.max(16, .06 * m);
      outer: for (let j = 0; j < count; j++) {
        const k = queue[j];
        for (const d of neighbours) if (blocked[k + d] !== 2) continue outer;
        if (mixed) return false;
        for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) {
          if (blocked[k + y * cols + x] !== 2) continue outer;
        }
        return false;
      }
      const link = Math.min(5.25, 2.4 * spacing);
      const radius = Math.ceil(link / step);
      const pad = 12;
      const x0 = Math.max(0, left - pad), x1 = Math.min(cols - 1, right + pad);
      const y0 = Math.max(0, top - pad), y1 = Math.min(rows - 1, bottom + pad);
      // Negative tags never collide with winding numbers in encloses().
      const stack = [], stamp = -1 - start;
      const minimum = Math.ceil(m / 4);
      let banks = 0;
      for (const seed of ring) {
        if (turns[seed] === stamp) continue;
        let near = 0;
        turns[seed] = stamp;
        stack.push(seed);
        while (stack.length) {
          const i = stack.pop(), x = xyz[3 * i], y = xyz[3 * i + 1];
          const col = Math.floor(x / step), row = Math.floor(y / step);
          if (visited[row * cols + col] === start + 1) {
            near++;
            if (near > m - minimum) return false;
            if (near === minimum) {
              banks++;
              if (banks === 2) return true;
            }
          }
          for (let v = Math.max(y0, row - radius); v <= Math.min(y1, row + radius); v++) {
            for (let u = Math.max(x0, col - radius); u <= Math.min(x1, col + radius); u++) {
              const k = v * cols + u;
              if (!pitch[k]) continue;
              const j = sample[k];
              if (turns[j] === stamp || (xyz[3 * j] - x) ** 2 + (xyz[3 * j + 1] - y) ** 2 > link * link) continue;
              turns[j] = stamp;
              stack.push(j);
            }
          }
        }
      }
      return false;
    }
    if (squared / m - spacing ** 2 >= (.15 * spacing) ** 2 && splitRim()) continue;

    // The dilation above is only for finding enclosed components. Restore
    // a short collar up to the samples, stopping at a conflicting layer.
    const reach = Math.min(3, Math.ceil(1.65 * spacing / step));
    const limit = Math.abs(a) * (rx + reach * step) + Math.abs(b) * (ry + reach * step);
    if (c + limit > 2 * scale / .56 || c - limit < -2 * scale / 1.44) continue;
    const core = count;
    begin = 0;
    for (let pass = 0; pass < reach; pass++) {
      const stop = count;
      for (; begin < stop; begin++) {
        const k = queue[begin];
        if (sample[k] >= 0) continue;
        for (const delta of neighbours) {
          const p = k + delta;
          if (blocked[p] !== 1 || filled[p] || p < cols || p >= size - cols ||
              p % cols === 0 || p % cols === cols - 1) continue;
          const i = sample[p];
          if (i >= 0 && Math.abs(z[i] - c - a * (xyz[3 * i] - cx) - b * (xyz[3 * i + 1] - cy)) > tol) continue;
          filled[p] = 1;
          queue[count++] = p;
        }
      }
    }
    const corners = Math.min(count * 4, (right - left + 2 + 2 * reach) * (bottom - top + 2 + 2 * reach));
    if (corners * support.length > budget) {
      for (let j = core; j < count; j++) filled[queue[j]] = 0;
      continue;
    }
    budget -= corners * support.length;

    // A second surface may traverse the hole. Fit only returns outside
    // the primary consensus, and interpolate within their convex hull.
    // An edge visible on just one side must not be extruded across the gap.
    function residual(i, plane) {
      return z[i] - plane.c - plane.a * (xyz[3 * i] - cx) - plane.b * (xyz[3 * i + 1] - cy);
    }
    function hull(points) {
      const order = points.slice().sort((i, j) => xyz[3 * i] - xyz[3 * j] || xyz[3 * i + 1] - xyz[3 * j + 1]);
      const path = [];
      for (let side = 0; side < 2; side++) {
        const first = path.length;
        for (const i of order) {
          while (path.length > first + 1) {
            const p = path[path.length - 2], q = path[path.length - 1];
            const u = xyz[3 * q] - xyz[3 * p], v = xyz[3 * q + 1] - xyz[3 * p + 1];
            if (u * (xyz[3 * i + 1] - xyz[3 * p + 1]) > v * (xyz[3 * i] - xyz[3 * p])) break;
            path.pop();
          }
          path.push(i);
        }
        path.pop();
        order.reverse();
      }
      return path;
    }
    let other = null, outline, layer;
    const minimum = Math.max(16, .06 * m);
    if (m - support.length >= minimum && (count * 5 + 68) * m < extra) {
      const rest = ring.filter(i => Math.abs(residual(i, main)) > Math.max(tol, spacing));
      if (rest.length >= minimum) {
        extra -= rest.length * 68;
        const plane = fit(rest, 64);
        if (plane) {
          const points = rest.filter(i => Math.abs(residual(i, plane)) <= plane.tol);
          const span = Math.abs(plane.a) * (rx + reach * step) + Math.abs(plane.b) * (ry + reach * step);
          const sides = new Uint32Array(12);
          for (const i of points) {
            const x = (xyz[3 * i] - cx) / rx, y = (xyz[3 * i + 1] - cy) / ry;
            sides[Math.floor(6 + Math.atan2(y, x) * 6 / Math.PI) % 12]++;
          }
          const opposed = sides.some((n, k) => n >= 3 &&
            (sides[(k + 6) % 12] >= 3 || sides[(k + 5) % 12] >= 3));
          if (opposed && points.length >= minimum && plane.c + span <= 2 * scale / .56 &&
              plane.c - span >= -2 * scale / 1.44 && hasArea(points, plane)) {
            other = plane;
            layer = points;
            outline = hull(layer);
            extra -= (m + 4 * layer.length) * count;
          }
        }
      }
    }
    function useSecondLayer(k) {
      if (!other || sample[k] >= 0) return false;
      const x = (k % cols + .5) * step, y = (Math.floor(k / cols) + .5) * step;
      let prev = outline[outline.length - 1];
      for (const i of outline) {
        const u = xyz[3 * i] - xyz[3 * prev], v = xyz[3 * i + 1] - xyz[3 * prev + 1];
        if (u * (y - xyz[3 * prev + 1]) < v * (x - xyz[3 * prev])) return false;
        prev = i;
      }
      // Compare the three closest samples on each plane to avoid a bias
      // against a narrow surface that reaches two opposite edges.
      function distance(points) {
        let first = Infinity, second = Infinity, third = Infinity;
        for (const i of points) {
          const d = (x - xyz[3 * i]) ** 2 + (y - xyz[3 * i + 1]) ** 2;
          if (d < first) { third = second; second = first; first = d; }
          else if (d < second) { third = second; second = d; }
          else if (d < third) third = d;
        }
        return first + second + third;
      }
      return distance(layer) < distance(support);
    }

    // Local relief relative to each robust plane. The two consensuses are
    // disjoint, so a single per-sample residual cache suffices.
    // Admit a gently curving edge only when nearby primary inliers trace
    // a continuous transition. Never recruit a competing layer.
    if (tol > .1 * spacing && corners * (m - support.length) <= extra) {
      const original = support.length;
      for (const i of ring) {
        const e = residual(i, main);
        if (Math.abs(e) <= tol || Math.abs(e) > 2.5 * tol ||
            (other && Math.abs(residual(i, other)) <= other.tol)) continue;
        const x = Math.floor(xyz[3 * i] / step), y = Math.floor(xyz[3 * i + 1] / step);
        let close = 0;
        for (let v = Math.max(0, y - 3); v <= Math.min(rows - 1, y + 3); v++) {
          for (let u = Math.max(0, x - 3); u <= Math.min(cols - 1, x + 3); u++) {
            const k = v * cols + u;
            if (visited[k] !== start + 1 || !pitch[k]) continue;
            const j = sample[k], r = residual(j, main);
            const dist = (xyz[3 * i] - xyz[3 * j]) ** 2 + (xyz[3 * i + 1] - xyz[3 * j + 1]) ** 2;
            if (dist <= 5 * spacing * spacing && Math.abs(r) <= tol && (e - r) ** 2 < .36 * dist) close++;
          }
        }
        if (close >= 2) support.push(i);
      }
      extra -= corners * (support.length - original);
    }
    for (const i of support) offsets[i] = residual(i, main);
    if (other) for (const i of layer) offsets[i] = residual(i, other);

    // Transform support once per sheet. The packed buffer also keeps the
    // untransformed coordinates and residuals in their original summation order.
    let length = 0;
    function prepareColor(plane, points, tag) {
      const { gxx, gxy, gyy } = plane.gradient;
      const coherence = Math.hypot(gxx - gyy, 2 * gxy) / (gxx + gyy + .02 + .00004 * points.length);
      if (!(coherence > .12 && gxx + gyy > .0001 * points.length)) return;
      const angle = .5 * Math.atan2(2 * gxy, gxx - gyy);
      const stretch = Math.min(5, Math.sqrt(1 + 24 * coherence * coherence));
      const tx = -Math.sin(angle), ty = Math.cos(angle);
      const nx = ty * stretch, ny = -tx * stretch;
      const soft = spacing * spacing * (2 * stretch - 1);
      if (!colors || colors.length < 8 * m) colors = new Float64Array(8 * Math.min(n, 2 * m));
      const first = length;
      for (const i of points) {
        onRim[i] = tag;
        const x = xyz[3 * i], y = xyz[3 * i + 1], dx = x - cx, dy = y - cy;
        colors[length++] = x; colors[length++] = y; colors[length++] = offsets[i];
        colors[length++] = nx * dx + ny * dy;
        colors[length++] = tx * dx + ty * dy;
        colors[length++] = rgb[3 * i]; colors[length++] = rgb[3 * i + 1]; colors[length++] = rgb[3 * i + 2];
      }
      plane.color = { nx, ny, tx, ty, soft, first, end: length, tag };
    }
    if (edgeColor) {
      prepareColor(main, support, start + 1);
      if (other) prepareColor(other, layer, start + 1 + size);
    }
    function vertex(k, plane, points) {
      const slot = plane === main ? k : k + size;
      if (owner[slot] === start + 1) return corner[slot];
      const x = k % cols * step, y = Math.floor(k / cols) * step;
      const base = plane.c + plane.a * (x - cx) + plane.b * (y - cy);
      let sum = 0, r = 0, g = 0, blue = 0, offset = 0;
      let total = 0;
      if (plane.color) {
        const { nx, ny, tx, ty, soft, first, end, tag } = plane.color;
        const u = nx * (x - cx) + ny * (y - cy), v = tx * (x - cx) + ty * (y - cy);
        let oldR = 0, oldG = 0, oldB = 0;
        for (let j = first; j < end; j += 8) {
          const dist = (x - colors[j]) ** 2 + (y - colors[j + 1]) ** 2 + spacing * spacing;
          const weight = 1 / (dist * dist);
          sum += weight;
          offset += weight * colors[j + 2];
          oldR += weight * colors[j + 5]; oldG += weight * colors[j + 6]; oldB += weight * colors[j + 7];
          const metric = (u - colors[j + 3]) ** 2 + (v - colors[j + 4]) ** 2 + soft;
          const w = 1 / (metric * metric);
          total += w;
          r += w * colors[j + 5]; g += w * colors[j + 6]; blue += w * colors[j + 7];
        }
        // Within one grid step of a real sample, taper toward that colour.
        // The tag excludes other patches and the opposite depth layer.
        const gain = 2 * total;
        for (let t = 0; t < 4; t++) {
          const i = sample[k - (t & 1) - (t >> 1) * cols];
          if (i < 0 || onRim[i] !== tag) continue;
          const norm = ((x - xyz[3 * i]) ** 2 + (y - xyz[3 * i + 1]) ** 2) / (step * step);
          if (norm >= 1) continue;
          const w = gain * (1 - norm) ** 2;
          total += w;
          r += w * rgb[3 * i]; g += w * rgb[3 * i + 1]; blue += w * rgb[3 * i + 2];
        }
        // Both estimates use the same sheet. Bound the change relative to
        // the isotropic estimate when an edge may stop inside the gap.
        r = .5 * (r / total + oldR / sum);
        g = .5 * (g / total + oldG / sum);
        blue = .5 * (blue / total + oldB / sum);
        total = 1;
      } else {
        for (const i of points) {
          const dist = (x - xyz[3 * i]) ** 2 + (y - xyz[3 * i + 1]) ** 2 + spacing * spacing;
          const weight = 1 / (dist * dist);
          sum += weight;
          offset += weight * offsets[i];
          r += weight * rgb[3 * i]; g += weight * rgb[3 * i + 1]; blue += weight * rgb[3 * i + 2];
        }
        total = sum;
      }
      const d = Math.max(-2 * scale / 1.44, Math.min(2 * scale / .56, base + offset / sum));
      const index = vertices.length / 6;
      vertices.push(x, y, d / (scale + .22 * d), r / total, g / total, blue / total);
      owner[slot] = start + 1;
      corner[slot] = index;
      return index;
    }
    // A rim may contain both nearer and farther returns on the same
    // unsupported side. The dominant sheet cannot be extrapolated between
    // them. Keep local support, including at the ends of the edge.
    function ambiguousEdge(plane, points, cells, outline, mixed = false) {
      const minimum = Math.max(16, .06 * m);
      if (m - points.length < 2 * minimum) return;
      let front = 0, back = 0;
      const separation = 4 * spacing;
      for (const i of ring) {
        const dz = residual(i, plane);
        if (dz > separation) front++;
        if (dz < -separation) back++;
      }
      if (front < minimum || back < minimum) return;
      // Only the longest unsupported chord is tested. This bounds the
      // additional pass over the core and the rim even for a ragged hull.
      const path = outline || hull(points);
      let length = 0, nx = 0, ny = 0, d = 0, prev = path[path.length - 1];
      for (const i of path) {
        const dx = xyz[3 * i] - xyz[3 * prev], dy = xyz[3 * i + 1] - xyz[3 * prev + 1];
        const span = Math.hypot(dx, dy);
        if (span > length) {
          length = span;
          nx = dy / span;
          ny = -dx / span;
          d = nx * xyz[3 * i] + ny * xyz[3 * i + 1];
        }
        prev = i;
      }
      // A collar touching the chord is harmless. Require a genuine
      // protrusion of the empty core and conflicting returns beyond it.
      // For a wide patch the outer pitch is already clipped to the hull;
      // require the protrusion to span a full support neighbourhood.
      const distance = k => ((k % cols + .5) * nx + (Math.floor(k / cols) + .5) * ny) * step - d;
      let outside = false;
      for (let j = 0; j < cells; j++) {
        if (distance(queue[j]) > (outline ? 2 : 1) * spacing) { outside = true; break; }
      }
      if (!outside) return;
      // A chord joining tips of a tilted bank can overhang the actual
      // edge. Look for both layers penetrating one more pitch into it.
      let innerFront = 0, innerBack = 0;
      front = 0; back = 0;
      for (const i of ring) {
        const offset = nx * xyz[3 * i] + ny * xyz[3 * i + 1] - d;
        const dz = residual(i, plane);
        if (offset < -spacing && offset > -3 * spacing) {
          if (dz > separation) innerFront++;
          if (dz < -separation) innerBack++;
        }
        if (offset <= spacing) continue;
        if (dz > separation) front++;
        if (dz < -separation) back++;
      }
      // A wide patch already excludes all corners beyond its hull. Only
      // tighten a clipped or two-sheet patch with evidence of intrusion.
      if (front >= minimum && back >= minimum) {
        const intrudes = innerFront >= 3 && innerBack >= 3;
        if ((outline || mixed) && !intrudes) return;
        const margin = (intrudes ? 2 : 1) * spacing + .5 * step * (Math.abs(nx) + Math.abs(ny));
        return k => {
          if (distance(k) <= -margin) return false;
          // Keep the measured rim where adjacent samples from this sheet
          // are within the same two-pitch neighbourhood as the area test.
          const x = (k % cols + .5) * step, y = (Math.floor(k / cols) + .5) * step;
          for (const i of points) {
            if ((xyz[3 * i] - x) ** 2 + (xyz[3 * i + 1] - y) ** 2 <= 4 * spacing * spacing) return false;
          }
          return true;
        };
      }
    }
    const cut = ambiguousEdge(main, support, core, null, !!other);
    // A coherent foreground can cross the collar of an otherwise sound
    // fit. Check only that outer strip; leave the cavity and secondary
    // layer untouched. Use one measured representative per nearby cell.
    const mixedLip = !rim?.crop && step === 2 && m - support.length >= minimum;
    function behindEdge(k) {
      const x = k % cols, y = Math.floor(k / cols);
      const u = (x + .5) * step, v = (y + .5) * step;
      const left = Math.max(0, x - 3), right = Math.min(cols - 1, x + 3);
      const top = Math.max(0, y - 3), bottom = Math.min(rows - 1, y + 3);
      let closest = (1.25 * spacing) ** 2, anchor = 0;
      for (let r = top; r <= bottom; r++) for (let t = left; t <= right; t++) {
        const i = sample[r * cols + t];
        if (i < 0) continue;
        const d = (xyz[3*i] - u) ** 2 + (xyz[3*i+1] - v) ** 2;
        if (d > closest) continue;
        const dz = residual(i, main);
        if (dz > 4 * spacing) { closest = d; anchor = dz; }
      }
      if (!anchor) return false;
      // Unit directions cancel when returns surround the cell. Prefer
      // the original sheet unless the nearer one is better supported.
      let fx = 0, fy = 0, front = 0, bx = 0, by = 0, back = 0;
      for (let r = top; r <= bottom; r++) for (let t = left; t <= right; t++) {
        const i = sample[r * cols + t];
        if (i < 0) continue;
        const dx = xyz[3*i] - u, dy = xyz[3*i+1] - v, d = dx*dx + dy*dy;
        if (d > 4 * spacing * spacing) continue;
        if (!d) return false;
        const dz = residual(i, main), length = Math.sqrt(d);
        if (dz > 4 * spacing && Math.abs(dz - anchor) <= 1.5 * spacing) {
          fx += dx / length; fy += dy / length; front++;
        } else if (Math.abs(dz) <= Math.max(tol, .5 * spacing)) {
          bx += dx / length; by += dy / length; back++;
        }
      }
      if (front < 3) return false;
      const spread = (fx*fx + fy*fy) / (front * front);
      return spread < .75 ** 2 && (!back || spread * back * back < bx*bx + by*by);
    }
    const before = indices.length;
    for (let j = 0; j < count; j++) {
      const k = queue[j];
      // An isolated return inside a cavity did not contribute to the fit.
      if (j < core && sample[k] >= 0) continue;
      if (cut && cut(k)) continue;
      // Split indices at layer boundaries. No triangle connects the sheets.
      const second = useSecondLayer(k);
      if (mixedLip && j >= core && !second && behindEdge(k)) continue;
      const plane = second ? other : main, points = second ? layer : support;
      const p = vertex(k, plane, points), q = vertex(k + 1, plane, points);
      const r = vertex(k + cols + 1, plane, points), s = vertex(k + cols, plane, points);
      indices.push(p, q, r, p, r, s);
    }
    if (indices.length > before) patches++;
  }
  const rims = [], firstLarge = vertices.length;
  for (const { cells, tiles, spacing, cx, cy, plane } of deferred) {
    // Use only the two-sided parts of the gap. Each cell needs independent
    // predictions in a fan wider than a half-plane, no unsupported chord
    // longer than the local search diameter, and compatible colour.
    const models = new Map(), sectors = new Uint8Array(16);
    function predict(k) {
      if (sample[k] >= 0 || filled[k]) return;
      const x = (k % cols + .5) * step, y = (Math.floor(k / cols) + .5) * step;
      const base = plane.c + plane.a * (x - cx) + plane.b * (y - cy);
      const margin = .5 * step * (Math.abs(plane.a) + Math.abs(plane.b)) + spacing;
      if (base + margin > 2 * scale / .56 || base - margin < -2 * scale / 1.44) return;
      sectors.fill(0);
      let lowest = Infinity, highest = -Infinity, sum = 0, depth = 0, r = 0, g = 0, blue = 0, a = 0, b = 0;
      let ref;
      for (const t of tiles) {
        const u = x - t.x, v = y - t.y, dist = u * u + v * v;
        if (dist > (16 * spacing) ** 2) continue;
        const raw = t.d + t.a * u + t.b * v;
        if (Math.abs(raw - base) > .55 * spacing) continue;
        // Outside a fitted tile its normal is less reliable. Shrink the
        // slope towards the coarse fit, leaving the measured height intact.
        const trust = 1 / (1 + dist / (7 * spacing) ** 2);
        const ta = plane.a + trust * (t.a - plane.a), tb = plane.b + trust * (t.b - plane.b);
        const d = t.d + ta * u + tb * v;
        if (ref && (t.r - ref.r) ** 2 + (t.g - ref.g) ** 2 + (t.blue - ref.blue) ** 2 > .035) return;
        if (!ref) ref = t;
        lowest = Math.min(lowest, d); highest = Math.max(highest, d);
        if (highest - lowest > .65 * spacing) return;
        sectors[Math.floor(8 + Math.atan2(v, u) * 8 / Math.PI) % 16] = 1;
        const w = 1 / (dist + (2 * spacing) ** 2);
        depth += d * w; a += ta * w; b += tb * w; sum += w;
        r += t.r * w; g += t.g * w; blue += t.blue * w;
      }
      let missing = 0, span = 0, directions = 0;
      for (let j = 0; j < 32; j++) {
        if (sectors[j % 16]) { span = 0; if (j < 16) directions++; }
        else missing = Math.max(missing, ++span);
      }
      if (missing > 6 || directions < 4) return;
      return { x, y, d: depth / sum, a: a / sum, b: b / sum,
        r: r / sum, g: g / sum, blue: blue / sum };
    }
    for (const k of cells) {
      const model = predict(k);
      if (model) models.set(k, model);
    }
    // A thin branch or slit does not provide a patch interior. Retain
    // only cells belonging to a solid square of independently valid fits.
    const wide = new Set();
    centre: for (const k of models.keys()) {
      if (k % cols < 2 || k % cols + 2 >= cols) continue;
      for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) {
        if (!models.has(k + y * cols + x)) continue centre;
      }
      for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) wide.add(k + y * cols + x);
    }
    for (const k of models.keys()) if (!wide.has(k)) models.delete(k);
    // Trace short straight segments out of supported interiors. The far
    // end must be an independent interior or a measured point agreeing
    // with the originating tangent. Stop at the first return or conflict.
    // No generated segment may seed another, even around a corner.
    const limits = new Set(cells), bridges = new Map(), anchors = new Set();
    const range = Math.min(12, Math.ceil(10 * spacing / step));
    const paths = [];
    for (let dx = -4; dx <= 4; dx++) for (let dy = -4; dy <= 4; dy++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== 4) continue;
      const path = [];
      for (let j = 1; j <= range; j++) {
        const u = Math.sign(dx) * Math.round(Math.abs(dx) * j / 4);
        const v = Math.sign(dy) * Math.round(Math.abs(dy) * j / 4);
        path.push({ delta: u + v * cols, ex: u * step, ey: v * step });
      }
      paths.push(path);
    }
    // Dilation can put the tapered end of one sealed cavity entirely
    // inside the detection margin. Only follow a longer margin segment
    // when a real endpoint and two measured banks corroborate its depth.
    const tips = new Map();
    function banks(k, t, ux, uy) {
      const x = (k % cols + .5) * step, y = (Math.floor(k / cols) + .5) * step;
      const side = [0, 0], radius = Math.min(8, Math.ceil(7 * spacing / step));
      for (let v = -radius; v <= radius; v++) for (let u = -radius; u <= radius; u++) {
        const q = k + v * cols + u, i = sample[q];
        if (i == null || i < 0 || Math.abs(q % cols - k % cols) > radius) continue;
        const dx = xyz[3*i] - x, dy = xyz[3*i+1] - y;
        if (dx*dx + dy*dy > 49 * spacing * spacing) continue;
        const residual = z[i] - t.d - t.a * (xyz[3*i] - t.x) - t.b * (xyz[3*i+1] - t.y);
        if (Math.abs(residual) > .3 * spacing ||
            (t.r - rgb[3*i]) ** 2 + (t.g - rgb[3*i+1]) ** 2 + (t.blue - rgb[3*i+2]) ** 2 > .025) {
          // A nearby disagreement vetoes the entire segment. A distant
          // return outside this local tangent simply supplies no vote.
          if (dx*dx + dy*dy <= 6.25 * spacing * spacing) return false;
          continue;
        }
        const across = dx * uy - dy * ux;
        if (pitch[q] && Math.abs(dx * ux + dy * uy) < Math.abs(across)) side[+(across > 0)]++;
      }
      return side[0] >= 2 && side[1] >= 2;
    }
    for (const [origin, t] of models) for (const path of paths) {
      if (models.has(origin + path[0].delta)) continue;
      let rim = 0;
      for (let j = 0; j < range; j++) {
        const q = origin + path[j].delta;
        if (q < cols || q >= size - cols || q % cols === 0 || q % cols === cols - 1 ||
            filled[q] || (blocked[q] !== 1 && !limits.has(q))) break;
        const i = sample[q], end = models.get(q);
        if (!end && i < 0) {
          if (blocked[q] === 1 && ++rim > 3 && !continuity) break;
          continue;
        }
        if (!end && !pitch[q]) break;
        const x = end ? end.x : xyz[3 * i], y = end ? end.y : xyz[3 * i + 1];
        const d = end ? end.d : z[i], u = x - t.x, v = y - t.y;
        const r = end ? end.r : rgb[3 * i], g = end ? end.g : rgb[3 * i + 1], blue = end ? end.blue : rgb[3 * i + 2];
        const residual = d - t.d - t.a * u - t.b * v;
        const distance = u * u + v * v;
        if (distance > (10 * spacing) ** 2 || Math.abs(residual) > .36 * spacing ||
            Math.abs(d - plane.c - plane.a * (x - cx) - plane.b * (y - cy)) > .36 * spacing ||
            (t.r - r) ** 2 + (t.g - g) ** 2 + (t.blue - blue) ** 2 > .035) break;
        if (rim > 3) {
          if (end || distance < 1 || localBudget < 289 * j) break;
          const norm = Math.sqrt(distance);
          localBudget -= 289 * j;
          let safe = true;
          for (let h = 0; h < j; h++) {
            const p = origin + path[h].delta;
            if (blocked[p] === 1 && !banks(p, t, u/norm, v/norm)) { safe = false; break; }
          }
          if (!safe) break;
        } else if (!end) anchors.add(origin);
        const target = rim > 3 ? tips : bridges;
        for (let h = 0; h < j; h++) {
          const p = origin + path[h].delta, old = target.get(p);
          if (old && old.distance <= distance) continue;
          const { ex, ey } = path[h], w = (h + 1) / (j + 1);
          const height = t.d + t.a * ex + t.b * ey + w * residual;
          target.set(p, { origin, x: t.x + ex, y: t.y + ey, d: height, a: t.a, b: t.b,
            r: t.r + w * (r - t.r), g: t.g + w * (g - t.g), blue: t.blue + w * (blue - t.blue), distance });
        }
        break;
      }
    }
    for (const [k,t] of bridges) models.set(k,t);
    // Discard isolated islands. A component must touch an observed rim.
    const seen = new Set();
    for (const first of models.keys()) {
      if (seen.has(first)) continue;
      seen.add(first);
      const connected = [first];
      let anchored = false;
      for (let j = 0; j < connected.length; j++) {
        const k = connected[j];
        if (anchors.has(k)) anchored = true;
        for (let side = 0; side < 4; side++) {
          const p = k + neighbours[side];
          if (models.has(p) && !seen.has(p)) { seen.add(p); connected.push(p); }
        }
      }
      if (!anchored) continue;
      const cache = new Map();
      function point(k) {
        if (cache.has(k)) return cache.get(k);
        const x = k % cols * step, y = Math.floor(k / cols) * step;
        let d = 0, r = 0, g = 0, blue = 0, votes = 0;
        for (let j = 0; j < 4; j++) {
          const t = models.get(k - (j & 1) - (j >> 1) * cols);
          if (!t) continue;
          d += t.d + t.a * (x - t.x) + t.b * (y - t.y);
          r += t.r; g += t.g; blue += t.blue; votes++;
        }
        const index = vertices.length / 6;
        vertices.push(x, y, d / (scale * votes + .22 * d), r / votes, g / votes, blue / votes);
        cache.set(k, index);
        return index;
      }
      for (const k of connected) {
        filled[k] = 1;
        const p = point(k), q = point(k + 1), r = point(k + cols + 1), s = point(k + cols);
        indices.push(p, q, r, p, r, s);
      }
      if (stitch) rims.push({ connected, models, cache, plane, spacing, cx, cy, tips });
      patches++;
    }
  }
  // A supported ray ends before the cell containing the measured return.
  // Test only the first two CSS pixels across exposed sides of large
  // patches. Newly emitted geometry is never used for support.
  const emitted = new Set(), div = Math.ceil(step), unit = step / div;
  let remaining = 12000;
  for (const { connected, models, cache, plane, spacing, cx, cy } of rims) {
    function stitchEdge(k, dx, dy) {
      const delta = dx + cols * dy, p = k + delta;
      if (filled[p] || blocked[p] !== 1 || p % cols < 2 || p % cols >= cols - 2 ||
          p < 2 * cols || p >= size - 2 * cols) return;
      // Never extend into a complete 2x2 block of measured cells.
      if (sample[p] >= 0) {
        const side = dx ? cols : 1;
        if (sample[p + delta] >= 0 && (
            (sample[p + side] >= 0 && sample[p + delta + side] >= 0) ||
            (sample[p - side] >= 0 && sample[p + delta - side] >= 0))) return;
      }
      const t = models.get(k), x0 = p % cols * step, y0 = Math.floor(p / cols) * step;
      const edge = k + (dx > 0 ? 1 : dy > 0 ? cols : 0);
      const left = 6 * cache.get(edge), right = 6 * cache.get(edge + (dx ? cols : 1));
      const z0 = scale * vertices[left+2] / (1 - .22 * vertices[left+2]);
      const z1 = scale * vertices[right+2] / (1 - .22 * vertices[right+2]);
      const support = [];
      for (let v = -2; v <= 2; v++) for (let u = -2; u <= 2; u++) {
        const q = p + u + v * cols, i = sample[q];
        if (i < 0) continue;
        const x = xyz[3 * i], y = xyz[3 * i + 1];
        const dz = z[i] - t.d - t.a * (x - t.x) - t.b * (y - t.y);
        const e = z[i] - plane.c - plane.a * (x - cx) - plane.b * (y - cy);
        const dc = (t.r - rgb[3*i]) ** 2 + (t.g - rgb[3*i+1]) ** 2 + (t.blue - rgb[3*i+2]) ** 2;
        if (Math.abs(dz) > .28 * spacing || Math.abs(e) > .28 * spacing || dc > .021) {
          if (Math.max(Math.abs(u), Math.abs(v)) <= 1) return;
          continue;
        }
        if (pitch[q]) support.push(i);
      }
      if (support.length < 3) return;
      for (let j = 0; j < div; j++) {
        const x = x0 + (dx ? (dx < 0 ? step : 0) : (j + .5) * unit);
        const y = y0 + (dy ? (dy < 0 ? step : 0) : (j + .5) * unit);
        let best = 3.5 ** 2, source = -1, count = 0;
        for (const i of support) {
          const ex = xyz[3*i] - x, ey = xyz[3*i+1] - y, dist = ex*ex + ey*ey;
          const forward = ex * dx + ey * dy;
          if (forward <= 0 || dist > 25) continue;
          count++;
          if (dist < best && forward * forward > .45 * dist && Math.abs(dx * ey - dy * ex) <= 1.5) {
            best = dist; source = i;
          }
        }
        if (count < 3 || source < 0) continue;
        const i = source;
        const offset = z[i] - t.d - t.a * (xyz[3*i] - t.x) - t.b * (xyz[3*i+1] - t.y);
        const reach = dx * (xyz[3*i] - x) + dy * (xyz[3*i+1] - y);
        for (let h = 0; h < div && (h + 1) * unit <= 2 && (h + .5) * unit < reach; h++) {
          const u = dx ? (dx > 0 ? h : div - 1 - h) : j;
          const v = dy ? (dy > 0 ? h : div - 1 - h) : j;
          const tag = (p * div + u) * div + v;
          if (emitted.has(tag)) break;
          const base = vertices.length / 6;
          for (let b = 0; b < 4; b++) {
            const px = x0 + (u + (b === 1 || b === 2 ? 1 : 0)) * unit;
            const py = y0 + (v + (b > 1 ? 1 : 0)) * unit;
            const f = (dx ? py - y0 : px - x0) / step;
            const length = (px-x)*dx + (py-y)*dy;
            const w = Math.max(0, Math.min(1, length / reach));
            const near = z0 + f * (z1-z0) + length * (dx * t.a + dy * t.b);
            const far = t.d + t.a * (px - t.x) + t.b * (py - t.y) + offset;
            const d = near + w * (far - near);
            vertices.push(px, py, d / (scale + .22 * d));
            for (let c = 0; c < 3; c++) {
              const color = (1-f) * vertices[left+3+c] + f * vertices[right+3+c];
              vertices.push(color + w * (rgb[3*i+c] - color));
            }
          }
          indices.push(base, base+1, base+2, base, base+2, base+3);
          emitted.add(tag);
        }
      }
    }
    for (const k of connected) {
      if (--remaining < 0) break;
      stitchEdge(k, -1, 0); stitchEdge(k, 1, 0); stitchEdge(k, 0, -1); stitchEdge(k, 0, 1);
    }
  }
  // Append only to an already emitted patch. Neither seam fragments
  // nor other new tips participate in this attachment test.
  for (const { connected, tips } of rims) {
    if (!tips.size) continue;
    const original = new Set(connected);
    for (const [k,t] of tips) {
      if (filled[k] || !original.has(t.origin) || blocked[k] !== 1) continue;
      const x0 = k % cols * step, y0 = Math.floor(k / cols) * step;
      for (let u = 0; u < div; u++) for (let v = 0; v < div; v++) {
        const tag = (k * div + u) * div + v;
        if (emitted.has(tag)) continue;
        const base = vertices.length / 6;
        for (let j = 0; j < 4; j++) {
          const x = x0 + (u + (j===1 || j===2 ? 1 : 0)) * unit;
          const y = y0 + (v + (j>1 ? 1 : 0)) * unit;
          const d = t.d + t.a*(x-t.x) + t.b*(y-t.y);
          vertices.push(x,y,d/(scale+.22*d),t.r,t.g,t.blue);
        }
        indices.push(base, base+1, base+2, base, base+2, base+3);
        emitted.add(tag);
      }
    }
  }
  // A single nearest ray endpoint may change between two almost identical
  // poses. Limit its influence where several real samples agree. Neither
  // this estimate nor its support can influence geometry or layer choice.
  if (tone && vertices.length - firstLarge <= 48000) {
    for (let j = firstLarge; j < vertices.length; j += 6) {
      const x = vertices[j], y = vertices[j+1], d = scale * vertices[j+2] / (1 - .22 * vertices[j+2]);
      const col = Math.floor(x / step), row = Math.floor(y / step);
      let weight = 0, count = 0, r = 0, g = 0, b = 0, clean = true;
      for (let v = row - 3; v <= row + 3; v++) for (let u = col - 3; u <= col + 3; u++) {
        if (u < 0 || u >= cols || v < 0 || v >= rows) continue;
        const k = v * cols + u, i = sample[k];
        if (!pitch[k]) continue;
        const dd = ((xyz[3*i] - x) ** 2 + (xyz[3*i+1] - y) ** 2) / (step * step);
        if (dd > 9) continue;
        const dz = Math.abs(z[i] - d) / step;
        const dr = rgb[3*i] - vertices[j+3], dg = rgb[3*i+1] - vertices[j+4], db = rgb[3*i+2] - vertices[j+5];
        const dc = dr*dr + dg*dg + db*db;
        if (dz > .6 || dc > .018) { if (dd < 4) clean = false; continue; }
        const w = 1 / ((2 + dd) * (1 + 32 * dc + dz));
        weight += w; r += w * dr; g += w * dg; b += w * db; count++;
      }
      if (!clean || count < 4) continue;
      const gain = .65 / (weight + .25);
      vertices[j+3] += gain * r; vertices[j+4] += gain * g; vertices[j+5] += gain * b;
    }
  }
  // Emit after the normal passes so their geometry and budgets are unchanged.
  for (const { cells, cx, cy, plane, spacing, samples, outline, cut, support } of wide) {
    const { a, b, c } = plane;
    // Adjacent cells share corners. Reuse the ordinary passes' storage
    // with a negative owner ID, caching both hull misses and vertex IDs.
    const tag = -cells[0] - 1;
    const weights = new Float64Array(6 * samples.length);
    let pos = 0;
    for (const t of samples) {
      weights[pos++] = t.x; weights[pos++] = t.y; weights[pos++] = t.n;
      weights[pos++] = t.r; weights[pos++] = t.g; weights[pos++] = t.blue;
    }
    function inside(k) {
      if (owner[k] === tag) return corner[k] !== -2;
      owner[k] = tag;
      corner[k] = -2;
      const x = k % cols * step, y = Math.floor(k / cols) * step;
      let last = outline[outline.length - 1];
      for (const i of outline) {
        const u = xyz[3 * i] - xyz[3 * last], v = xyz[3 * i + 1] - xyz[3 * last + 1];
        if (u * (y - xyz[3 * last + 1]) < v * (x - xyz[3 * last])) return false;
        last = i;
      }
      corner[k] = -1;
      return true;
    }
    function vertex(k) {
      if (corner[k] >= 0) return corner[k];
      const x = k % cols * step, y = Math.floor(k / cols) * step;
      let r = 0, g = 0, blue = 0, sum = 0;
      for (let j = 0; j < weights.length; j += 6) {
        const dist = (weights[j] - x) ** 2 + (weights[j + 1] - y) ** 2 + spacing * spacing;
        const weight = 1 / (dist * dist);
        sum += weight * weights[j + 2];
        r += weight * weights[j + 3]; g += weight * weights[j + 4]; blue += weight * weights[j + 5];
      }
      const index = vertices.length / 6, d = c + a * (x - cx) + b * (y - cy);
      vertices.push(x, y, d / (scale + .22 * d), r / sum, g / sum, blue / sum);
      corner[k] = index;
      return index;
    }
    const before = indices.length, first = vertices.length;
    function emit(k, collar = false) {
      if (rim?.crop && (collar ? indices.length >= 6 * rim.limit : !rim.allowed[k])) return;
      if (sample[k] >= 0 || filled[k] || k < cols || k >= size - cols ||
          k % cols === 0 || k % cols === cols - 1) return;
      if (!inside(k) || !inside(k + 1) || !inside(k + cols) || !inside(k + cols + 1)) return;
      if (cut && cut(k)) return;
      const p = vertex(k), q = vertex(k + 1), r = vertex(k + cols + 1), s = vertex(k + cols);
      indices.push(p, q, r, p, r, s);
      filled[k] = 1;
    }
    for (const k of cells) {
      emit(k);
      for (const delta of neighbours) {
        const edge = k + delta;
        if (blocked[edge] !== 1 || sample[edge] >= 0) continue;
        emit(edge);
        if (blocked[edge + delta] === 1) emit(edge + delta);
      }
    }
    // The sampled collar is absent from the cropped core. Only append a
    // bounded strip towards an observed, same-sheet continuation. New
    // cells cannot seed another proposal, cross a cut or bridge an exit.
    if (rim?.crop && !rim.shift && !cut && step === 2 && indices.length > before) {
      const radius = Math.min(6, 2.25 * spacing), err = Math.min(2, .75 * spacing);
      function stitch(k, du, dv) {
        const delta = du + dv * cols, edge = k + delta;
        if (indices.length >= 6 * rim.limit || rim.allowed[edge] || blocked[edge] !== 1 || sample[edge] >= 0 || filled[edge]) return;
        const col = edge % cols, row = Math.floor(edge / cols);
        const x = (col + .5) * step, y = (row + .5) * step;
        if (x + rim.x < 1 || x + rim.x > rim.w - 1 || y + rim.y < 1 || y + rim.y > rim.h - 1) return;
        const ref = corner[k] * 6;
        let left = false, right = false, reach = Infinity, count = 0;
        for (let v = row - 4; v <= row + 4; v++) for (let u = col - 4; u <= col + 4; u++) {
          const p = v * cols + u, i = sample[p];
          if (i < 0 || i >= rim.first) continue;
          const sx = xyz[3*i], sy = xyz[3*i+1], dx = sx - x, dy = sy - y;
          const distance = dx*dx + dy*dy;
          if (distance > 64) continue;
          const dz = z[i] - c - a * (sx - cx) - b * (sy - cy);
          if (Math.abs(dz) > 4 * spacing) return;
          if (distance > radius * radius) continue;
          if (Math.abs(dz) > err) return;
          if (sx + rim.x < 0 || sx + rim.x >= rim.w || sy + rim.y < 0 || sy + rim.y >= rim.h) continue;
          const dr = rgb[3*i] - vertices[ref+3], dg = rgb[3*i+1] - vertices[ref+4];
          const db = rgb[3*i+2] - vertices[ref+5];
          if (dr*dr + dg*dg + db*db > .035) return;
          const advance = du * dx + dv * dy, side = du * dy - dv * dx;
          if (!pitch[p] || advance < 0) continue;
          if (side <= -.6) left = true;
          if (side >= .6) right = true;
          if (Math.abs(side) <= 1.8) reach = Math.min(reach, advance);
          count++;
        }
        if (left && right && reach >= 1 && reach <= 1.5 * spacing && count >= 3) {
          emit(edge, true);
          const next = edge + delta;
          if (filled[edge] && reach >= 3 && !rim.allowed[next] && blocked[next] === 1 &&
              x + 2*du + rim.x >= 1 && x + 2*du + rim.x <= rim.w - 1 &&
              y + 2*dv + rim.y >= 1 && y + 2*dv + rim.y <= rim.h - 1) emit(next, true);
        }
      }
      for (const k of cells) if (filled[k] && rim.allowed[k]) {
        stitch(k, 0, 1); stitch(k, 0, -1); stitch(k, 1, 0); stitch(k, -1, 0);
      }
    }
    // Use a fixed subset of real RGB returns across views. This pass
    // cannot emit triangles, move a vertex or change a geometric veto.
    if (indices.length > before && tone && edgeColor && !cut && step === 2 &&
        (rim?.tones || (rim?.allowTone && !rim.paint))) {
      const last = vertices.length, ox = rim.crop ? rim.x : 0, oy = rim.crop ? rim.y : 0;
      let left = width, top = height, right = 0, bottom = 0;
      for (let j = first; j < last; j += 6) {
        left = Math.min(left, vertices[j]); top = Math.min(top, vertices[j+1]);
        right = Math.max(right, vertices[j]); bottom = Math.max(bottom, vertices[j+1]);
      }
      const radius = 3 * spacing, extent = Math.ceil(radius / step);
      function paint(data, target) {
        if (!(data instanceof Float32Array) || data.length > 4 * 16384 || data.length % 4) return;
        const sums = new Map();
        let work = 2500000;
        for (let i = 0; i < data.length; i += 4) {
          const x = data[i] - ox, y = data[i+1] - oy, depth = data[i+2], rgb = data[i+3];
          if (!(x >= left-radius && y >= top-radius && x <= right+radius && y <= bottom+radius &&
                Math.abs(depth) <= 2 && Number.isInteger(rgb) && rgb >= 0 && rgb <= 0xffffff)) continue;
          const error = (scale * depth / (1 - .22 * depth) - c - a * (x - cx) - b * (y - cy)) / plane.tol;
          if (Math.abs(error) >= 1) continue;
          const red = (rgb >> 16) / 255, green = ((rgb >> 8) & 255) / 255, blue = (rgb & 255) / 255;
          const col = Math.floor(x / step), row = Math.floor(y / step);
          const l = Math.max(0, col - extent), r = Math.min(cols - 1, col + extent + 1);
          const t = Math.max(0, row - extent), btm = Math.min(rows - 1, row + extent + 1);
          work -= samples.length + 2 * (r-l+1) * (btm-t+1);
          if (work < 0) return;
          // Require two independent local measurements, including at
          // least one bucket from the original inlier ring.
          let nearby = 0, anchor;
          for (const p of samples) {
            if ((p.x-x)**2 + (p.y-y)**2 > 4 * radius * radius) continue;
            if (Math.max(Math.abs(red-p.r/p.n), Math.abs(green-p.g/p.n), Math.abs(blue-p.blue/p.n)) > .08) continue;
            if (++nearby === 2) break;
            anchor = p;
          }
          // At a crop boundary, a second ring bucket may leave the
          // view. A separate full record must then meet half tolerance.
          if (nearby === 1) for (let j = 0; j < data.length; j += 4) {
            if (--work < 0) return;
            const u = data[j] - ox, v = data[j+1] - oy, d = data[j+2], value = data[j+3];
            const dist = (u-x)**2 + (v-y)**2;
            if (!(dist >= spacing ** 2 && dist <= 4 * radius * radius &&
                (u-anchor.x)**2 + (v-anchor.y)**2 >= spacing ** 2 && Math.abs(d) <= 2 &&
                Number.isInteger(value) && value >= 0 && value <= 0xffffff)) continue;
            if (Math.abs(scale * d / (1 - .22 * d) - c - a * (u-cx) - b * (v-cy)) > .5 * plane.tol) continue;
            if (Math.max(Math.abs(red - (value >> 16) / 255), Math.abs(green - ((value >> 8) & 255) / 255),
                Math.abs(blue - (value & 255) / 255)) > .08) continue;
            nearby++;
            break;
          }
          if (nearby < 2) continue;
          let conflict = false;
          for (let v = t; v <= btm && !conflict; v++) for (let u = l; u <= r; u++) {
            const j = sample[v * cols + u];
            if (j < 0 || (xyz[3*j]-x)**2 + (xyz[3*j+1]-y)**2 > radius * radius) continue;
            if (Math.abs(z[j] - c - a * (xyz[3*j]-cx) - b * (xyz[3*j+1]-cy)) > plane.tol) {
              conflict = true;
              break;
            }
          }
          if (conflict) continue;
          for (let v = t; v <= btm; v++) for (let u = l; u <= r; u++) {
            const j = v * cols + u, k = corner[j] * 6;
            if (owner[j] !== tag || k < first || k >= last) continue;
            const q = ((u * step - x)**2 + (v * step - y)**2) / (radius * radius);
            if (q >= 1 || Math.max(Math.abs(red-target[k+3]), Math.abs(green-target[k+4]),
                Math.abs(blue-target[k+5])) > .08) continue;
            const w = ((1 - q) * (1 - error * error)) ** 2;
            let sum = sums.get(k);
            if (!sum) sums.set(k, sum = [0,0,0,0]);
            sum[0] += w * (red - target[k+3]); sum[1] += w * (green - target[k+4]);
            sum[2] += w * (blue - target[k+5]); sum[3] += w;
          }
        }
        for (const [k, sum] of sums) {
          const norm = Math.max(1, sum[3]);
          for (let j = 0; j < 3; j++) target[k+3+j] += sum[j] / norm;
        }
      }
      if (rim.crop) {
        paint(rim.tones, vertices);
        shadeRim(vertices, first, support, plane, cx, cy, spacing);
      }
      else {
        rim.paint = paint;
        rim.toneBox = [Math.floor(left-radius), Math.floor(top-radius),
          Math.ceil(right+radius), Math.ceil(bottom+radius)];
      }
    }
    if (indices.length > before) patches++;
  }
  if (nearRim && !rim.box) Object.assign(rim, nearRim);

  // Estimate steep facets only within a continuous local sheet. At each
  // occupied or nearly occupied two-pixel cell, require a closed walk of
  // measured returns shorter than a narrow slot, outside the entire cell.
  if (head || tiles) steepPatches();
  function steepPatches() {
    const old = indices.length, startVertex = vertices.length;
    const dxs = new Float64Array(72), dys = new Float64Array(72), residual = new Float64Array(72);
    const pts = new Int32Array(72), used = new Int16Array(72), pending = new Int16Array(72);
    function closed(n) {
      // Two-pixel cells, a ten-pixel neighbourhood. Edges must be shorter
      // than a three-pixel exit and 1.6 times the mean projected spacing.
      const link2 = Math.min(9, 256 / n);
      used.fill(0, 0, n);
      for (let seed = 0; seed < n; seed++) {
        if (used[seed]) continue;
        used[seed] = 100;
        pending[0] = seed;
        let head = 1;
        while (head) {
          const i = pending[--head], x = dxs[i], y = dys[i];
          for (let j = 0; j < n; j++) {
            const dx = dxs[j]-x, dy = dys[j]-y;
            if (dx*dx+dy*dy >= link2) continue;
            // The supporting line leaves all four corners on one side.
            // Conflicting path counts prove winding around the whole cell.
            const cross = x * dy - y * dx;
            if (Math.abs(cross) <= Math.abs(dx)+Math.abs(dy)) continue;
            let t = used[i];
            if ((y > 0) !== (dys[j] > 0) && cross * dy > 0) t += Math.sign(dy);
            if (used[j] && used[j] !== t) return true;
            if (!used[j]) { used[j] = t; pending[head++] = j; }
          }
        }
      }
      return false;
    }
    let work = 6000000, countCells = 0;
    const capacity = Math.min(queue.length, 4096);
    const fineCols = Math.ceil(width / 2), coarseCols = cols;
    const marks = tiles && new Set();
    // For each row of an 8x8 stencil, tally the four five-column windows
    // in parallel. Each byte is at most 25 after adding five rows.
    const weights = [1, 0x101, 0x10101, 0x1010101, 0x1010101, 0x1010100, 0x1010000, 0x1000000];
    const coverage = new Uint32Array(8);
    function scan(sample, head, cols, rows, left, top) {
      for (let y = 2; y < rows - 2; y++) for (let x = 2; x < cols - 2; x++) {
        if (tiles && ((coverage[y-2] >>> (8*(x-2))) & 255) < 14) continue;
        const k = y * cols + x;
        const p = sample[k-1], q = sample[k+1], r = sample[k-cols], s = sample[k+cols];
        if ((!tiles && filled[k]) || !(p >= 0 && q >= 0 && Math.abs(z[p]-z[q]) >= 5 ||
            r >= 0 && s >= 0 && Math.abs(z[r]-z[s]) >= 5)) continue;
        let m = 0, count = 0, xx = 0, xy = 0, yy = 0, xz = 0, yz = 0, u = 0, v = 0, w = 0;
        const cx = 2 * (left + x) + 1, cy = 2 * (top + y) + 1, cz = p >= 0 ? z[p] : z[r];
        if (tiles) {
          // Outside the in-view window, or already owned by a broad cell.
          if (cx + 4 > width || cy + 4 > height) continue;
          const u0 = Math.floor((cx - 1) / step), u1 = Math.ceil((cx + 1) / step) - 1;
          const v0 = Math.floor((cy - 1) / step) * coarseCols, v1 = (Math.ceil((cy + 1) / step) - 1) * coarseCols;
          if (filled[v0+u0] || filled[v0+u1] || filled[v1+u0] || filled[v1+u1]) continue;
        }
        if ((work -= 25) < 0 || countCells >= capacity) return;
        block: for (let row = y - 2; row <= y + 2; row++) {
          for (let a = row*cols+x-2; a <= row*cols+x+2; a++) {
            if (sample[a] >= 0) count++;
            for (let i = head[a]; i >= 0; i = next[i]) {
              const dx = xyz[3*i]-cx, dy = xyz[3*i+1]-cy, dz = z[i]-cz;
              if (m === pts.length || Math.abs(dz) > 32) { count = 0; break block; }
              dxs[m] = dx; dys[m] = dy;
              pts[m++] = i;
              xx += dx*dx; yy += dy*dy; xy += dx*dy; xz += dx*dz; yz += dy*dz;
              u += dx; v += dy; w += dz;
            }
          }
        }
        if (count < 14) continue;
        xx -= u*u/m; yy -= v*v/m; xy -= u*v/m; xz -= u*w/m; yz -= v*w/m;
        const det = xx*yy-xy*xy;
        if (det < 12*m*m) continue;
        const a = (yy*xz-xy*yz)/det, b = (xx*yz-xy*xz)/det, c = (w-a*u-b*v)/m;
        const tilt = a*a+b*b;
        const margin = Math.abs(a) + Math.abs(b);
        if (!(tilt >= 3 && tilt <= 16 && cz+c+margin <= 2*scale/.56 && cz+c-margin >= -2*scale/1.44)) continue;
        let err = 0;
        for (let i = 0; i < m; i++) {
          const d = z[pts[i]] - cz - c - a * dxs[i] - b * dys[i];
          residual[i] = d;
          if (Math.abs(d) > 1.8) { err = Infinity; break; }
          err += d*d;
        }
        if (err > m*.8**2) continue;
        if ((work -= m*m) < 0) return;
        // Two nearby samples must follow the same fitted incline. Otherwise
        // a narrow depth step between parallel sheets can look like a ramp.
        let jump = false;
        pairs: for (let i = 0; i < m; i++) for (let j = 0; j < i; j++) {
          if (Math.abs(residual[i]-residual[j]) > 1.25 &&
              (dxs[i]-dxs[j])**2 + (dys[i]-dys[j])**2 <= 9) {
            jump = true;
            break pairs;
          }
        }
        if (jump || !closed(m)) continue;
        const key = tiles ? (y + top) * fineCols + x + left : k;
        queue[countCells++] = key;
        if (tiles) marks.add(key);
        else filled[k] = 2;
        for (let j = 0; j < 4; j++) {
          const dx = j === 1 || j === 2 ? 1 : -1, dy = j < 2 ? -1 : 1;
          const x = cx + dx, y = cy + dy, d = cz + c + a * dx + b * dy;
          let r = 0, g = 0, blue = 0, sum = 0;
          for (let t = 0; t < m; t++) {
            const i = pts[t] * 3, weight = 1 / (.35 + (xyz[i]-x)**2 + (xyz[i+1]-y)**2)**2;
            sum += weight;
            r += rgb[i] * weight; g += rgb[i+1] * weight; blue += rgb[i+2] * weight;
          }
          vertices.push(x, y, d / (scale + .22 * d), r / sum, g / sum, blue / sum);
        }
      }
    }
    if (!tiles) scan(sample, head, cols, rows, 0, 0);
    else {
      const patch = new Int32Array(64), first = new Int32Array(64);
      outer: for (let y = 0; y < tileRows - 1; y++) for (let x = 0; x < tileCols - 1; x++) {
        const t = y * tileCols + x;
        if (counts[t] + counts[t+1] + counts[t+tileCols] + counts[t+tileCols+1] < 14) continue;
        // Give each central 4x4 block its own two-cell halo. A point can
        // enter at most four stencils. No second full-resolution grid.
        patch.fill(-1); first.fill(-1); coverage.fill(0);
        let occupied = 0;
        for (let v = t; v <= t + tileCols; v += tileCols) for (let u = v; u <= v + 1; u++) {
          for (let i = tiles[u]; i >= 0; i = links[i]) {
            const k = (Math.floor(xyz[3*i+1] / 2) - 4*y) * 8 + Math.floor(xyz[3*i] / 2) - 4*x;
            if (patch[k] < 0) { occupied++; coverage[k >> 3] += weights[k & 7]; }
            if (patch[k] < 0 || z[i] > z[patch[k]]) patch[k] = i;
            next[i] = first[k]; first[k] = i;
          }
        }
        if (occupied < 14) continue;
        for (let row = 0; row < 4; row++) {
          coverage[row] += coverage[row+1] + coverage[row+2] + coverage[row+3] + coverage[row+4];
        }
        scan(patch, first, 8, 8, 4*x, 4*y);
        if (work < 0 || countCells >= capacity) break outer;
      }
    }
    // Drop isolated fits. A vertex can only survive alongside multiple
    // independently enclosed cells. Compact this pass alone.
    const adjacent = tiles ? [-1, 1, -fineCols, fineCols, -fineCols-1, -fineCols+1, fineCols-1, fineCols+1] : neighbours;
    let end = startVertex;
    for (let i = 0; i < countCells; i++) {
      const k = queue[i];
      let near = 0;
      for (const delta of adjacent) if (tiles ? marks.has(k + delta) : filled[k + delta] === 2) near++;
      if (near < 3) continue;
      const start = end / 6;
      for (let t = startVertex + i * 24; t < startVertex + (i + 1) * 24; t++) vertices[end++] = vertices[t];
      indices.push(start,start+1,start+2,start,start+2,start+3);
    }
    vertices.length = end;
    if (indices.length > old) patches++;
  }
  return { vertices: Float32Array.from(vertices), indices: Uint32Array.from(indices), patches };
}

// Re-test a bounded window around the exposed empty component. Keep the
// original optical scale and 2px grid. Off-screen points can only
// constrain a plane. A short collar requires in-view measurements.
function extendLodBoundary(base, rim, outside, xyz, rgb, w, h, zoom, originX, originY) {
  const capture = {};
  const out = solveLodBoundary(base, rim, outside, xyz, rgb, w, h, zoom, originX, originY, capture);
  const grid = capture.grid;
  if (!grid) return out;
  grid.rim.x = rim.box[0];
  grid.rim.y = rim.box[1];
  grid.tree = outside?.tree;
  return growLodSector(grid, base, out) ?? out;
}

function solveLodBoundary(base, rim, outside, xyz, rgb, w, h, zoom, originX, originY, capture) {
  const tones = outside?.tones;
  if (!rim.box && rim.paint && tones) {
    const vertices = base.vertices.slice();
    rim.paint(tones, vertices);
    return { ...base, vertices };
  }
  const fringe = outside?.fringe;
  const tree = outside?.tree;
  if (tree) outside = outside.samples;
  if (!rim.box || !(outside instanceof Float64Array) || !outside.length ||
      outside.length > 3 * 16384 || outside.length % 3) return base;
  const [x, y, right, bottom] = rim.box, width = right - x, height = bottom - y;
  const cols = width / 2, allowed = new Uint8Array(cols * height / 2);
  let seed;
  for (const k of rim.cells) {
    const u = k % rim.cols * 2, v = Math.floor(k / rim.cols) * 2;
    if (u + 2 > w || v + 2 > h) continue;
    const i = (v - y) / 2 * cols + (u - x) / 2;
    allowed[i] = 1;
    if (seed === undefined) seed = i;
  }
  if (seed === undefined) return base;
  let count = 0;
  const local = new Float64Array(3 * 65000), shade = new Float32Array(local.length);
  for (let i = 0; i < xyz.length; i += 3) {
    if (xyz[i] < x || xyz[i] >= right || xyz[i+1] < y || xyz[i+1] >= bottom) continue;
    local[count] = xyz[i] - x;
    local[count+1] = xyz[i+1] - y;
    local[count+2] = xyz[i+2];
    shade[count] = rgb[i]; shade[count+1] = rgb[i+1]; shade[count+2] = rgb[i+2];
    count += 3;
  }
  if (count + outside.length > local.length) return base;
  const first = count / 3;
  for (let i = 0; i < outside.length; i += 3) {
    const u = outside[i], v = outside[i+1], d = outside[i+2];
    if (u >= 0 && u < w && v >= 0 && v < h) return base;
    local[count++] = u - x; local[count++] = v - y; local[count++] = d;
  }
  const scale = Math.min(w * .36, h * .60) * zoom;
  const crop = { capture, crop: true, limit: rim.cells.length, x, y, w, h, first, allowed, seed, inner: rim.inner };
  crop.tones = tones;
  crop.fringeStart = count / 3;
  if (fringe instanceof Float64Array && fringe.length % 3 === 0 && fringe.length <= 3 * 4096 &&
      outside.length + fringe.length + (tree?.length ?? 0) < 3 * 16384 && count + fringe.length <= local.length) {
    for (let i = 0; i < fringe.length; i += 3) {
      const u = fringe[i], v = fringe[i+1], d = fringe[i+2];
      if (u >= -8 && u < w + 8 && v >= -8 && v < h + 8 &&
          u >= x && u < right - 1 && v >= y && v < bottom - 1 && Math.abs(d) <= 2 &&
          (u < 0 || u >= w || v < 0 || v >= h)) {
        local[count++] = u - x; local[count++] = v - y; local[count++] = d;
      }
    }
  }
  const solve = (points = local) => inferLodSurfaces(points.subarray(0, count), shade.subarray(0, count), width, height,
    scale / Math.min(width * .36, height * .60), true, true, true, originX - crop.x, originY - crop.y,
    { rim: crop });
  let add = solve();
  if (crop.retry) {
    // A half-cell phase change may resolve boundary quantization. Keep
    // the same area cap, and emit only within the original empty cells.
    const mask = new Uint8Array(allowed.length);
    let sx = 0, sy = 0, total = 0, best = Infinity;
    for (let i = cols + 1; i < allowed.length; i++) {
      if (!allowed[i] || !(i % cols) || !allowed[i-1] || !allowed[i-cols] || !allowed[i-cols-1]) continue;
      mask[i] = 1; sx += i % cols; sy += Math.floor(i / cols); total++;
    }
    if (!total) return base;
    for (let i = 0; i < mask.length; i++) if (mask[i]) {
      const d = (i % cols - sx / total) ** 2 + (Math.floor(i / cols) - sy / total) ** 2;
      if (d < best) { best = d; crop.seed = i; }
    }
    crop.shift = 1; crop.x--; crop.y--; crop.allowed = mask;
    const shifted = capture.grid ? local.slice(0, count) : local;
    for (let i = 0; i < count; i += 3) { shifted[i]++; shifted[i+1]++; }
    add = solve(shifted);
    if (!crop.proof) return base;
  }
  if (!add.patches || add.indices.length > 6 * rim.cells.length ||
      base.indices.length + add.indices.length > 6 * 524288 ||
      base.vertices.length + add.vertices.length > 6 * 524288) return base;
  // Only the final sightline test can use additional measurements.
  // Never feed them into fitting, colour, winding or mesh emission.
  if (crop.backed && tree instanceof Float64Array && tree.length % 3 === 0 &&
      tree.length <= 3 * 2048 && outside.length + tree.length < 3 * 16384) {
    const extra = [];
    for (let i = 0; i < tree.length; i += 3) {
      const u = tree[i], v = tree[i+1], d = tree[i+2];
      if (u >= x && u < right && v >= y && v < bottom && Math.abs(d) <= 2 &&
          (u < 0 || u >= w || v < 0 || v >= h) && crop.backed(u, v, d)) extra.push(u, v, d);
    }
    if (extra.length) {
      const combined = new Float64Array(outside.length + extra.length);
      combined.set(outside); combined.set(extra, outside.length);
      outside = combined;
    }
  }
  // A sparse outer ring can jump over a straight slit. Check projections
  // of the actual off-screen observations back onto each exposed edge.
  // Any clear direction through the gap vetoes the estimate. This test
  // cannot turn an open contour into a closed one.
  const uncertain = [], channels = [];
  let incomplete = false;
  function hasExit(axis, sign, barriers) {
    const start = uncertain.length;
    const edge = sign < 0 ? 0 : axis ? h : w;
    const offset = axis ? x : y, span = axis ? width : height;
    let lo = Infinity, hi = -Infinity, nearest = Infinity;
    for (const k of rim.cells) {
      const px = k % rim.cols * 2 + 1, py = Math.floor(k / rim.cols) * 2 + 1;
      const u = axis ? py : px, v = axis ? px : py;
      nearest = Math.min(nearest, sign * (edge - u));
      lo = Math.min(lo, v - offset); hi = Math.max(hi, v - offset);
    }
    // On the second pass both clipped axes must actually meet the gap.
    if (nearest > (rim.inner ? 6 * rim.inner.spacing + 1 : 1)) return !!barriers;
    let used = 0;
    const coords = new Float64Array(outside.length / 3 * 2), masked = [];
    for (let i = 0; i < outside.length; i += 3) {
      const u = sign * (outside[i+axis] - edge), v = outside[i+1-axis] - offset;
      if (!(u >= 0 && u < 129 && v >= 0 && v < span && Math.abs(outside[i+2]) <= 2)) continue;
      // Across slopes in [-1, 1], this sample projects into [v-u, v+u].
      // Allow four search bins, one preceding bin and half-bin rounding.
      if (v + u < lo - 3 || v - u > hi + 3) continue;
      if (crop.occluder?.(outside[i], outside[i+1], outside[i+2])) {
        masked.push(u, v);
        continue;
      }
      coords[used++] = u;
      coords[used++] = v;
    }
    // Half-pixel bins with padding for 129 pixels of overhang. The
    // maximum slope error projects to at most about half a pixel.
    const bins = new Uint8Array(2 * span + 544);
    if (crop.recheck && masked.length) return true;
    const bounds = crop.recheck || barriers ? new Float64Array(4 * bins.length) : null;
    // The original pass still rejects the whole patch. In a corner,
    // record bounded openings for an independent in-view fit. Open ends,
    // wide gaps and an exhausted line budget still reject the retry.
    function block(lo, hi, slope) {
      if (!barriers || barriers.length >= 64) return true;
      const norm = Math.hypot(1, slope);
      if (hi - lo > 6 * norm) return true;
      barriers.push({ a: (axis ? 1 : -sign*slope)/norm, b: (axis ? -sign*slope : 1)/norm,
        c: ((lo + hi)/2 - sign*slope*(edge - (axis ? y : x)))/norm,
        radius: (hi - lo)/(2*norm) + 2 });
      return false;
    }
    // Half-pixel rounding can hide a three-pixel opening. Revisit only
    // near misses between occupied bins, using actual projected positions.
    // Bound this optional veto even for comb-like input.
    let budget = bounds || masked.length ? 0 : 500000;
    function channel(mid, slope, width) {
      budget -= used / 2;
      let left = -Infinity, right = Infinity;
      for (let i = 0; i < used; i += 2) {
        const p = coords[i+1] - slope * coords[i];
        if (p < mid) left = Math.max(left, p);
        else right = Math.min(right, p);
        if (right - left < width) return false;
      }
      // Require two banks with overlapping longitudinal extent. Repeated
      // scan lines leave an empty strip immediately behind either bank.
      mid = (left + right) / 2;
      let a = Infinity, b = -Infinity, c = Infinity, d = -Infinity;
      let near = 0, far = 0, sides = 0;
      for (let i = 0; i < used; i += 2) {
        const u = coords[i], delta = coords[i+1] - slope * u - mid;
        if (Math.abs(delta) < width) {
          if (delta < 0) { a = Math.min(a, u); b = Math.max(b, u); near++; }
          else { c = Math.min(c, u); d = Math.max(d, u); far++; }
        } else if (Math.abs(delta) < 1.5 * width) sides |= delta < 0 ? 1 : 2;
      }
      const overlap = Math.min(b, d) - Math.max(a, c);
      if (near < 3 || far < 3 || sides !== 3 || overlap < width ||
          2 * overlap < Math.max(b, d) - Math.min(a, c)) return false;
      if (!crop.refitBanks || channels.length >= 8) return true;
      const ray = { axis, edge: edge - (axis ? y : x), slope: sign * slope,
        center: mid, norm: width / 3 };
      for (const q of channels) {
        if (q.axis !== axis || q.edge !== ray.edge ||
            Math.abs(q.center - ray.center) + 128 * Math.abs(q.slope - ray.slope) > 6) return true;
      }
      channels.push(ray);
      return false;
    }
    for (let j = -128; j <= 128; j++) {
      bins.fill(0);
      const slope = j / 128;
      // Both values count for the original veto. Any ordinary return
      // overwrites a foreground-only bin, including a sheet behind it.
      for (let i = 0; i < masked.length; i += 2) {
        bins[272 + Math.round(2 * (masked[i+1] - slope * masked[i]))] = 2;
      }
      for (let i = 0; i < used; i += 2) {
        // The padded bin is non-negative. Adding the offset can round a
        // value just below a half-integer up to the next bin. Compare
        // against its exact boundary to match Math.round even there.
        const p = 2 * (coords[i+1] - slope * coords[i]);
        const bin = (272.5 + p) | 0;
        const slot = p < bin - 272.5 ? bin - 1 : bin;
        if (bounds) {
          const k = 4 * slot;
          if (!bins[slot] || p < bounds[k]) { bounds[k] = p; bounds[k+1] = coords[i]; }
          if (!bins[slot] || p > bounds[k+2]) { bounds[k+2] = p; bounds[k+3] = coords[i]; }
        }
        bins[slot] = 1;
      }
      if (bounds) {
        // In a rechecked crop also reject any possible 3px passage
        // between trial slopes. In half-pixel units two neighbouring
        // projections can separate by at most |du| / 128 at half a step.
        const width = 6 * Math.hypot(1, Math.max(0, Math.abs(slope) - 1/256));
        let last = -1;
        for (let i = 272 + 2*lo - 6; i <= 272 + 2*hi + 6; i++) {
          if (!bins[i]) continue;
          const k = 4 * i;
          if (last < 0) {
            if (bounds[k] + bounds[k+1]/128 - 2*lo >= width/2) return true;
          } else if (bounds[k] - bounds[last] + Math.abs(bounds[k+1] - bounds[last+1])/128 >= width &&
                     block(bounds[last]/2, bounds[k]/2, slope)) return true;
          last = k + 2;
        }
        if (last < 0 || 2*hi - bounds[last] + bounds[last+1]/128 >= width/2) return true;
      }
      const diameter = 3 * Math.hypot(1, slope), r = Math.floor(diameter);
      let empty = 0, longest = 0, second = 0, passage = 0;
      for (let i = 272 + 2 * lo - r; i <= 272 + 2 * hi + r; i++) {
        if (crop.regular && bins[i] && empty > second && bins[i - empty - 1]) {
          second = Math.min(longest, empty);
          longest = Math.max(longest, empty);
        }
        if (empty >= 5 && bins[i] && budget >= used / 2 && empty + 2 > 2 * diameter &&
            bins[i - empty - 1] && channel((i - 272 - (empty + 1) / 2) / 2, slope, diameter)) return true;
        empty = bins[i] ? 0 : empty + 1;
        if (empty > 2 * r && (!barriers || i === 272 + 2 * hi + r || bins[i+1]) &&
            block((i - empty - 272)/2, (i + 1 - 272)/2, slope)) return true;
        if (!masked.length) continue;
        passage = bins[i] === 1 ? 0 : passage + 1;
        if (passage > 2 * r && (i === 272 + 2 * hi + r || bins[i+1] === 1)) {
          if (uncertain.length >= 128) return true;
          const margin = 1.25 + Math.abs(slope);
          const width = passage / Math.hypot(1, slope);
          uncertain.push({ width, axis, slope: sign * slope, edge: edge - (axis ? y : x),
            lo: (i + 1 - passage - 272) / 2 - margin, hi: (i - 272) / 2 + margin });
        }
      }
      // A single missing row may leave only a narrow corridor after
      // jitter. Repeated spaces between ordinary scan lines do not count.
      if (crop.regular && longest >= r && longest >= second + 2) return true;
    }
    if (budget < used / 2) incomplete = true;
    if (uncertain.length > start) {
      // For each passage use directions within one half-pixel bin of
      // the widest observed clearance. Oblique slices of the same slit
      // otherwise fan out across unrelated parts of the visible sheet.
      const cuts = uncertain.splice(start).sort((p, q) => p.lo - q.lo);
      for (let i = 0; i < cuts.length;) {
        let end = i, hi = cuts[i].hi, widest = cuts[i].width;
        while (end < cuts.length && cuts[end].lo <= hi) {
          hi = Math.max(hi, cuts[end].hi);
          widest = Math.max(widest, cuts[end++].width);
        }
        for (; i < end; i++) if (cuts[i].width >= widest - 1) uncertain.push(cuts[i]);
      }
    }
    return false;
  }
  let retry = (x < 0 && hasExit(0, -1)) || (right > w && hasExit(0, 1)) ||
    (y < 0 && hasExit(1, -1)) || (bottom > h && hasExit(1, 1));
  if (crop.localOnly) retry = true;
  // A recognized slit can leave neither bank large enough for the
  // full fit. Apply the same continuous corner test as for other exits.
  if (!retry && channels.length) {
    if (incomplete || uncertain.length) return base;
    const split = crop.refitBanks(channels, add);
    if (split) add = split;
    else retry = true;
  }
  if (retry) {
    if (!crop.refitBanks || uncertain.length ||
        !(x < 0 || right > w) || !(y < 0 || bottom > h)) return base;
    // Recompute all directions on both edges with the stricter continuous
    // clearance test, not just the first failed quantized sightline.
    const barriers = [];
    channels.length = 0;
    if ((x < 0 && hasExit(0, -1, barriers)) || (right > w && hasExit(0, 1, barriers)) ||
        (y < 0 && hasExit(1, -1, barriers)) || (bottom > h && hasExit(1, 1, barriers))) return base;
    add = crop.refitBanks(barriers, add, true);
    if (!add) return base;
  }
  // Remove only cells intersected by an unsupported line. Each emitted
  // quad covers 2 x 2 pixels. The margin includes its projected half-width
  // and one quarter pixel for the rounding of the support bins.
  if (uncertain.length) {
    let kept = 0;
    cells: for (let i = 0; i < add.indices.length; i += 6) {
      const k = 6 * add.indices[i], u = add.vertices[k] + 1, v = add.vertices[k+1] + 1;
      for (const q of uncertain) {
        const t = (q.axis ? u : v) - q.slope * ((q.axis ? v : u) - q.edge);
        if (t >= q.lo && t <= q.hi) continue cells;
      }
      add.indices.copyWithin(kept, i, i + 6);
      kept += 6;
    }
    if (!kept) return base;
    add.indices = add.indices.subarray(0, kept);
  }
  for (let i = 0; i < add.vertices.length; i += 6) {
    add.vertices[i] += crop.x; add.vertices[i+1] += crop.y;
  }
  const vertices = new Float32Array(base.vertices.length + add.vertices.length);
  const indices = new Uint32Array(base.indices.length + add.indices.length);
  vertices.set(base.vertices); vertices.set(add.vertices, base.vertices.length);
  indices.set(base.indices);
  for (let i = 0; i < add.indices.length; i++) indices[base.indices.length+i] = add.indices[i] + base.vertices.length / 6;
  return { vertices, indices, patches: base.patches + add.patches };
}

// A last, bounded attempt on one exposed corner. The inputs come from the
// same projection only. Never edit the result of the ordinary pass in place.
function growLodSector(g, base, out) {
  const { cols, rows, blocked, sample, pitch, xyz, scale, z, measured, allowed, start, visited,
    encloses, rim, count, left, right, top, bottom, queue, hull } = g;
  const n0 = (out.indices.length - base.indices.length) / 6;
  const size = cols * rows, width = 2 * cols, height = 2 * rows;
  const { x: x0, y: y0, w, h, first } = rim;
  const dx = x0 < 0 ? -1 : x0 + width > w ? 1 : 0;
  const dy = y0 < 0 ? -1 : y0 + height > h ? 1 : 0;
  if (!dx || !dy || rim.inner || !left || !top || right >= cols - 1 || bottom >= rows - 1 ||
    count > 7000 + right - left + bottom - top + 2 || rim.limit > 7000 || rim.limit < 1750 ||
    n0 >= .2 * rim.limit || Math.max(right - left, bottom - top) > 192 || Math.min(right - left, bottom - top) < 12)
    return;

  // The larger flood can be ineligible for whole-rim inference. Its
  // actual, closed silhouette is still useful for a much smaller piece.
  // Only the original in-view empty cells are candidates. The one-fifth
  // cap includes any bank already accepted by the ordinary branch.
  const cells = [], sides = new Uint32Array(2);
  const cx = left + right + 1, cy = top + bottom + 1, rx = right - left + 1, ry = bottom - top + 1;
  const sx = dx < 0 ? -x0 : w - x0, sy = dy < 0 ? -y0 : h - y0;
  for (let j = 0; j < count; j++) {
    const k = queue[j];
    if (!allowed[k]) continue;
    cells.push(k);
    if (Math.abs(2 * (k % cols) + 1 - sx) <= 2)
      sides[0]++;
    if (Math.abs(2 * Math.floor(k / cols) + 1 - sy) <= 2)
      sides[1]++;
  }
  if (cells.length < .85 * rim.limit || !sides[0] || !sides[1]) return;

  // Actual observations on the surrounding six-cell band.
  const ring = [], marks = new Uint8Array(size);
  const neighbours = [-1, 1, -cols, cols, 1 - cols, 1 + cols, -1 - cols, -1 + cols];
  let begin = 0, end = count, total = 0, sq = 0;
  for (let pass = 0; pass < 6; pass++) {
    const limit = end;
    for (; begin < limit; begin++)
      for (const delta of neighbours) {
        const k = queue[begin] + delta;
        if (blocked[k] !== 1 || marks[k]) continue;
        marks[k] = 1;
        queue[end++] = k;
        if (pitch[k]) {
          ring.push(sample[k]);
          total += pitch[k];
          sq += pitch[k] ** 2;
        }
      }
  }
  const m = ring.length, spacing = total / m;
  if (m < 192 || m > 1300 || !(spacing >= 2.5 && spacing <= 5) || sq / m - spacing ** 2 < (.30 * spacing) ** 2) return;
  const tol = Math.min(1.2 * spacing, .025 * Math.max(rx, ry));
  const visible = i => i < first && xyz[i * 3] + x0 >= 0 && xyz[i * 3] + x0 < w && xyz[i * 3 + 1] + y0 >= 0 && xyz[i * 3 + 1] + y0 < h;
  const err = (i, p) => z[i] - p.c - p.a * (xyz[3 * i] - cx) - p.b * (xyz[3 * i + 1] - cy);

  function plane(points) {
    let x = 0, y = 0, d = 0;
    for (const i of points) {
      x += xyz[3 * i];
      y += xyz[3 * i + 1];
      d += z[i];
    }
    x /= points.length;
    y /= points.length;
    d /= points.length;
    let xx = 0, yy = 0, xy = 0, xz = 0, yz = 0;
    for (const i of points) {
      const u = xyz[3 * i] - x, v = xyz[3 * i + 1] - y, q = z[i] - d;
      xx += u * u;
      yy += v * v;
      xy += u * v;
      xz += u * q;
      yz += v * q;
    }
    const det = xx * yy - xy * xy;
    if (!(det > .01 * xx * yy)) return;
    const a = (xz * yy - yz * xy) / det, b = (yz * xx - xz * xy) / det;
    if (a * a + b * b > 1) return;
    return { a, b, c: d - a * (x - cx) - b * (y - cy) };
  }

  // A deterministic consensus seed followed by independent local fits.
  // Do not interpolate from this first fit.
  let seed = 13, main, best = 0;
  const pick = () => ring[Math.floor(((seed = Math.imul(seed, 1664525) + 1013904223) >>> 0) * m / 4294967296)];
  for (let it = 0; it < 384; it++) {
    const candidate = plane([pick(), pick(), pick()]);
    if (!candidate) continue;
    let score = 0;
    for (const i of ring) {
      const d = err(i, candidate) / tol;
      if (Math.abs(d) < 1)
        score += 1 - d * d;
    }
    if (score > best) {
      best = score;
      main = candidate;
    }
  }
  if (!(best >= .30 * m)) return;
  for (let j = 0; j < 3; j++) {
    main = plane(ring.filter(i => Math.abs(err(i, main)) <= tol));
    if (!main) return;
  }
  const points = [], other = [], outside = [];
  let near = 0, noise = 0;
  const sides12 = new Uint16Array(12);
  for (const i of ring) {
    const d = err(i, main);
    if (Math.abs(d) <= tol) {
      points.push(i);
      noise += d * d;
      const x = (xyz[3 * i] - cx) / rx, y = (xyz[3 * i + 1] - cy) / ry;
      sides12[Math.floor(6 + Math.atan2(y, x) * 6 / Math.PI) % 12]++;
    }
    else {
      if (visible(i))
        other.push(i);
      if (Math.abs(d) < 5 * tol) near++;
    }
  }
  if (points.length < .30 * m || points.length > .8 * m || noise > points.length * (.37 * tol) ** 2 ||
    other.length < 32 || near > .01 * m || sides12.filter(x => x >= 2).length < 9)
    return;

  // A sub-threshold rim requires the existing independent half-grid proof
  // and an already accepted bank. Never bootstrap a weak rim on its own.
  if (points.length < .36 * m && !(rim.reference && rim.proof && n0 > 0)) return;

  // Require winding of measured returns. When the margin is sparse,
  // demand separate cycles on the two 4px checkerboard halves.
  const full = [];
  for (let k = 0; k < size; k++)
    if (pitch[k]) {
      const i = sample[k];
      full.push(i);
      visited[k] = -1;
      if (i >= first && Math.abs(err(i, main)) <= tol)
        outside.push(pitch[k]);
    }
  if (outside.length < 48) return;
  outside.sort((a, b) => a - b);
  const med = outside[outside.length >> 1];
  if (med < 3) return;
  rim.link = Math.min(9, 2.5 * med);
  const n = xyz.length / 3, step = 2, stamp = -1, all = full, padCells = Math.ceil(20 * spacing / step), edgeLimit = Math.min(3.8, 1.75 * spacing);
  const { a, b, c } = main;
  const nz = 1 + .22 * (c + a * (g.ox - cx) + b * (g.oy - cy)) / scale;
  if (a * a + b * b > 4 * nz * nz) return;

  function measuredCycle(parity) {
    if (measured >= n || !rim?.crop || rim.inner) return false;
    const old = all.length, touched = [];
    for (let i = measured; i < n; i++) {
      const x = xyz[3 * i], y = xyz[3 * i + 1], d = xyz[3 * i + 2];
      // Require independent closures on opposite colours of the 4px
      // sample grid. A lone observation cannot seal a real opening.
      if (((Math.floor((x + rim.x) / 4) + Math.floor((y + rim.y) / 4)) & 1) !== parity) continue;
      const col = Math.floor(x / step), row = Math.floor(y / step), k = row * cols + col;
      if (sample[k] >= 0 || col < left - padCells || col > right + padCells || row < top - padCells || row > bottom + padCells) continue;
      z[i] = scale * d / (1 - .22 * d);
      if (Math.abs(z[i] - c - a * (x - cx) - b * (y - cy)) > .5 * tol) continue;
      let first = Infinity, second = Infinity;
      for (let v = Math.max(0, row - 4); v <= Math.min(rows - 1, row + 4); v++) {
        for (let u = Math.max(0, col - 4); u <= Math.min(cols - 1, col + 4); u++) {
          const p = v * cols + u, j = sample[p];
          if (visited[p] !== stamp || j < rim.first || j >= measured || !pitch[p]) continue;
          const dx = xyz[3 * j] - x, dy = xyz[3 * j + 1] - y, dd = dx * dx + dy * dy;
          if (dd > rim.link ** 2 || (z[j] - z[i]) ** 2 > 4 * dd ||
            Math.abs(z[j] - c - a * (x + dx - cx) - b * (y + dy - cy)) > tol)
            continue;
          if (dd < first) {
            second = first;
            first = dd;
          }
          else if (dd < second)
            second = dd;
        }
      }
      if (second > 16 * step * step) continue;
      touched.push([k, visited[k]]);
      sample[k] = i;
      pitch[k] = Math.sqrt(second);
      visited[k] = stamp;
      all.push(i);
    }
    const ok = all.length > old && encloses(start, all, spacing, stamp, edgeLimit);
    for (const [k, tag] of touched) {
      sample[k] = -1;
      pitch[k] = 0;
      visited[k] = tag;
    }
    all.length = old;
    return ok;
  }
  if (!encloses(start, full, spacing, -1, edgeLimit) && !(measuredCycle(0) && measuredCycle(1))) return;

  // An isolated tip can invalidate the entire silhouette. Only include it
  // among the separating obstacles when it belongs to a measured cluster.
  let tips = 0;
  for (let j = 0; j < count; j++) {
    const i = sample[queue[j]];
    if (i < 0 || Math.abs(err(i, main)) <= tol) continue;
    if (++tips > 1 || !visible(i) || err(i, main) <= 5 * tol) return;
    let links = 0;
    for (const j of other) {
      if (err(j, main) <= 5 * tol || Math.abs(z[i] - z[j]) > 2 * tol) continue;
      const dd = (xyz[3 * i] - xyz[3 * j]) ** 2 + (xyz[3 * i + 1] - xyz[3 * j + 1]) ** 2;
      if (dd <= (4 * spacing) ** 2 && (z[i] - z[j]) ** 2 <= dd) links++;
    }
    if (links < 3) return;
    other.push(i);
  }

  // Put every visible competing depth beyond a separating line,
  // including the linked tip when it fell inside the eroded core.
  let votes = 0, wall;
  // Break a tied vote by Fisher separation along the wall normal. Use
  // only the same visible voters and competing returns. The score never
  // admits an extra voter or changes the clearance used to count one.
  function separation(u, v, edge) {
    let a = 0, aa = 0, b = 0, bb = 0;
    for (const i of points) {
      if (!visible(i)) continue;
      const q = u * xyz[3 * i] + v * xyz[3 * i + 1];
      if (q <= edge + 3 * spacing) continue;
      const d = q - edge;
      a += d;
      aa += d * d;
    }
    for (const i of other) {
      const d = u * xyz[3 * i] + v * xyz[3 * i + 1] - edge;
      b += d;
      bb += d * d;
    }
    a /= votes;
    b /= other.length;
    const variance = aa / votes - a * a + bb / other.length - b * b;
    return (a - b) ** 2 / Math.max(variance, spacing * spacing);
  }

  for (let j = 0; j < 32; j++) {
    const u = Math.cos(j * Math.PI / 16), v = Math.sin(j * Math.PI / 16);
    let edge = -Infinity, tally = 0;
    for (const i of other)
      edge = Math.max(edge, u * xyz[3 * i] + v * xyz[3 * i + 1]);
    for (const i of points)
      if (visible(i) && u * xyz[3 * i] + v * xyz[3 * i + 1] > edge + 3 * spacing) tally++;
    if (tally > votes || (tally === votes && tally >= 96 &&
      separation(u, v, edge) > separation(wall.u, wall.v, wall.edge))) {
      votes = tally;
      wall = { u, v, edge };
    }
  }
  if (votes < 96) return;
  const clear = (x, y) => x * wall.u + y * wall.v - wall.edge;

  // A cell that also contains a contrary depth may not anchor the hull.
  const mixedCells = new Uint8Array(size);
  const cell = i => Math.floor(xyz[3 * i + 1] / 2) * cols + Math.floor(xyz[3 * i] / 2);
  for (let i = 0; i < measured; i++) {
    const k = cell(i);
    if (sample[k] >= 0 && Math.abs(z[i] - z[sample[k]]) > tol)
      mixedCells[k] = 1;
  }
  const bank = points.filter(i => !mixedCells[cell(i)] && clear(xyz[3 * i], xyz[3 * i + 1]) > 2.5 * spacing && Math.abs(err(i, main)) <= .8 * tol);
  const color = bank.filter(visible);
  // Dense banks must also fit the existing work budget. Charge actual
  // slot and corner counts below, keeping every observation in the fit.
  if (color.length < 96 || bank.length - color.length < 24 || bank.length * cells.length > g.work) return;
  const parity = i => (Math.floor(xyz[3 * i] / 2) + Math.floor(xyz[3 * i + 1] / 2)) & 1;
  const checks = [];
  for (const group of [bank, bank.filter(parity), bank.filter(i => !parity(i))]) {
    if (group.length < 64 || group.filter(i => !visible(i)).length < 8) return;
    const p = plane(group);
    if (!p) return;
    const normal = 1 + .22 * (p.c + p.a * (g.ox - cx) + p.b * (g.oy - cy)) / scale;
    if (p.a * p.a + p.b * p.b > 4 * normal * normal) return;
    let noise = 0;
    for (const i of bank) {
      const d = err(i, p);
      if (Math.abs(d) > tol) return;
      noise += d * d;
    }
    if (noise > bank.length * (.37 * tol) ** 2) return;
    checks.push({ p, border: hull(group) });
  }

  // Each accepted corner must lie in all three measured hulls and
  // satisfy all depth checks. A failed corner affects only its own cells.
  const valid = new Uint8Array(size);

  function inside(k) {
    if (valid[k]) return valid[k] === 1;
    valid[k] = 2;
    const x = k % cols * 2, y = Math.floor(k / cols) * 2;
    if (clear(x, y) < 3 * spacing) return false;
    let lo = main.c + main.a * (x - cx) + main.b * (y - cy), hi = lo;
    for (const { p, border } of checks) {
      const d = p.c + p.a * (x - cx) + p.b * (y - cy);
      lo = Math.min(lo, d);
      hi = Math.max(hi, d);
      let j = border.at(-1);
      for (const i of border) {
        const u = xyz[3 * j], v = xyz[3 * j + 1];
        if ((xyz[3 * i] - u) * (y - v) < (xyz[3 * i + 1] - v) * (x - u)) return false;
        j = i;
      }
    }
    if (hi - lo > .4 * tol) return false;
    valid[k] = 1;
    return true;
  }
  const veto = new Uint8Array(size), reject = new Uint8Array(size);
  for (let i = 0; i < measured; i++) {
    const x = xyz[3 * i], y = xyz[3 * i + 1], k = Math.floor(y / 2) * cols + Math.floor(x / 2);
    if (!(x >= 0 && x < width && y >= 0 && y < height && Math.abs(xyz[3 * i + 2]) <= 2)) continue;
    // A same-layer return without pitch still owns its screen cell.
    if (i < first)
      veto[k] = 1;
    const mixed = sample[k] >= 0 && Math.abs(z[i] - z[sample[k]]) > tol;
    if (mixed || checks.some(g => Math.abs(err(i, g.p)) > tol)) {
      reject[k] = mixed ? 2 : Math.max(reject[k], 1);
      if (!allowed[k] && clear(x, y) < spacing) continue;
      const r = Math.ceil(spacing) + 1;
      for (let b = -r; b <= r; b++)
        for (let a = -r; a <= r; a++)
          veto[k + b * cols + a] = 1;
    }
  }
  for (let j = base.indices.length; j < out.indices.length; j += 6) {
    const t = out.indices[j] * 6, k = Math.floor((out.vertices[t] - x0) / 2) + Math.floor((out.vertices[t + 1] - y0) / 2) * cols;
    veto[k] = 1;
    if ((out.vertices[t] - x0) % 2 || (out.vertices[t + 1] - y0) % 2)
      veto[k + 1] = veto[k + cols] = veto[k + cols + 1] = 1;
  }
  const slots = cells.filter(k => !veto[k] && inside(k) && inside(k + 1) && inside(k + cols) && inside(k + cols + 1));
  if (slots.length < 64) return;

  // A slit across the outer observations can run exactly through the
  // viewport border. Project it inward as a local exclusion, never as
  // support. Cover all slopes between adjacent samples as well.
  let work = g.work - 6 * size - 20 * measured - 384 * m, barriers = 0;
  // Both borders use the same scratch space. Only the first "used"
  // entries belong to the current direction. No state survives this call.
  const outsideCount = measured - first;
  if (outsideCount < 48) return;
  // An apparent slit on the outside strip may be a sampling gap.
  // An indexed return can contradict it only if nearby ordinary samples
  // support the same plane. Never fit, colour, close a contour or seed
  // growth with the extra records. Retain the ordinary solution first.
  const backed = [], reserve = [];
  const tree = g.tree;
  let charge = 0;
  if (tree instanceof Float64Array && tree.length % 3 === 0 && tree.length <= 3 * 2048 &&
      tree.length / 3 + outsideCount < 16384 && tree.length / 3 * 84 < work) {
    charge += tree.length / 3 * 84;
    // Only unambiguous bins are eligible. Two observations in one bin
    // cannot jointly settle a disputed depth, even if one matches the fit.
    const ambiguous = new Uint8Array(size);
    for (let j = 0; j < tree.length; j += 3) {
      const x = tree[j] - x0, y = tree[j + 1] - y0;
      if (x >= 0 && x < width && y >= 0 && y < height) {
        const k = Math.floor(y / 2) * cols + Math.floor(x / 2);
        ambiguous[k] = 1 + (ambiguous[k] > 0);
      }
    }
    for (let j = 0; j < tree.length; j += 3) {
      const u = tree[j], v = tree[j + 1], d = tree[j + 2];
      const x = u - x0, y = v - y0;
      if (!(x >= 0 && x < width && y >= 0 && y < height && Math.abs(d) <= 2 &&
          (u < 0 || v < 0 || u >= w || v >= h) && clear(x, y) > 0)) continue;
      const k = Math.floor(y / 2) * cols + Math.floor(x / 2);
      if (ambiguous[k] !== 1 || reject[k] || mixedCells[k]) continue;
      const t = scale * d / (1 - .22 * d);
      let residual = Math.abs(t - main.c - main.a * (x - cx) - main.b * (y - cy));
      for (const { p } of checks)
        residual = Math.max(residual, Math.abs(t - p.c - p.a * (x - cx) - p.b * (y - cy)));
      if (residual > .8 * tol) continue;
      const col = Math.floor(x / 2), row = Math.floor(y / 2);
      let links = 0, ax = 0, ay = 0, nearest = Infinity, conflict = false;
      for (let r = Math.max(0, row - 4); r <= Math.min(rows - 1, row + 4); r++) {
        for (let c = Math.max(0, col - 4); c <= Math.min(cols - 1, col + 4); c++) {
          const k = r * cols + c, i = sample[k];
          if (i < first || i >= measured) continue;
          const du = xyz[3 * i] - x, dv = xyz[3 * i + 1] - y, dd = du * du + dv * dv;
          if (dd > 64) continue;
          if (!dd || reject[k] || mixedCells[k] || Math.abs(err(i, main)) > tol ||
              (z[i] - t) ** 2 > 5 * dd) {
            conflict = true;
            break;
          }
          if (!pitch[k]) continue;
          const distance = Math.sqrt(dd);
          ax += du / distance;
          ay += dv / distance;
          nearest = Math.min(nearest, distance);
          links++;
        }
        if (conflict) break;
      }
      if (!conflict && links >= 3 && nearest <= 1.25 * spacing && ax * ax + ay * ay <= .5 * links * links)
        backed.push({ x, y, strict: residual <= .5 * tol && clear(x, y) > spacing });
    }
  }

  // Each witness must split the opening into two sub-threshold spans,
  // including the entire half-step on either side of the trial slope.
  // Two spatially separate witnesses must each do so on their own.
  function disproved(axis, edge, sign, slope, len, lo, hi, atLo, atHi) {
    if (backed.length < 2) return false;
    charge += backed.length;
    let nearest = Infinity, farthest = -Infinity;
    let strongMin = Infinity, strongMax = -Infinity;
    for (const p of backed) {
      const q = sign * ((axis ? p.y : p.x) - edge);
      if (!(q >= 0 && q < 129)) continue;
      const t = (axis ? p.x : p.y) - slope * q;
      if (!(hi < t && t < lo && lo - t + Math.abs(atLo - q) / 256 < 3 * len &&
          t - hi + Math.abs(atHi - q) / 256 < 3 * len)) continue;
      nearest = Math.min(nearest, q);
      farthest = Math.max(farthest, q);
      if (p.strict) {
        strongMin = Math.min(strongMin, q);
        strongMax = Math.max(strongMax, q);
      }
    }
    // Require disjoint 8px neighbourhoods, one with the tighter fit.
    return farthest - strongMin > 16 || strongMax - nearest > 16;
  }
  // edgeGaps appends at most two endpoints per projection bin.
  const transverse = new Float64Array(2 * 1024);
  const edgeX = new Float64Array(outsideCount), edgeY = new Float64Array(outsideCount);
  const edgeHead = new Int32Array(1024), edgeNext = new Int32Array(outsideCount);
  const edgeT = new Float64Array(outsideCount), edgeBounds = new Float64Array(2048);
  for (const axis of [0, 1]) {
    const sign = axis ? dy : dx, edge = axis ? sy : sx;
    let used = 0;
    for (let i = first; i < measured; i++) {
      const x = sign * (xyz[i * 3 + axis] - edge);
      if (x >= 0 && x < 129) {
        edgeX[used] = x;
        edgeY[used++] = xyz[i * 3 + 1 - axis];
      }
    }
    if (used < 48) return;
    work -= used * 257;
    if (work < 0) return;
    const low = 2 * (axis ? left : top), high = 2 * (axis ? right : bottom) + 2;
    for (let step = -128; step <= 128; step++) {
      const slope = step / 128, len = Math.hypot(1, Math.max(0, Math.abs(slope) - 1 / 256));
      const limit = edgeGaps(edgeX, edgeY, used, slope, low - 2, high + 2, len,
        edgeHead, edgeNext, edgeT, edgeBounds, transverse);
      for (let i = 0; i < limit; i += 2) {
        const lo = edgeBounds[i], hi = edgeBounds[i + 1];
        if (++barriers > 160 || lo - hi > 6 * len) return;
        const center = (lo + hi) / 2;
        let vote = 0;
        for (const j of color)
          vote += Math.sign(xyz[3 * j + 1 - axis] - sign * slope * (xyz[3 * j + axis] - edge) - center);
        if (!vote) return;
        const dir = Math.sign(vote), margin = (lo - hi) / 2 + 5 * Math.hypot(1, slope);
        work -= slots.length;
        if (work < 0) return;
        const sealed = charge < work &&
          disproved(axis, edge, sign, slope, len, lo, hi, transverse[i], transverse[i + 1]);
        if (reserve.length) {
          charge += reserve.length;
          if (charge >= work) reserve.length = 0;
          let n = 0;
          for (const k of reserve) {
            const x = k % cols * 2 + 1, y = Math.floor(k / cols) * 2 + 1;
            const t = (axis ? x : y) - sign * slope * ((axis ? y : x) - edge);
            const protect = sealed ? (lo - hi) / 2 + 1 + Math.abs(slope) +
              (Math.abs((axis ? y : x) - edge) + 130) / 256 : margin;
            if (dir * (t - center) > protect) reserve[n++] = k;
          }
          reserve.length = n;
        }
        let used = 0;
        for (const k of slots) {
          const x = k % cols * 2 + 1, y = Math.floor(k / cols) * 2 + 1;
          const t = (axis ? x : y) - sign * slope * ((axis ? y : x) - edge);
          if (dir * (t - center) > margin)
            slots[used++] = k;
          // Even a contradicted gap keeps an untouched corridor. The
          // projected cell radius and half a slope step cover its entire
          // footprint at every possible continuation from the strip.
          else if (sealed && dir * (t - center) > (lo - hi) / 2 + 1 + Math.abs(slope) +
              (Math.abs((axis ? y : x) - edge) + 130) / 256) reserve.push(k);
        }
        if (used < 64) return;
        slots.length = used;
      }
    }
  }

  // Check the continuation using two independently estimated normal
  // slopes on the best-supported edge. Additional witnesses may rule
  // out a slit, but they never change the hull, depth, or colour.
  let axis = 1;

  function depth(i, axis) {
    return axis ? dy * (xyz[3 * i + 1] - sy) : dx * (xyz[3 * i] - sx);
  }
  if (bank.filter(i => depth(i, 0) > 0).length > bank.filter(i => depth(i, 1) > 0).length)
    axis = 0;
  const groups = [[], []], witnesses = [];
  for (const i of full) {
    const k = Math.floor(xyz[3 * i + 1] / 2) * cols + Math.floor(xyz[3 * i] / 2);
    if (reject[k] === 2) continue;
    const t = depth(i, axis);
    if (i >= first && t >= 8 * spacing && t <= 32 * spacing && Math.abs(err(i, main)) < .2 * t)
      groups[parity(i)].push(err(i, main) / t);
    if (!reject[k])
      witnesses.push(i);
  }
  if (groups.some(g => g.length < 64 || g.length > 1800)) return;
  const bends = groups.map(g => g.sort((a, b) => a - b)[g.length >> 1]);
  if (Math.abs(bends[0] - bends[1]) * 32 * spacing > .4 * tol) return;
  const cover = new Uint32Array(8);
  for (const i of full)
    if (i >= first) {
      const t = depth(i, axis), k = Math.floor(xyz[3 * i + 1] / 2) * cols + Math.floor(xyz[3 * i] / 2);
      if (t < 0 || t >= 32 * spacing || reject[k] === 2 || !bends.every(s => Math.abs(err(i, main) - s * t) <= .65 * tol)) continue;
      cover[2 * Math.floor(t / (8 * spacing)) + parity(i)]++;
      if (reject[k])
        witnesses.push(i);
    }
  if (cover.some(x => x < 12)) return;
  if (!bank.every(i => !reject[Math.floor(xyz[3 * i + 1] / 2) * cols + Math.floor(xyz[3 * i] / 2)])) return;
  // The projected diameter bounds angular drift. A 1.5px bin cannot
  // conceal a 3px gap, even halfway between angles. Test neighbouring
  // occupied bins and remove only the cells intersecting possible gaps.
  const steps = 1024, half = Math.PI / (2 * steps), diameter = Math.hypot(width, height), pad = half * diameter;
  const bins = 2 * Math.ceil(diameter / 1.5) + 4;
  work -= steps * (bins + witnesses.length);
  if (work < 0 || pad + 1.5 >= 3) return;
  // Reuse the edge buffers when large enough. The head length sets
  // the bin origin, and px.length must be the exact witness count.
  const head = bins > edgeHead.length ? new Int32Array(bins) : edgeHead.subarray(0, bins);
  const gaps = 2 * bins > edgeBounds.length ? new Float64Array(2 * bins) : edgeBounds;
  const next = witnesses.length > outsideCount ? new Int32Array(witnesses.length) : edgeNext;
  const t = witnesses.length > outsideCount ? new Float64Array(witnesses.length) : edgeT;
  // Even the first bounding box contains all subsequent subsets. Skip
  // disjoint strips only after charging for every cell, as before.
  let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
  for (const k of slots) {
    const x = k % cols * 2 + 1, y = Math.floor(k / cols) * 2 + 1;
    xMin = Math.min(xMin, x);
    xMax = Math.max(xMax, x);
    yMin = Math.min(yMin, y);
    yMax = Math.max(yMax, y);
  }
  const px = witnesses.length > outsideCount ? new Float64Array(witnesses.length) : edgeX.subarray(0, witnesses.length);
  const py = witnesses.length > outsideCount ? new Float64Array(witnesses.length) : edgeY.subarray(0, witnesses.length);
  for (let i = 0; i < witnesses.length; i++) {
    px[i] = xyz[3 * witnesses[i]];
    py[i] = xyz[3 * witnesses[i] + 1];
  }
  for (let j = 0; j < steps; j++) {
    const u = Math.cos(j * Math.PI / steps), v = Math.sin(j * Math.PI / steps);
    const min = (u > 0 ? left : right + 1) * 2 * u + v * 2 * top - pad, max = (u > 0 ? right + 1 : left) * 2 * u + v * 2 * (bottom + 1) + pad;
    const limit = axisGaps(px, py, u, v, min, max, half, pad, head, next, t, gaps);
    const margin = Math.abs(u) + Math.abs(v) + pad;
    const near = u * (u > 0 ? xMin : xMax) + v * yMin, far = u * (u > 0 ? xMax : xMin) + v * yMax;
    for (let k = 0; k < limit; k += 2) {
      work -= slots.length;
      if (work < 0) return;
      const lower = gaps[k + 1] - margin, upper = gaps[k] + margin;
      // Replay every possible through-channel against these cells too,
      // even when it misses the original bounding box entirely.
      if (reserve.length) {
        charge += reserve.length;
        if (charge >= work) reserve.length = 0;
        let n = 0;
        for (const i of reserve) {
          const d = u * (i % cols * 2 + 1) + v * (Math.floor(i / cols) * 2 + 1);
          if (d < lower || d > upper) reserve[n++] = i;
        }
        reserve.length = n;
      }
      if (far < lower || near > upper) continue;
      let n = 0;
      for (const i of slots) {
        const d = u * (i % cols * 2 + 1) + v * (Math.floor(i / cols) * 2 + 1);
        if (d < lower || d > upper) slots[n++] = i;
      }
      if (n < 64) return;
      slots.length = n;
    }
  }

  // Prefer the cells with nearby observed support. A certified region
  // cannot claim the whole cavity: include the surviving bank in the cap.
  const capacity = Math.floor(cells.length / 5) - n0;
  if (capacity < 32) return;
  work -= slots.length * bank.length;
  if (work < 0) return;
  const cost = new Uint16Array(size).fill(65535);
  const order = new Uint8Array(size);
  const levels = Array.from({ length: 256 }, () => []);
  // For each eight-cell tile, screen out points farther from every
  // cell than some other point. Count visible supporters inside the
  // whole tile once. Only the circular boundary needs per-cell tests.
  const stride = Math.ceil(cols / 8), tiles = new Int32Array(stride * Math.ceil(rows / 8)).fill(-1);
  const link = new Int32Array(slots.length);
  for (let j = 0; j < slots.length; j++) {
    const k = slots[j], b = ((k % cols) >> 3) + (Math.floor(k / cols) >> 3) * stride;
    link[j] = tiles[b];
    tiles[b] = j;
  }
  const radius2 = (24 * spacing - 2) ** 2;
  const lower = new Float64Array(bank.length);
  const nearby = new Int32Array(bank.length), checksAtEdge = new Int32Array(bank.length);
  const seen = Uint8Array.from(bank, visible);
  for (let b = 0; b < tiles.length; b++) {
    if (tiles[b] < 0) continue;
    const x0 = 16 * (b % stride) + 1, x1 = x0 + 14;
    const y0 = 16 * Math.floor(b / stride) + 1, y1 = y0 + 14;
    // A cell with three visible neighbours must also have its nearest
    // point within this radius. Tighten that bound using farthest corners.
    let upper = radius2, inner = 0, fringe = 0;
    for (let j = 0; j < bank.length; j++) {
      const i = bank[j], x = xyz[3 * i], y = xyz[3 * i + 1];
      const min = Math.max(0, x0 - x, x - x1) ** 2 + Math.max(0, y0 - y, y - y1) ** 2;
      lower[j] = min;
      if (min >= radius2) continue;
      const max = Math.max(x1 - x, x - x0) ** 2 + Math.max(y1 - y, y - y0) ** 2;
      upper = Math.min(upper, max);
      if (!seen[j]) continue;
      if (max < radius2) inner++;
      else checksAtEdge[fringe++] = i;
    }
    if (inner + fringe < 3) continue;
    let n = 0;
    for (let j = 0; j < bank.length; j++)
      if (lower[j] <= upper) nearby[n++] = bank[j];
    for (let j = tiles[b]; j >= 0; j = link[j]) {
      const k = slots[j], x = k % cols * 2 + 1, y = Math.floor(k / cols) * 2 + 1;
      let near = inner;
      for (let a = 0; a < fringe && near < 3; a++) {
        const i = checksAtEdge[a];
        if ((x - xyz[3 * i]) ** 2 + (y - xyz[3 * i + 1]) ** 2 < radius2) near++;
      }
      if (near < 3) continue;
      let dist = Infinity;
      for (let a = 0; a < n; a++) {
        const i = nearby[a];
        dist = Math.min(dist, (x - xyz[3 * i]) ** 2 + (y - xyz[3 * i + 1]) ** 2);
      }
      cost[k] = Math.min(255, Math.floor(6 * Math.sqrt(dist) / spacing));
    }
  }

  // Grow each connected patch by increasing distance from a measured
  // seed. A slit divides the frontier; a far island needs its own seed.
  let selected = 0;
  for (const root of slots) {
    if (cost[root] === 65535 || order[root]) continue;
    let count = 1, seed = root;
    queue[0] = root;
    order[root] = 1;
    for (let i = 0; i < count; i++) {
      const k = queue[i];
      if (cost[k] < cost[seed])
        seed = k;
      for (let j = 0; j < 4; j++) {
        const q = k + neighbours[j];
        if (cost[q] < 65535 && !order[q]) {
          order[q] = 1;
          queue[count++] = q;
        }
      }
    }
    if (count < 32 || cost[seed] > 72) continue;
    levels[cost[seed]].push(seed);
    order[seed] = 2;
  }
  for (let level = 0; level < 256 && selected < capacity; level++) {
    const band = levels[level];
    for (let i = 0; i < band.length && selected < capacity; i++) {
      const k = band[i];
      slots[selected++] = k;
      order[k] = 3;
      for (let j = 0; j < 4; j++) {
        const q = k + neighbours[j];
        if (order[q] !== 1) continue;
        order[q] = 2;
        levels[Math.max(level, cost[q])].push(q);
      }
    }
  }
  if (selected < 32) return;

  // The budget can leave several disjoint islands. Retain just the
  // largest connected piece instead of scattered fragments at the far edge.
  let largest = 0;
  const keep = new Int32Array(selected);
  for (let i = 0; i < selected; i++) {
    const root = slots[i];
    if (order[root] !== 3) continue;
    queue[0] = root;
    order[root] = 4;
    let n = 1;
    for (let j = 0; j < n; j++)
      for (let d = 0; d < 4; d++) {
        const k = queue[j] + neighbours[d];
        if (order[k] === 3) {
          order[k] = 4;
          queue[n++] = k;
        }
      }
    if (n > largest) {
      largest = n;
      keep.set(queue.subarray(0, n));
    }
  }
  if (largest < 32) return;
  slots.length = largest;
  for (let j = 0; j < largest; j++)
    slots[j] = keep[j];

  // Keep the connected prefix. Recover its discarded quota only on
  // adjacent, fully checked cells. For each parity require three visible
  // samples and two same-plane bearings separated by at least 90 degrees.
  // Stop at two measured pitches from the established part.
  function supported(k) {
    const x = k % cols * 2 + 1, y = Math.floor(k / cols) * 2 + 1;
    for (let group = 0; group < 2; group++) {
      let hits = 0, ax, ay, bx, by, spread = false;
      for (const i of bank) {
        if (parity(i) !== group) continue;
        const u = xyz[3 * i] - x, v = xyz[3 * i + 1] - y;
        if (u * u + v * v >= radius2) continue;
        if (visible(i)) hits++;
        if (ax === undefined) {
          ax = bx = u;
          ay = by = v;
        } else if (!spread) {
          if (ax * u + ay * v <= 0 || bx * u + by * v <= 0) spread = true;
          else if (ax * v < ay * u) { ax = u; ay = v; }
          else if (bx * v > by * u) { bx = u; by = v; }
        }
        if (spread && hits >= 3) break;
      }
      if (!spread || hits < 3) return false;
    }
    return true;
  }
  // A connected set of m quads has at most 2m + 2 corners. Reserve the
  // full original colour and output bounds before touching the prefix.
  const limit = 2 * capacity + 2;
  let spare = work - limit * color.length - charge;
  if (largest < capacity && spare > 0 && out.indices.length + 6 * capacity <= 6 * 524288 &&
      out.vertices.length + 6 * limit <= 6 * 524288) {
    for (const k of slots) order[k] = 5;
    for (const k of reserve) cost[k] = 255;
    let begin = 0;
    for (let ring = 1; ring <= spacing && slots.length < capacity; ring++) {
      const end = slots.length;
      while (begin < end && slots.length < capacity) {
        const p = slots[begin++];
        for (let d = 0; d < 4 && slots.length < capacity; d++) {
          const q = p + neighbours[d];
          if (!(cost[q] < 65535) || order[q] === 5) continue;
          order[q] = 5;
          spare -= 2 * bank.length;
          if (spare >= 0 && supported(q)) slots.push(q);
        }
      }
      if (end === slots.length) break;
    }
  }

  // All vertices of the added sector remain strictly inside the
  // clipped empty cells. Only visible measured records carry colour.
  const map = new Int32Array(size).fill(-1), corners = [];
  for (const k of slots) {
    for (const i of [k, k + 1, k + cols + 1, k + cols]) {
      if (map[i] < 0) {
        map[i] = out.vertices.length / 6 + corners.length;
        corners.push(i);
      }
    }
  }
  if (out.vertices.length + 6 * corners.length > 6 * 524288 ||
    out.indices.length + 6 * slots.length > 6 * 524288 ||
    work < corners.length * color.length)
    return;
  const vertices = new Float32Array(out.vertices.length + 6 * corners.length);
  const indices = new Uint32Array(out.indices.length + 6 * slots.length);
  vertices.set(out.vertices);
  indices.set(out.indices);
  const p = checks[0].p, rgb = g.rgb;
  for (const i of corners) {
    const x = i % cols * 2, y = Math.floor(i / cols) * 2;
    const d = p.c + p.a * (x - cx) + p.b * (y - cy);
    const depth = d / (scale + .22 * d);
    if (!(Math.abs(depth) <= 2)) return;
    let n = 0, red = 0, green = 0, blue = 0, total = 0;
    for (const j of color) {
      const r2 = (x - xyz[3 * j]) ** 2 + (y - xyz[3 * j + 1]) ** 2;
      if (r2 > (24 * spacing) ** 2) continue;
      const weight = 1 / (r2 + spacing * spacing) ** 2;
      n++;
      total += weight;
      red += weight * rgb[3 * j];
      green += weight * rgb[3 * j + 1];
      blue += weight * rgb[3 * j + 2];
    }
    if (n < 3) return;
    const dst = 6 * map[i];
    vertices[dst] = x + x0;
    vertices[dst + 1] = y + y0;
    vertices[dst + 2] = depth;
    vertices[dst + 3] = red / total;
    vertices[dst + 4] = green / total;
    vertices[dst + 5] = blue / total;
  }
  // Both sides are estimates. Require an entire shared edge, not a
  // coincident corner. Finish all tests before changing any colour.
  if (n0 && rim.tones instanceof Float32Array && rim.tones.length &&
      rim.tones.length <= 65536 && !(rim.tones.length % 4)) {
    // Reuse the completed flood's scratch arrays for new cells and
    // paired offsets. Each corner is adjusted once, even at a bend.
    for (const k of slots) marks[k] = 2;
    for (const k of corners) queue[k] = -1;
    const depth = d => d / (1 - .22*d);
    const match = (a, b) => {
      if (!(b >= 0) || vertices[a] !== vertices[b] || vertices[a+1] !== vertices[b+1]) return false;
      if (!(scale * Math.abs(depth(vertices[a+2]) - depth(vertices[b+2])) <= Math.min(2, .5*tol))) return false;
      for (let c = 3; c < 6; c++) if (!(Math.abs(vertices[a+c] - vertices[b+c]) <= 8/255)) return false;
      return true;
    };
    const link = (j, a, b, u, v) => {
      const s = 6*out.indices[j+a], t = 6*out.indices[j+b];
      if (!match(s,6*map[u]) || !match(t,6*map[v])) return;
      queue[u] = s;
      queue[v] = t;
    };
    for (let j = base.indices.length; j < out.indices.length; j += 6) {
      const i = 6*out.indices[j], u = (vertices[i]-x0)/2, v = (vertices[i+1]-y0)/2;
      if (!Number.isInteger(u) || !Number.isInteger(v)) continue;
      const k = v*cols+u;
      if (marks[k-cols] === 2) link(j,0,1,k,k+1);
      if (marks[k+1] === 2) link(j,1,2,k+1,k+cols+1);
      if (marks[k+cols] === 2) link(j,5,2,k+cols,k+cols+1);
      if (marks[k-1] === 2) link(j,0,5,k,k+cols);
    }
    // The sector uses a single measured neighbourhood across the join.
    // Favour that fit, limiting each adjustment to two 8-bit levels.
    for (const k of corners) {
      const a = queue[k], b = 6*map[k];
      if (a < 0) continue;
      for (let c = 3; c < 6; c++) {
        const d = (vertices[b+c] - vertices[a+c]) / 3;
        vertices[a+c] += Math.max(-2/255, Math.min(2/255, 2*d));
        vertices[b+c] -= Math.max(-2/255, Math.min(2/255, d));
      }
    }
  }
  let dst = out.indices.length;
  for (const k of slots) {
    const i = map[k], j = map[k + 1], t = map[k + cols + 1], l = map[k + cols];
    indices[dst++] = i;
    indices[dst++] = j;
    indices[dst++] = t;
    indices[dst++] = i;
    indices[dst++] = t;
    indices[dst++] = l;
  }
  return { vertices, indices, patches: out.patches + 1 };

  // The exact bounds of a bin matter only near a possible opening.
  // Keep its witnesses linked in input order, so equal projections have
  // precisely the same transverse coordinate as a left-to-right scan.
  function edgeGaps(q, v, n, slope, low, high, len, head, next, t, gaps, transverse) {
    head.fill(-1);
    for (let i = n - 1; i >= 0; i--) {
      const d = v[i] - slope * q[i], k = Math.floor(d) + 150;
      t[i] = d;
      next[i] = head[k];
      head[k] = i;
    }
    // A gap must have its upper end at or above low and its lower
    // end at or below high. Include the nearest exterior bin on either side.
    const begin = Math.max(0, Math.floor(low) + 150);
    const end = Math.floor(high) + 150;
    let last = begin - 1, used = 0;
    while (last >= 0 && head[last] < 0) last--;
    for (let k = begin; k < head.length && last <= end; k++) {
      const i = head[k];
      if (i < 0) continue;
      const prev = last;
      last = k;
      // Adjacent unit bins have span < 2. The largest slope correction
      // is 129/256 and the required gap is at least 3.
      if (prev < 0 || k === prev + 1 || t[i] < low || t[head[prev]] > high) continue;
      let a = i, b = head[prev];
      for (let p = next[a]; p >= 0; p = next[p])
        if (t[p] < t[a]) a = p;
      for (let p = next[b]; p >= 0; p = next[p])
        if (t[p] > t[b]) b = p;
      if (t[a] >= low && t[b] <= high && t[a] - t[b] + Math.abs(q[a] - q[b]) / 256 >= 3 * len) {
        transverse[used] = q[a];
        transverse[used + 1] = q[b];
        gaps[used++] = t[a];
        gaps[used++] = t[b];
      }
    }
    return used;
  }

  function axisGaps(x, y, u, v, min, max, half, pad, head, next, t, gaps) {
    head.fill(-1);
    const mid = head.length >> 1;
    for (let i = x.length - 1; i >= 0; i--) {
      const d = u * x[i] + v * y[i], k = (d / 1.5 + mid) | 0;
      t[i] = d;
      next[i] = head[k];
      head[k] = i;
    }
    const begin = Math.max(0, (min / 1.5 + mid) | 0), end = (max / 1.5 + mid) | 0;
    let pos = begin - 1, used = 0;
    while (pos >= 0 && head[pos] < 0) pos--;
    for (let k = begin; k < head.length && pos <= end; k++) {
      const i = head[k];
      if (i < 0) continue;
      const prev = pos < 0 ? -1 : head[pos];
      pos = k;
      // Any pair of witnesses upper-bounds the closest separation.
      // The transverse correction never exceeds half * diameter.
      // Borderline values always take the exact path below.
      if (prev < 0 || t[i] < min || t[prev] > max || t[i] - t[prev] + pad < 3 - 1e-8) continue;
      let a = i, b = prev;
      for (let p = next[a]; p >= 0; p = next[p])
        if (t[p] < t[a]) a = p;
      for (let p = next[b]; p >= 0; p = next[p])
        if (t[p] > t[b]) b = p;
      const ua = x[a] * v - y[a] * u, ub = x[b] * v - y[b] * u;
      if (t[a] >= min && t[b] <= max && t[a] - t[b] + half * Math.abs(ua - ub) >= 3) {
        gaps[used++] = t[a];
        gaps[used++] = t[b];
      }
    }
    return used;
  }
}
