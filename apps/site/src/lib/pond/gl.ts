import { sheet } from "./swim";

export type Program = {
  made: WebGLProgram;
  at: (name: string) => WebGLUniformLocation | null;
};

export function program(gl: WebGL2RenderingContext, vertex: string, pixels: string): Program {
  const made = gl.createProgram();

  const stages = [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, pixels],
  ] as const;

  for (const [kind, source] of stages) {
    const shader = gl.createShader(kind);

    if (!shader) {
      throw new Error("WebGL could not create a shader. Reload the page to get a new context.");
    }

    gl.shaderSource(shader, source);
    gl.compileShader(shader);

    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(`Pond shader did not compile: ${gl.getShaderInfoLog(shader)}`);
    }

    gl.attachShader(made, shader);
  }

  gl.bindAttribLocation(made, 0, "corner");
  gl.bindAttribLocation(made, 1, "spot");
  gl.linkProgram(made);

  if (!gl.getProgramParameter(made, gl.LINK_STATUS)) {
    throw new Error(`Pond shaders did not link: ${gl.getProgramInfoLog(made)}`);
  }

  const found = new Map<string, WebGLUniformLocation | null>();

  const at = (name: string) => {
    if (!found.has(name)) {
      found.set(name, gl.getUniformLocation(made, name));
    }

    return found.get(name) ?? null;
  };

  return { made, at };
}

// Smaller copies of each picture are made up front, so thin fin lines hold steady when the
// fish is drawn smaller than its picture.
export function texture(gl: WebGL2RenderingContext, image: HTMLImageElement) {
  const made = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, made);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const finer = gl.getExtension("EXT_texture_filter_anisotropic");

  if (finer) {
    gl.texParameteri(gl.TEXTURE_2D, finer.TEXTURE_MAX_ANISOTROPY_EXT, 8);
  }

  return made;
}

// The fish sheet, whose corners move every frame, and the quad the water is drawn on.
export function meshes(gl: WebGL2RenderingContext) {
  const { corners, spots, faces } = sheet();

  const attribute = (index: number, data: Float32Array, use: GLenum) => {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, use);
    gl.enableVertexAttribArray(index);
    gl.vertexAttribPointer(index, 2, gl.FLOAT, false, 0, 0);

    return buffer;
  };

  const skin = gl.createVertexArray();
  gl.bindVertexArray(skin);
  const moving = attribute(0, corners, gl.DYNAMIC_DRAW);
  attribute(1, spots, gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, faces, gl.STATIC_DRAW);
  const quad = gl.createVertexArray();
  gl.bindVertexArray(quad);
  attribute(0, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  gl.bindVertexArray(null);

  return { skin, moving, faces: faces.length, quad };
}

export function picture(src: string) {
  const image = new Image();
  image.src = src;

  return image.decode().then(() => image);
}
