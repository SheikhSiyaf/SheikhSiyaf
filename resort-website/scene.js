// The opening 3D view: the resort grounds with water park, villas, homestays, stables, spa and restaurant.
// Stylised: it is not a measured model of the real property.
import * as THREE from 'three';
import { stage, mesh, box, cyl, mat, calm } from './kit.js';

const LOOKS = {
  day:    { top: '#4aa3df', low: '#cdeefa', sun: '#fff3d6', power: 2.6, fill: 1.1, pos: [30, 45, 20], glow: 0,   stars: 0 },
  sunset: { top: '#4b3f8f', low: '#ffb27a', sun: '#ffc08a', power: 2.2, fill: 1.3, pos: [-45, 20, 18], glow: 1.1, stars: 0 },
  night:  { top: '#050b1f', low: '#1b2c52', sun: '#9db8ff', power: 0.7, fill: 0.35, pos: [-20, 35, -25], glow: 2.4, stars: 1 },
};

const HOME = { at: [0, 1, 0], from: [34, 30, 50] };
// Where each page's label floats.
const SPOTS = { waterpark: [-13, 9, 2], villas: [15, 6, 2], homestays: [-17, 9, -15], riding: [-5, 4, 17], spa: [1, 5, 2], dining: [0, 9, -13] };

export function scene(holder) {
  const glow = new THREE.MeshStandardMaterial({ color: '#2b3b47', emissive: '#ffc36b', emissiveIntensity: 0, roughness: 0.3 });
  const tags = Object.keys(SPOTS).map((id) => [holder.querySelector(`[data-tag="${id}"]`), new THREE.Vector3(...SPOTS[id])]);
  const fronds = [], v = new THREE.Vector3();

  const s = stage(holder, {
    position: HOME.from,
    target: HOME.at,
    shift: (w, h) => (w < h ? [0, h * 0.17] : [w * 0.17, h * 0.07]),
    onFrame(t) {
      fronds.forEach((f, i) => { f.rotation.z = Math.sin(t * 1.3 + i) * 0.04; });
      for (const [el, at] of tags) {
        v.copy(at).project(s.camera);
        el.style.transform = `translate(${(v.x + 1) / 2 * holder.clientWidth}px, ${(1 - v.y) / 2 * holder.clientHeight}px) translate(-50%, -100%)`;
        el.hidden = v.z > 1 || Math.abs(v.x) > 0.8 || Math.abs(v.y) > 0.9;
      }
    },
  });
  const { scene, camera, controls, renderer } = s;
  controls.addEventListener('start', () => { controls.autoRotate = false; });

  // Sky, lights, stars
  const sky = mesh(scene, new THREE.SphereGeometry(300, 32, 16), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false,
    uniforms: { top: { value: new THREE.Color() }, low: { value: new THREE.Color() } },
    vertexShader: 'varying vec3 p; void main(){ p = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
    fragmentShader: 'uniform vec3 top; uniform vec3 low; varying vec3 p; void main(){ gl_FragColor = vec4(mix(low, top, smoothstep(0.0, 0.5, normalize(p).y)),1.0); \n#include <colorspace_fragment>\n }',
  }));
  sky.castShadow = sky.receiveShadow = false;
  const hemi = new THREE.HemisphereLight('#ffffff', '#8a7a5a', 1);
  const sun = new THREE.DirectionalLight('#ffffff', 2);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -45, right: 45, top: 45, bottom: -45, far: 160 });
  sun.shadow.bias = -0.0005;
  scene.add(hemi, sun);
  const starPos = [];
  for (let i = 0; i < 700; i++) {
    const v = new THREE.Vector3().randomDirection().multiplyScalar(280);
    starPos.push(v.x, Math.abs(v.y) + 15, v.z);
  }
  const stars = new THREE.Points(
    new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(starPos, 3)),
    new THREE.PointsMaterial({ color: '#ffffff', size: 1.1, sizeAttenuation: true, fog: false }));
  scene.add(stars);
  scene.fog = new THREE.Fog('#ffffff', 110, 290);

  // Grounds
  cyl(scene, 130, 130, 1, mat('#d9bf8c'), 0, -0.5, 0, 64);
  cyl(scene, 29, 29, 0.2, mat('#83ae5c'), 0, 0.05, 0, 64);
  const path = mat('#e9ddc2'), wood = mat('#8b6a48'), wall = mat('#f6efe2'), water = mat('#36c9dc', { roughness: 0.08, emissive: '#0b6f80' });
  box(scene, 3, 0.1, 40, path, 6, 0.2, 2);
  box(scene, 40, 0.1, 2.4, path, -1, 0.2, -6);

  const window_ = (p, w, h, x, y, z) => box(p, w, h, 0.12, glow, x, y, z);
  const roof = (p, r, h, x, y, z, c = '#9a6b43') => { const m = mesh(p, new THREE.ConeGeometry(r, h, 4), mat(c), x, y, z); m.rotation.y = Math.PI / 4; };
  const group = (x, z, turn = 0) => { const g = new THREE.Group(); g.position.set(x, 0.15, z); g.rotation.y = turn; scene.add(g); return g; };

  // Restaurant and coffee shop, with outdoor tables
  const hall = group(0, -15);
  box(hall, 12, 3.4, 6, wall, 0, 1.7, 0);
  box(hall, 13, 0.3, 7, wood, 0, 3.55, 0);
  box(hall, 7, 2.4, 4.6, wall, 0, 4.9, 0);
  roof(hall, 5.8, 2.4, 0, 7.3, 0);
  for (let i = -4.5; i <= 4.5; i += 1.8) window_(hall, 1.1, 2, i, 1.4, 3.03);
  for (let i = -2; i <= 2; i += 2) window_(hall, 1.2, 1.3, i, 4.9, 2.33);
  [-4.5, -1.5, 2.5].forEach((x, i) => {
    cyl(hall, 0.7, 0.7, 0.1, wall, x, 0.8, 5);
    cyl(hall, 0.05, 0.05, 2, wood, x, 1, 5, 8);
    mesh(hall, new THREE.ConeGeometry(1.2, 0.55, 12), mat(i % 2 ? '#ffffff' : '#e8664f'), x, 2.2, 5);
  });

  // Eight deluxe villas, two rows facing each other
  for (let i = 0; i < 8; i++) {
    const side = i % 2, g = group(side ? 20 : 12, -9 + Math.floor(i / 2) * 7, side ? -Math.PI / 2 : Math.PI / 2);
    box(g, 4.4, 2.3, 3.6, wall, 0, 1.15, 0);
    roof(g, 3.7, 1.7, 0, 3.15, 0);
    window_(g, 2.2, 1.4, -0.6, 1, 1.82);
    box(g, 0.9, 1.6, 0.14, wood, 1.4, 0.8, 1.82);
  }

  // Homestays
  [[-19, -12, 0.5], [-14, -15, 0.2], [-21, -6, 1]].forEach(([x, z, r]) => {
    const g = group(x, z, r);
    box(g, 3.4, 2, 3, mat('#e7c9a0'), 0, 1, 0);
    roof(g, 3, 1.5, 0, 2.75, 0, '#b85c43');
    window_(g, 1.5, 1.1, 0, 0.95, 1.52);
  });

  // Water park: pools, slide tower and two slides
  cyl(scene, 6.4, 6.4, 0.4, wall, -13, 0.25, 4, 48);
  cyl(scene, 5.8, 5.8, 0.1, water, -13, 0.46, 4, 48);
  cyl(scene, 2.4, 2.4, 0.4, wall, -6.5, 0.25, -1, 32);
  cyl(scene, 2, 2, 0.1, water, -6.5, 0.46, -1, 32);
  for (const x of [-20.2, -18.6]) for (const z of [-0.2, 1.4]) cyl(scene, 0.14, 0.14, 7, wall, x, 3.5, z, 8);
  box(scene, 2.4, 0.25, 2.4, wood, -19.4, 6.9, 0.6);
  roof(scene, 2, 1.1, -19.4, 8.8, 0.6, '#e8664f');
  const slide = (colour, points) => {
    const curve = new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(...p)));
    mesh(scene, new THREE.TubeGeometry(curve, 80, 0.5, 10), mat(colour, { roughness: 0.3 }), 0, 0, 0);
  };
  slide('#f2b33d', [[-19.4, 6.9, 0.8], [-20, 5.6, 5], [-16, 4.4, 8.5], [-12, 3, 7], [-12.5, 1.6, 4.5], [-14, 0.8, 3]]);
  slide('#e8664f', [[-18.8, 6.9, 0.4], [-16, 5.2, -1], [-13, 3.6, 0.5], [-10.5, 2, 2], [-11, 0.8, 4.5]]);
  [0.3, 1.1, 2, 2.8].forEach((a, i) => {
    const x = -13 + Math.cos(a) * 7.6, z = 4 + Math.sin(a) * 7.6;
    cyl(scene, 0.05, 0.05, 2.2, wood, x, 1.2, z, 8);
    mesh(scene, new THREE.ConeGeometry(1.1, 0.5, 12), mat(i % 2 ? '#ffffff' : '#1c8c8c'), x, 2.4, z);
  });

  // Spa pavilion
  const spa = group(1, 2);
  cyl(spa, 3.4, 3.6, 0.4, path, 0, 0.2, 0, 8);
  for (let i = 0; i < 8; i++) cyl(spa, 0.13, 0.13, 2.6, wall, Math.cos(i * Math.PI / 4) * 2.7, 1.7, Math.sin(i * Math.PI / 4) * 2.7, 8);
  mesh(spa, new THREE.ConeGeometry(3.7, 1.8, 8), mat('#1c8c8c'), 0, 3.9, 0);
  box(spa, 0.9, 0.5, 2, wall, 0, 0.7, 0);
  window_(spa, 0.5, 0.5, 1.6, 0.9, 0);

  // Riding paddock with horses
  cyl(scene, 6.6, 6.6, 0.08, mat('#c99f68'), -5, 0.2, 17, 40);
  for (let i = 0; i < 28; i++) {
    const a = (i / 28) * Math.PI * 2, x = -5 + Math.cos(a) * 6.6, z = 17 + Math.sin(a) * 6.6;
    cyl(scene, 0.09, 0.09, 1.1, wood, x, 0.7, z, 6);
    const b = a + Math.PI / 28;
    const rail = box(scene, 0.08, 0.1, 1.5, wood, -5 + Math.cos(b) * 6.56, 1, 17 + Math.sin(b) * 6.56);
    rail.rotation.y = -b;
  }
  [[-7, 15, 0.4, '#7a4a2b'], [-3, 19, 2.4, '#3b2a20'], [-4, 14.5, -1.2, '#c9b39a']].forEach(([x, z, r, c]) => {
    const g = group(x, z, r), coat = mat(c);
    box(g, 2, 0.9, 0.7, coat, 0, 1.45, 0);
    for (const lx of [-0.75, 0.75]) for (const lz of [-0.22, 0.22]) box(g, 0.18, 1.1, 0.18, coat, lx, 0.55, lz);
    box(g, 0.4, 1.1, 0.4, coat, 1.05, 2.1, 0).rotation.z = -0.55;
    box(g, 0.75, 0.38, 0.34, coat, 1.55, 2.6, 0).rotation.z = -0.25;
    box(g, 0.15, 0.8, 0.2, mat('#241a14'), -1.05, 1.35, 0).rotation.z = -0.35;
  });

  // Palms
  const leaf = new THREE.ConeGeometry(0.42, 2.8, 4);
  leaf.scale(1, 1, 0.22); leaf.translate(0, 1.4, 0);
  [[-24, 8], [-21, 14], [-16, 18], [4, 22], [10, 23], [24, 12], [25, -4], [21, -15], [9, -20], [-9, -21], [-23, -15], [16, 19], [3, 10], [-6, -8], [9, -9], [-26, 0]]
    .forEach(([x, z], i) => {
      const g = group(x, z);
      g.scale.setScalar(0.85 + (i % 4) * 0.12);
      cyl(g, 0.16, 0.3, 4.6, wood, 0, 2.3, 0, 8);
      const crown = new THREE.Group();
      crown.position.y = 4.6; g.add(crown); fronds.push(crown);
      for (let k = 0; k < 7; k++) {
        const arm = new THREE.Group();
        arm.rotation.y = (k / 7) * Math.PI * 2; crown.add(arm);
        mesh(arm, leaf, mat(k % 2 ? '#3f8a4a' : '#4fa055'), 0, 0, 0).rotation.z = 1.85;
      }
    });

  // Lanterns along the main path
  for (let z = -16; z <= 20; z += 6) {
    cyl(scene, 0.05, 0.05, 1.1, wood, 7.8, 0.75, z, 6);
    mesh(scene, new THREE.SphereGeometry(0.2, 8, 8), glow, 7.8, 1.45, z);
  }
  const warm = [[0, 4, -9], [16, 4, 2], [-12, 4, 6]].map((p) => {
    const l = new THREE.PointLight('#ffb45c', 0, 24, 1.6);
    l.position.set(...p); scene.add(l); return l;
  });

  const look = (name) => {
    const k = LOOKS[name];
    sky.material.uniforms.top.value.set(k.top);
    sky.material.uniforms.low.value.set(k.low);
    scene.fog.color.set(k.low);
    sun.color.set(k.sun); sun.intensity = k.power; sun.position.set(...k.pos);
    hemi.intensity = k.fill; hemi.color.set(k.low);
    glow.emissiveIntensity = k.glow;
    warm.forEach((l) => { l.intensity = k.glow * 16; });
    stars.visible = k.stars === 1;
    renderer.domElement.dataset.look = name;
  };
  const reset = () => { camera.position.set(...HOME.from); controls.autoRotate = !calm; };
  return { look, reset, zoom: s.zoom };
}
