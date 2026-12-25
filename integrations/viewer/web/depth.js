const normalCache = new WeakMap();

function cachedSurfaceNormals(points) {
  if (!normalCache.has(points)) normalCache.set(points, surfaceNormals(points));
  return normalCache.get(points);
}

// Estimate a local surface direction and spacing where samples support a plane.
function surfaceNormals(points) {
  const radius = Math.max(.012, Math.min(.060, 6 / Math.sqrt(points.length)));
  const unknown = [0, 0, 0, 0];
  // Each point is normalized to [-1, 1]. Even at the minimum radius the
  // full span fits into 256 cells per axis, including the neighbor halo.
  const bins = new Map();
  const xyz = new Float64Array(points.length * 3);
  const offsets = [];
  for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) {
    offsets.push((x * 256 + y) * 256 + z);
  }
  for (let i = 0; i < points.length; i++) {
    const p = points[i].coord;
    const id = (Math.floor(p[0] / radius) * 256 + Math.floor(p[1] / radius)) * 256 + Math.floor(p[2] / radius);
    xyz[3 * i] = p[0]; xyz[3 * i + 1] = p[1]; xyz[3 * i + 2] = p[2];
    if (!bins.has(id)) bins.set(id, []);
    bins.get(id).push(i);
  }
  const normals = new Array(points.length);
  const neighbors = [];
  // Visit the 27 neighboring cells once per occupied cell. Retain the
  // original traversal order, sample cap and floating-point arithmetic.
  for (const [id, members] of bins) {
    neighbors.length = 0;
    for (const offset of offsets) {
      const other = bins.get(id + offset);
      if (other) neighbors.push(other);
    }
    let last = -1;
    for (const i of members) {
      const x = xyz[i * 3], y = xyz[i * 3 + 1], z = xyz[i * 3 + 2];
      const duplicate = last >= 0 && x === xyz[last * 3] && y === xyz[last * 3 + 1] && z === xyz[last * 3 + 2];
      normals[i] = duplicate ? normals[last] : estimate(x, y, z);
      last = i;
    }
  }
  return normals;

  function estimate(px, py, pz) {
    let n = 0, weight = 0;
    let sx = 0, sy = 0, sz = 0, xx = 0, yy = 0, zz = 0, xy = 0, xz = 0, yz = 0;
    for (let t = 0; t < neighbors.length; t++) {
      const nearby = neighbors[t], limit = Math.min(32, nearby.length);
      for (let k = 0; k < limit; k++) {
        const j = nearby[k] * 3;
        const dx = xyz[j] - px, dy = xyz[j + 1] - py, dz = xyz[j + 2] - pz;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 <= 1e-12 || d2 >= radius * radius) continue;
        const w = 1 - d2 / (radius * radius);
        n++;
        weight += w;
        sx += w * dx; sy += w * dy; sz += w * dz;
        xx += w * dx * dx; yy += w * dy * dy; zz += w * dz * dz;
        xy += w * dx * dy; xz += w * dx * dz; yz += w * dy * dz;
      }
    }
    if (n < 7 || weight < 2.8) return unknown;
    xx -= sx * sx / weight; yy -= sy * sy / weight; zz -= sz * sz / weight;
    xy -= sx * sy / weight; xz -= sx * sz / weight; yz -= sy * sz / weight;
    const trace = xx + yy + zz;
    const mx = yy * zz - yz * yz, my = xx * zz - xz * xz, mz = xx * yy - xy * xy;
    // The second principal minor rejects filament-like neighborhoods.
    if (trace <= 0 || mx + my + mz < .075 * trace * trace) return unknown;
    const dxy = xz * yz - xy * zz, dxz = xy * yz - xz * yy, dyz = xy * xz - xx * yz;
    const [a, b, c] = mx >= my && mx >= mz ? [mx, dxy, dxz] : my >= mz ? [dxy, my, dyz] : [dxz, dyz, mz];
    const length = Math.hypot(a, b, c);
    const residual = a * (xx * a + xy * b + xz * c) + b * (xy * a + yy * b + yz * c) + c * (xz * a + yz * b + zz * c);
    if (residual > .042 * trace * length * length) return unknown;
    return [a / length, b / length, c / length, .84 * radius / Math.sqrt(weight)];
  }
}

// Distance between CSS pixel cells of visible sample centers and estimates.
// Each horizontal distance determines the vertical reach of an 8/24px disk.
// Sweeping both ways computes their union in O(points + width * height).
function inferenceSupportBands(points, width, height, vertices) {
  // Only fragments inside the inferred geometry can fetch the result.
  // Keep a full outer radius of measured centers around that rectangle.
  let x0 = width, x1 = 0, y0 = height, y1 = 0;
  for (let i = 0; i < vertices.length; i += 6) {
    x0 = Math.min(x0, vertices[i]); x1 = Math.max(x1, vertices[i]);
    y0 = Math.min(y0, vertices[i+1]); y1 = Math.max(y1, vertices[i+1]);
  }
  x0 = Math.max(0, Math.floor(x0) - 24); x1 = Math.min(width, Math.floor(x1) + 25);
  y0 = Math.max(0, Math.floor(y0) - 24); y1 = Math.min(height, Math.floor(y1) + 25);
  const row = (width + 3) & ~3; // R8 upload, default four-byte alignment.
  const bands = new Uint8Array(row * height);
  if (x1 <= x0 || y1 <= y0) return bands;
  // A short sweep is cheaper on small regions. On large regions stamp
  // the same two disks in packed rows instead of scanning four times.
  if ((x1 - x0) * (y1 - y0) >= 1024 * 1024) {
    return rasterSupportBands(points, x0, y0, x1, y1, bands, row);
  }
  const span = x1 - x0;
  const dx = new Uint8Array(span * (y1 - y0)).fill(25);
  for (let i = 0; i < points.length; i++) {
    const { sx, sy, depth } = points[i];
    if (sx >= x0 && sx < x1 && sy >= y0 && sy < y1 && Math.abs(depth) <= 2) {
      dx[(Math.floor(sy) - y0) * span + Math.floor(sx) - x0] = 0;
    }
  }
  for (let k = 0; k < dx.length; k += span) {
    for (let i = k + 1; i < k + span; i++) dx[i] = Math.min(dx[i], dx[i-1] + 1);
    for (let i = k + span - 2; i >= k; i--) dx[i] = Math.min(dx[i], dx[i+1] + 1);
  }
  function reach(radius) {
    // Inclusive of the center row. Zero means out of range.
    const spans = new Uint8Array(26);
    for (let x = 0; x <= radius; x++) spans[x] = 1 + Math.floor(Math.sqrt(radius * radius - x * x));
    return spans;
  }
  const inner = reach(8), outer = reach(24);
  for (let step = 1; step >= -1; step -= 2) {
    const near = new Uint8Array(span), mid = new Uint8Array(span);
    for (let y = step > 0 ? y0 : y1 - 1; y >= y0 && y < y1; y += step) {
      const start = (y - y0) * span, output = y * row + x0;
      for (let x = 0; x < span; x++) {
        const d = dx[start + x], i = output + x;
        near[x] = Math.max(near[x] - 1, inner[d]);
        mid[x] = Math.max(mid[x] - 1, outer[d]);
        bands[i] = Math.max(bands[i], near[x] ? 255 : mid[x] ? 128 : 0);
      }
    }
  }
  return bands;
}

function rasterSupportBands(points, x0, y0, x1, y1, bands, row) {
  const start = x0 & ~31, words = Math.ceil((x1 - start) / 32) + 2;
  function disks(radius) {
    // The center word and one guard word on either side cover every
    // horizontal chord. Precompute all 32 possible center alignments.
    const rows = 2 * radius + 1, stamp = new Uint32Array(32 * rows * 3);
    for (let x = 0; x < 32; x++) {
      for (let y = -radius; y <= radius; y++) {
        const reach = Math.floor(Math.sqrt(radius * radius - y * y));
        const offset = (x * rows + y + radius) * 3;
        for (let k = 32 + x - reach; k <= 32 + x + reach; k++) {
          stamp[offset + (k >> 5)] |= 1 << (k & 31);
        }
      }
    }
    const mask = new Uint32Array(words * (y1 - y0));
    for (const { sx, sy, depth } of points) {
      if (!(sx >= x0 && sx < x1 && sy >= y0 && sy < y1 && Math.abs(depth) <= 2)) continue;
      const x = Math.floor(sx) - start, y = Math.floor(sy);
      const first = Math.max(y0, y - radius), end = Math.min(y1, y + radius + 1);
      let dst = (first - y0) * words + (x >> 5);
      let src = ((x & 31) * rows + first - y + radius) * 3;
      for (let k = first; k < end; k++, dst += words, src += 3) {
        mask[dst] |= stamp[src];
        mask[dst + 1] |= stamp[src + 1];
        mask[dst + 2] |= stamp[src + 2];
      }
    }
    // Exclude guard bits from the first and last real words.
    for (let k = 0; k < mask.length; k += words) {
      mask[k + 1] &= -1 << (x0 & 31);
      mask[k + words - 2] &= -1 >>> (31 - ((x1 - 1) & 31));
    }
    return mask;
  }
  const near = disks(8), mid = disks(24);
  // Expand four cells per store, in the native byte order of the R8 array.
  const table = new Uint32Array(16), bytes = new Uint8Array(table.buffer);
  for (let k = 0; k < 64; k++) if ((k >> 2) & (1 << (k & 3))) bytes[k] = 255;
  const out = new Uint32Array(bands.buffer);
  for (let y = y0; y < y1; y++) {
    let k = (y - y0) * words + 1;
    for (let x = start; x < x1; x += 32, k++) {
      let outer = mid[k], inner = near[k];
      for (let i = (y * row + x) / 4; outer; i++, outer >>>= 4, inner >>>= 4) {
        out[i] = table[inner & 15] | (table[outer & 15] & 0x80808080);
      }
    }
  }
  return bands;
}

// Opaque point sprites, an ID buffer for picking, and depth-based edge shading.
function createDepthRenderer(onLoss) {
  const layer = document.createElement('canvas');
  const gl = layer.getContext('webgl2', { alpha: true, antialias: false });
  if (!gl) return null;
  const directDepth = gl.getContextAttributes().depth;
  layer.addEventListener('webglcontextlost', event => {
    event.preventDefault();
    onLoss();
  });

  function program(vertex, fragment) {
    const shaders = [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]].map(([kind, source]) => {
      const shader = gl.createShader(kind);
      gl.shaderSource(shader, '#version 300 es\nprecision highp float;\nprecision highp int;\n' + source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      return shader;
    });
    const linked = gl.createProgram();
    for (const shader of shaders) gl.attachShader(linked, shader);
    gl.linkProgram(linked);
    for (const shader of shaders) gl.deleteShader(shader);
    if (!gl.getProgramParameter(linked, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(linked));
    return linked;
  }

  const pointVertex = `
    layout(location=0) in vec3 position;
    layout(location=1) in vec3 shade;
    layout(location=2) in vec3 pointInfo;
    layout(location=3) in vec4 surface;
    uniform float size;
    uniform float scale;
    uniform vec3 rightward;
    uniform vec3 downward;
    uniform vec3 cameraDirection;
    uniform vec3 lightDirection;
    uniform bool lighting;
    uniform bool surfels;
    uniform bool corePass;
    flat out vec3 rgb;
    flat out vec2 idAndMark;
    flat out vec3 disk;
    flat out float coverage;
    flat out float footprint;
    void main() {
      gl_Position = vec4(position.xy, -position.z * .5, 1.);
      // In the unlit LOD path surface.w carries the original footprint.
      float factor = corePass && surface.w > 0. ? surface.w : pointInfo.z;
      float diameter = max(1., size * (1. + position.z * .17) * factor);
      gl_PointSize = diameter;
      vec3 normal = surface.xyz;
      float facing = dot(cameraDirection, normal);
      float pixelsPerUnit = scale / (1. - .22 * position.z);
      float radius = min(surface.w * pixelsPerUnit, diameter * .84);
      disk = vec3(0.);
      // At grazing angles or insufficient local support keep an original sprite.
      if (surfels && abs(facing) >= .42 && radius > diameter * .53) {
        gl_PointSize = 2. * radius;
        disk = vec3(dot(rightward, normal) / facing, dot(downward, normal) / facing, radius / pixelsPerUnit);
      }
      float light = 1.;
      if (lighting && dot(normal,normal) > .5) {
        vec3 towardCamera = facing < 0. ? -normal : normal;
        light = .54 + .53 * max(0., dot(lightDirection, towardCamera));
      }
      rgb = clamp(shade * light, 0., 1.);
      idAndMark = pointInfo.xy;
      coverage = 1.;
      if (!lighting && !surfels && surface.w != 0.) coverage = surface.w < 0. || corePass ? .5 : .25;
      footprint = gl_PointSize;
    }`;
  const pointsProgram = program(pointVertex, `
    flat in vec3 rgb;
    flat in vec2 idAndMark;
    flat in vec3 disk;
    flat in float coverage;
    layout(location=0) out vec4 color;
    layout(location=1) out vec4 pointId;
    void main() {
      vec2 p = 2. * gl_PointCoord - 1.;
      float dz = -dot(p, disk.xy);
      if (dot(p, p) + dz * dz > 1.) discard;
      gl_FragDepth = gl_FragCoord.z - .25 * dz * disk.z;
      int id = int(idAndMark.x);
      color = vec4(rgb, coverage);
      pointId = vec4(vec3(float(id & 255), float((id >> 8) & 255), float((id >> 16) & 255)) / 255., idAndMark.y);
    }`);
  // Float16 accumulation permits weighted overlaps without saturating at one.
  // Surface coverage and picking still work on devices without the extension.
  const blendProgram = gl.getExtension('EXT_color_buffer_float') && program(pointVertex, `
    flat in vec3 rgb;
    flat in float footprint;
    uniform sampler2D colors;
    uniform sampler2D depths;
    uniform float depthPerPixel;
    uniform float pixelRatio;
    out vec4 sum;
    void main() {
      ivec2 pixel = ivec2(gl_FragCoord.xy);
      vec4 visible = texelFetch(colors, pixel, 0);
      if (visible.a == 0. || visible.a > .75) discard;
      vec2 p = 2. * gl_PointCoord - 1.;
      float radius2 = dot(p, p);
      if (radius2 >= 1.) discard;
      float depth = texelFetch(depths, pixel, 0).r;
      float cssDistance = .5 * footprint * sqrt(radius2) / pixelRatio;
      float delta = abs(depth - gl_FragCoord.z);
      // Estimate depth change over a few pixels on a sloped surface.
      // The upper bound protects depth edges when zoomed out.
      float limit = min(.003, depthPerPixel * (.6 + .65 * cssDistance));
      float contrast = max(max(abs(rgb.r - visible.r), abs(rgb.g - visible.g)), abs(rgb.b - visible.b));
      float weight = (1. - radius2) * (1. - radius2) * (1. - smoothstep(.24, .53, contrast))
        * (1. - smoothstep(.35 * limit, limit, delta));
      if (weight <= 0.) discard;
      sum = vec4(rgb * weight, weight);
    }`);
  const compositeVertex = `
    void main() {
      vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
      gl_Position = vec4(p * 2. - 1., 0., 1.);
    }`;
  const compositeFragment = `
    #ifdef MESH
      uniform sampler2D meshColor;
      uniform sampler2D meshDepth;
      uniform bool hasBase;
    #endif
    uniform sampler2D colors;
    uniform sampler2D depths;
    uniform sampler2D ids;
    uniform sampler2D sums;
    uniform float strength;
    uniform float pixelRatio;
    uniform float depthPerPixel;
    uniform bool mark;
    uniform bool enhanced;
    uniform bool blended;
    out vec4 rgba;
    const ivec2 directions[8] = ivec2[8](ivec2(1,0), ivec2(-1,0), ivec2(0,1), ivec2(0,-1),
      ivec2(1,1), ivec2(-1,-1), ivec2(-1,1), ivec2(1,-1));
    vec3 surfaceColor(ivec2 p, vec4 base) {
      if (!blended || base.a > .75) return base.rgb;
      vec4 sum = texelFetch(sums, p, 0);
      if (sum.a < .01) return base.rgb;
      // Keep more of the observed color at original point cores.
      return mix(sum.rgb / sum.a, base.rgb, base.a > .4 ? .43 : .12);
    }
    bool closeHole(ivec2 p, ivec2 edge, int axis, out vec3 rgb, out float center) {
      float limit = min(.004, 5.5 * depthPerPixel);
      float nearest = 1., farthest = 0.;
      vec4 brackets[4];
      vec4 depthsAt;
      // Test both axis pairs. Keep diagonal reach shorter so rays cannot
      // all step across the same slot.
      int radius = int(floor((axis == 0 ? 5.0 : 2.12) * pixelRatio));
      for (int i = 0; i < 4; i++) {
        brackets[i] = vec4(0.);
        for (int stepSize = 1; stepSize <= radius; stepSize++) {
          ivec2 q = p + directions[i + axis] * stepSize;
          if (any(lessThan(q, ivec2(0))) || any(greaterThan(q, edge))) return false;
          vec4 color = texelFetch(colors, q, 0);
          if (color.a == 0.) continue;
          // A real, unsupported point can bound a silhouette or a filament.
          if (color.a > .75) return false;
          float d = texelFetch(depths, q, 0).r;
          nearest = min(nearest, d);
          farthest = max(farthest, d);
          if (farthest - nearest > limit) return false;
          brackets[i] = vec4(surfaceColor(q, color), float(stepSize));
          depthsAt[i] = d;
          break;
        }
        if (brackets[i].a == 0.) return false;
      }
      float x = brackets[1].a / (brackets[0].a + brackets[1].a);
      float y = brackets[3].a / (brackets[2].a + brackets[3].a);
      float dx = mix(depthsAt[1], depthsAt[0], x);
      float dy = mix(depthsAt[3], depthsAt[2], y);
      if (abs(dx - dy) > min(.001, 1.6 * depthPerPixel)) return false;
      vec3 a = mix(brackets[1].rgb, brackets[0].rgb, x);
      vec3 b = mix(brackets[3].rgb, brackets[2].rgb, y);
      vec3 contrast = abs(a - b);
      if (max(contrast.r, max(contrast.g, contrast.b)) > .30) return false;
      center = .5 * (dx + dy);
      // A foreground edge can pass between the four bracket rays.
      // Do not reconstruct the rear layer immediately alongside it.
      int stepSize = max(1, int(round(pixelRatio)));
      for (int i = 0; i < 8; i++) {
        ivec2 q = clamp(p + directions[i] * stepSize, ivec2(0), edge);
        if (texelFetch(depths, q, 0).r < center - limit) return false;
      }
      rgb = .5 * (a + b);
      return true;
    }
    #ifdef RECONSTRUCT
    uniform highp sampler2D centers;
    uniform vec2 pixelToCss;
    // Fit a depth plane only in gaps left by both original bracket tests.
    // Read the original attachments exclusively: estimates cannot become
    // support for a second estimate, nor can they acquire a pick ID.
    bool fitGap(ivec2 p, ivec2 edge, out vec3 rgb, out float center) {
      vec4 low = vec4(0.), high = vec4(0.);
      bool nearby = false;
      float n = 0., reference = 0., nearZ = 1., farZ = 0.;
      vec3 lo = vec3(1.), hi = vec3(0.);
      vec3 sum = vec3(0.), squares = vec3(0.), products = vec3(0.);
      vec4 tint = vec4(0.);
      int limit = max(1, int(floor(2. * pixelRatio)));
      float pairStart = 0.;
      for (int i = 0; i < 8; i++) {
        for (int stepSize = 1; stepSize <= limit; stepSize++) {
          ivec2 offset = directions[i] * stepSize;
          ivec2 q = p + offset;
          if (any(lessThan(q, ivec2(0))) || any(greaterThan(q, edge))) return false;
          vec4 c = texelFetch(colors, q, 0);
          if (c.a == 0.) continue;
          float z = texelFetch(depths, q, 0).r;
          nearZ = min(z, nearZ);
          farZ = max(z, farZ);
          if (farZ - nearZ > min(.004, 8. * depthPerPixel)) return false;
          if (n == 0.) reference = z;
          // Fit at the actual return, not the edge of its expanded disk.
          // Repeated hits on one ID have identical XY, so fewer than
          // three non-collinear IDs cannot pass the determinant test.
          ivec2 id = ivec2(round(texelFetch(ids, q, 0).rg * 255.));
          int k = id.x + 256 * id.y - 1;
          vec2 xy = texelFetch(centers, ivec2(k & 255, k >> 8), 0).rg;
          vec2 delta = xy - gl_FragCoord.xy * pixelToCss;
          if (dot(delta, delta) <= 9.) nearby = true;
          vec4 span = vec4(delta, delta.x + delta.y, delta.x - delta.y);
          low = min(low, span);
          high = max(high, span);
          vec3 v = vec3(delta, (z - reference) / depthPerPixel);
          sum += v;
          squares += v * v;
          products += v * v.yzx;
          n += 1.;
          vec3 shade = surfaceColor(q, c);
          lo = min(lo, shade);
          hi = max(hi, shade);
          tint += vec4(shade, 1.) / (1. + dot(v.xy, v.xy));
          break;
        }
        // Opposite open rays suggest a slot. The directions are paired.
        if ((i & 1) == 1) {
          if (n == pairStart) return false;
          pairStart = n;
        }
      }
      if (!nearby || any(lessThan(min(-low, high), vec4(.15))) ||
          any(greaterThan(hi - lo, vec3(.42)))) return false;
      // Center the normal equations for z = ax + by + c. All three
      // coordinates are in CSS-pixel units, independent of device scale.
      vec3 mean = sum / n;
      vec3 var = squares / n - mean * mean;
      vec3 cov = products / n - mean * mean.yzx; // xy, yz, zx
      float det = var.x * var.y - cov.x * cov.x;
      if (det <= .05 * (var.x + var.y) * (var.x + var.y)) return false;
      vec2 slope = (var.yx * cov.zy - cov.x * cov.yz) / det;
      float residual = var.z - dot(slope, cov.zy);
      if (dot(slope, slope) > 3. || residual > 1.) return false;
      center = clamp(reference + (mean.z - dot(slope, mean.xy)) * depthPerPixel, nearZ, farZ);
      rgb = tint.rgb / tint.a;
      return true;
    }
    #endif
    void main() {
      ivec2 p = ivec2(gl_FragCoord.xy);
      ivec2 edge = textureSize(depths, 0) - 1;
      vec4 color = texelFetch(colors, p, 0);
      vec3 rgb;
      float center;
      #ifdef MESH
        vec4 face = texelFetch(meshColor, p, 0);
        // Unmarked point composites contain only transparent or opaque
        // pixels. A mesh fragment replaces its pixel and tags it with .5.
        if (hasBase && (face.a < .25 || face.a > .75)) {
          rgba = face;
          return;
        }
        if (face.a > 0. && color.a == 0.) {
          rgb = face.rgb;
          center = texelFetch(meshDepth, p, 0).r;
        } else
      #endif
      if (color.a == 0.) {
        // The marker occupies only empty pixels around a visible changed sprite.
        if (mark) {
          int stepSize = int(ceil(pixelRatio));
          int adjacent = 0;
          for (int i = 0; i < 8; i++) {
            ivec2 q = clamp(p + directions[i] * stepSize, ivec2(0), edge);
            if (texelFetch(ids, q, 0).a > .5) adjacent++;
            if (adjacent >= 4) break;
          }
          // Leave small gaps inside a cluster clear as well as the colored points.
          if (adjacent > 0 && adjacent < 4) {
            rgba = vec4(vec3(1., .49, .655) * .62, .62);
            return;
          }
        }
        if (!enhanced || mark || (!closeHole(p, edge, 0, rgb, center) && !closeHole(p, edge, 4, rgb, center)
          #ifdef RECONSTRUCT
            && !fitGap(p, edge, rgb, center)
          #endif
        )) {
          rgba = vec4(0.);
          return;
        }
      } else {
        center = texelFetch(depths, p, 0).r;
        rgb = surfaceColor(p, color);
        #ifdef MESH
          // Only interpolate across a consistent surface. A nearer return or
          // a high-contrast feature keeps the original point rendering.
          if (face.a > 0.) {
            float z = texelFetch(meshDepth, p, 0).r;
            float tolerance = min(.004, 4. * depthPerPixel);
            float weight = 1. - smoothstep(.35 * tolerance, tolerance, abs(z - center));
            float contrast = length(face.rgb - rgb);
            for (int i = 0; i < 4; i++) {
              ivec2 q = clamp(p + directions[i] * int(ceil(pixelRatio)), ivec2(0), edge);
              vec4 neighbor = texelFetch(colors, q, 0);
              if (neighbor.a > 0.) contrast = max(contrast, length(neighbor.rgb - rgb));
            }
            weight *= 1. - smoothstep(.075, .25, contrast);
            rgb = mix(rgb, face.rgb, weight * .85);
            center = mix(center, z, weight);
          }
        #endif
      }
      if (strength == 0.) { rgba = vec4(rgb, 1.); return; }
      float response = 0.;
      // Ignore empty neighbors. Depth jumps shade the farther side of an edge.
      for (int band = 0; band < 2; band++) {
        int radius = int(round(float(band == 0 ? 2 : 5) * pixelRatio));
        float sum = 0.;
        int support = 0;
        for (int i = 0; i < 8; i++) {
          ivec2 q = clamp(p + directions[i] * radius, ivec2(0), edge);
          float other = texelFetch(depths, q, 0).r;
          if (other == 1.) continue;
          support++;
          sum += clamp(center - other - .0006, 0., .065);
        }
        if (support >= 2) response += sum * (band == 0 ? .72 : .46) / float(support);
      }
      rgba = vec4(rgb * max(.49, exp(-strength * 80. * response)), 1.);
    }`;

  const vao = gl.createVertexArray();
  const vertices = gl.createBuffer();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
  for (const [location, size, offset] of [[0, 3, 0], [1, 3, 12], [2, 3, 24], [3, 4, 36]]) {
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, size, gl.FLOAT, false, 52, offset);
  }
  const fbo = gl.createFramebuffer();
  const color = gl.createTexture(), ids = gl.createTexture(), depth = gl.createTexture();
  const blendFbo = blendProgram && gl.createFramebuffer();
  // An unbound accumulation sampler is incomplete on some WebGL drivers.
  const sums = blendProgram ? gl.createTexture() : color;
  const ptsSize = gl.getUniformLocation(pointsProgram, 'size');
  const scaleUniform = gl.getUniformLocation(pointsProgram, 'scale');
  const rightUniform = gl.getUniformLocation(pointsProgram, 'rightward');
  const downUniform = gl.getUniformLocation(pointsProgram, 'downward');
  const cameraUniform = gl.getUniformLocation(pointsProgram, 'cameraDirection');
  const lightUniform = gl.getUniformLocation(pointsProgram, 'lightDirection');
  const lightingUniform = gl.getUniformLocation(pointsProgram, 'lighting');
  const surfelsUniform = gl.getUniformLocation(pointsProgram, 'surfels');
  const corePassUniform = gl.getUniformLocation(pointsProgram, 'corePass');
  const blendSizeUniform = blendProgram && gl.getUniformLocation(blendProgram, 'size');
  const blendDepthUniform = blendProgram && gl.getUniformLocation(blendProgram, 'depthPerPixel');
  const blendRatioUniform = blendProgram && gl.getUniformLocation(blendProgram, 'pixelRatio');
  if (blendProgram) {
    gl.useProgram(blendProgram);
    gl.uniform1i(gl.getUniformLocation(blendProgram, 'colors'), 0);
    gl.uniform1i(gl.getUniformLocation(blendProgram, 'depths'), 1);
  }
  [color, depth, ids, sums].forEach((texture, unit) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    if (unit === 3 && blendProgram) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 1, 1, 0, gl.RGBA, gl.HALF_FLOAT, null);
  });
  let centers;
  function composite(fit, mesh = false) {
    const defines = (fit ? '#define RECONSTRUCT\n' : '') + (mesh ? '#define MESH\n' : '');
    const shader = program(compositeVertex, defines + compositeFragment);
    const location = name => gl.getUniformLocation(shader, name);
    gl.useProgram(shader);
    ['colors', 'depths', 'ids', 'sums'].forEach((name, unit) => gl.uniform1i(location(name), unit));
    const pass = { shader, strength: location('strength'), ratio: location('pixelRatio'), mark: location('mark'),
      depthPerPixel: location('depthPerPixel'), enhanced: location('enhanced'), blended: location('blended') };
    if (mesh) {
      gl.uniform1i(location('meshColor'), 5);
      gl.uniform1i(location('meshDepth'), 6);
      pass.hasBase = location('hasBase');
    }
    if (fit) {
      // LOD has at most 65,000 records. Address projected centers by
      // their two-byte, zero-based point index, independent of viewport size.
      if (!centers) {
        centers = new Float32Array(256 * 256 * 2);
        gl.activeTexture(gl.TEXTURE4);
        gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG32F, 256, 256);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      }
      pass.xy = centers;
      pass.pixelToCss = location('pixelToCss');
      gl.uniform1i(location('centers'), 4);
    }
    return pass;
  }
  const original = composite(false);
  let reconstruction;
  const limit = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
  let packed = new Float32Array(0);
  let normalPoints = null, normals;
  let ready = false, blendWidth = 0, blendHeight = 0;

  function resize(width, height) {
    if (ready && layer.width === width && layer.height === height) return;
    if (width > limit || height > limit) throw new Error('Framebuffer exceeds device limits');
    lastPoints = null;
    layer.width = width;
    layer.height = height;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    [color, depth, ids].forEach((texture, unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      const isDepth = unit === 1;
      gl.texImage2D(gl.TEXTURE_2D, 0, isDepth ? gl.DEPTH_COMPONENT24 : gl.RGBA8, width, height, 0,
        isDepth ? gl.DEPTH_COMPONENT : gl.RGBA, isDepth ? gl.UNSIGNED_INT : gl.UNSIGNED_BYTE, null);
      const attachment = isDepth ? gl.DEPTH_ATTACHMENT : unit === 0 ? gl.COLOR_ATTACHMENT0 : gl.COLOR_ATTACHMENT1;
      gl.framebufferTexture2D(gl.FRAMEBUFFER, attachment, gl.TEXTURE_2D, texture, 0);
    });
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Incomplete framebuffer');
    ready = true;
  }

  function accumulate(points, size, ratio, depthPerPixel) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, blendFbo);
    if (blendWidth !== layer.width || blendHeight !== layer.height) {
      gl.activeTexture(gl.TEXTURE3);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, layer.width, layer.height, 0, gl.RGBA, gl.HALF_FLOAT, null);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sums, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return false;
      blendWidth = layer.width;
      blendHeight = layer.height;
    }
    gl.disable(gl.DEPTH_TEST);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.useProgram(blendProgram);
    gl.uniform1f(blendSizeUniform, size * ratio);
    gl.uniform1f(blendDepthUniform, depthPerPixel);
    gl.uniform1f(blendRatioUniform, ratio);
    gl.drawArrays(gl.POINTS, 0, points.length);
    gl.disable(gl.BLEND);
    return true;
  }

  // The mesh has its own z-buffer and never writes to the point/ID targets.
  // In LOD mode the spare normal attribute carries the unsnapped position.
  function createMeshPass() {
    const shader = program(`
      layout(location=3) in vec4 projected;
      layout(location=1) in vec3 shade;
      out vec3 tint;
      out float depth;
      void main() {
        depth = projected.z;
        float w = 1. - .22 * depth;
        gl_Position = vec4(projected.xy, -.5 * depth, 1.) * w;
        tint = shade;
      }`, `
      in vec3 tint;
      in float depth;
      out vec4 rgba;
      void main() {
        rgba = vec4(tint, .5);
        gl_FragDepth = .5 - .25 * depth;
      }`);
    const target = gl.createFramebuffer(), elements = gl.createBuffer();
    const attachments = [gl.createTexture(), gl.createTexture()];
    let width = 0, height = 0, previous;
    function bind() {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target);
      if (width !== layer.width || height !== layer.height) {
        attachments.forEach((texture, i) => {
          gl.activeTexture(gl.TEXTURE5 + i);
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
          gl.texImage2D(gl.TEXTURE_2D, 0, i ? gl.DEPTH_COMPONENT24 : gl.RGBA8, layer.width, layer.height, 0,
            i ? gl.DEPTH_COMPONENT : gl.RGBA, i ? gl.UNSIGNED_INT : gl.UNSIGNED_BYTE, null);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, i ? gl.DEPTH_ATTACHMENT : gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        });
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Incomplete mesh framebuffer');
        width = layer.width;
        height = layer.height;
      }
    }
    function drawFaces(indices, hasBase) {
      bind();
      gl.enable(gl.DEPTH_TEST);
      gl.clear(hasBase ? gl.DEPTH_BUFFER_BIT : gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(shader);
      if (indices !== previous) {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elements);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
        previous = indices;
      }
      gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);
    }
    // Keep the first composite in the existing RGBA8 attachment. Mesh
    // rasterization will replace exactly the pixels that must be reshaded.
    function storeBase() {
      try {
        bind();
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        return gl.getError() === gl.NO_ERROR;
      } finally {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
    }
    return { drawFaces, storeBase };
  }

  // Draw behind the completed color image, never into the point ID buffer.
  // A depth prepass resolves overlapping proposals before destination-over
  // blending. Existing opaque pixels therefore survive byte for byte.
  function createInferencePass() {
    if (!directDepth) throw new Error('Inference requires a drawing-buffer depth attachment');
    const shader = program(`
      layout(location=0) in vec3 screen;
      layout(location=1) in vec3 color;
      uniform vec2 extent;
      out vec3 tint;
      out float depth;
      void main() {
        vec2 p = (2. * screen.xy / extent - 1.) * vec2(1., -1.);
        depth = screen.z;
        gl_Position = vec4(p, -.5 * depth, 1.) * (1. - .22 * depth);
        tint = color;
      }`, `
      in vec3 tint;
      in float depth;
      uniform float hatch;
      uniform vec2 extent;
      uniform ivec2 supportSize;
      uniform sampler2D supportMap;
      out vec4 rgba;
      void main() {
        vec3 rgb = tint;
        if (supportSize.x > 0) {
          // Convert device pixel centers to top-down CSS cells. Integer
          // arithmetic avoids off-by-one bands at fractional device scales.
          ivec2 p = ivec2(gl_FragCoord.xy);
          p.y = supportSize.y - 1 - p.y;
          ivec2 cell = (2 * p + 1) * ivec2(extent) / (2 * supportSize);
          float band = texelFetch(supportMap, cell, 0).r;
          rgb = (band > .75 ? vec3(120.,176.,255.) :
                 band > .25 ? vec3(255.,198.,77.) : vec3(207.,67.,109.)) / 255.;
        } else if (hatch > 0.) {
          float stripe = step(.74, fract((gl_FragCoord.x + gl_FragCoord.y) / (10. * hatch)));
          rgb = mix(tint, vec3(.08, .94, .90), .32 + .54 * stripe);
        }
        rgba = vec4(rgb, 1.);
        gl_FragDepth = .5 - .25 * depth;
      }`);
    const extent = gl.getUniformLocation(shader, 'extent');
    const hatch = gl.getUniformLocation(shader, 'hatch');
    const supportMap = gl.getUniformLocation(shader, 'supportMap');
    const supportSize = gl.getUniformLocation(shader, 'supportSize');
    const surfaceVao = gl.createVertexArray(), samples = gl.createBuffer();
    gl.bindVertexArray(surfaceVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, samples);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    for (let i = 0; i < 2; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 24, 12 * i);
    }
    let previous, texture, mapped = false;
    return (surface, width, height, stripeScale, supportPoints) => {
      gl.bindVertexArray(surfaceVao);
      if (previous !== surface) {
        mapped = false; // Each surface is tied to a single settled pose and point set.
        gl.bindBuffer(gl.ARRAY_BUFFER, samples);
        gl.bufferData(gl.ARRAY_BUFFER, surface.vertices, gl.STATIC_DRAW);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, surface.indices, gl.STATIC_DRAW);
        previous = surface;
      }
      gl.useProgram(shader);
      gl.uniform2f(extent, width, height);
      gl.uniform1f(hatch, stripeScale);
      if (supportPoints && !mapped) {
        const bands = inferenceSupportBands(supportPoints, width, height, surface.vertices);
        gl.activeTexture(gl.TEXTURE7);
        if (!texture) {
          texture = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        }
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, bands);
        mapped = true;
      }
      gl.uniform1i(supportMap, supportPoints ? 7 : 0);
      gl.uniform2i(supportSize, supportPoints ? layer.width : 0, layer.height);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.colorMask(false, false, false, false);
      gl.drawElements(gl.TRIANGLES, surface.indices.length, gl.UNSIGNED_INT, 0);
      gl.colorMask(true, true, true, true);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE_MINUS_DST_ALPHA, gl.ONE);
      gl.drawElements(gl.TRIANGLES, surface.indices.length, gl.UNSIGNED_INT, 0);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.bindVertexArray(null);
    };
  }

  function createSamplePass() {
    const shader = program(`
      layout(location=0) in uvec3 sampleData;
      uniform bool compactPixels;
      uniform uvec2 extent;
      flat out vec3 tint;
      void main() {
        uint id = compactPixels ? sampleData.x | ((sampleData.y & 255u) << 16u) : sampleData.x;
        vec2 xy = vec2(id % extent.x, id / extent.x) + .5;
        gl_Position = vec4((2. * xy / vec2(extent) - 1.) * vec2(1., -1.), 0., 1.);
        gl_PointSize = 1.;
        uint c = compactPixels ? (sampleData.y >> 8u) | (sampleData.z << 8u) : sampleData.y;
        tint = vec3(c & 255u, (c >> 8u) & 255u, c >> 16u) / 255.;
      }`, `
      flat in vec3 tint;
      uniform bool masked;
      uniform sampler2D occupied;
      out vec4 color;
      void main() {
        if (masked) {
          ivec2 p = ivec2(gl_FragCoord.xy);
          p.y = textureSize(occupied, 0).y - 1 - p.y;
          if (texelFetch(occupied, p, 0).a > 0.) discard;
        }
        color = vec4(tint, 1.);
      }`);
    const extent = gl.getUniformLocation(shader, 'extent');
    const compactPixels = gl.getUniformLocation(shader, 'compactPixels');
    const masked = gl.getUniformLocation(shader, 'masked');
    const occupied = gl.getUniformLocation(shader, 'occupied');
    const array = gl.createVertexArray(), packed = gl.createBuffer();
    gl.bindVertexArray(array);
    gl.bindBuffer(gl.ARRAY_BUFFER, packed);
    gl.enableVertexAttribArray(0);
    let previous, mask;
    return (samples, canvas) => {
      if (!canvas && mask) { gl.deleteTexture(mask); mask = null; }
      if (!samples) {
        if (previous) {
          gl.bindBuffer(gl.ARRAY_BUFFER, packed);
          gl.bufferData(gl.ARRAY_BUFFER, 0, gl.STATIC_DRAW);
          gl.bindBuffer(gl.ARRAY_BUFFER, null);
          previous = null;
        }
        return;
      }
      const { pixels, bytes, offsets, stride, w, h, probe } = samples;
      if (probe && !canvas) {
        // A single-pixel query BEFORE drawing the optional layer prevents
        // inspection of a sample hidden by a point, fitted or inferred face.
        const rgba = new Uint8Array(4);
        gl.readPixels(probe.x, h - 1 - probe.y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        probe.visible = !rgba[3];
      }
      gl.bindVertexArray(array);
      if (previous !== (samples.token ??= {})) {
        const [r,g,b] = offsets, pages = samples.pages;
        const data = pages ? new Uint16Array(3 * pixels.length) : new Uint32Array(2 * pixels.length);
        // Convert only the GPU copy. U16 channels can be unaligned, even
        // within the same row as U8. Both vertex layouts use the same RGB.
        const wide = offsets[3];
        const view = wide && new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const channel = (at, bit) => wide & bit ? Math.round(view.getUint16(at, true) / 257) : bytes[at];
        const color = wide
          ? k => channel(k+r,1) | channel(k+g,2) << 8 | channel(k+b,4) << 16
          : k => bytes[k+r] | bytes[k+g] << 8 | bytes[k+b] << 16;
        if (pages) {
          // Exact 24-bit pixel and RGB. No extra GPU storage for more rows.
          for (let p=0; p+1<pages.length; p++) {
            for (let i=pages[p]; i<pages[p+1]; i++) {
              const rgb = color(i*stride);
              data[3*i] = (p << 8) | pixels[i];
              data[3*i+1] = (p >>> 8) | ((rgb & 255) << 8);
              data[3*i+2] = rgb >>> 8;
            }
          }
        } else for (let i = 0; i < pixels.length; i++) {
          data[2*i] = pixels[i];
          data[2*i+1] = color(i*stride);
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, packed);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
        if (pages) gl.vertexAttribIPointer(0, 3, gl.UNSIGNED_SHORT, 6, 0);
        else gl.vertexAttribIPointer(0, 2, gl.UNSIGNED_INT, 8, 0);
        previous = samples.token;
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        // A rejected allocation can leave the previous view's buffer intact.
        if (gl.getError() !== gl.NO_ERROR) { gl.bindVertexArray(null); return false; }
      }
      gl.useProgram(shader);
      gl.uniform2ui(extent, w, h);
      gl.uniform1i(compactPixels, samples.pages ? 1 : 0);
      gl.uniform1i(masked, !!canvas);
      gl.uniform1i(occupied, canvas ? 8 : 0);
      if (canvas) {
        // Keep even partially covered pixels of the displayed projection.
        // Unit 7 belongs to the cached inference support bands.
        gl.activeTexture(gl.TEXTURE8);
        gl.bindTexture(gl.TEXTURE_2D, mask ??= gl.createTexture());
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.ALPHA, gl.ALPHA, gl.UNSIGNED_BYTE, canvas);
        // Never draw without a valid visibility mask, including on a
        // failed allocation that left an older texture bound.
        if (gl.getError() !== gl.NO_ERROR) { gl.bindVertexArray(null); return false; }
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE_MINUS_DST_ALPHA, gl.ONE);
      gl.drawArrays(gl.POINTS, 0, pixels.length);
      if (probe && canvas) {
        const rgba = new Uint8Array(4);
        gl.readPixels(probe.x, h-1-probe.y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        probe.visible = !!rgba[3];
      }
      gl.disable(gl.BLEND);
      gl.bindVertexArray(null);
    };
  }

  let meshPass, inferencePass, lastPoints, samplePass;
  let canBlit = true;
  const meshComposites = [];
  // Check a proposed pixel against all original disks before moving any
  // center. The grid includes expanded footprints and aligned singletons.
  function retainTinyPoints(misses, used, size, depthPerPixel) {
    const w = layer.width, h = layer.height;
    const cols = Math.ceil(w / 8), rows = Math.ceil(h / 8);
    if (cols * rows > 1048576) return;
    const heads = new Int32Array(cols * rows), next = new Int32Array(used / 13);
    let maximum = 1;
    for (let i = 0, j = 0; j < used; i++, j += 13) {
      const x = (packed[j] + 1) * w * .5, y = (1 - packed[j + 1]) * h * .5;
      if (!(x >= 0 && y >= 0 && x <= w && y <= h)) continue;
      const key = Math.min(rows - 1, y >> 3) * cols + Math.min(cols - 1, x >> 3);
      next[i] = heads[key];
      heads[key] = i + 1;
      maximum = Math.max(maximum, size * (1 + packed[j + 2] * .17) * packed[j + 8]);
    }
    const range = Math.ceil((maximum * .5 + 1.04) / 8);
    // Guard the one-pixel rim of a nearer supported surface. Match the
    // local fit's depth spread, converted from window to projected depth.
    const depthLimit = 4 * Math.min(.004, 8 * depthPerPixel);
    let budget = 500000;
    search: for (let i = 0; i < misses.length; i += 3) {
      const target = misses[i], cx = misses[i + 1], cy = misses[i + 2];
      const col = cx >> 3, row = cy >> 3;
      for (let y = Math.max(0, row - range); y <= Math.min(rows - 1, row + range); y++) {
        for (let x = Math.max(0, col - range); x <= Math.min(cols - 1, col + range); x++) {
          for (let q = heads[y * cols + x] - 1; q >= 0; q = next[q] - 1) {
            if (--budget < 0) return; // Dense stacks keep the original rendering.
            const j = q * 13;
            if (j === target) continue;
            const dx = (packed[j] + 1) * w * .5 - cx;
            const dy = (1 - packed[j + 1]) * h * .5 - cy;
            const r = .5 * Math.max(1, size * (1 + packed[j + 2] * .17) * packed[j + 8]) + .04;
            const delta = packed[j + 2] - packed[target + 2];
            const distance2 = dx * dx + dy * dy;
            if (distance2 <= r * r ||
                (delta > 0 && Math.abs(dx) <= .501 && Math.abs(dy) <= .501) ||
                (delta > depthLimit && packed[j + 12] && distance2 <= (r + 1) ** 2)) {
              misses[i] = -1;
              continue search;
            }
          }
        }
      }
    }
    for (let i = 0; i < misses.length; i += 3) {
      const j = misses[i];
      if (j < 0) continue;
      packed[j] = 2 * misses[i + 1] / w - 1;
      packed[j + 1] = 1 - 2 * misses[i + 2] / h;
    }
  }

  // The viewer has already reset core, support and pixel snapping for
  // quick LOD frames. Keep the CPU doubles and the same 13-float VAO.
  function packMotion(points, width, height, project, out) {
    for (let j = 0, i = 0; j < points.length; j++) {
      const p = points[j], xyz = p.coord, rgb = p.rgb;
      project(xyz[0], xyz[1], xyz[2], p);
      out[i++] = 2 * p.sx / width - 1;
      out[i++] = 1 - 2 * p.sy / height;
      out[i++] = p.depth;
      out[i++] = rgb[0];
      out[i++] = rgb[1];
      out[i++] = rgb[2];
      out[i++] = p.i + 1;
      out[i++] = p.changed ? 1 : 0;
      out[i++] = p.sizeFactor;
      out[i++] = 0;
      out[i++] = 0;
      out[i++] = 0;
      out[i++] = 0;
    }
  }

  function drawPoints(points, width, height, ratio, size, mark, view, lighting, surfels,
                      moving, pointsOnly, useMesh, depthPerPixel, motionCamera) {
    // Don't reallocate on each switch between the full LOD and a preview.
    // Release larger whole-file buffers when returning to smaller views.
    const used = points.length * 13;
    if (used > packed.length || (used < packed.length && packed.length > 65000 * 13)) {
      packed = new Float32Array(used);
    }
    const needsNormals = lighting || surfels;
    if (needsNormals && normalPoints !== points) {
      normals = cachedSurfaceNormals(points);
      normalPoints = points;
    }
    let i = 0, expanded = false, enhanced = false;
    const zeroNormal = [0, 0, 0, 0];
    const scaleX = layer.width / width, scaleY = layer.height / height;
    // Only settled, unlit LOD sprites use this fallback. The small margin
    // avoids snapping points on the rasterizer's subpixel rounding boundary.
    const probe = !moving && !mark && !needsNormals && points[0]?.sizeFactor !== undefined;
    const misses = [];
    if (motionCamera) packMotion(points, width, height, motionCamera, packed);
    else for (let index = 0; index < points.length; index++) {
      const point = points[index];
      const rawX = 2 * point.sx / width - 1, rawY = 1 - 2 * point.sy / height;
      let x = rawX, y = rawY;
      if (!pointsOnly && point.pixelCenter && !point.coreFactor) {
        // At a pixel corner a tiny circular sprite can miss every fragment.
        // Use the same physical pixel as pick(), leaving the projection and
        // source untouched. Preserve larger disks that cover the center.
        const px = point.sx * scaleX, py = point.sy * scaleY;
        const cx = Math.floor(px) + .5, cy = Math.floor(py) + .5;
        const diameter = size * ratio * (1 + point.depth * .17) * point.sizeFactor;
        if (ratio <= 1 || diameter <= 1 || (px - cx) ** 2 + (py - cy) ** 2 > .25 * diameter ** 2) {
          x = 2 * cx / layer.width - 1;
          y = 1 - 2 * cy / layer.height;
        }
      }
      if (probe && !point.pixelCenter && !point.coreFactor && !point.surfaceSupport &&
          point.sx >= 0 && point.sx < width && point.sy >= 0 && point.sy < height && Math.abs(point.depth) <= 2) {
        const d = Math.max(1, size * ratio * (1 + point.depth * .17) * point.sizeFactor);
        if (d < Math.SQRT2) {
          const px = point.sx * scaleX, py = point.sy * scaleY;
          const cx = Math.floor(px) + .5, cy = Math.floor(py) + .5;
          if ((px - cx) ** 2 + (py - cy) ** 2 > (.5 * d + .032) ** 2) misses.push(i, cx, cy);
        }
      }
      packed[i++] = x;
      packed[i++] = y;
      packed[i++] = point.depth;
      packed[i++] = point.rgb[0];
      packed[i++] = point.rgb[1];
      packed[i++] = point.rgb[2];
      packed[i++] = point.i + 1;
      packed[i++] = point.changed ? 1 : 0;
      // sizeLodPoints records the original size before enlarging a disk.
      // Recover that pass without modifying points or the cached projection.
      packed[i++] = pointsOnly && point.coreFactor ? point.coreFactor : point.sizeFactor ?? 1;
      const normal = needsNormals ? normals[index] : zeroNormal;
      packed[i++] = useMesh ? rawX : normal[0];
      packed[i++] = useMesh ? rawY : normal[1];
      packed[i++] = useMesh ? point.depth : normal[2];
      const core = !pointsOnly && !needsNormals && point.coreFactor > 0 && point.coreFactor < point.sizeFactor
        ? point.coreFactor : 0;
      if (core) expanded = true;
      const coverage = core || (!pointsOnly && !needsNormals && point.surfaceSupport ? -1 : 0);
      if (coverage) enhanced = true;
      packed[i++] = needsNormals ? normal[3] : coverage;
    }
    if (misses.length) retainTinyPoints(misses, used, size * ratio, depthPerPixel);
    // A provisional pose is never picked: syncFrame(true) first redraws
    // the exact ID buffer. Draw opaque motion sprites directly into the
    // canvas depth buffer, avoiding the extra ID attachment and full blit.
    const direct = directDepth && moving && !enhanced && !mark && !needsNormals;
    gl.viewport(0, 0, layer.width, layer.height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, direct ? null : fbo);
    gl.bindVertexArray(vao);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(pointsProgram);
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
    gl.bufferData(gl.ARRAY_BUFFER, packed, gl.DYNAMIC_DRAW, 0, used);
    gl.uniform1f(ptsSize, size * ratio);
    if (needsNormals) {
      const cy = Math.cos(view.yaw), sy = Math.sin(view.yaw);
      const cp = Math.cos(view.pitch), sp = Math.sin(view.pitch);
      gl.uniform1f(scaleUniform, Math.min(width * .36, height * .60) * view.zoom * ratio);
      gl.uniform3f(rightUniform, cy, -sy, 0);
      gl.uniform3f(downUniform, sy * sp, cy * sp, -cp);
      gl.uniform3f(cameraUniform, sy * cp, cy * cp, sp);
      // Side light in camera coordinates keeps cylindrical and stepped faces legible.
      gl.uniform3f(lightUniform, -.38 * cy + sy * (.43 * sp + .82 * cp),
        .38 * sy + cy * (.43 * sp + .82 * cp), -.43 * cp + .82 * sp);
    }
    gl.uniform1i(lightingUniform, lighting);
    gl.uniform1i(surfelsUniform, surfels);
    gl.uniform1i(corePassUniform, false);
    gl.drawArrays(gl.POINTS, 0, points.length);
    // At equal depth, an enlarged disk must not steal a neighboring point's
    // center color or pick ID. Replay the original cores with the same depth
    // test, leaving nearer surfaces untouched.
    if (expanded) {
      gl.uniform1i(corePassUniform, true);
      gl.drawArrays(gl.POINTS, 0, points.length);
    }

    if (direct) {
      gl.bindVertexArray(null);
      gl.disable(gl.DEPTH_TEST);
      return null;
    }
    const closeUp = enhanced && view.zoom >= 2 && !mark;
    const blended = closeUp && blendProgram
      ? accumulate(points, size, ratio, depthPerPixel) : false;
    return { closeUp, blended };
  }

  function draw(points, width, height, ratio, size, strength, mark, view, lighting, surfels,
                moving = false, fit = false, mesh = null, inferred = null, markInfer = true, pointsOnly = false,
                pointLayer = null, showSupport = false, samples = null, separate = false, motionCamera = null) {
    if (gl.isContextLost()) throw new Error('WebGL context lost');
    if (samplePass && !samples) samplePass(null);
    resize(Math.round(width * ratio), Math.round(height * ratio));
    const depthPerPixel = .25 / (Math.min(width * .36, height * .60) * view.zoom);
    const canMesh = !lighting && !surfels && !moving && !mark && !pointsOnly && view.zoom >= 2;
    const key = canMesh && pointLayer;
    // Only the immediately preceding point targets (including IDs) and VAO
    // can be reused. Mesh and inference write to separate targets.
    if (!key || lastPoints?.key !== key || lastPoints.ratio !== ratio) {
      lastPoints = null;
      const result = drawPoints(points, width, height, ratio, size, mark, view, lighting, surfels,
        moving, pointsOnly, canMesh && (key || mesh?.length), depthPerPixel, motionCamera);
      if (!result) return layer;
      lastPoints = { key, ratio, ...result };
    }
    const { closeUp, blended } = lastPoints;
    const useMesh = mesh?.length && canMesh;
    const base = lastPoints.base;
    const hasBase = !!(base && (!base.mesh || (useMesh && base.mesh === mesh)) &&
      base.strength === strength && base.fit === fit && base.depthPerPixel === depthPerPixel);
    lastPoints.base = null;
    let pass = original;
    // Samples can arrive before the mesh. In that case every pixel
    // of the stored image is still usable, with no mesh raster needed.
    if (useMesh || hasBase) {
      meshPass ??= createMeshPass();
      pass = meshComposites[Number(closeUp && fit)] ??= composite(closeUp && fit, true);
      if (inferred?.indices.length) inferencePass ??= createInferencePass();
      if (useMesh) {
        gl.bindVertexArray(vao);
        meshPass.drawFaces(mesh, hasBase);
        if (hasBase) base.mesh = mesh;
      }
      if (hasBase) lastPoints.base = base;
    } else if (closeUp && fit && !moving) {
      pass = reconstruction ??= composite(true);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
    gl.disable(gl.DEPTH_TEST);
    // Keep the default shader and moving frames free of the extra
    // texture, compilation and neighborhood work.
    if (pass.xy) {
      const xy = pass.xy;
      for (const point of points) {
        xy[2 * point.i] = point.sx;
        xy[2 * point.i + 1] = height - point.sy;
      }
      gl.activeTexture(gl.TEXTURE4);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, Math.ceil(points.length / 256), gl.RG, gl.FLOAT, xy);
    }
    gl.useProgram(pass.shader);
    // Fractional device scales can round the two framebuffer axes differently.
    if (pass.xy) gl.uniform2f(pass.pixelToCss, 1 / (layer.width / width), 1 / (layer.height / height));
    if (useMesh || hasBase) gl.uniform1i(pass.hasBase, hasBase);
    gl.uniform1f(pass.strength, strength);
    gl.uniform1f(pass.ratio, ratio);
    gl.uniform1i(pass.mark, mark);
    gl.uniform1f(pass.depthPerPixel, depthPerPixel);
    gl.uniform1i(pass.enhanced, closeUp);
    gl.uniform1i(pass.blended, blended);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (canBlit && key && !useMesh && !hasBase && layer.width * layer.height >= 3000000 &&
        layer.width === gl.drawingBufferWidth && layer.height === gl.drawingBufferHeight) {
      try {
        meshPass ??= createMeshPass();
        canBlit = meshPass.storeBase();
        if (canBlit) lastPoints.base = { strength, fit, depthPerPixel };
      } catch {
        canBlit = false;
      }
    }
    if (useMesh && inferred?.indices.length) {
      inferencePass(inferred, width, height, markInfer ? ratio : 0, showSupport ? points : null);
    }
    if (samples && canMesh && samples.w === layer.width && samples.h === layer.height) {
      try {
        samplePass ??= createSamplePass();
        if (!separate && samplePass(samples) === false) samples.failed = true;
      } catch {
        // Optional resources must not turn off the mesh or inference layer.
        gl.bindVertexArray(null);
        gl.disable(gl.BLEND);
        samples.failed = true;
      }
    }
    return layer;
  }

  function pick(x, y, width, height, radius) {
    if (!ready || gl.isContextLost()) return null;
    const sx = layer.width / width, sy = layer.height / height;
    const cx = Math.floor(x * sx), cy = layer.height - 1 - Math.floor(y * sy);
    const left = Math.max(0, cx - Math.ceil(radius * sx));
    const bottom = Math.max(0, cy - Math.ceil(radius * sy));
    const w = Math.min(layer.width, cx + Math.ceil(radius * sx) + 1) - left;
    const h = Math.min(layer.height, cy + Math.ceil(radius * sy) + 1) - bottom;
    if (w <= 0 || h <= 0) return null;
    const pixels = new Uint8Array(w * h * 4);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo);
    gl.readBuffer(gl.COLOR_ATTACHMENT1);
    gl.readPixels(left, bottom, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    let nearest = radius ** 2, hit = null;
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) {
        const offset = (row * w + col) * 4;
        const id = pixels[offset] | (pixels[offset + 1] << 8) | (pixels[offset + 2] << 16);
        if (!id) continue;
        const distance = ((left + col - cx) / sx) ** 2 + ((bottom + row - cy) / sy) ** 2;
        if (distance < nearest) {
          nearest = distance;
          hit = id - 1;
        }
      }
    }
    return hit;
  }

  function overlay(samples, target) {
    try {
      if (!samplePass || gl.isContextLost() || samplePass(samples, target.canvas) === false) return false;
    } catch {
      gl.bindVertexArray(null);
      gl.disable(gl.BLEND);
      return false;
    }
    target.save();
    target.resetTransform();
    target.drawImage(layer, 0, 0);
    target.restore();
    return true;
  }
  // A large bookmark may reuse the live raster, never request a new one.
  function hasRaster(w, h) {
    return ready && !gl.isContextLost() && w <= limit && h <= limit &&
      layer.width === w && layer.height === h && gl.drawingBufferWidth === w && gl.drawingBufferHeight === h;
  }
  return { draw, pick, overlay, hasRaster, releaseSamples: () => samplePass?.(null) };
}
