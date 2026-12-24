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
        rgba = vec4(tint, 1.);
        gl_FragDepth = .5 - .25 * depth;
      }`);
    const target = gl.createFramebuffer(), elements = gl.createBuffer();
    const attachments = [gl.createTexture(), gl.createTexture()];
    const passes = [];
    let width = 0, height = 0, previous;
    return (indices, fit) => {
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
      gl.enable(gl.DEPTH_TEST);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(shader);
      if (indices !== previous) {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elements);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
        previous = indices;
      }
      gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);
      return passes[Number(fit)] ??= composite(fit, true);
    };
  }

  let meshPass;
  function draw(points, width, height, ratio, size, strength, mark, view, lighting, surfels, moving = false, fit = false, mesh = null) {
    if (gl.isContextLost()) throw new Error('WebGL context lost');
    resize(Math.round(width * ratio), Math.round(height * ratio));
    // Don't reallocate on each switch between the full LOD and a preview.
    // Release larger whole-file buffers when returning to smaller views.
    const used = points.length * 13;
    if (used > packed.length || (used < packed.length && packed.length > 65000 * 13)) {
      packed = new Float32Array(used);
    }
    const needsNormals = lighting || surfels;
    const useMesh = mesh?.length && !needsNormals && !moving && !mark && view.zoom >= 2;
    if (needsNormals && normalPoints !== points) {
      normals = cachedSurfaceNormals(points);
      normalPoints = points;
    }
    let i = 0, expanded = false, enhanced = false;
    const zeroNormal = [0, 0, 0, 0];
    const scaleX = layer.width / width, scaleY = layer.height / height;
    for (let index = 0; index < points.length; index++) {
      const point = points[index];
      let x = 2 * point.sx / width - 1, y = 1 - 2 * point.sy / height;
      if (point.pixelCenter && !point.coreFactor) {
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
      packed[i++] = x;
      packed[i++] = y;
      packed[i++] = point.depth;
      packed[i++] = point.rgb[0];
      packed[i++] = point.rgb[1];
      packed[i++] = point.rgb[2];
      packed[i++] = point.i + 1;
      packed[i++] = point.changed ? 1 : 0;
      packed[i++] = point.sizeFactor ?? 1;
      const normal = needsNormals ? normals[index] : zeroNormal;
      packed[i++] = useMesh ? 2 * point.sx / width - 1 : normal[0];
      packed[i++] = useMesh ? 1 - 2 * point.sy / height : normal[1];
      packed[i++] = useMesh ? point.depth : normal[2];
      const core = !needsNormals && point.coreFactor > 0 && point.coreFactor < point.sizeFactor
        ? point.coreFactor : 0;
      if (core) expanded = true;
      const coverage = core || (!needsNormals && point.surfaceSupport ? -1 : 0);
      if (coverage) enhanced = true;
      packed[i++] = needsNormals ? normal[3] : coverage;
    }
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
      return layer;
    }
    const depthPerPixel = .25 / (Math.min(width * .36, height * .60) * view.zoom);
    const closeUp = enhanced && view.zoom >= 2 && !mark;
    const blended = closeUp && blendProgram
      ? accumulate(points, size, ratio, depthPerPixel) : false;
    let pass = original;
    if (useMesh) {
      meshPass ??= createMeshPass();
      pass = meshPass(mesh, closeUp && fit);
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
    if (pass.xy) gl.uniform2f(pass.pixelToCss, 1 / scaleX, 1 / scaleY);
    gl.uniform1f(pass.strength, strength);
    gl.uniform1f(pass.ratio, ratio);
    gl.uniform1i(pass.mark, mark);
    gl.uniform1f(pass.depthPerPixel, depthPerPixel);
    gl.uniform1i(pass.enhanced, closeUp);
    gl.uniform1i(pass.blended, blended);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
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

  return { draw, pick };
}
