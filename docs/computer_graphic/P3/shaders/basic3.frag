#version 300 es
precision highp float;

const float AMBIENT = 0.15;
const float MIRROR_STRENGTH = 0.85; // how much of the surface is reflection when mirror is on
const vec3 SKY_BLUE = vec3(0.35, 0.75, 1.0);
const vec3 EDGE_COLOR = vec3(1.0, 1.0, 1.0);
const vec3 OUTER_TINT = vec3(0.70, 0.88, 1.0); // color multiplier at a triangle's corners (1.0 at its center)

in vec2 vTexCoord;
in vec3 vWorldNormal;
in vec3 vWorldPosition;
in vec3 vBary;
in vec3 vEdgeMask;

uniform sampler2D uTexture;
uniform bool uHasTexture;
uniform vec3 uFallbackColor;
uniform float uTime;
uniform vec3 uCameraPos;

uniform vec3 uLightPos;         // the single light: world-space position
uniform vec3 uLightColor;       // light color (white = 1,1,1)
uniform float uLightIntensity;  // 0 = off
uniform float uShininess;
uniform float uSpecular;
uniform float uOpacity;         // 1 = opaque, 0 = fully clear
uniform bool uMirror;
uniform float uEdgeWidth;       // edge line width in screen pixels, 0 = no edge lines
uniform float uTint;            // 0 = plain color, 1 = full tint toward the triangle corners

out vec4 fragColor;

// What a mirror surface "sees": a dim sky gradient.
vec3 environment(vec3 dir) {
  return mix(vec3(0.05, 0.05, 0.08), SKY_BLUE * 0.6, smoothstep(-0.3, 0.7, dir.y));
}

void main() {
  vec3 baseColor = uHasTexture ? texture(uTexture, vTexCoord).rgb : uFallbackColor;

  float centerDist = length(vBary - vec3(1.0 / 3.0)) / 0.8165;
  baseColor *= mix(vec3(1.0), OUTER_TINT, centerDist * uTint);

  vec3 N = normalize(vWorldNormal);
  vec3 V = normalize(uCameraPos - vWorldPosition);
  vec3 L = normalize(uLightPos - vWorldPosition);

  vec3 Nl = dot(N, L) < 0.0 ? -N : N;
  vec3 Nv = dot(N, V) < 0.0 ? -N : N;

  float diffuse = uLightIntensity * dot(Nl, L);
  vec3 H = L + V;
  float specular = 0.0;

  if (dot(H, H) > 1e-6) {
    specular = uLightIntensity * pow(max(dot(Nl, normalize(H)), 0.0), uShininess);
  }

  vec3 body = baseColor * (vec3(AMBIENT) + diffuse * uLightColor);

  // Fresnel rim: 0 facing the camera, 1 at grazing angles.
  float rim = pow(1.0 - dot(Nv, V), 2.5);
  body = mix(body, SKY_BLUE, rim);

  vec3 reflection = vec3(0.0);
  if (uMirror) {
    reflection = environment(reflect(-V, Nv)) * MIRROR_STRENGTH;
    body *= 1.0 - MIRROR_STRENGTH;
  }

  // Premultiplied alpha: the body fades with opacity, but highlights and
  // reflections are added on top at full strength, like on real glass.
  vec3 color = body * uOpacity + uLightColor * (uSpecular * specular) + reflection;
  float alpha = uOpacity;

  // Edges calculation using bary
  vec3 bary = vBary + (1.0 - vEdgeMask);
  float nearest = min(bary.x, min(bary.y, bary.z));
  float perPixel = length(vec2(dFdx(nearest), dFdy(nearest)));
  float pixels = nearest / max(perPixel, 1e-6);

  float edge = uEdgeWidth > 0.0 ? 1.0 - smoothstep(uEdgeWidth - 0.5, uEdgeWidth + 0.5, pixels) : 0.0;

  // Edges based on how direct the light is
  edge *= clamp(diffuse, 0.0, 1.0);

  // color = mix(color, EDGE_COLOR, edge);
  // Have edge color be the light color instead
  color = mix(color, uLightColor, edge);

  // Edges are always fully transparent.
  alpha *= 1.0 - edge;

  fragColor = vec4(color * (1.0 - edge), alpha);
}