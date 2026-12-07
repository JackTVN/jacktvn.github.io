import { parseOBJ } from './obj-loader.js';
import {
  loadText, loadImage, showError, getWebGL2Context, resizeCanvasToDisplaySize,
  createProgram, getUniforms, createAttributeBuffer, createTexture,
  OrbitCamera,
} from './helpers.js';

const { mat3, mat4, quat } = glMatrix;

// -----------------------------------------------------------------------------
// Settings
// -----------------------------------------------------------------------------

const IDENTITY_INSTANCE = { model: mat4.create(), normalMatrix: mat3.create(), color: [1, 1, 1] };

// One light in front of the waterfall, aimed at the middle
const LIGHT_POSITION = [0, 0.2, 2.5];
const LIGHT_TARGET = [0, 0, 0];
const LIGHT_DIR = (() => {
  const d = LIGHT_TARGET.map((v, k) => v - LIGHT_POSITION[k]);
  const length = Math.hypot(...d);
  return new Float32Array(d.map((v) => v / length));
})();

// Waterfall layout: a wall of shards, 'WALL_WIDTH' wide, falling from TOP to
// FLOOR. A shard that passes the floor jumps back above the top with new random
// values in range [min, max]
const SHARD_COUNT = 220;
const WALL_WIDTH = 1.8;
const WALL_DEPTH = 0.24;  // shards spread over this much depth so the wall has thickness
const TOP = 1.1;
const FLOOR = -1.1;
const SHARD_SIZE = [0.08, 0.14];
const FALL_SPEED = [0.6, 1.4];  // units per second
const SPIN_SPEED = [0.5, 2.5];  // radians per second

const MODELS = {
  waterfall: { obj: 'models/shard.obj', texture: 'models/white.png', makeInstances: makeShardWaterfall },
};

const between = ([min, max]) => min + Math.random() * (max - min);

// Hue 0-1 to RGB at full brightness.
function hsvToRgb(h, s, v) {
  const f = (n) => {
    const k = (n + h * 6) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return [f(5), f(3), f(1)];
}

// Give a shard new random values and put it at height y
function randomizeShard(shard, y) {
  const z = Math.random() * 2 - 1;
  const phi = Math.random() * 2 * Math.PI;
  const ring = Math.sqrt(1 - z * z);
  shard.x = (Math.random() - 0.5) * WALL_WIDTH;
  shard.y = y;
  shard.z = (Math.random() - 0.5) * WALL_DEPTH;
  shard.size = between(SHARD_SIZE);
  shard.speed = between(FALL_SPEED);
  shard.spin = between(SPIN_SPEED);
  shard.axis = [ring * Math.cos(phi), ring * Math.sin(phi), z]; // random spin axis
  shard.angle = Math.random() * 2 * Math.PI;
  shard.color = hsvToRgb(Math.random(), 0.35 + Math.random() * 0.35, 1);
}

function makeShardWaterfall() {
  return Array.from({ length: SHARD_COUNT }, () => {
    const shard = { model: mat4.create(), normalMatrix: mat3.create() };
    randomizeShard(shard, FLOOR + Math.random() * (TOP - FLOOR)); // start spread over the whole fall
    return shard;
  });
}

// Move every shard down by dt seconds and rebuild its matrices in place
function updateWaterfall(shards, dt) {
  const rotation = quat.create();
  for (const shard of shards) {
    shard.y -= shard.speed * waterfall.speed * dt;
    if (shard.y < FLOOR) randomizeShard(shard, TOP + Math.random() * 0.3); // back to the top
    shard.angle += shard.spin * dt;

    quat.setAxisAngle(rotation, shard.axis, shard.angle);
    mat4.fromRotationTranslationScale(
      shard.model, rotation, [shard.x, shard.y, shard.z], [shard.size, shard.size, shard.size],
    );
    mat3.normalFromMat4(shard.normalMatrix, shard.model);
  }
}

// Must match the layout(location = N) numbers in shaders/basic3.vert (reused as is).
const ATTRIB = { position: 0, normal: 1, texCoord: 2, bary: 3, edgeMask: 4 };

const BACKGROUND_COLOR = [0.15, 0.15, 0.17, 1.0];
const FALLBACK_COLOR = [1.0, 0.0, 1.0]; // magenta
const FIELD_OF_VIEW = (45 * Math.PI) / 180;

const TIME_WRAP_SECONDS = 1000;

// State shared between the functions below
let gl;              // the WebGL2 context
let program;         // the compiled shader program
let uniforms;        // uniform locations, by name
let camera;          // OrbitCamera from helpers.js
let currentModel = null; // what render() draws: { vao, vertexCount, texture, hasUVs, buffers }
let latestLoadId = 0;    // see loadModel()

// Values driven by the page controls
const light = { intensity: 1, beamDegrees: 40 }; // intensity 0 = light off
const waterfall = { speed: 1 }; // multiplies shard fall speed
const material = {
  shininess: 32, specular: 0.6, transparency: 0.5, mirror: false,
  edgeWidth: 1.5, // edge line width in screen pixels (0 = none)
  tint: 0.6,      // how strongly color shifts from triangle center to corners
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
    loadText('shaders/basic4.frag'),
  ]);
  program = createProgram(gl, vertexSource, fragmentSource);
  uniforms = getUniforms(gl, program, [
    'uModel', 'uView', 'uProjection', 'uNormalMatrix',
    'uTexture', 'uHasTexture', 'uFallbackColor', 'uTime', 'uCameraPos',
    'uColor', 'uLightPos', 'uLightDir', 'uCone', 'uLightIntensity',
    'uShininess', 'uSpecular', 'uOpacity', 'uMirror', 'uEdgeWidth', 'uTint',
  ]);

  camera = new OrbitCamera(canvas);

  // Step 2: load the first model. `await` pauses main() here until the OBJ
  // file AND its texture image have both arrived, so render() never runs
  // with a missing texture.
  await loadModel('waterfall');

  // Step 3: hook up the page controls.
  document.getElementById('reset-view').addEventListener('click', () => camera.reset());
  
  // UI Control stuff
  bindSlider('light', (v) => { light.intensity = v; });
  bindSlider('beam', (v) => { light.beamDegrees = v; return `${v.toFixed(0)}°`; });
  bindSlider('speed', (v) => { waterfall.speed = v; });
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
  const view = camera.getViewMatrix();
  const aspect = gl.canvas.width / gl.canvas.height;
  const projection = mat4.perspective(mat4.create(), FIELD_OF_VIEW, aspect, 0.05, 100);
  gl.useProgram(program);
  gl.uniformMatrix4fv(uniforms.uView, false, view);
  gl.uniformMatrix4fv(uniforms.uProjection, false, projection);
  gl.uniform1f(uniforms.uTime, (timeMs / 1000) % TIME_WRAP_SECONDS);
  gl.uniform3fv(uniforms.uCameraPos, camera.getPosition());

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
  if (currentModel.instances) updateWaterfall(currentModel.instances, dt);

  gl.uniform3fv(uniforms.uLightPos, LIGHT_POSITION);
  gl.uniform3fv(uniforms.uLightDir, LIGHT_DIR);
  // The beam is full strength inside 70% of its angle, then fades to nothing at the edge.
  const outer = (light.beamDegrees * Math.PI) / 180;
  gl.uniform2f(uniforms.uCone, Math.cos(outer * 0.7), Math.cos(outer));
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
    gl.enable(gl.CULL_FACE);
  } else {
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
  }

  // TODO (artistic): update any values that change over time here.

  // --- Draw ---
  gl.bindVertexArray(currentModel.vao);
  // Models without instances use the identity (the loader already centered them).
  let instances = currentModel.instances || [IDENTITY_INSTANCE];
  if (transparent) {
    // Blending only looks right when drawn far to near. Elements 12-14 of a
    // model matrix are the instance's world position.
    const cam = camera.getPosition();
    const distSq = ({ model: m }) => (m[12] - cam[0]) ** 2 + (m[13] - cam[1]) ** 2 + (m[14] - cam[2]) ** 2;
    instances = [...instances].sort((a, b) => distSq(b) - distSq(a));
  }
  for (const { model, normalMatrix, color } of instances) {
    gl.uniform3fv(uniforms.uColor, color);
    gl.uniformMatrix4fv(uniforms.uModel, false, model);
    gl.uniformMatrix3fv(uniforms.uNormalMatrix, false, normalMatrix);
    if (transparent) {
      // Draw each convex shard in two passes: far side first, then near side.
      // A mirrored copy (negative determinant) has reversed triangle winding,
      // so tell GL which winding counts as "front" for this instance.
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
