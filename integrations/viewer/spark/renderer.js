import * as THREE from 'three';
import { PackedSplats, SparkRenderer, SplatMesh } from '@sparkjsdev/spark';
import { createEdl } from './edl.js';
import { STRIDE } from './surface.js';

export function create(onDirty, onError) {
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setClearColor(0, 0);
  const world = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 1, .1, 12);
  const spark = new SparkRenderer({
    renderer, onDirty, sortRadial: false, enableLod: false,
    maxStdDev: 2.2, minAlpha: .055, blurAmount: 0, preBlurAmount: 0,
  });
  world.add(spark);
  const edl = createEdl(renderer, spark);
  renderer.domElement.addEventListener('webglcontextlost', event => {
    event.preventDefault();
    onError(new Error('WebGL2 上下文已断开'));
  });

  let mesh = null;
  let points = null;
  let planar = 0;
  let worker = null;
  let fitMs = 0;
  let packMs = 0;

  function clear() {
    worker?.terminate();
    worker = null;
    if (mesh) {
      world.remove(mesh);
      mesh.dispose();
    }
    mesh = null;
    points = null;
    planar = 0;
    fitMs = 0;
    packMs = 0;
  }

  function load(next) {
    clear();
    points = next;
    const xyz = new Float32Array(next.length * 3);
    for (let i = 0; i < next.length; i++) xyz.set(next[i].coord, i * 3);
    const url = URL.createObjectURL(new Blob([__MOON_SURFACE_WORKER__], { type: 'text/javascript' }));
    try {
      const pending = new Worker(url);
      worker = pending;
      pending.onmessage = ({ data }) => {
        if (worker !== pending) return;
        worker.terminate();
        worker = null;
        fitMs = data.elapsed;
        try {
          pack(next, data.geometry);
        } catch (error) {
          onError(error);
        }
      };
      pending.onerror = event => {
        if (worker === pending) onError(new Error(event.message || '点云邻域计算失败'));
      };
      worker.postMessage(xyz, [xyz.buffer]);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function pack(next, geometry) {
    const start = performance.now();
    const packed = new PackedSplats();
    const center = new THREE.Vector3();
    const normal = new THREE.Vector3();
    const tangent = new THREE.Vector3();
    const bitangent = new THREE.Vector3();
    const scale = new THREE.Vector3();
    const basis = new THREE.Matrix4();
    const orientation = new THREE.Quaternion();
    const color = new THREE.Color();
    for (let i = 0; i < next.length; i++) {
      const { coord: [x, y, z], rgb } = next[i];
      const j = i * STRIDE;
      const tangentRadius = geometry[j + 6];
      const thickness = geometry[j + 8];
      center.set(x, -y, z);
      // Spark expects packed sRGB values when rendering into an sRGB canvas.
      color.setRGB(...rgb);
      if (tangentRadius) {
        planar++;
        scale.set(tangentRadius, geometry[j + 7], thickness);
        normal.set(geometry[j], -geometry[j + 1], geometry[j + 2]).normalize();
        tangent.set(geometry[j + 3], -geometry[j + 4], geometry[j + 5]).normalize();
        bitangent.crossVectors(normal, tangent).normalize();
        tangent.crossVectors(bitangent, normal);
        orientation.setFromRotationMatrix(basis.makeBasis(tangent, bitangent, normal));
      } else {
        // A compact isotropic sample cannot fill a gap as if it were a surface.
        scale.setScalar(thickness);
        orientation.identity();
      }
      packed.pushSplat(center, scale, orientation, tangentRadius ? .98 : .94, color);
    }
    const nextMesh = new SplatMesh({ packedSplats: packed, lod: false });
    mesh = nextMesh;
    world.add(mesh);
    packMs = performance.now() - start;
    nextMesh.initialized.then(() => {
      if (mesh === nextMesh) onDirty();
    }).catch(error => {
      if (mesh === nextMesh) onError(error);
    });
  }

  function draw(next, width, height, dpr, size, view, strength) {
    if (next !== points) load(next);
    if (!mesh?.isInitialized) return null;
    const w = Math.round(width * dpr), h = Math.round(height * dpr);
    if (renderer.domElement.width !== w || renderer.domElement.height !== h) renderer.setSize(w, h, false);
    const cy = Math.cos(view.yaw), sy = Math.sin(view.yaw);
    const cp = Math.cos(view.pitch), sp = Math.sin(view.pitch);
    const distance = 1 / .22;
    const scale = Math.min(width * .36, height * .60) * view.zoom;
    // Match the viewer's projection, including its vertical screen offset.
    camera.position.set(sy * cp, -cy * cp, sp).multiplyScalar(distance);
    camera.up.set(-sy * sp, cy * sp, cp);
    camera.lookAt(0, 0, 0);
    camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(height / (2 * scale * distance)));
    camera.setViewOffset(width, height, 0, height * .02, width, height);
    // A small pixel floor keeps subpixel returns visible without enlarging large kernels.
    spark.preBlurAmount = (.21 * size * dpr) ** 2;
    edl.draw(world, camera, w, h, dpr, strength);
    return stats().drawn ? renderer.domElement : null;
  }

  function stats() {
    const current = mesh && spark.display.mapping.some(entry => entry.node === mesh);
    return { packed: mesh?.packedSplats?.numSplats ?? 0, planar, fitMs, packMs, drawn: current ? spark.activeSplats : 0 };
  }

  function dispose() {
    clear();
    edl.dispose();
    spark.dispose();
    renderer.dispose();
  }

  return { clear, dispose, draw, stats };
}
