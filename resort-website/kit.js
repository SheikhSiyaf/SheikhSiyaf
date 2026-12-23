// Shared 3D helpers: simple shapes, a renderer that rests when off screen.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

export const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

const cache = new Map();
export function mat(color, extra = {}) {
  const key = color + JSON.stringify(extra);
  if (!cache.has(key)) cache.set(key, new THREE.MeshStandardMaterial({ color, roughness: 0.85, ...extra }));
  return cache.get(key);
}

export function mesh(parent, geometry, material, x = 0, y = 0, z = 0) {
  const m = new THREE.Mesh(geometry, material);
  m.position.set(x, y, z);
  m.castShadow = m.receiveShadow = true;
  parent.add(m);
  return m;
}
export const box = (p, w, h, d, m, x, y, z) => mesh(p, new THREE.BoxGeometry(w, h, d), m, x, y, z);
export const cyl = (p, rt, rb, h, m, x, y, z, seg = 24) => mesh(p, new THREE.CylinderGeometry(rt, rb, h, seg), m, x, y, z);

export function stage(holder, { position, target, onFrame, shift }) {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  holder.prepend(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1, 0.5, 600);
  camera.position.set(...position);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(...target);
  controls.enableDamping = true;
  controls.enableZoom = false; // the mouse wheel keeps scrolling the page
  controls.enablePan = false;
  controls.minPolarAngle = 0.35;
  controls.maxPolarAngle = 1.38;
  controls.autoRotate = !calm;
  controls.autoRotateSpeed = 0.45;
  renderer.domElement.style.touchAction = 'pan-y'; // vertical swipes scroll, sideways swipes rotate

  const fit = () => {
    const w = holder.clientWidth, h = holder.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.fov = w < h ? 64 : 40; // widen on tall phone screens so the whole scene fits
    if (shift) { const [x, y] = shift(w, h); camera.setViewOffset(w, h, -x, -y, w, h); } // move the scene clear of the headline
    camera.updateProjectionMatrix();
  };
  new ResizeObserver(fit).observe(holder);
  fit();

  const clock = new THREE.Clock();
  let time = 0, visible = true;
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; }).observe(holder);
  renderer.setAnimationLoop(() => {
    const dt = Math.min(clock.getDelta(), 0.05);
    if (!visible) return;
    if (!calm) time += dt;
    onFrame?.(time, dt);
    controls.update();
    renderer.render(scene, camera);
  });

  const zoom = (factor) => {
    const offset = camera.position.clone().sub(controls.target);
    offset.setLength(THREE.MathUtils.clamp(offset.length() * factor, 8, 110));
    camera.position.copy(controls.target).add(offset);
  };
  return { renderer, scene, camera, controls, zoom };
}
