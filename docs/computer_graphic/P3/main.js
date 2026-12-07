// main.js — STUDENT FILE. Loads a model and its texture, then draws it every frame.
//
// Read this file top to bottom: main() runs the startup steps in order,
// loadModel() shows how we wait for files, and render() draws one frame.

import { parseOBJ } from './obj-loader.js';
import {
  loadText, loadImage, showError, getWebGL2Context, resizeCanvasToDisplaySize,
  createProgram, getUniforms, createAttributeBuffer, createIndexBuffer, createTexture,
  OrbitCamera,
} from './helpers.js';

const { mat3, mat4, quat } = glMatrix;

// -----------------------------------------------------------------------------
// Settings
// -----------------------------------------------------------------------------

const IDENTITY_INSTANCE = { model: mat4.create(), normalMatrix: mat3.create() };

const LIGHT_DISTANCE = 4;
const LIGHT_AXES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
const LIGHT_POSITIONS = new Float32Array(LIGHT_AXES.flat().map((v) => v * LIGHT_DISTANCE));

// Each entry in the model dropdown (index.html) must have a matching key here.
const MODELS = {
  spot:   { obj: 'models/spot.obj',   texture: 'models/spot_texture.png' },
  teapot: { obj: 'models/teapot.obj', texture: 'models/bricks.png' },
  // Same shard mesh drawn many times
  shards: { obj: 'models/shard.obj', texture: 'models/white.png', instances: makeShardCluster(40) },
};

// Scatter randomly rotated/scaled copies inside a small sphere
function makeShardCluster(count) {
  const rand = Math.random;
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());

  const instances = [];
  for (let i = 0; i < count; i++) {
    const q = quat.normalize(quat.create(), [gauss(), gauss(), gauss(), gauss()]);
    const dir = [gauss(), gauss(), gauss()];
    const len = Math.hypot(...dir);
    const r = 1.1 * Math.cbrt(rand());
    const pos = dir.map((d) => (d / len) * r);
    const size = 0.12 + rand() * 0.2;
    const scale = [size, size * (0.8 + rand() * 0.8), size];

    const model = mat4.fromRotationTranslationScale(mat4.create(), q, pos, scale);
    instances.push({ model, normalMatrix: mat3.normalFromMat4(mat3.create(), model) });
  }
  return instances;
}

// Must match the layout(location = N) numbers in shaders/basic.vert.
const ATTRIB = { position: 0, normal: 1, texCoord: 2 };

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
let currentModel = null; // what render() draws: { vao, indexCount, texture, hasUVs, buffers }
let latestLoadId = 0;    // see loadModel()

// Values driven by the page controls.
const lightIntensities = new Float32Array(LIGHT_AXES.length); // 0 = light off
const material = { shininess: 32, specular: 0.6, transparency: 0.5, mirror: false };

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
    'uTexture', 'uHasTexture', 'uFallbackColor', 'uTime', 'uCameraPosition',
    // Arrays are looked up by their first element; one call then fills them all.
    'uLightPos[0]', 'uLightIntensity[0]',
    'uShininess', 'uSpecular', 'uOpacity', 'uMirror',
  ]);

  camera = new OrbitCamera(canvas);

  // Step 2: load the first model. `await` pauses main() here until the OBJ
  // file AND its texture image have both arrived, so render() never runs
  // with a missing texture (the classic "black model" bug).
  const modelSelect = document.getElementById('model-select');
  await loadModel(modelSelect.value);

  // Step 3: hook up the page controls.
  modelSelect.addEventListener('change', () => {
    loadModel(modelSelect.value).catch(showError);
  });
  document.getElementById('reset-view').addEventListener('click', () => camera.reset());

  // UI Control stuff
  LIGHT_AXES.forEach((_, i) => bindSlider(`light-${i}`, (v) => { lightIntensities[i] = v; }));
  // The slider is an exponent, so shininess grows evenly: 2^1 = 2 ... 2^8 = 256.
  bindSlider('shininess', (v) => {
    material.shininess = 2 ** v;
    return material.shininess.toFixed(0);
  });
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
  currentModel.instances = files.instances || null; // null = single copy at the origin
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
  gl.uniform3fv(uniforms.uCameraPosition, camera.getPosition());

  // --- Texture ---
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, currentModel.texture);
  gl.uniform1i(uniforms.uTexture, 0); // the sampler reads from texture unit 0
  gl.uniform1i(uniforms.uHasTexture, currentModel.hasUVs ? 1 : 0);
  gl.uniform3fv(uniforms.uFallbackColor, FALLBACK_COLOR);

  // --- Lighting and material ---
  gl.uniform3fv(uniforms['uLightPos[0]'], LIGHT_POSITIONS);
  gl.uniform1fv(uniforms['uLightIntensity[0]'], lightIntensities);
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