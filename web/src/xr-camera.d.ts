// WebXR Raw Camera Access (Chrome Android), not yet in @types/webxr.
// https://immersive-web.github.io/raw-camera-access/

interface XRCamera {
  readonly width: number;
  readonly height: number;
}

interface XRView {
  readonly camera?: XRCamera;
}

interface XRWebGLBinding {
  getCameraImage(camera: XRCamera): WebGLTexture;
}
