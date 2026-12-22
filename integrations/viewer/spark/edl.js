import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

export function createEdl(renderer, spark) {
  const material = spark.material;
  const hook = 'if (encodeLinear) {';
  // The pinned Spark fragment program uses this hook after evaluating its
  // Gaussian footprint and opacity. Both passes then share exactly one projection.
  if (!material.fragmentShader.includes(hook)) throw new Error('Spark 片元接口与深度轮廓不兼容');
  const depthPass = { value: false };
  material.uniforms.moonDepthPass = depthPass;
  material.fragmentShader = 'uniform bool moonDepthPass;\n' + material.fragmentShader.replace(hook, `
    if (moonDepthPass) {
      if (rgba.a < .21) discard;
      fragColor = vec4(0.0);
      return;
    }
    ${hook}`);

  const color = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });
  const front = new THREE.WebGLRenderTarget(1, 1, { depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType) });
  const uniforms = {
    colors: { value: color.texture }, depths: { value: front.depthTexture },
    size: { value: new THREE.Vector2(1, 1) }, strength: { value: 0 },
    near: { value: 0 }, far: { value: 0 }, radius: { value: 1 },
  };
  const quad = new FullScreenQuad(new THREE.ShaderMaterial({
    uniforms, depthTest: false, depthWrite: false, blending: THREE.NoBlending,
    glslVersion: THREE.GLSL3,
    vertexShader: `void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }`,
    fragmentShader: `
      uniform sampler2D colors;
      uniform sampler2D depths;
      uniform ivec2 size;
      uniform float near;
      uniform float far;
      uniform int radius;
      uniform float strength;
      out vec4 fragColor;
      float eyeDistance(float z) { return near * far / (far - z * (far - near)); }
      void main() {
        ivec2 p = ivec2(gl_FragCoord.xy);
        vec4 rgba = texelFetch(colors, p, 0);
        if (strength <= 0.0 || rgba.a < .32) { fragColor = rgba; return; }
        float z = texelFetch(depths, p, 0).r;
        if (z < 1.0) {
          float center = eyeDistance(z);
          float response = 0.0;
          float valid = 0.0;
          for (int y = -1; y <= 1; ++y) for (int x = -1; x <= 1; ++x) {
            if (x == 0 && y == 0) continue;
            ivec2 q = clamp(p + radius * ivec2(x, y), ivec2(0), size - 1);
            float other = texelFetch(depths, q, 0).r;
            if (other >= 1.0 || texelFetch(colors, q, 0).a < .32) continue;
            response += max(0.0, log(center / eyeDistance(other)) - .0005);
            valid += 1.0;
          }
          if (valid >= 2.0) {
            float shade = max(.70, exp(-strength * 82.0 * response / valid));
            rgba.rgb *= mix(1.0, shade, smoothstep(.32, .77, rgba.a));
          }
        }
        fragColor = rgba;
      }`,
  }));

  const sparkBefore = spark.onBeforeRender.bind(spark);
  spark.onBeforeRender = (...args) => {
    sparkBefore(...args);
    // Keep the sRGB blending of the plain Spark canvas in the color target.
    if (renderer.getRenderTarget() === color) spark.uniforms.encodeLinear.value = false;
  };

  function draw(world, camera, width, height, dpr, strength) {
    color.setSize(width, height);
    uniforms.size.value.set(width, height);
    uniforms.radius.value = Math.round(dpr);
    uniforms.near.value = camera.near;
    uniforms.far.value = camera.far;
    uniforms.strength.value = strength;
    const autoUpdate = spark.autoUpdate;
    try {
      renderer.setRenderTarget(color);
      renderer.render(world, camera);
      if (strength > 0) {
        front.setSize(width, height);
        spark.autoUpdate = false;
        material.depthWrite = true;
        material.colorWrite = false;
        depthPass.value = true;
        renderer.setRenderTarget(front);
        renderer.render(world, camera);
      }
    } finally {
      depthPass.value = false;
      material.depthWrite = false;
      material.colorWrite = true;
      spark.autoUpdate = autoUpdate;
      renderer.setRenderTarget(null);
    }
    quad.render(renderer);
  }

  function dispose() {
    color.dispose();
    front.dispose();
    quad.material.dispose();
    quad.dispose();
  }

  return { draw, dispose };
}
