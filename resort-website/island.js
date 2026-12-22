// The 3D resort: island, lagoon, lodge, villas, pool and palms, with day, sunset and night looks.
import * as THREE from 'three';
import { stage, mesh, box, cyl, mat, calm } from './kit.js';

const LOOKS = {
  day:    { top: '#4aa3df', low: '#cdeefa', sea: '#1fa6b8', sun: '#fff3d6', power: 2.6, fill: 1.1, pos: [30, 45, 20], glow: 0,   stars: 0 },
  sunset: { top: '#4b3f8f', low: '#ffb27a', sea: '#3f86b8', sun: '#ffc08a', power: 2.2, fill: 1.3, pos: [-45, 20, 18], glow: 1.1, stars: 0 },
  night:  { top: '#050b1f', low: '#1b2c52', sea: '#0b3350', sun: '#9db8ff', power: 0.7, fill: 0.35, pos: [-20, 35, -25], glow: 2.4, stars: 1 },
};

export const SPOTS = [
  { id: 'all',    label: 'Whole resort', at: [0, 2, 2],     from: [40, 22, 50] },
  { id: 'lodge',  label: 'Main lodge',   at: [-3, 4, -6],   from: [8, 12, 16] },
  { id: 'pool',   label: 'Pool',         at: [6, 2, 4],     from: [18, 13, 20] },
  { id: 'villas', label: 'Water villas', at: [4, 2, 24],    from: [27, 13, 40] },
  { id: 'beach',  label: 'Beach',        at: [-14, 2, 6],   from: [-30, 11, 22] },
];

export function island(holder) {
  const glow = new THREE.MeshStandardMaterial({ color: '#2b3b47', emissive: '#ffc36b', emissiveIntensity: 0, roughness: 0.3 });
  const tags = new Map(SPOTS.slice(1).map((s) => [s.id, holder.querySelector(`[data-tag="${s.id}"]`)]));
  const fronds = [];
  let flight = null, water, waterBase;

  const s = stage(holder, {
    position: SPOTS[0].from,
    target: SPOTS[0].at,
    shift: (w, h) => (w < h ? [0, h * 0.17] : [w * 0.17, h * 0.07]),
    onFrame(t, dt) {
      const p = water.geometry.attributes.position;
      for (let i = 0; i < p.count; i++) {
        const x = waterBase[i * 3], y = waterBase[i * 3 + 1];
        p.setZ(i, Math.sin(x * 0.18 + t * 1.1) * 0.18 + Math.cos(y * 0.23 + t * 0.8) * 0.16);
      }
      p.needsUpdate = true;
      water.geometry.computeVertexNormals();
      fronds.forEach((f, i) => { f.rotation.z = Math.sin(t * 1.3 + i) * 0.04; });
      if (flight) {
        flight.k = Math.min(1, flight.k + dt / (calm ? 0.01 : 1.2));
        const e = flight.k * flight.k * (3 - 2 * flight.k);
        s.camera.position.lerpVectors(flight.from, flight.to, e);
        s.controls.target.lerpVectors(flight.a, flight.b, e);
        if (flight.k === 1) flight = null;
      }
      for (const spot of SPOTS.slice(1)) {
        const v = new THREE.Vector3(spot.at[0], spot.at[1] + 5, spot.at[2]).project(s.camera);
        const el = tags.get(spot.id);
        el.style.transform = `translate(${(v.x + 1) / 2 * holder.clientWidth}px, ${(1 - v.y) / 2 * holder.clientHeight}px) translate(-50%, -100%)`;
        el.hidden = v.z > 1 || Math.abs(v.x) > 0.8 || Math.abs(v.y) > 0.9;
      }
    },
  });
  const { scene, camera, controls, renderer } = s;
  controls.addEventListener('start', () => { flight = null; controls.autoRotate = false; });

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

  // Sea and island
  const seaMat = new THREE.MeshStandardMaterial({ color: '#1fa6b8', roughness: 0.45, metalness: 0.1, transparent: true, opacity: 0.92, flatShading: true });
  water = mesh(scene, new THREE.PlaneGeometry(600, 600, 150, 150), seaMat, 0, 0, 0);
  water.rotation.x = -Math.PI / 2;
  water.castShadow = false;
  waterBase = water.geometry.attributes.position.array.slice();
  const land = new THREE.Group();
  land.scale.z = 0.8;
  scene.add(land);
  cyl(land, 22, 27, 2, mat('#ecd4a0'), 0, 0, 0, 48);
  cyl(land, 16.5, 18, 0.5, mat('#7fae5a'), -1, 1.2, -2, 40);
  const G = 1.45; // ground height

  const window_ = (p, w, h, x, y, z) => box(p, w, h, 0.12, glow, x, y, z);
  const roof = (p, r, h, x, y, z) => { const m = mesh(p, new THREE.ConeGeometry(r, h, 4), mat('#9a6b43'), x, y, z); m.rotation.y = Math.PI / 4; return m; };

  // Main lodge
  const lodge = new THREE.Group();
  lodge.position.set(-3, G, -7);
  scene.add(lodge);
  box(lodge, 11, 3, 5.5, mat('#f6efe2'), 0, 1.5, 0);
  box(lodge, 12, 0.3, 6.5, mat('#9a6b43'), 0, 3.15, 0);
  box(lodge, 6.5, 2.4, 4.4, mat('#f6efe2'), 0, 4.5, 0);
  roof(lodge, 5.4, 2.4, 0, 6.9, 0);
  for (let i = -4; i <= 4; i += 2) window_(lodge, 1.1, 1.8, i, 1.3, 2.78);
  for (let i = -2; i <= 2; i += 2) window_(lodge, 1.2, 1.3, i, 4.5, 2.23);
  for (let i = -5; i <= 5; i += 2.5) cyl(lodge, 0.13, 0.13, 3, mat('#ffffff'), i, 1.5, 3.15);

  // Garden suites
  [[-12, -5, 0.6], [-11, 2, 1.0], [9, -8, -0.6]].forEach(([x, z, r]) => {
    const g = new THREE.Group();
    g.position.set(x, G, z); g.rotation.y = r; scene.add(g);
    box(g, 3.6, 2.2, 3, mat('#f6efe2'), 0, 1.1, 0);
    roof(g, 3.1, 1.7, 0, 3.05, 0);
    window_(g, 1.8, 1.4, 0, 0.95, 1.52);
  });

  // Pool and loungers
  cyl(scene, 4.4, 4.4, 0.25, mat('#fbf7ee'), 6, G + 0.05, 3.5, 48);
  cyl(scene, 3.8, 3.8, 0.1, mat('#36c9dc', { roughness: 0.08, emissive: '#0b6f80' }), 6, G + 0.2, 3.5, 48);
  [[0.2, '#e8664f'], [1.2, '#ffffff'], [2.3, '#e8664f'], [-0.9, '#ffffff']].forEach(([a, c]) => {
    const x = 6 + Math.cos(a) * 5.4, z = 3.5 + Math.sin(a) * 5.4;
    const bed = box(scene, 0.8, 0.25, 1.8, mat('#ffffff'), x, G + 0.25, z);
    bed.rotation.y = -a + Math.PI / 2;
    cyl(scene, 0.05, 0.05, 2.2, mat('#8b6a48'), x + 0.7, G + 1.1, z, 8);
    mesh(scene, new THREE.ConeGeometry(1.1, 0.5, 12), mat(c), x + 0.7, G + 2.3, z);
  });

  // Boardwalk and overwater villas
  const wood = mat('#b98a5a');
  box(scene, 1.8, 0.25, 22, wood, 2, 1.1, 24);
  for (let z = 17; z <= 35; z += 3) for (const x of [1.3, 2.7]) cyl(scene, 0.14, 0.14, 2.4, mat('#6f5036'), x, -0.1, z, 8);
  [[-4, 22], [8, 22], [-4, 28], [8, 28], [-4, 34], [8, 34]].forEach(([x, z]) => {
    const side = Math.sign(x - 2);
    box(scene, 3.4, 0.2, 0.9, wood, 2 + side * 2.4, 1.1, z);
    const g = new THREE.Group();
    g.position.set(x, 1.1, z); g.rotation.y = side * Math.PI / 2; scene.add(g);
    box(g, 4.2, 0.3, 4.4, wood, 0, 0, 0);
    for (const px of [-1.6, 1.6]) for (const pz of [-1.6, 1.6]) cyl(g, 0.16, 0.16, 2.2, mat('#6f5036'), px, -1.1, pz, 8);
    box(g, 3.2, 1.9, 2.6, mat('#f6efe2'), 0, 1.1, -0.6);
    roof(g, 2.9, 1.7, 0, 2.9, -0.6);
    window_(g, 2.2, 1.35, 0, 0.9, 0.74);
  });

  // Palms
  const leaf = new THREE.ConeGeometry(0.42, 2.8, 4);
  leaf.scale(1, 1, 0.22); leaf.translate(0, 1.4, 0);
  [[-17, 4], [-15, 10], [-9, 11], [-3, 12], [13, 9], [17, 1], [15, -6], [5, -13], [-9, -12], [-16, -9], [11, -1], [-7, 1], [1, 8], [-18, -2], [12, -11]]
    .forEach(([x, z], i) => {
      const g = new THREE.Group();
      g.position.set(x, G - 0.4, z * 0.92); g.scale.setScalar(0.85 + (i % 4) * 0.12); scene.add(g);
      const lean = ((i % 3) - 1) * 0.12;
      const trunk = cyl(g, 0.16, 0.3, 4.6, mat('#8b6a48'), -Math.sin(lean) * 2.3, 2.3, 0, 8);
      trunk.rotation.z = lean;
      const crown = new THREE.Group();
      crown.position.set(-Math.sin(lean) * 4.6, 4.6, 0); g.add(crown); fronds.push(crown);
      for (let k = 0; k < 7; k++) {
        const arm = new THREE.Group();
        arm.rotation.y = (k / 7) * Math.PI * 2; crown.add(arm);
        mesh(arm, leaf, mat(k % 2 ? '#3f8a4a' : '#4fa055'), 0, 0, 0).rotation.z = 1.85;
      }
    });

  // Boat and lanterns
  const boat = new THREE.Group();
  boat.position.set(-23, 0.45, 18); boat.rotation.y = 0.7; scene.add(boat);
  box(boat, 5, 0.8, 1.7, mat('#ffffff'), 0, 0, 0);
  cyl(boat, 0.07, 0.07, 4.5, mat('#8b6a48'), 0, 2.4, 0, 8);
  const sail = mesh(boat, new THREE.ConeGeometry(1.6, 3.6, 3), mat('#fff3df'), 0.85, 2.7, 0);
  sail.scale.z = 0.05;
  for (let z = 17; z <= 35; z += 4.5) {
    cyl(scene, 0.05, 0.05, 0.9, mat('#6f5036'), 2.8, 1.6, z, 6);
    mesh(scene, new THREE.SphereGeometry(0.18, 8, 8), glow, 2.8, 2.15, z);
  }
  const warm = [[-3, 4, -3], [2, 3, 24], [2, 3, 32]].map((p) => {
    const l = new THREE.PointLight('#ffb45c', 0, 22, 1.6);
    l.position.set(...p); scene.add(l); return l;
  });

  const look = (name) => {
    const k = LOOKS[name];
    sky.material.uniforms.top.value.set(k.top);
    sky.material.uniforms.low.value.set(k.low);
    scene.fog.color.set(k.low);
    seaMat.color.set(k.sea);
    sun.color.set(k.sun); sun.intensity = k.power; sun.position.set(...k.pos);
    hemi.intensity = k.fill; hemi.color.set(k.low);
    glow.emissiveIntensity = k.glow;
    warm.forEach((l) => { l.intensity = k.glow * 16; });
    stars.visible = k.stars === 1;
    renderer.domElement.dataset.look = name;
  };

  const fly = (id) => {
    const spot = SPOTS.find((x) => x.id === id);
    controls.autoRotate = id === 'all' && !calm;
    flight = { k: 0, from: camera.position.clone(), to: new THREE.Vector3(...spot.from), a: controls.target.clone(), b: new THREE.Vector3(...spot.at) };
  };
  return { look, fly, zoom: s.zoom };
}
