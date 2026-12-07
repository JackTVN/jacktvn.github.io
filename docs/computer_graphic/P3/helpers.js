// helpers.js — PROVIDED. Small WebGL utilities and an orbit camera.
// You may read this file, but you should not need to change it.
//
// gl-matrix is loaded by a plain <script> tag in index.html, which creates the
// global `glMatrix` before any module (like this one) runs.
const { mat4, vec3 } = glMatrix;

// =============================================================================
// Loading files (each returns a Promise)
// =============================================================================

/** Fetch a text file (OBJ, GLSL, ...). Rejects with a helpful message on failure. */
export async function loadText(url) {
  let response;
  try {
    response = await fetch(url);
  } catch (err) {
    throw new Error(`Could not fetch "${url}". If you opened index.html directly ` +
                    `(file://), run a local web server instead (see README).`);
  }
  if (!response.ok) {
    throw new Error(`Could not load "${url}" (HTTP ${response.status}).`);
  }
  return response.text();
}

/**
 * Load an image. An <img> loads in the background, so we wrap its onload/onerror
 * callbacks in a Promise that we can `await`.
 */
export function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`Could not load image "${url}".`));
    image.src = url;
  });
}

// =============================================================================
// Errors and canvas
// =============================================================================

/** Show an error over the canvas and log it to the console. */
export function showError(error) {
  console.error(error);
  const box = document.getElementById('error');
  if (box) {
    box.textContent = error instanceof Error ? error.message : String(error);
    box.hidden = false;
  }
}

/** Get a WebGL2 context, or throw if the browser doesn't support it. */
export function getWebGL2Context(canvas) {
  const gl = canvas.getContext('webgl2');
  if (!gl) {
    throw new Error('This browser does not support WebGL2. Try a current Chrome, Firefox, Edge or Safari.');
  }
  return gl;
}

/**
 * Make the canvas's drawing buffer match its on-screen size (in device pixels,
 * so it stays sharp on high-DPI screens). Call once per frame before drawing.
 */
export function resizeCanvasToDisplaySize(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const width = Math.round(canvas.clientWidth * dpr);
  const height = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
}

// =============================================================================
// Shaders
// =============================================================================

/** Compile a vertex + fragment shader pair and link them into a program. */
export function createProgram(gl, vertexSource, fragmentSource) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertexSource, 'vertex');
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource, 'fragment');

  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs); // the program keeps what it needs
  gl.deleteShader(fs);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`Shader program failed to link:\n${log}`);
  }
  return program;
}

function compileShader(gl, type, source, label) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`The ${label} shader failed to compile:\n${log}`);
  }
  return shader;
}

/**
 * Look up uniform locations by name: getUniforms(gl, program, ['uView', ...])
 * returns { uView: location, ... }. A uniform the shader never uses is removed by
 * the GLSL compiler and gets location null. Setting a null location is silently
 * ignored by WebGL, so unused uniforms are harmless.
 */
export function getUniforms(gl, program, names) {
  const locations = {};
  for (const name of names) {
    locations[name] = gl.getUniformLocation(program, name);
  }
  return locations;
}

// =============================================================================
// Buffers and textures
// =============================================================================

/**
 * Upload one vertex attribute (e.g. positions) and connect it to an attribute
 * location in the currently bound vertex array object (VAO).
 * @param {number} location        matches layout(location = N) in the vertex shader
 * @param {Float32Array} data
 * @param {number} componentsPerVertex  3 for vec3, 2 for vec2, ...
 */
export function createAttributeBuffer(gl, location, data, componentsPerVertex) {
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(location);
  gl.vertexAttribPointer(location, componentsPerVertex, gl.FLOAT, false, 0, 0);
  return buffer;
}

/** Upload triangle indices. Must be called while the VAO is bound; the VAO remembers it. */
export function createIndexBuffer(gl, indices) {
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
  return buffer;
}

/**
 * Upload an image as a texture with mipmaps and REPEAT wrapping.
 * REPEAT matters for the teapot, whose texture coordinates go past 1.
 */
export function createTexture(gl, image) {
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  return texture;
}

// =============================================================================
// Orbit camera
//
//   left-drag            orbit around the target
//   right- or shift-drag pan (move the target)
//   mouse wheel          zoom in and out
//   R key or reset()     back to the starting view
//
// The camera sits on a sphere around `target`, described by two angles and a
// distance (spherical coordinates). getViewMatrix() turns that into a lookAt.
// =============================================================================

const DEFAULT_VIEW = { azimuth: 0.6, elevation: 0.3, distance: 3.5 };
const MIN_DISTANCE = 1.2;
const MAX_DISTANCE = 12;
const MAX_ELEVATION = Math.PI / 2 - 0.01; // stop just short of straight up/down

export class OrbitCamera {
  constructor(canvas) {
    this.canvas = canvas;
    this.reset();
    this._attachEvents();
  }

  reset() {
    this.target = vec3.fromValues(0, 0, 0);
    this.azimuth = DEFAULT_VIEW.azimuth;     // angle around the y axis (radians)
    this.elevation = DEFAULT_VIEW.elevation; // angle above the xz plane (radians)
    this.distance = DEFAULT_VIEW.distance;
  }

  /** Camera position in world space. Useful later for specular lighting. */
  getPosition(out = vec3.create()) {
    const c = Math.cos(this.elevation);
    vec3.set(out,
      this.distance * c * Math.sin(this.azimuth),
      this.distance * Math.sin(this.elevation),
      this.distance * c * Math.cos(this.azimuth));
    return vec3.add(out, out, this.target);
  }

  getViewMatrix(out = mat4.create()) {
    return mat4.lookAt(out, this.getPosition(), this.target, [0, 1, 0]);
  }

  _attachEvents() {
    const canvas = this.canvas;
    let dragMode = null; // 'orbit' | 'pan' | null
    let lastX = 0;
    let lastY = 0;

    canvas.addEventListener('contextmenu', (e) => e.preventDefault()); // allow right-drag

    canvas.addEventListener('pointerdown', (e) => {
      dragMode = (e.button === 2 || e.shiftKey) ? 'pan' : 'orbit';
      lastX = e.clientX;
      lastY = e.clientY;
      canvas.setPointerCapture(e.pointerId); // keep getting moves outside the canvas
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!dragMode) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      if (dragMode === 'orbit') this._orbit(dx, dy);
      else this._pan(dx, dy);
    });

    const endDrag = () => { dragMode = null; };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.distance *= Math.exp(e.deltaY * 0.001);
      this.distance = Math.min(MAX_DISTANCE, Math.max(MIN_DISTANCE, this.distance));
    }, { passive: false });

    window.addEventListener('keydown', (e) => {
      // Don't steal the key while the user is typing in a form control.
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if (e.key === 'r' || e.key === 'R') this.reset();
    });
  }

  _orbit(dx, dy) {
    const radiansPerPixel = 0.01;
    this.azimuth -= dx * radiansPerPixel;
    this.elevation += dy * radiansPerPixel;
    this.elevation = Math.min(MAX_ELEVATION, Math.max(-MAX_ELEVATION, this.elevation));
  }

  _pan(dx, dy) {
    // Move the target within the plane facing the camera, scaled by distance
    // so panning feels the same whether zoomed in or out.
    const eye = this.getPosition();
    const forward = vec3.normalize(vec3.create(), vec3.subtract(vec3.create(), this.target, eye));
    const right = vec3.normalize(vec3.create(), vec3.cross(vec3.create(), forward, [0, 1, 0]));
    const up = vec3.cross(vec3.create(), right, forward);

    const unitsPerPixel = this.distance * 0.0015;
    vec3.scaleAndAdd(this.target, this.target, right, -dx * unitsPerPixel);
    vec3.scaleAndAdd(this.target, this.target, up, dy * unitsPerPixel);
  }
}
