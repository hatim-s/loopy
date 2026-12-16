// Both passes work in page pixels.
const COMMON = `#version 300 es
  precision highp float;
  uniform vec2 size;
  // Whatever passes behind the words fades, as if it had gone deeper, so the text stays
  // readable. The fade is an ellipse a little larger than the words.
  uniform vec4 veil;
  float shown(vec2 at) {
    return 1. - 0.78 * (1. - smoothstep(0.5, 1., length((at - veil.xy) / veil.zw)));
  }
`;

export const FISH_VERTEX = `${COMMON}
  in vec2 corner;
  in vec2 spot;
  out vec2 uv;
  out vec2 at;
  void main() {
    uv = spot;
    at = corner;
    gl_Position = vec4(corner / size * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
  }`;

// The pictures are ink on white. The ink takes the fish's tint. A matte is white where a
// fish is, and clears whatever lies under it.
export const FISH_PIXELS = `${COMMON}
  uniform sampler2D picture;
  uniform vec3 tint;
  uniform bool matte;
  in vec2 uv;
  in vec2 at;
  out vec4 colour;
  void main() {
    vec4 paint = texture(picture, uv, -0.35);
    if (matte) {
      colour = vec4(0., 0., 0., paint.r);
      return;
    }
    float ink = clamp((1. - paint.r) * 1.02 - 0.02, 0., 1.);
    colour = vec4(tint, 1.) * ink * shown(at);
  }`;

export const WATER_VERTEX = `${COMMON}
  in vec2 corner;
  out vec2 at;
  void main() {
    at = corner * size;
    gl_Position = vec4(corner * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
  }`;

// The shader has room for this many taps at once.
export const MOST_TAPS = 8;

// The waves of one drop on deep water. Long waves outrun short ones, so the rings spread
// apart as they travel, and each crest rises at the back of the group, runs through it and
// dies at the front. PULL sets the pace and CREST the main wavelength.
const PULL = 21000;

const CREST = 0.128;

// How much the breeze ruffles the water.
export const GRAIN = 0.55;

export const WATER_PIXELS = `${COMMON}
  uniform vec3 taps[${MOST_TAPS}];
  uniform int count;
  uniform vec3 lit;
  uniform vec3 shade;
  uniform float time;
  uniform float grain;
  in vec2 at;
  out vec4 colour;
  float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3. - 2. * f);
    vec2 k = vec2(127.1, 311.7);
    vec4 h = fract(sin(vec4(dot(i, k), dot(i + vec2(1., 0.), k), dot(i + vec2(0., 1.), k),
      dot(i + 1., k))) * 43758.5453);
    return mix(mix(h.x, h.y, u.x), mix(h.z, h.w, u.x), u.y);
  }
  // A light breeze on still water: two layers of soft swells, longer across the wind than
  // along it, drifting slowly in different directions.
  float breeze(vec2 p) {
    vec2 a = mat2(0.94, -0.34, 0.34, 0.94) * p * vec2(1. / 230., 1. / 120.)
      + vec2(time * 0.05, time * 0.02);
    vec2 b = mat2(0.8, 0.6, -0.6, 0.8) * p * vec2(1. / 95., 1. / 60.)
      - vec2(time * 0.03, time * 0.07);
    return noise(a) * 10. + noise(b) * 4.;
  }
  void main() {
    float here = breeze(at);
    vec2 slope = vec2(breeze(at + vec2(1., 0.)) - here, breeze(at + vec2(0., 1.)) - here)
      * grain * shown(at);
    for (int i = 0; i < count; i += 1) {
      vec2 away = at - taps[i].xy;
      float far = max(length(away), 1.);
      float age = taps[i].z;
      float t = age + 0.12;
      float phase = ${PULL.toFixed(1)} * t * t / (4. * far);
      float wave = phase / far / ${CREST};
      float group = wave * wave * exp(1. - wave * wave) * smoothstep(0.16, 0.55, wave);
      float fade = smoothstep(0., 0.12, age) * exp(-age * 0.95) * (1. - smoothstep(2.4, 3.4, age));
      float calm = exp(-0.22 * wave * wave * age) / sqrt(1. + far / 130.);
      slope += away / far * group * fade * calm * sin(phase);
    }
    // Light comes from the top left. A slope that faces it is lit, one that faces away is
    // in shade, and a steep lit slope throws a glint.
    vec3 normal = normalize(vec3(-slope * 0.95, 1.));
    vec3 light = normalize(vec3(-0.5, -0.62, 0.6));
    vec3 half_way = normalize(light + vec3(0., 0., 1.));
    float facing = dot(normal, light) - light.z * normal.z;
    float glint = pow(max(dot(normal, half_way), 0.), 90.) - pow(half_way.z, 90.);
    float bright = clamp(max(facing, 0.) * 1.7 + max(glint, 0.) * 0.9, 0., 1.);
    float dim = clamp(max(-facing, 0.) * 0.62, 0., 1.);
    colour = vec4(lit * bright + shade * dim * (1. - bright), bright + dim * (1. - bright));
  }`;
