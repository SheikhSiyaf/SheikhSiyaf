// 3D "dollhouse" view of each room type.
import * as THREE from 'three';
import { stage, box, cyl, mat, mesh } from './kit.js';

export function roomViewer(holder) {
  const s = stage(holder, { position: [13, 11, 15], target: [0, 1, 0] });
  const { scene } = s;
  scene.background = new THREE.Color('#e9f2f1');
  const sun = new THREE.DirectionalLight('#fff1d8', 2.2);
  sun.position.set(8, 14, 6); sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  Object.assign(sun.shadow.camera, { left: -12, right: 12, top: 12, bottom: -12 });
  scene.add(sun, new THREE.HemisphereLight('#ffffff', '#b9a27c', 1.2));
  let group = new THREE.Group();

  const bed = (x, z, w) => {
    box(group, w + 0.3, 0.45, 3.3, mat('#8b6a48'), x, 0.35, z);
    box(group, w, 0.4, 3, mat('#ffffff'), x, 0.75, z + 0.1);
    box(group, w + 0.05, 0.12, 1.5, mat('#1c8c8c'), x, 0.99, z + 0.85);
    box(group, w + 0.3, 1.5, 0.2, mat('#8b6a48'), x, 0.85, z - 1.6);
    for (const dx of w > 2 ? [-w / 4, w / 4] : [0]) box(group, Math.min(w - 0.3, 1), 0.25, 0.6, mat('#f3e9d6'), x + dx, 1.05, z - 1);
  };
  const lamp = (x, z) => {
    box(group, 0.7, 0.7, 0.7, mat('#a47c55'), x, 0.4, z);
    cyl(group, 0.04, 0.04, 0.5, mat('#444444'), x, 1, z, 8);
    cyl(group, 0.2, 0.34, 0.4, mat('#fff0cc', { emissive: '#ffb84d', emissiveIntensity: 0.6 }), x, 1.4, z);
  };
  const sofa = (x, z, turn) => {
    const g = new THREE.Group(); g.position.set(x, 0, z); g.rotation.y = turn; group.add(g);
    box(g, 2.8, 0.55, 1.1, mat('#e8664f'), 0, 0.45, 0);
    box(g, 2.8, 0.8, 0.3, mat('#d9573f'), 0, 0.9, -0.5);
    for (const dx of [-1.45, 1.45]) box(g, 0.25, 0.8, 1.1, mat('#d9573f'), dx, 0.55, 0);
    cyl(g, 0.65, 0.65, 0.1, mat('#8b6a48'), 0, 0.55, 1.5);
    cyl(g, 0.08, 0.08, 0.5, mat('#8b6a48'), 0, 0.28, 1.5, 8);
  };
  const plant = (x, z) => {
    cyl(group, 0.35, 0.25, 0.6, mat('#c9764f'), x, 0.35, z);
    mesh(group, new THREE.IcosahedronGeometry(0.65, 0), mat('#3f8a4a', { flatShading: true }), x, 1.15, z);
  };

  const show = (id) => {
    scene.remove(group);
    group.traverse((o) => o.geometry?.dispose());
    group = new THREE.Group(); scene.add(group);
    const w = id === 'family' ? 13 : 10, d = 8;
    box(group, w, 0.3, d, mat('#d8b98c'), 0, -0.15, 0);
    box(group, w, 3.6, 0.25, mat('#f6efe2'), 0, 1.8, -d / 2);
    box(group, 0.25, 3.6, d, mat('#efe6d4'), -w / 2, 1.8, 0);
    const glass = mat('#9fd8ea', { emissive: '#3b8fa8', emissiveIntensity: 0.35, roughness: 0.1 });
    box(group, 0.1, 2.2, 3.4, glass, -w / 2 + 0.17, 1.8, 0.3);
    box(group, 2.4, 1.3, 0.1, glass, w / 4, 2.2, -d / 2 + 0.17);
    box(group, 4.4, 0.04, 3.4, mat('#f3e9d6'), -1, 0.03, 0.8);

    if (id === 'family') {
      bed(-3.6, -2.1, 2.6); lamp(-5.6, -3.2);
      bed(2.2, -2.1, 1.3); bed(4.6, -2.1, 1.3); lamp(3.4, -3.2);
      sofa(-3.4, 1.9, Math.PI / 2);
      box(group, 3, 1, 0.9, mat('#1c8c8c'), 4.4, 0.5, 2.9);
      box(group, 3.1, 0.1, 1, mat('#ffffff'), 4.4, 1.05, 2.9);
      plant(-1, -3.2);
    } else {
      bed(-1.5, -2.1, 2.7); lamp(-3.7, -3.2); lamp(0.7, -3.2);
      sofa(3.2, -1.2, -Math.PI / 2);
      plant(-4.2, 3.1); plant(4.2, -3.1);
    }

    // Outdoor deck
    box(group, w, 0.25, 3, mat('#b98a5a'), 0, -0.2, d / 2 + 1.5);
    if (id === 'villa') {
      box(group, w + 8, 0.2, d + 9, mat('#1fa6b8', { roughness: 0.15 }), 0, -1.6, 1.5);
      for (const x of [-4.5, 4.5]) for (const z of [-3.5, 6.5]) cyl(group, 0.2, 0.2, 1.5, mat('#6f5036'), x, -0.9, z, 8);
      box(group, 3.4, 0.2, 2.2, mat('#36c9dc', { emissive: '#0b6f80' }), 2.6, 0, d / 2 + 1.5);
      box(group, 1.4, 0.06, 1.4, mat('#36c9dc', { emissive: '#0b6f80' }), 2.8, 0.03, 1.8);
    } else {
      for (const x of [-2, 2]) box(group, 0.8, 0.25, 1.9, mat('#ffffff'), x, 0.15, d / 2 + 1.6);
      plant(w / 2 - 0.7, d / 2 + 2.3);
    }
  };
  return { show, zoom: s.zoom };
}
