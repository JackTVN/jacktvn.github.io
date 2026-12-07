import { parseOBJ } from './obj-loader.js';
import {
  loadText, loadImage, showError, getWebGL2Context, resizeCanvasToDisplaySize,
  createProgram, getUniforms, createAttributeBuffer, createIndexBuffer, createTexture,
  OrbitCamera,
} from './helpers.js';

const { mat3, mat4, vec3 } = glMatrix;

// -----------------------------------------------------------------------------
// Settings
// -----------------------------------------------------------------------------

const IDENTITY_INSTANCE = { model: mat4.create(), normalMatrix: mat3.create() };

const LIGHT_DISTANCE = 4;
const LIGHT_AXES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
const LIGHT_POSITIONS = new Float32Array(LIGHT_AXES.flat().map((v) => v * LIGHT_DISTANCE));

const SHELL_COUNT = 100;
const SHELL_RADIUS = 1.0;
const SHELL_FILL = 0.85;

// makeInstances runs after the mesh is loaded
const MODELS = {
  shell: { obj: 'models/shard.obj', texture: 'models/white.png', makeInstances: makeShardShell },
};

// Place identical shards on a sphere around the origin, flat face pointing outward
function makeShardShell(mesh) {
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const frames = [];
  for (let i = 0; i < SHELL_COUNT; i++) {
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

// Must match the layout(location = N) numbers in shaders/basic.vert.
const ATTRIB = { position: 0, normal: 1, texCoord: 2 };

const BACKGROUND_COLOR = [0.15, 0.15, 0.17, 1.0];
const FALLBACK_COLOR = [1.0, 0.0, 1.0]; // magenta = "no texture coordinates"
const FIELD_OF_VIEW = (45 * Math.PI) / 180;

// A float has about 7 significant digits. If time grew forever, animations in
// the shader would get choppy after a few hours, so we wrap it around instead.
const TIME_WRAP_SECONDS = 1000;

// -----------------------------------------------------------------------------
// State shared between the functions below
// -----------------------------------------------------------------------------
let gl;              // the WebGL2 context
let program;         // the compiled shader program
let uniforms;        // uniform locations, by name
let camera;          // OrbitCamera from helpers.js
let currentModel = null; // what render() draws: { vao, indexCount, texture, hasUVs, buffers }
let latestLoadId = 0;    // see loadModel()

// Values driven by the page controls.
const lightIntensities = new Float32Array(LIGHT_AXES.length); // 0 = light off
const material = { shininess: 32, specular: 0.6, transparency: 0.5, mirror: false };

// Flicker: each light picks a new random brightness factor every 30-150 ms and
// eases toward it. amount = how deep the dips go
const FLICKER_SMOOTHING = 40; // higher = snappier changes
const flicker = { amount: 0 };
const flickerState = LIGHT_AXES.map(() => ({ value: 1, target: 1, nextChange: 0 }));
const effectiveIntensities = new Float32Array(LIGHT_AXES.length); // slider value x flicker factor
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
    loadText('shaders/basic.vert'),
    loadText('shaders/basic.frag'),
  ]);
  program = createProgram(gl, vertexSource, fragmentSource);
  uniforms = getUniforms(gl, program, [
    'uModel', 'uView', 'uProjection', 'uNormalMatrix',
    'uTexture', 'uHasTexture', 'uFallbackColor', 'uTime', 'uCameraPos',
    // Arrays are looked up by their first element; one call then fills them all.
    'uLightPos[0]', 'uLightIntensity[0]',
    'uShininess', 'uSpecular', 'uOpacity', 'uMirror',
  ]);

  camera = new OrbitCamera(canvas);

  // Step 2: load the first model. `await` pauses main() here until the OBJ
  // file AND its texture image have both arrived, so render() never runs
  // with a missing texture (the classic "black model" bug).
  await loadModel('shell');

  // Step 3: hook up the page controls.
  document.getElementById('reset-view').addEventListener('click', () => camera.reset());

  // UI Control stuff
  LIGHT_AXES.forEach((_, i) => bindSlider(`light-${i}`, (v) => { lightIntensities[i] = v; }));
  // The slider is an exponent, so shininess grows evenly: 2^1 = 2 ... 2^8 = 256.
  bindSlider('shininess', (v) => {
    material.shininess = 2 ** v;
    return material.shininess.toFixed(0);
  });
  bindSlider('flicker', (v) => { flicker.amount = v; });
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
  // A vertex array object (VAO) records which buffers feed which attributes,
  // so drawing later only needs gl.bindVertexArray(vao).
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const buffers = [
    createAttributeBuffer(gl, ATTRIB.position, mesh.positions, 3),
    createAttributeBuffer(gl, ATTRIB.normal, mesh.normals, 3),
    createAttributeBuffer(gl, ATTRIB.texCoord, mesh.uvs, 2),
    createIndexBuffer(gl, mesh.indices),
  ];
  gl.bindVertexArray(null);

  return {
    vao,
    buffers,
    indexCount: mesh.indices.length,
    texture: createTexture(gl, image),
    hasUVs: mesh.hasUVs,
  };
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

/** Update flicker factors and fill effectiveIntensities for this frame. */
function updateLights(timeSec, dt) {
  LIGHT_AXES.forEach((_, i) => {
    const f = flickerState[i];
    if (timeSec >= f.nextChange) {
      f.target = 1 - flicker.amount * Math.random();
      f.nextChange = timeSec + 0.03 + Math.random() * 0.12;
    }
    // Frame-rate independent easing toward the target.
    f.value += (f.target - f.value) * (1 - Math.exp(-dt * FLICKER_SMOOTHING));
    effectiveIntensities[i] = lightIntensities[i] * f.value;
  });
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
  gl.uniform3fv(uniforms['uLightPos[0]'], LIGHT_POSITIONS);
  const timeSec = timeMs / 1000;
  updateLights(timeSec, Math.min(timeSec - lastTimeSec, 0.1));
  lastTimeSec = timeSec;
  gl.uniform1fv(uniforms['uLightIntensity[0]'], effectiveIntensities);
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
  for (const { model, normalMatrix } of instances) {
    gl.uniformMatrix4fv(uniforms.uModel, false, model);
    gl.uniformMatrix3fv(uniforms.uNormalMatrix, false, normalMatrix);
    if (transparent) {
      // Draw each convex shard in two passes: far side first, then near side.
      // A mirrored copy (negative determinant) has reversed triangle winding,
      // so tell GL which winding counts as "front" for this instance.
      gl.frontFace(mat4.determinant(model) < 0 ? gl.CW : gl.CCW);
      gl.cullFace(gl.FRONT);
      gl.drawElements(gl.TRIANGLES, currentModel.indexCount, gl.UNSIGNED_INT, 0);
      gl.cullFace(gl.BACK);
    }
    gl.drawElements(gl.TRIANGLES, currentModel.indexCount, gl.UNSIGNED_INT, 0);
  }
  gl.frontFace(gl.CCW);
  gl.bindVertexArray(null);

  requestAnimationFrame(render);
}