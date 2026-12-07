#version 300 es
// basic.frag — STUDENT FILE. Decides the color of each pixel.
// Right now: the texture color only, with no lighting at all.
precision highp float;

const int NUM_LIGHTS = 6;
const float AMBIENT = 0.15;
const float MIRROR_STRENGTH = 0.85; // how much of the surface is reflection when mirror is on
const vec3 SKY_BLUE = vec3(0.25, 0.75, 1.0);

in vec2 vTexCoord;
in vec3 vWorldNormal;   // interpolated normals are no longer unit length: normalize() before use
in vec3 vWorldPosition;

uniform sampler2D uTexture;
uniform bool uHasTexture;     // false if the model has no texture coordinates
uniform vec3 uFallbackColor;  // used when uHasTexture is false
uniform float uTime;          // seconds, wraps around every 1000 s (see main.js)
uniform vec3 uCameraPosition; // world-space position of the camera

uniform vec3 uLightPos[NUM_LIGHTS];         // world-space light positions
uniform float uLightIntensity[NUM_LIGHTS];  // 0 = light is off
uniform float uShininess;                   // specular exponent
uniform float uSpecular;                    // specular strength
uniform float uOpacity;                     // 1 = opaque, 0 = fully clear
uniform bool uMirror;

out vec4 fragColor;

vec3 environment(vec3 dir) {
  vec3 env = mix(vec3(0.05, 0.05, 0.08), SKY_BLUE * 0.6, smoothstep(-0.3, 0.7, dir.y));
  for (int i = 0; i < NUM_LIGHTS; i++) {
    env += uLightIntensity[i] * pow(max(dot(dir, normalize(uLightPos[i])), 0.0), 40.0);
  }
  return env;
}

void main() {
  vec3 baseColor = uHasTexture ? texture(uTexture, vTexCoord).rgb : uFallbackColor;
 
  vec3 N = normalize(vWorldNormal);
  vec3 V = normalize(uCameraPosition - vWorldPosition);

  if (dot(N, V) < 0.0) N = -N;
 
  float diffuse = 0.0;
  float specular = 0.0;
  for (int i = 0; i < NUM_LIGHTS; i++) {
    float intensity = uLightIntensity[i];
    if (intensity <= 0.0) continue;
    vec3 L = normalize(uLightPos[i] - vWorldPosition);
    float nDotL = max(dot(N, L), 0.0);
    diffuse += intensity * nDotL;
    if (nDotL > 0.0) {
      vec3 H = normalize(L + V);
      specular += intensity * pow(max(dot(N, H), 0.0), uShininess);
    }
  }
 
  vec3 body = baseColor * (AMBIENT + diffuse);
 
  // Fresnel rim: 0 facing the camera, 1 at grazing angles.
  float rim = pow(1.0 - dot(N, V), 2.5) / 5.0;
  body = mix(body, SKY_BLUE, rim);
 
  vec3 reflection = vec3(0.0);
  if (uMirror) {
    reflection = environment(reflect(-V, N)) * MIRROR_STRENGTH;
    body *= 1.0 - MIRROR_STRENGTH;
  }
 
  fragColor = vec4(body * uOpacity + vec3(uSpecular * specular) + reflection, uOpacity);
}