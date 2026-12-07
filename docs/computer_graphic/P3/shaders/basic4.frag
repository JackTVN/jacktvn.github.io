#version 300 es
precision highp float;

const float AMBIENT = 0.15;
const float MIRROR_STRENGTH = 0.85; // how much of the surface is reflection when mirror is on
const vec3 SKY_BLUE = vec3(0.35, 0.75, 1.0);
const float HIGHLIGHT_TINT = 0.3; // how much the glass color tints its highlight (0 = white light, 1 = fully glass color)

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

uniform vec3 uColor;            // glass color of this shard (multiplies the texture)
uniform vec3 uLightPos;         // world-space position of the light
uniform vec3 uLightDir;         // unit vector the light points along
uniform vec2 uCone;             // cos(inner angle), cos(outer angle): full light inside, none outside
uniform float uLightIntensity;  // 0 = off
uniform float uShininess;
uniform float uSpecular;
uniform float uOpacity;         // 1 = opaque, 0 = fully clear
uniform bool uMirror;
uniform float uEdgeWidth;       // edge line width in screen pixels, 0 = no edge lines
uniform float uTint;            // 0 = plain color, 1 = full shift toward deeper color at the corners

out vec4 fragColor;

// What a mirror surface "sees": a dim sky gradient.
vec3 environment(vec3 dir) {
  return mix(vec3(0.05, 0.05, 0.08), SKY_BLUE * 0.6, smoothstep(-0.3, 0.7, dir.y));
}

void main() {
  vec3 baseColor = (uHasTexture ? texture(uTexture, vTexCoord).rgb : uFallbackColor) * uColor;

  float centerDist = length(vBary - vec3(1.0 / 3.0)) / 0.8165;
  baseColor = mix(baseColor, baseColor * baseColor, centerDist * uTint);

  vec3 N = normalize(vWorldNormal);
  vec3 V = normalize(uCameraPos - vWorldPosition);
  vec3 L = normalize(uLightPos - vWorldPosition);

  // Spotlight: how close this point is to the beam's axis. -L points from the
  // light toward the surface
  float spot = smoothstep(uCone.y, uCone.x, dot(-L, uLightDir));

  vec3 Nl = dot(N, L) < 0.0 ? -N : N;
  vec3 Nv = dot(N, V) < 0.0 ? -N : N;

  float diffuse = uLightIntensity * spot * dot(Nl, L);
  vec3 H = L + V;
  float specular = 0.0;
  if (dot(H, H) > 1e-6) {
    specular = uLightIntensity * spot * pow(max(dot(Nl, normalize(H)), 0.0), uShininess);
  }

  vec3 body = baseColor * (AMBIENT + diffuse);

  // Fresnel rim, in a lighter version of the shard's color.
  float rim = pow(1.0 - dot(Nv, V), 2.5);
  body = mix(body, mix(uColor, vec3(1.0), 0.35), rim);

  vec3 reflection = vec3(0.0);
  if (uMirror) {
    reflection = environment(reflect(-V, Nv)) * MIRROR_STRENGTH;
    body *= 1.0 - MIRROR_STRENGTH;
  }

  // Add a white highlight to the specular reflection
  // vec3 color = body * uOpacity + vec3(uSpecular * specular) + reflection;

  // This one adds extra tint from glass color to look cooler
  vec3 highlight = mix(vec3(1.0), uColor, HIGHLIGHT_TINT) * uSpecular * specular;
  vec3 color = body * uOpacity + highlight + reflection;

  float alpha = uOpacity;

  // Edges stuff
  vec3 bary = vBary + (1.0 - vEdgeMask);
  float nearest = min(bary.x, min(bary.y, bary.z));
  float perPixel = length(vec2(dFdx(nearest), dFdy(nearest)));
  float pixels = nearest / max(perPixel, 1e-6);
  float edge = uEdgeWidth > 0.0 ? 1.0 - smoothstep(uEdgeWidth - 0.5, uEdgeWidth + 0.5, pixels) : 0.0;

  // Edges are fully opaque.
  color = mix(color, mix(uColor, vec3(1.0), 0.6), edge);
  alpha = mix(alpha, 1.0, edge);

  fragColor = vec4(color, alpha);
}
