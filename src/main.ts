import * as THREE from 'three';
import * as CANNON from 'cannon-es';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import { Pane } from 'tweakpane';

// Scene setup
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 1000);
const renderer = new THREE.WebGLRenderer();
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1;
document.body.appendChild(renderer.domElement);

// Load HDR environment map
const rgbeLoader = new RGBELoader();
rgbeLoader.load('/textures/horn-koppe_spring_2k.hdr', function (texture) {
  texture.mapping = THREE.EquirectangularReflectionMapping;
  
  scene.background = texture;
  scene.environment = texture; // This provides realistic lighting to all materials
});

// Physics world - no gravity for energy conservation
const world = new CANNON.World({
  gravity: new CANNON.Vec3(0, 0, 0), // Zero gravity
});

// Use faster broadphase for many particles
world.broadphase = new CANNON.SAPBroadphase(world);
world.defaultContactMaterial.contactEquationStiffness = 1e9;
world.defaultContactMaterial.contactEquationRelaxation = 4;

// Perfect elasticity and no friction for energy conservation
world.defaultContactMaterial.restitution = 1.0; // Perfect bounce
world.defaultContactMaterial.friction = 0.0;    // No friction
world.defaultContactMaterial.frictionEquationStiffness = 0;
world.defaultContactMaterial.frictionEquationRelaxation = 0;

// Ground
const groundShape = new CANNON.Plane();
const groundBody = new CANNON.Body({ mass: 0 });
groundBody.addShape(groundShape);
groundBody.quaternion.setFromAxisAngle(new CANNON.Vec3(-1, 0, 0), Math.PI * 0.5);
world.addBody(groundBody);

const groundGeometry = new THREE.PlaneGeometry(20, 20);
const groundMaterial = new THREE.MeshLambertMaterial({ color: 0xcccccc });
const groundMesh = new THREE.Mesh(groundGeometry, groundMaterial);
groundMesh.rotation.x = -Math.PI / 2;
groundMesh.receiveShadow = true;
scene.add(groundMesh);

// Box walls
const boxSize = 15;
const wallThickness = 1.0;

// Create walls (5 sides + top rim segments around a central hole)
const boxOffset = boxSize / 8; // Lift box off ground plane
// Culling radius (distance from box center) beyond which escaped spheres are removed
const cullRadius = boxSize * 10; // tweakable; 10x box width
const cullRadius2 = cullRadius * cullRadius;

// Track walls so we can rebuild/update
let walls: { body: CANNON.Body; mesh: THREE.Mesh }[] = [];

function clearWalls() {
  walls.forEach((w) => {
    world.removeBody(w.body);
    scene.remove(w.mesh);
    w.mesh.geometry.dispose();
    (w.mesh.material as THREE.Material).dispose();
  });
  walls = [];
}

function buildWalls(holeFraction: number, opacity: number) {
  clearWalls();
  const clampedHoleFraction = THREE.MathUtils.clamp(holeFraction, 0, 1);
  const holeSize = clampedHoleFraction * boxSize; // side length of square hole
  const rim = (boxSize - holeSize) / 2; // width of the rim pieces

  // Base walls (right, left, back, front, bottom)
  const wallData: { pos: [number, number, number]; size: [number, number, number] }[] = [
    { pos: [boxSize/2, boxSize/2 + boxOffset, 0], size: [wallThickness, boxSize, boxSize] },     // right
    { pos: [-boxSize/2, boxSize/2 + boxOffset, 0], size: [wallThickness, boxSize, boxSize] },    // left
    { pos: [0, boxSize/2 + boxOffset, boxSize/2], size: [boxSize, boxSize, wallThickness] },     // back
    { pos: [0, boxSize/2 + boxOffset, -boxSize/2], size: [boxSize, boxSize, wallThickness] },    // front
    { pos: [0, boxOffset, 0], size: [boxSize, wallThickness, boxSize] },                          // bottom
  ];

  // Top wall: either 4 panels around a hole, or 1 solid slab if hole is zero
  if (rim > 0) {
    const yTop = boxSize + boxOffset;
    if (holeSize > 0) {
      const zOffset = (holeSize / 2) + (rim / 2);
      const xOffset = (holeSize / 2) + (rim / 2);
      // Front and Back center panels (span center width only, thin in Z)
      wallData.push(
        { pos: [0, yTop, -zOffset], size: [holeSize, wallThickness, rim] }, // front center panel
        { pos: [0, yTop, +zOffset], size: [holeSize, wallThickness, rim] }, // back center panel
        // Left and Right side panels (span full depth, thin in X)
        { pos: [-xOffset, yTop, 0], size: [rim, wallThickness, boxSize] }, // left side panel
        { pos: [+xOffset, yTop, 0], size: [rim, wallThickness, boxSize] }, // right side panel
      );
    } else {
      // No hole: solid top
      wallData.push({ pos: [0, yTop, 0], size: [boxSize, wallThickness, boxSize] });
    }
  }

  // Create wall bodies and meshes
  wallData.forEach((wall) => {
    const wallShape = new CANNON.Box(new CANNON.Vec3(wall.size[0]/2, wall.size[1]/2, wall.size[2]/2));
    const wallBody = new CANNON.Body({ mass: 0 });
    wallBody.addShape(wallShape);
    wallBody.position.set(wall.pos[0], wall.pos[1], wall.pos[2]);
    world.addBody(wallBody);

    const wallGeometry = new THREE.BoxGeometry(wall.size[0], wall.size[1], wall.size[2]);
    const wallMaterial = new THREE.MeshLambertMaterial({
      color: 0x444444,
      transparent: true,
      opacity: opacity,
    });
    const wallMesh = new THREE.Mesh(wallGeometry, wallMaterial);
    wallMesh.position.set(wall.pos[0], wall.pos[1], wall.pos[2]);
    scene.add(wallMesh);
    walls.push({ body: wallBody, mesh: wallMesh });
  });
}

function updateWallsOpacity(opacity: number) {
  walls.forEach((w) => {
    const mat = w.mesh.material as THREE.MeshLambertMaterial;
    mat.opacity = opacity;
    mat.transparent = opacity < 1;
    mat.needsUpdate = true;
  });
}

// Spheres
let spheres: { body: CANNON.Body; mesh: THREE.Mesh; radius: number }[] = [];
// Track bodies that have escaped so we only replace once per sphere
const escapedBodies = new Set<number>();

// Compute mass for a given radius, relative to the default sphere diameter of 2% of box size.
// Baseline: diameter = 2% of boxSize => radius = 1% of boxSize has mass = 1.0
function massForRadius(radius: number): number {
  const referenceRadius = boxSize * 0.01; // 1% of box size (since 2% diameter => 1% radius)
  const ratio = radius / referenceRadius;
  return Math.pow(ratio, 3);
}


// Function to check if a position overlaps with existing spheres (Pauli exclusion)
function isPositionValid(newPos: CANNON.Vec3, newRadius: number): boolean {
  const buffer = 1.1; // small safety margin to avoid initial overlap due to solver
  for (const sphere of spheres) {
    const distance = sphere.body.position.distanceTo(newPos);
    const minDist = (newRadius + sphere.radius) * buffer;
    if (distance < minDist) return false;
  }
  return true;
}

// Function to generate a non-overlapping position
function generateValidPosition(desiredRadius: number, maxAttempts: number = 5): CANNON.Vec3 | null {
  const bounds = boxSize / 2 - desiredRadius - 1; // Stay away from walls
  
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const pos = new CANNON.Vec3(
      (Math.random() - 0.5) * bounds * 2,
  boxOffset + desiredRadius + Math.random() * (boxSize - desiredRadius * 2),
      (Math.random() - 0.5) * bounds * 2
    );
    
  if (isPositionValid(pos, desiredRadius)) {
      return pos;
    }
  }
  // Give up after limited attempts
  return null;
}

// Function to clear existing spheres
function clearSpheres() {
  spheres.forEach(sphere => {
    world.removeBody(sphere.body);
    scene.remove(sphere.mesh);
    sphere.mesh.geometry.dispose();
    (sphere.mesh.material as THREE.Material).dispose();
  });
  spheres = [];
}

// Function to create spheres
function createSpheres(count: number = 5) {
  clearSpheres();
  
  for (let i = 0; i < count; i++) {
    // Physics sphere
  const radius = currentSpawnRadius();
  const sphereShape = new CANNON.Sphere(radius);
  const sphereBody = new CANNON.Body({ mass: massForRadius(radius) });
    sphereBody.addShape(sphereShape);
    
    // Remove all damping for energy conservation
    sphereBody.linearDamping = 0.0;  // No linear damping
    sphereBody.angularDamping = 0.0; // No angular damping
    
    // Generate non-overlapping position
  const validPosition = generateValidPosition(radius);
    if (!validPosition) {
      // Skip if we couldn't find room
      continue;
    }
    sphereBody.position.copy(validPosition);
    
    // Give them some initial velocity scaled by slider (new spheres only)
    const v = params.velocityMultiplier;
    sphereBody.velocity.set(
      (Math.random() - 0.5) * v,  // x in [-v/2, v/2]
      Math.random() * (v * 0.5),  // y in [0, v/2]
      (Math.random() - 0.5) * v   // z in [-v/2, v/2]
    );
    world.addBody(sphereBody);

    // Visual sphere
  const sphereGeometry = new THREE.SphereGeometry(radius, 16, 16);
    const sphereMaterial = new THREE.MeshLambertMaterial({ 
      color: new THREE.Color().setHSL(Math.random(), 0.7, 0.6) 
    });
    const sphereMesh = new THREE.Mesh(sphereGeometry, sphereMaterial);
    sphereMesh.castShadow = true;
    scene.add(sphereMesh);

  spheres.push({ body: sphereBody, mesh: sphereMesh, radius });
  }
}

// Helper: attempt to add a single sphere at a valid random position
function addSphereAtValidPosition(): boolean {
  const radius = currentSpawnRadius();
  const validPosition = generateValidPosition(radius);
  if (!validPosition) return false;

  const sphereShape = new CANNON.Sphere(radius);
  const sphereBody = new CANNON.Body({ mass: massForRadius(radius) });
  sphereBody.addShape(sphereShape);
  sphereBody.linearDamping = 0.0;
  sphereBody.angularDamping = 0.0;
  sphereBody.position.copy(validPosition);
  // Initial velocity follows the same slider scaling for consistency
  {
    const v = params.velocityMultiplier;
    sphereBody.velocity.set(
      (Math.random() - 0.5) * v,
      Math.random() * (v * 0.5),
      (Math.random() - 0.5) * v
    );
  }
  world.addBody(sphereBody);

  const sphereGeometry = new THREE.SphereGeometry(radius, 16, 16);
  const sphereMaterial = new THREE.MeshLambertMaterial({ 
    color: new THREE.Color().setHSL(Math.random(), 0.7, 0.6) 
  });
  const sphereMesh = new THREE.Mesh(sphereGeometry, sphereMaterial);
  sphereMesh.castShadow = true;
  scene.add(sphereMesh);

  spheres.push({ body: sphereBody, mesh: sphereMesh, radius });
  return true;
}

// Helper: detect if a sphere has escaped the box (through the hole or beyond sides)
function isEscapedPosition(pos: CANNON.Vec3, radius: number): boolean {
  const half = boxSize / 2 + radius;
  const topY = boxOffset + boxSize + radius;
  return (
    pos.y > topY ||
    pos.x > half || pos.x < -half ||
    pos.z > half || pos.z < -half
  );
}

// Current spawn radius from UI (% of box diameter)
function currentSpawnRadius(): number {
  const pct = THREE.MathUtils.clamp(params.sphereDiameterPercent, 1, 10);
  const diameter = (pct / 100) * boxSize;
  return diameter / 2;
}

// Lighting
const ambientLight = new THREE.AmbientLight(0x404040, 0.4);
scene.add(ambientLight);

const directionalLight = new THREE.DirectionalLight(0xffffff, 0.8);
directionalLight.position.set(10, 10, 5);
directionalLight.castShadow = true;
directionalLight.shadow.mapSize.width = 2048;
directionalLight.shadow.mapSize.height = 2048;
scene.add(directionalLight);

// Camera position and controls
camera.position.set(15, 10, 15);
// Look at the center of the aquarium box on init
camera.lookAt(0, boxOffset + boxSize / 2, 0);

// Add orbit controls for flying around the scene
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true; // Smooth camera movement
controls.dampingFactor = 0.05;
controls.screenSpacePanning = false;
controls.minDistance = 5;
controls.maxDistance = 50;
controls.maxPolarAngle = Math.PI; // Allow full rotation
// We'll disable OrbitControls to avoid orbiting around a target; we'll do game-like mouselook instead.
controls.enabled = false;

// --- WASD fly controls + mouselook ---
// Track pressed keys
const pressedKeys = new Set<string>();
// Base movement speed units per second (scaled by Shift)
const baseMoveSpeed = 5; // tweak as desired
// Clock for frame delta timing
const clock = new THREE.Clock();

function onKeyDown(e: KeyboardEvent) {
  const key = e.key.toLowerCase();
  pressedKeys.add(key);
  // Prevent page scroll for common movement keys
  if (['w', 'a', 's', 'd', 'q', 'e', ' '].includes(key)) {
    e.preventDefault();
  }
}

function onKeyUp(e: KeyboardEvent) {
  pressedKeys.delete(e.key.toLowerCase());
}

window.addEventListener('keydown', onKeyDown);
window.addEventListener('keyup', onKeyUp);

function applyFlyMovement(dt: number) {
  // Build movement vector from key state in camera space
  const fwd = new THREE.Vector3();
  camera.getWorldDirection(fwd).normalize();
  const right = new THREE.Vector3().crossVectors(fwd, camera.up).normalize();
  const up = new THREE.Vector3().copy(camera.up).normalize();

  const move = new THREE.Vector3();
  if (pressedKeys.has('w')) move.add(fwd);
  if (pressedKeys.has('s')) move.addScaledVector(fwd, -1);
  if (pressedKeys.has('d')) move.add(right);
  if (pressedKeys.has('a')) move.addScaledVector(right, -1);
  if (pressedKeys.has('e')) move.add(up);
  if (pressedKeys.has('q')) move.addScaledVector(up, -1);

  if (move.lengthSq() > 0) {
    move.normalize();
    let speed = baseMoveSpeed;
    if (pressedKeys.has('shift')) speed *= 3; // Boost with Shift
    move.multiplyScalar(speed * dt);
    camera.position.add(move);
  }
}

// Simple drag-to-look mouselook (no pointer lock)
const look = {
  dragging: false,
  sensitivity: 0.002, // radians per pixel
  yaw: 0,
  pitch: 0,
};

// Initialize yaw/pitch from current camera orientation
{
  camera.up.set(0, 1, 0);
  camera.rotation.setFromQuaternion(camera.quaternion, 'YXZ');
  look.yaw = camera.rotation.y;
  look.pitch = camera.rotation.x;
  camera.rotation.z = 0; // keep horizon level (no roll)
}

function onMouseDown(e: MouseEvent) {
  if (e.button !== 0) return; // left button only
  look.dragging = true;
}

function onMouseUp(e: MouseEvent) {
  if (e.button !== 0) return;
  look.dragging = false;
}

function onMouseMove(e: MouseEvent) {
  if (!look.dragging) return;
  const dx = (e as any).movementX ?? 0;
  const dy = (e as any).movementY ?? 0;
  look.yaw   -= dx * look.sensitivity;
  look.pitch -= dy * look.sensitivity;
  const maxPitch = Math.PI / 2 - 0.001;
  look.pitch = THREE.MathUtils.clamp(look.pitch, -maxPitch, maxPitch);
  camera.rotation.order = 'YXZ';
  camera.rotation.y = look.yaw;
  camera.rotation.x = look.pitch;
  camera.rotation.z = 0; // lock roll
}

// Wheel to dolly forward/back along view direction
function onWheel(e: WheelEvent) {
  e.preventDefault();
  const dir = new THREE.Vector3();
  camera.getWorldDirection(dir);
  const dollyScale = 0.005; // tune zoom sensitivity
  const amount = -e.deltaY * dollyScale; // wheel down => move back
  camera.position.addScaledVector(dir, amount);
}

// Attach mouselook and wheel to canvas only so UI panes are unaffected
renderer.domElement.addEventListener('mousedown', onMouseDown);
renderer.domElement.addEventListener('mouseup', onMouseUp);
renderer.domElement.addEventListener('mouseleave', () => (look.dragging = false));
renderer.domElement.addEventListener('mousemove', onMouseMove);
renderer.domElement.addEventListener('wheel', onWheel, { passive: false });

// Handle window resize
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// Animation state
let isAnimating = false;
let animationId: number;

// Animation loop
function animate() {
  if (!isAnimating) return;
  
  animationId = requestAnimationFrame(animate);
  
  // Update camera controls
  // (OrbitControls disabled) No orbit update; we use custom mouselook.
  
  // Use adaptive timestep for better performance with many particles
  world.fixedStep(1/60); // Back to 60Hz for better performance
  
  // Update spheres; detect escapes and cull far-away ones; then top-up to target
  let culled = 0;
  const centerY = boxOffset + boxSize / 2;
  const remaining: typeof spheres = [];
  for (const sphere of spheres) {
    const p = sphere.body.position;
    sphere.mesh.position.copy(p as any);
    sphere.mesh.quaternion.copy(sphere.body.quaternion as any);

    // Mark escape once
  if (isEscapedPosition(p, sphere.radius) && !escapedBodies.has(sphere.body.id)) {
      escapedBodies.add(sphere.body.id);
    }

    // Only cull escaped spheres; compute squared distance from box center
    if (escapedBodies.has(sphere.body.id)) {
      const dx = p.x;
      const dy = p.y - centerY;
      const dz = p.z;
      const d2 = dx*dx + dy*dy + dz*dz;
      if (d2 > cullRadius2) {
        // Remove and dispose
        world.removeBody(sphere.body);
        scene.remove(sphere.mesh);
        sphere.mesh.geometry.dispose();
        (sphere.mesh.material as THREE.Material).dispose();
        escapedBodies.delete(sphere.body.id);
        culled++;
        continue;
      }
    }

    remaining.push(sphere);
  }
  spheres = remaining;

  // After culling, try to top up to target count best-effort
  if (culled > 0) {
    const deficit = Math.max(0, params.ballCount - spheres.length);
    for (let i = 0; i < deficit; i++) {
      if (!addSphereAtValidPosition()) break; // stop early if no room
    }
  }
  
  renderer.render(scene, camera);
}

// Render loop for camera controls (always running)
function renderLoop() {
  requestAnimationFrame(renderLoop);
  const dt = clock.getDelta();
  // Apply WASD fly movement each frame
  applyFlyMovement(dt);
  renderer.render(scene, camera);
}

// Control parameters
const params = {
  ballCount: 1000,
  holePercent: 33, // 0..100 for UI, mapped to 0..1 fraction
  wallOpacity: 0.75, // 0..1
  sphereDiameterPercent: 2, // 1..5 % of box size
  velocityMultiplier: 10, // 5..50, scales initial velocities for new spheres
  gravity: 0, // -50..50, negative is downward gravity
  go: () => startSimulation()
};

// Start simulation function
function startSimulation() {
  // Stop any existing animation
  if (isAnimating) {
    cancelAnimationFrame(animationId);
  }
  
  // Create new spheres with current ball count
  escapedBodies.clear();
  createSpheres(params.ballCount);
    
  // Start animation
  isAnimating = true;
  animate();
}

// Build initial walls
buildWalls(params.holePercent / 100, params.wallOpacity);

// Setup Tweakpane controls
const pane = new Pane({
  title: 'Physics Controls',
  expanded: true,
});


pane.addBinding(params, 'ballCount', {
  min: 1,
  max: 4000,
  step: 1,
  label: 'Target Spheres'
});

pane.addBinding(params, 'holePercent', {
  min: 0,
  max: 100,
  step: 1,
  label: 'Hole %',
}).on('change', () => {
  buildWalls(params.holePercent / 100, params.wallOpacity);
});

pane.addBinding(params, 'wallOpacity', {
  min: 0,
  max: 1,
  step: 0.01,
  label: 'Wall Opacity',
}).on('change', () => {
  updateWallsOpacity(params.wallOpacity);
});

pane.addBinding(params, 'sphereDiameterPercent', {
  min: 1,
  max: 10,
  step: 0.1,
  label: 'Sphere Diameter %',
});

pane.addBinding(params, 'velocityMultiplier', {
  min: 5,
  max: 50,
  step: 1,
  label: 'Velocity Multiplier',
});

pane.addBinding(params, 'gravity', {
  min: -50,
  max: 50,
  step: 1,
  label: 'Gravity',
}).on('change', () => {
  world.gravity.set(0, params.gravity, 0);
});

// Replacement is now triggered on cull events based on target count.

pane.addButton({
  title: 'GO!',
}).on('click', () => {
  startSimulation();
});

// Start the render loop (for camera controls)
renderLoop();