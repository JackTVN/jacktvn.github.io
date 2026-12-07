// obj-loader.js — PROVIDED. You may read this file, but you should not need to change it.
//
// Turns the text of a Wavefront OBJ file into flat typed arrays that WebGL can draw:
//
//   {
//     positions: Float32Array  (x, y, z per vertex)
//     normals:   Float32Array  (x, y, z per vertex)
//     uvs:       Float32Array  (u, v per vertex)
//     indices:   Uint32Array   (3 per triangle, for gl.drawElements)
//     hasUVs:    boolean       (false if the file had no texture coordinates)
//   }
//
// Supported: v, vt, vn and f lines; faces written as v, v/vt, v//vn or v/vt/vn;
// faces with any number of corners (they are split into triangles).
// Ignored: groups, smoothing groups, materials, comments and anything else.
// Not supported: negative (relative) indices; the loader throws a clear error instead.

/**
 * Parse OBJ text into WebGL-ready arrays.
 * @param {string} text  Contents of an .obj file.
 * @returns {{positions: Float32Array, normals: Float32Array, uvs: Float32Array,
 *            indices: Uint32Array, hasUVs: boolean}}
 */
export function parseOBJ(text) {
  // ---------------------------------------------------------------------------
  // Step 1: read the raw lists exactly as the file stores them.
  // ---------------------------------------------------------------------------
  const filePositions = []; // [[x, y, z], ...]
  const fileUVs = [];       // [[u, v], ...]
  const fileNormals = [];   // [[x, y, z], ...]
  const faces = [];         // each face is a list of corners {v, vt, vn} (0-based; -1 = missing)

  // Splitting on \r?\n handles files saved on Windows (CRLF), like teapot.obj.
  const lines = text.split(/\r?\n/);
  for (let lineNumber = 0; lineNumber < lines.length; lineNumber++) {
    const line = lines[lineNumber].trim();
    if (line === '' || line.startsWith('#')) continue;

    const parts = line.split(/\s+/);
    const keyword = parts[0];

    if (keyword === 'v') {
      filePositions.push([+parts[1], +parts[2], +parts[3]]);
    } else if (keyword === 'vt') {
      // Some exporters write a third texture coordinate (w); we only need u and v.
      fileUVs.push([+parts[1], +parts[2]]);
    } else if (keyword === 'vn') {
      fileNormals.push([+parts[1], +parts[2], +parts[3]]);
    } else if (keyword === 'f') {
      const corners = parts.slice(1).map((token) => parseCorner(token, lineNumber + 1));
      faces.push(corners);
    }
    // Every other keyword (g, o, s, mtllib, usemtl, ...) is ignored.
  }

  // ---------------------------------------------------------------------------
  // Step 2: split every face into triangles ("fan triangulation").
  //
  // A face with corners 0,1,2,3,4 becomes triangles (0,1,2), (0,2,3), (0,3,4).
  // This is correct for convex faces, which is what modeling tools export.
  // ---------------------------------------------------------------------------
  const triangles = []; // each triangle is [corner, corner, corner]
  for (const corners of faces) {
    for (let i = 1; i + 1 < corners.length; i++) {
      triangles.push([corners[0], corners[i], corners[i + 1]]);
    }
  }

  // ---------------------------------------------------------------------------
  // Step 3: fill in normals if the file did not provide them.
  //
  // Spot has no "vn" lines at all. We compute a *smooth* normal for each file
  // position: add up the normals of every triangle that touches it, then
  // normalize. The cross product's length is twice the triangle's area, so
  // bigger triangles get more say, which is usually what we want.
  //
  // We compute normals per *position* (not per WebGL vertex) on purpose: one
  // position can turn into several WebGL vertices at texture seams (see Step 4),
  // and they must all share the same normal or the seam would show in the lighting.
  // ---------------------------------------------------------------------------
  const needsComputedNormals = triangles.some((tri) => tri.some((c) => c.vn < 0));
  const computedNormals = needsComputedNormals
    ? computeSmoothNormals(filePositions, triangles)
    : null;

  const hasUVs = fileUVs.length > 0;
  if (!hasUVs) {
    console.warn('OBJ file has no texture coordinates (vt). The model will be drawn ' +
                 'with the fallback color instead of a texture.');
  }

  // ---------------------------------------------------------------------------
  // Step 4: "de-index" into WebGL vertices.
  //
  // OBJ lets each corner pick a position, a UV and a normal *independently*
  // (e.g. "12/40/7"). WebGL has only ONE index per vertex, which selects a
  // position, UV and normal together. So every distinct combination
  // "position/uv/normal" must become its own WebGL vertex.
  //
  // We remember combinations we have already created in a Map, so a corner
  // shared by several triangles is stored once and reused through the index buffer.
  // ---------------------------------------------------------------------------
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  const vertexIdByKey = new Map();

  for (const tri of triangles) {
    for (const corner of tri) {
      const key = `${corner.v}/${corner.vt}/${corner.vn}`;
      let id = vertexIdByKey.get(key);

      if (id === undefined) {
        id = positions.length / 3;
        vertexIdByKey.set(key, id);

        const p = lookup(filePositions, corner.v, 'position');
        positions.push(p[0], p[1], p[2]);

        const n = corner.vn >= 0 ? lookup(fileNormals, corner.vn, 'normal')
                                 : computedNormals[corner.v];
        normals.push(n[0], n[1], n[2]);

        if (corner.vt >= 0) {
          const t = lookup(fileUVs, corner.vt, 'texture coordinate');
          // OBJ puts v = 0 at the BOTTOM of the image; WebGL's texture upload
          // puts the first row of the image (the TOP) at v = 0. Flipping v here
          // makes textures appear right side up.
          uvs.push(t[0], 1 - t[1]);
        } else {
          uvs.push(0, 0);
        }
      }
      indices.push(id);
    }
  }

  // ---------------------------------------------------------------------------
  // Step 5: center the model and scale it to fit inside a cube from -1 to 1.
  //
  // Models come in any units: Spot is about 1 unit tall, the teapot about 30.
  // Normalizing here means one camera setup works for every model.
  // A uniform scale and a translation do not change normal directions,
  // so the normals need no adjustment.
  // ---------------------------------------------------------------------------
  normalizeToUnitCube(positions);

  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    uvs: new Float32Array(uvs),
    indices: new Uint32Array(indices),
    hasUVs,
  };
}

// --- helpers -----------------------------------------------------------------

/** Parse one face corner like "12", "12/40", "12//7" or "12/40/7" into 0-based indices. */
function parseCorner(token, lineNumber) {
  const [v, vt, vn] = token.split('/');
  return {
    v: toIndex(v, lineNumber),
    vt: toIndex(vt, lineNumber),
    vn: toIndex(vn, lineNumber),
  };
}

/** OBJ indices start at 1; JavaScript arrays start at 0. Missing fields become -1. */
function toIndex(field, lineNumber) {
  if (field === undefined || field === '') return -1;
  const i = parseInt(field, 10);
  if (i < 0) {
    throw new Error(`OBJ line ${lineNumber}: negative (relative) indices are not supported.`);
  }
  return i - 1;
}

/** Read list[i], with an error message that points at the problem if the file is broken. */
function lookup(list, i, what) {
  const value = list[i];
  if (value === undefined) {
    throw new Error(`OBJ face refers to ${what} #${i + 1}, but the file only has ${list.length}.`);
  }
  return value;
}

/** Area-weighted smooth normal for every file position. */
function computeSmoothNormals(filePositions, triangles) {
  const sums = filePositions.map(() => [0, 0, 0]);

  for (const [a, b, c] of triangles) {
    const pa = filePositions[a.v];
    const pb = filePositions[b.v];
    const pc = filePositions[c.v];
    // Face normal = (pb - pa) x (pc - pa). Counter-clockwise corners point it outward.
    const e1 = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
    const e2 = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
    const n = [
      e1[1] * e2[2] - e1[2] * e2[1],
      e1[2] * e2[0] - e1[0] * e2[2],
      e1[0] * e2[1] - e1[1] * e2[0],
    ];
    for (const corner of [a, b, c]) {
      const s = sums[corner.v];
      s[0] += n[0];
      s[1] += n[1];
      s[2] += n[2];
    }
  }

  return sums.map(([x, y, z]) => {
    const len = Math.hypot(x, y, z) || 1; // unused positions keep a zero normal
    return [x / len, y / len, z / len];
  });
}

/** Translate and scale positions (in place) so the bounding box is centered and its longest side is 2. */
function normalizeToUnitCube(positions) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], positions[i + k]);
      max[k] = Math.max(max[k], positions[i + k]);
    }
  }

  const center = [0, 1, 2].map((k) => (min[k] + max[k]) / 2);
  const longestSide = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;
  const scale = 2 / longestSide;

  for (let i = 0; i < positions.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      positions[i + k] = (positions[i + k] - center[k]) * scale;
    }
  }
}
