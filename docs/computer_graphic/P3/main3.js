// main3.js — Screen 3 (index3.html): a shell of glass shards lit by one colored light from
// outside, with barycentric tint, sharp edges and camera rotation sliders.
// Same pipeline as main.js: loads a model and its texture, then draws it every frame.
//
// Read this file top to bottom: main() runs the startup steps in order,
// loadModel() shows how we wait for files, and render() draws one frame.

import { parseOBJ } from './obj-loader.js';
import {
  loadText, loadImage, showError, getWebGL2Context, resizeCanvasToDisplaySize,
  createProgram, getUniforms, createAttributeBuffer, createTexture,
  OrbitCamera,
} from './helpers.js';

const { mat3, mat4, vec3 } = glMatrix;

// -----------------------------------------------------------------------------
// Settings
// -----------------------------------------------------------------------------

const IDENTITY_INSTANCE = { model: mat4.create(), normalMatrix: mat3.create() };

// One point light outside the orb, up and to the side of the front.
const LIGHT_POSITION = new Float32Array([2.5, 2.5, 3.5]);
const LIGHT_SATURATION = 0.8; // how colored the light is when the color slider is not on "white"

// Shell layout. Every shard is identical: same size, same orientation rule.
// The size is not typed in; makeShardShell() grows the shards until just before
// they would touch a neighbor, then shrinks them by SHELL_FILL to leave a gap.
const SHELL_COUNT = 100;
const SHELL_RADIUS = 1.0;
const SHELL_FILL = 0.85; // 1 = shards almost touch, lower = bigger gaps

// makeInstances runs after the mesh is loaded, because the layout needs its shape.
const MODELS = {
  shell: { obj: 'models/shard.obj', texture: 'models/white.png', makeInstances: makeShardShell },
};

/** Place identical shards on a sphere around the origin, flat face pointing outward. */
function makeShardShell(mesh) {
  // Orientation of each shard: local +Z points outward, local +Y points toward
  // the sphere's "north" along the surface, so every shard is turned the same way.
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const frames = [];
  for (let i = 0; i < SHELL_COUNT; i++) {
    // Fibonacci sphere: walk from pole to pole while spiraling by the golden
    // angle, which spaces the points almost evenly over the sphere.
    const height = 1 - (2 * (i + 0.5)) / SHELL_COUNT;
    const ring = Math.sqrt(1 - height * height);
    const theta = i * goldenAngle;
    const z = [Math.cos(theta) * ring, height, Math.sin(theta) * ring];
    const x = vec3.normalize(vec3.create(), vec3.cross(vec3.create(), [0, 1, 0], z));
    const y = vec3.cross(vec3.create(), z, x);
    frames.push({ x, y, z, pos: z.map((v) => v * SHELL_RADIUS) });
  }

  // The mesh repeats every corner and normal per face, keep one of each
  const triples = (flat) => Array.from({ length: flat.length / 3 }, (_, i) => [flat[3 * i], flat[3 * i + 1], flat[3 * i + 2]]);
  const unique = (list, digits) => [...new Map(list.map((p) => [p.map((v) => v.toFixed(digits)).join(), p])).values()];
  const corners = unique(triples(mesh.positions), 4);
  const faceNormals = unique(triples(mesh.normals), 3);

  // Corners and face normals of one shard in world space at scale s
  const place = (f, s) => ({
    corners: corners.map((c) => [0, 1, 2].map((k) => f.pos[k] + s * (c[0] * f.x[k] + c[1] * f.y[k] + c[2] * f.z[k]))),
    axes: faceNormals.map((n) => [0, 1, 2].map((k) => n[0] * f.x[k] + n[1] * f.y[k] + n[2] * f.z[k])),
  });

  const shadow = (pts, axis) => {
    const d = pts.map((p) => p[0] * axis[0] + p[1] * axis[1] + p[2] * axis[2]);
    return [Math.min(...d), Math.max(...d)];
  };
  const overlap = (a, b) => [...a.axes, ...b.axes].every((axis) => {
    const [minA, maxA] = shadow(a.corners, axis);
    const [minB, maxB] = shadow(b.corners, axis);
    return maxA >= minB && maxB >= minA;
  });

  const dist = (i, j) => vec3.distance(frames[i].pos, frames[j].pos);
  let nearest = Infinity;
  for (let i = 0; i < frames.length; i++) {
    for (let j = i + 1; j < frames.length; j++) nearest = Math.min(nearest, dist(i, j));
  }
  const radius = Math.max(...corners.map((c) => Math.hypot(...c)));
  let lo = nearest / (2 * radius);
  let hi = 3 * lo;
  const pairs = []; // only shards close enough to ever touch up to scale hi
  for (let i = 0; i < frames.length; i++) {
    for (let j = i + 1; j < frames.length; j++) if (dist(i, j) < 2 * radius * hi) pairs.push([i, j]);
  }
  for (let step = 0; step < 20; step++) {
    const mid = (lo + hi) / 2;
    const placed = frames.map((f) => place(f, mid));
    if (pairs.some(([i, j]) => overlap(placed[i], placed[j]))) hi = mid;
    else lo = mid;
  }
  const scale = lo * SHELL_FILL;

  return frames.map((f) => {
    const model = mat4.fromValues(
      f.x[0] * scale, f.x[1] * scale, f.x[2] * scale, 0,
      f.y[0] * scale, f.y[1] * scale, f.y[2] * scale, 0,
      f.z[0] * scale, f.z[1] * scale, f.z[2] * scale, 0,
      f.pos[0], f.pos[1], f.pos[2], 1,
    );
    return { model, normalMatrix: mat3.normalFromMat4(mat3.create(), model) };
  });
}

// Must match the layout(location = N) numbers in shaders/basic3.vert.
const ATTRIB = { position: 0, normal: 1, texCoord: 2, bary: 3, edgeMask: 4 };

const BACKGROUND_COLOR = [0.15, 0.15, 0.17, 1.0];
const FALLBACK_COLOR = [1.0, 0.0, 1.0]; // magenta = "no texture coordinates"
const FIELD_OF_VIEW = (45 * Math.PI) / 180;

const TIME_WRAP_SECONDS = 1000;

// -----------------------------------------------------------------------------
// State shared between the functions below
// -----------------------------------------------------------------------------
let gl;              // the WebGL2 context
let program;         // the compiled shader program
let uniforms;        // uniform locations, by name
let camera;          // OrbitCamera from helpers.js
let currentModel = null; // what render() draws: { vao, vertexCount, texture, hasUVs, buffers }
let latestLoadId = 0;    // see loadModel()


// Values driven by the page controls.
const light = { intensity: 1, color: [1, 1, 1] }; // intensity 0 = light off

// Extra camera rotation from the sliders, in radians, applied on top of the mouse orbit
// This is not used anymore, doesn't do anything fun
const cameraAngles = { x: 0, y: 0, z: 0 };

// The light orbits the center: spin speed per axis in degrees per second (from
// the sliders) and how far it has turned so far in radians
const lightSpin = { x: 0, y: 0, z: 0 };
const lightAngles = { x: 0, y: 0, z: 0 };
const material = {
  shininess: 32, specular: 0.6, transparency: 0.5, mirror: false,
  edgeWidth: 1.5, // edge line width in screen pixels (0 = none)
  tint: 0.6, // how strongly color shifts from triangle center to corners
};

// Flicker: each light picks a new random brightness factor every 30-150 ms and
// eases toward it. amount = how deep the dips go
const FLICKER_SMOOTHING = 40; // higher = snappier changes
const flicker = { amount: 0, value: 1, target: 1, nextChange: 0 };
let lastTimeSec = 0;

// -----------------------------------------------------------------------------
// Startup
// -----------------------------------------------------------------------------

// main() is async, so any error inside it becomes a rejected Promise.
// .catch(showError) puts that error on the page instead of failing silently.
main().catch(showError);

async function main() {
  const canvas = document.getElementById('canvas');
  gl = getWebGL2Context(canvas);
  gl.enable(gl.DEPTH_TEST);
  // Back-face culling stays OFF while the model is opaque: the teapot has open
  // edges (around the lid and spout), and culling would make the inside of
  // those openings disappear. render() turns it on for transparent drawing.

  // Premultiplied alpha: the fragment shader outputs color already multiplied
  // by opacity, so highlights and reflections can stay bright on clear glass.
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  // Step 1: load both shader files *at the same time*, then wait for both.
  // Promise.all resolves when every promise in the list has resolved.
  const [vertexSource, fragmentSource] = await Promise.all([
    loadText('shaders/basic3.vert'),
    loadText('shaders/basic3.frag'),
  ]);
  program = createProgram(gl, vertexSource, fragmentSource);
  uniforms = getUniforms(gl, program, [
    'uModel', 'uView', 'uProjection', 'uNormalMatrix',
    'uTexture', 'uHasTexture', 'uFallbackColor', 'uTime', 'uCameraPos',
    'uLightPos', 'uLightColor', 'uLightIntensity',
    'uShininess', 'uSpecular', 'uOpacity', 'uMirror', 'uEdgeWidth', 'uTint',
  ]);

  camera = new OrbitCamera(canvas);

  // Step 2: load the first model. `await` pauses main() here until the OBJ
  // file AND its texture image have both arrived, so render() never runs
  // with a missing texture (the classic "black model" bug).
  await loadModel('shell');

  // Step 3: hook up the page controls.
  document.getElementById('reset-view').addEventListener('click', () => {
    camera.reset();
  });

  // UI Control stuff
  bindSlider('light', (v) => { light.intensity = v; });
  // 0 = white light; 1-360 = hue in degrees (360 wraps back to red).
  bindSlider('light-color', (v) => {
    light.color = v === 0 ? [1, 1, 1] : hsvToRgb((v % 360) / 360, LIGHT_SATURATION, 1);
    return v === 0 ? 'white' : `${v.toFixed(0)}°`;
  });
  for (const axis of ['x', 'y', 'z']) {
    bindSlider(`spin-${axis}`, (v) => {
      lightSpin[axis] = v;
      return `${v.toFixed(0)}°/s`;
    });
  }
  // The slider is an exponent, so shininess grows evenly: 2^1 = 2 ... 2^8 = 256.
  bindSlider('shininess', (v) => {
    material.shininess = 2 ** v;
    return material.shininess.toFixed(0);
  });
  bindSlider('flicker', (v) => { flicker.amount = v; });
  bindSlider('edge-width', (v) => { material.edgeWidth = v; });
  bindSlider('tint', (v) => { material.tint = v; });
  bindSlider('specular', (v) => { material.specular = v; });
  bindSlider('transparency', (v) => { material.transparency = v; });
  const mirror = document.getElementById('mirror');
  mirror.addEventListener('change', () => { material.mirror = mirror.checked; });
  material.mirror = mirror.checked;

  // Step 4: everything is ready, so start drawing.
  requestAnimationFrame(render);
}

// -----------------------------------------------------------------------------
// Loading a model
// -----------------------------------------------------------------------------

async function loadModel(name) {
  const files = MODELS[name];
  if (!files) throw new Error(`No model named "${name}" in MODELS (main.js).`);

  // If the user picks another model before this one finishes loading, the
  // newer request should win. Each call takes a ticket number; when the files
  // arrive we check that our ticket is still the latest.
  const loadId = ++latestLoadId;

  // Start both downloads at once and wait for both to finish.
  const [objText, image] = await Promise.all([
    loadText(files.obj),
    loadImage(files.texture),
  ]);
  if (loadId !== latestLoadId) return; // a newer loadModel() call took over

  const mesh = parseOBJ(objText);
  const newModel = uploadModel(mesh, image);

  // Swap in the new model only now that it is complete. Until this line,
  // render() keeps drawing the previous one.
  if (currentModel) deleteModel(currentModel);
  currentModel = newModel;
  // null = a single copy at the origin
  currentModel.instances = files.makeInstances ? files.makeInstances(mesh) : null;
  camera.reset();

  const triangles = mesh.indices.length / 3;
  const vertices = mesh.positions.length / 3;
}

/** Copy mesh data and the texture image into GPU memory. */
function uploadModel(mesh, image) {
  const glass = buildGlassMesh(mesh);
  // A vertex array object (VAO) records which buffers feed which attributes,
  // so drawing later only needs gl.bindVertexArray(vao).
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const buffers = [
    createAttributeBuffer(gl, ATTRIB.position, glass.positions, 3),
    createAttributeBuffer(gl, ATTRIB.normal, glass.normals, 3),
    createAttributeBuffer(gl, ATTRIB.texCoord, glass.uvs, 2),
    createAttributeBuffer(gl, ATTRIB.bary, glass.bary, 3),
    createAttributeBuffer(gl, ATTRIB.edgeMask, glass.edgeMask, 3),
  ];
  gl.bindVertexArray(null);

  return {
    vao,
    buffers,
    vertexCount: glass.vertexCount,
    texture: createTexture(gl, image),
    hasUVs: mesh.hasUVs,
  };
}

/**
 * Turn the indexed mesh into plain triangles (3 vertices each, nothing shared)
 * so every corner can carry its own barycentric coordinate, and flag which
 * triangle edges are real.
 */
function buildGlassMesh(mesh) {
  const vertexCount = mesh.indices.length;
  const expand = (source, size) => {
    const out = new Float32Array(vertexCount * size);
    mesh.indices.forEach((index, n) => {
      for (let k = 0; k < size; k++) out[n * size + k] = source[index * size + k] ?? 0;
    });
    return out;
  };
  const positions = expand(mesh.positions, 3);
  const normals = expand(mesh.normals, 3);
  const uvs = expand(mesh.uvs, 2);

  // Corner 0, 1, 2 of every triangle gets (1,0,0), (0,1,0), (0,0,1).
  const bary = new Float32Array(vertexCount * 3);
  for (let n = 0; n < vertexCount; n++) bary[n * 3 + (n % 3)] = 1;

  // Edge k of a triangle is the one opposite corner k. A flat side face is two
  // triangles sharing a diagonal; that diagonal is not a real edge of the
  // shard, so it is detected (two triangles share it and face the same way)
  // and flagged 0 for the shader to ignore. Every other edge stays 1.
  const edgeMask = new Float32Array(vertexCount * 3).fill(1);
  const cornerKey = (n) => [0, 1, 2].map((k) => Math.round(positions[n * 3 + k] * 1e4)).join(',');
  const owners = new Map(); // edge (as a pair of corner positions) -> [{ tri, k }]
  for (let tri = 0; tri < vertexCount / 3; tri++) {
    for (let k = 0; k < 3; k++) {
      const a = cornerKey(3 * tri + ((k + 1) % 3));
      const b = cornerKey(3 * tri + ((k + 2) % 3));
      const id = a < b ? `${a}|${b}` : `${b}|${a}`;
      if (!owners.has(id)) owners.set(id, []);
      owners.get(id).push({ tri, k });
    }
  }
  const normalOf = (tri) => normals.subarray(9 * tri, 9 * tri + 3);
  for (const sharing of owners.values()) {
    if (sharing.length !== 2) continue;
    const [p, q] = sharing;
    const [np, nq] = [normalOf(p.tri), normalOf(q.tri)];
    if (np[0] * nq[0] + np[1] * nq[1] + np[2] * nq[2] < 0.999) continue; // a real crease
    for (const { tri, k } of sharing) {
      for (let corner = 0; corner < 3; corner++) edgeMask[(3 * tri + corner) * 3 + k] = 0;
    }
  }

  return { vertexCount, positions, normals, uvs, bary, edgeMask };
}

/** Free the GPU memory of a model we no longer draw. */
function deleteModel(model) {
  gl.deleteVertexArray(model.vao);
  model.buffers.forEach((buffer) => gl.deleteBuffer(buffer));
  gl.deleteTexture(model.texture);
}

/** Call apply(value) now and on every slider change; show its result (or the value) beside the slider. */
function bindSlider(id, apply) {
  const slider = document.getElementById(id);
  const label = document.getElementById(`${id}-value`);
  const update = () => {
    const value = parseFloat(slider.value);
    label.textContent = apply(value) ?? value.toFixed(2);
  };
  slider.addEventListener('input', update);
  update();
}

/** Hue 0-1 to RGB. */
function hsvToRgb(h, s, v) {
  const f = (n) => {
    const k = (n + h * 6) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return [f(5), f(3), f(1)];
}

/** Turn the light around the origin by its spin speeds for dt seconds; return its position. */
function currentLightPosition(dt) {
  for (const axis of ['x', 'y', 'z']) lightAngles[axis] += ((lightSpin[axis] * Math.PI) / 180) * dt;
  const rotation = mat4.create();
  mat4.rotateZ(rotation, rotation, lightAngles.z);
  mat4.rotateY(rotation, rotation, lightAngles.y);
  mat4.rotateX(rotation, rotation, lightAngles.x); // x first, then y, then z, around the world axes
  return vec3.transformMat4(vec3.create(), LIGHT_POSITION, rotation);
}

/** The orbit camera's view with the slider rotations on top, plus the camera's world position. */
// All of these do nothing.
function getCameraView() {
  const rotation = mat4.create();
  mat4.rotateZ(rotation, rotation, cameraAngles.z);
  mat4.rotateY(rotation, rotation, cameraAngles.y);
  mat4.rotateX(rotation, rotation, cameraAngles.x); // x first, then y, then z, around the world axes
  // Turning the camera by rotation around the origin is the same as
  // multiplying the view matrix by the inverse of that rotation.
  const view = mat4.multiply(mat4.create(), camera.getViewMatrix(), mat4.invert(mat4.create(), rotation));
  // The camera's world position is the translation part of the inverted view matrix.
  const world = mat4.invert(mat4.create(), view);
  return { view, position: [world[12], world[13], world[14]] };
}

/** Advance the flicker and return the light's brightness for this frame. */
function currentLightIntensity(timeSec, dt) {
  if (timeSec >= flicker.nextChange) {
    flicker.target = 1 - flicker.amount * Math.random();
    flicker.nextChange = timeSec + 0.03 + Math.random() * 0.12;
  }
  // Frame-rate independent easing toward the target.
  flicker.value += (flicker.target - flicker.value) * (1 - Math.exp(-dt * FLICKER_SMOOTHING));
  return light.intensity * flicker.value;
}

// -----------------------------------------------------------------------------
// Drawing
// -----------------------------------------------------------------------------

// The browser calls render() once per screen refresh (usually 60 times a
// second) and passes the time in milliseconds since the page loaded.
function render(timeMs) {
  resizeCanvasToDisplaySize(gl.canvas);
  gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
  gl.clearColor(...BACKGROUND_COLOR);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

  // --- Matrices ---
  // The loader already centered the model and scaled it to fit in [-1, 1],
  // so the model matrix starts as the identity.
  const { view, position: cameraPos } = getCameraView();
  const aspect = gl.canvas.width / gl.canvas.height;
  const projection = mat4.perspective(mat4.create(), FIELD_OF_VIEW, aspect, 0.05, 100);
  gl.useProgram(program);
  gl.uniformMatrix4fv(uniforms.uView, false, view);
  gl.uniformMatrix4fv(uniforms.uProjection, false, projection);
  gl.uniform1f(uniforms.uTime, (timeMs / 1000) % TIME_WRAP_SECONDS);
  gl.uniform3fv(uniforms.uCameraPos, cameraPos);

  // --- Texture ---
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, currentModel.texture);
  gl.uniform1i(uniforms.uTexture, 0); // the sampler reads from texture unit 0
  gl.uniform1i(uniforms.uHasTexture, currentModel.hasUVs ? 1 : 0);
  gl.uniform3fv(uniforms.uFallbackColor, FALLBACK_COLOR);

  // --- Lighting and material ---
  const timeSec = timeMs / 1000;
  const dt = Math.min(timeSec - lastTimeSec, 0.1); // capped so a background tab doesn't cause a jump
  lastTimeSec = timeSec;
  gl.uniform3fv(uniforms.uLightPos, currentLightPosition(dt));
  gl.uniform3fv(uniforms.uLightColor, light.color);
  gl.uniform1f(uniforms.uLightIntensity, currentLightIntensity(timeSec, dt));
  gl.uniform1f(uniforms.uEdgeWidth, material.edgeWidth);
  gl.uniform1f(uniforms.uTint, material.tint);
  gl.uniform1f(uniforms.uShininess, material.shininess);
  gl.uniform1f(uniforms.uSpecular, material.specular);
  gl.uniform1i(uniforms.uMirror, material.mirror ? 1 : 0);
  const opacity = 1 - material.transparency;
  gl.uniform1f(uniforms.uOpacity, opacity);

  // Check transparency to turn on blending and culling
  const transparent = opacity < 1;
  if (transparent) {
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.enable(gl.CULL_FACE);
  } else {
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
  }

  // --- Draw ---
  gl.bindVertexArray(currentModel.vao);
  // Models without instances use the identity (the loader already centered them)
  let instances = currentModel.instances || [IDENTITY_INSTANCE];
  if (transparent) {
    // Blending only looks right when drawn far to near. Elements 12-14 of a
    // model matrix are the instance's world position
    const cam = cameraPos;
    const distSq = ({ model: m }) => (m[12] - cam[0]) ** 2 + (m[13] - cam[1]) ** 2 + (m[14] - cam[2]) ** 2;
    instances = [...instances].sort((a, b) => distSq(b) - distSq(a));
  }
  for (const { model, normalMatrix } of instances) {
    gl.uniformMatrix4fv(uniforms.uModel, false, model);
    gl.uniformMatrix3fv(uniforms.uNormalMatrix, false, normalMatrix);
    if (transparent) {
      // Draw each convex shard in two passes: far side first, then near side
      // A mirrored copy (negative determinant) has reversed triangle winding,
      // so tell GL which winding counts as "front" for this instance
      gl.frontFace(mat4.determinant(model) < 0 ? gl.CW : gl.CCW);
      gl.cullFace(gl.FRONT);
      gl.drawArrays(gl.TRIANGLES, 0, currentModel.vertexCount);
      gl.cullFace(gl.BACK);
    }
    gl.drawArrays(gl.TRIANGLES, 0, currentModel.vertexCount);
  }
  gl.frontFace(gl.CCW);
  gl.bindVertexArray(null);

  requestAnimationFrame(render);
}