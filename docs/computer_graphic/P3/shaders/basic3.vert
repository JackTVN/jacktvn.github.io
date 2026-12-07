#version 300 es
// basic3.vert — like basic.vert, plus per-corner barycentric data for the glass shader.
 
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec2 aTexCoord;
layout(location = 3) in vec3 aBary;      // (1,0,0), (0,1,0), (0,0,1) for a triangle's three corners
layout(location = 4) in vec3 aEdgeMask;  // per triangle edge: 1 = real edge, 0 = hidden inside a flat face
 
uniform mat4 uModel;
uniform mat4 uView;
uniform mat4 uProjection;
uniform mat3 uNormalMatrix;
 
out vec2 vTexCoord;
out vec3 vWorldNormal;
out vec3 vWorldPosition;
out vec3 vBary;       // interpolated across the triangle by the rasterizer
out vec3 vEdgeMask;
 
void main() {
  vec4 worldPosition = uModel * vec4(aPosition, 1.0);
 
  vTexCoord = aTexCoord;
  vWorldNormal = uNormalMatrix * aNormal;
  vWorldPosition = worldPosition.xyz;
  vBary = aBary;
  vEdgeMask = aEdgeMask;
 
  gl_Position = uProjection * uView * worldPosition;
}
 