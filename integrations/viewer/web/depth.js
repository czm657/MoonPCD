const normalCache = new WeakMap();

function cachedSurfaceNormals(points) {
  if (!normalCache.has(points)) normalCache.set(points, surfaceNormals(points));
  return normalCache.get(points);
}

// Estimate a local surface direction and spacing where samples support a plane.
function surfaceNormals(points) {
  const radius = Math.max(.012, Math.min(.060, 6 / Math.sqrt(points.length)));
  const unknown = [0, 0, 0, 0];
  const bins = new Map();
  const cell = ([x, y, z]) => [Math.floor(x / radius), Math.floor(y / radius), Math.floor(z / radius)];
  const key = (x, y, z) => (x * 256 + y) * 256 + z;
  const cells = points.map(p => cell(p.coord));
  for (const [i, c] of cells.entries()) {
    const id = key(...c);
    if (!bins.has(id)) bins.set(id, []);
    const bin = bins.get(id);
    // Bound work for duplicate coordinates and very uneven coverage.
    if (bin.length < 32) bin.push(i);
  }
  return points.map((point, i) => {
    const [cx, cy, cz] = cells[i];
    const [px, py, pz] = point.coord;
    let n = 0, weight = 0;
    let sx = 0, sy = 0, sz = 0, xx = 0, yy = 0, zz = 0, xy = 0, xz = 0, yz = 0;
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) {
      const nearby = bins.get(key(cx + a, cy + b, cz + c));
      if (!nearby) continue;
      for (const j of nearby) {
        const [x, y, z] = points[j].coord;
        const dx = x - px, dy = y - py, dz = z - pz;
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
  });
}

// Opaque point sprites, an ID buffer for picking, and depth-based edge shading.
function createDepthRenderer(onLoss) {
  const layer = document.createElement('canvas');
  const gl = layer.getContext('webgl2', { alpha: true, antialias: false });
  if (!gl) return null;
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

  const pointsProgram = program(`
    layout(location=0) in vec3 position;
    layout(location=1) in vec3 shade;
    layout(location=2) in vec2 pointInfo;
    layout(location=3) in vec4 surface;
    uniform float size;
    uniform float scale;
    uniform vec3 rightward;
    uniform vec3 downward;
    uniform vec3 cameraDirection;
    uniform vec3 lightDirection;
    uniform bool lighting;
    uniform bool surfels;
    flat out vec3 rgb;
    flat out vec2 idAndMark;
    flat out vec3 disk;
    void main() {
      gl_Position = vec4(position.xy, -position.z * .5, 1.);
      float diameter = max(1., size * (1. + position.z * .17));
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
      idAndMark = pointInfo;
    }`, `
    flat in vec3 rgb;
    flat in vec2 idAndMark;
    flat in vec3 disk;
    layout(location=0) out vec4 color;
    layout(location=1) out vec4 pointId;
    void main() {
      vec2 p = 2. * gl_PointCoord - 1.;
      float dz = -dot(p, disk.xy);
      if (dot(p, p) + dz * dz > 1.) discard;
      gl_FragDepth = gl_FragCoord.z - .25 * dz * disk.z;
      int id = int(idAndMark.x);
      color = vec4(rgb, 1.);
      pointId = vec4(vec3(float(id & 255), float((id >> 8) & 255), float((id >> 16) & 255)) / 255., idAndMark.y);
    }`);
  const compositeProgram = program(`
    void main() {
      vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
      gl_Position = vec4(p * 2. - 1., 0., 1.);
    }`, `
    uniform sampler2D colors;
    uniform sampler2D depths;
    uniform sampler2D ids;
    uniform float strength;
    uniform float pixelRatio;
    uniform bool mark;
    out vec4 rgba;
    const ivec2 directions[8] = ivec2[8](ivec2(1,0), ivec2(-1,0), ivec2(0,1), ivec2(0,-1),
      ivec2(1,1), ivec2(-1,-1), ivec2(-1,1), ivec2(1,-1));
    void main() {
      ivec2 p = ivec2(gl_FragCoord.xy);
      ivec2 edge = textureSize(depths, 0) - 1;
      vec4 color = texelFetch(colors, p, 0);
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
        rgba = vec4(0.);
        return;
      }
      if (strength == 0.) { rgba = color; return; }
      float center = texelFetch(depths, p, 0).r;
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
      rgba = vec4(color.rgb * max(.49, exp(-strength * 80. * response)), 1.);
    }`);

  const vao = gl.createVertexArray();
  const vertices = gl.createBuffer();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
  for (const [location, size, offset] of [[0, 3, 0], [1, 3, 12], [2, 2, 24], [3, 4, 32]]) {
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, size, gl.FLOAT, false, 48, offset);
  }
  const fbo = gl.createFramebuffer();
  const color = gl.createTexture(), ids = gl.createTexture(), depth = gl.createTexture();
  const ptsSize = gl.getUniformLocation(pointsProgram, 'size');
  const scaleUniform = gl.getUniformLocation(pointsProgram, 'scale');
  const rightUniform = gl.getUniformLocation(pointsProgram, 'rightward');
  const downUniform = gl.getUniformLocation(pointsProgram, 'downward');
  const cameraUniform = gl.getUniformLocation(pointsProgram, 'cameraDirection');
  const lightUniform = gl.getUniformLocation(pointsProgram, 'lightDirection');
  const lightingUniform = gl.getUniformLocation(pointsProgram, 'lighting');
  const surfelsUniform = gl.getUniformLocation(pointsProgram, 'surfels');
  gl.useProgram(compositeProgram);
  [color, depth, ids].forEach((texture, unit) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.uniform1i(gl.getUniformLocation(compositeProgram, ['colors', 'depths', 'ids'][unit]), unit);
  });
  const strengthUniform = gl.getUniformLocation(compositeProgram, 'strength');
  const ratioUniform = gl.getUniformLocation(compositeProgram, 'pixelRatio');
  const markUniform = gl.getUniformLocation(compositeProgram, 'mark');
  const limit = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
  let packed = new Float32Array(0);
  let normalPoints = null, normals;
  let ready = false;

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

  function draw(points, width, height, ratio, size, strength, mark, view, lighting, surfels) {
    if (gl.isContextLost()) throw new Error('WebGL context lost');
    resize(Math.round(width * ratio), Math.round(height * ratio));
    if (packed.length !== points.length * 12) packed = new Float32Array(points.length * 12);
    const needsNormals = lighting || surfels;
    if (needsNormals && normalPoints !== points) {
      normals = cachedSurfaceNormals(points);
      normalPoints = points;
    }
    let i = 0;
    for (const [index, point] of points.entries()) {
      packed[i++] = 2 * point.sx / width - 1;
      packed[i++] = 1 - 2 * point.sy / height;
      packed[i++] = point.depth;
      packed[i++] = point.rgb[0];
      packed[i++] = point.rgb[1];
      packed[i++] = point.rgb[2];
      packed[i++] = point.i + 1;
      packed[i++] = point.changed ? 1 : 0;
      const normal = needsNormals ? normals[index] : [0, 0, 0, 0];
      packed[i++] = normal[0];
      packed[i++] = normal[1];
      packed[i++] = normal[2];
      packed[i++] = normal[3];
    }
    gl.viewport(0, 0, layer.width, layer.height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.bindVertexArray(vao);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(pointsProgram);
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
    gl.bufferData(gl.ARRAY_BUFFER, packed, gl.DYNAMIC_DRAW);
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
    gl.drawArrays(gl.POINTS, 0, points.length);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
    gl.disable(gl.DEPTH_TEST);
    gl.useProgram(compositeProgram);
    gl.uniform1f(strengthUniform, strength);
    gl.uniform1f(ratioUniform, ratio);
    gl.uniform1i(markUniform, mark);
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
