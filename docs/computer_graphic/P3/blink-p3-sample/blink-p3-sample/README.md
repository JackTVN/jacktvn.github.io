# Project 3 Starter: Textured Model Viewer

This starter loads a textured triangle mesh from an OBJ file and draws it with WebGL2,
with its texture and **no lighting**. You can orbit, pan and zoom with the mouse.
You will build on it in Project 3.

## Running it

Browsers block pages opened as `file://` from loading other files, so you need a
local web server. From this folder, run **one** of these:

```sh
python3 -m http.server 8000      # then open http://localhost:8000
npx http-server -c-1 -p 8000     # needs Node; -c-1 turns off caching
npm start                        # same as the npx line
```

You can also use your editor's built-in server (WebStorm: right-click `index.html` → Open In → Browser;
VS Code: the Live Server extension).

After editing a shader, reload the page. If changes don't show up, do a hard reload
(Cmd+Shift+R / Ctrl+Shift+R).

## Controls

| Input | Action |
|-------|--------|
| Left-drag | Orbit around the model |
| Right-drag or Shift-drag | Pan |
| Mouse wheel | Zoom |
| R or **Reset view** | Back to the starting view |
| Model dropdown | Switch between Spot and the teapot |

## Files

| File | Who edits it | What it does |
|------|--------------|--------------|
| `main.js` | **you** | Startup, loading (shows the async sequence), render loop |
| `shaders/basic.vert` | **you** | Vertex shader: transforms vertices, passes data to the fragment shader |
| `shaders/basic.frag` | **you** | Fragment shader: currently texture color only |
| `index.html` | **you** (controls) | Page layout, model dropdown, place for your UI |
| `obj-loader.js` | provided | OBJ parser: triangulation, de-indexing, normals, centering |
| `helpers.js` | provided | Shader, buffer and texture helpers; orbit camera |
| `lib/gl-matrix-min.js` | provided | [gl-matrix](https://glmatrix.net/) 3.4.3 math library |
| `models/` | provided | Models and textures (see Credits) |
| `walkthrough.html` | provided | Annotated tour of the code: open http://localhost:8000/walkthrough.html |
| `code-explorer.html` | provided | The code without comments, explained in a side panel: http://localhost:8000/code-explorer.html |

Places where your work goes are marked with `TODO` comments, labeled by topic:
`TODO (lighting)`, `TODO (UI controls)`, `TODO (artistic)`. Search for `TODO` to find them all.

## Troubleshooting

- **A red error box appears**: read it first; it usually names the file or shader line at fault.
  More detail is in the browser console (F12, or Cmd+Option+J / Ctrl+Shift+J).
- **"Could not fetch …"**: you probably opened the page as `file://`. Use a local server (above).
- **The model is magenta**: the model has no texture coordinates, so the fallback color is used.

## Credits

- **Spot** (`spot.obj`, `spot_texture.png`): by Keenan Crane, released into the public domain.
  From [Keenan's 3D Model Repository](https://www.cs.cmu.edu/~kmcrane/Projects/ModelRepository/).
- **Utah teapot** (`teapot.obj`) and **brick texture** (`bricks.png`): from the University of Utah
  [CS 4600](https://graphics.cs.utah.edu/courses/cs4600/fall2026/?prj=4) Project 4 materials
  (Cem Yuksel). The teapot is Martin Newell's 1975 Utah teapot.
- **gl-matrix**: Brandon Jones and Colin MacKenzie IV, MIT license (see the header of `lib/gl-matrix-min.js`).
