// The parts of @mkkellogg/gaussian-splats-3d (MIT) that SpatialIQ uses; the package ships no typings.
declare module '@mkkellogg/gaussian-splats-3d' {
  import type { Box3, Group } from 'three';

  export const SceneFormat: { readonly Splat: 0; readonly KSplat: 1; readonly Ply: 2; readonly Spz: 3 };

  export class DropInViewer extends Group {
    constructor(options?: Record<string, unknown>);
    splatMesh: { computeBoundingBox(applySceneTransforms?: boolean): Box3; getSplatCount(): number } | null;
    addSplatScene(path: string, options?: Record<string, unknown>): Promise<void>;
    dispose(): Promise<void>;
  }
}
