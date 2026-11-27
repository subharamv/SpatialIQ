import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

// Map meshes can be Draco- or Meshopt-compressed (per-map setting) or plain. One shared DRACOLoader
// keeps a single decoder worker pool; the Meshopt decoder is tiny and decodes on the main thread.
let draco: DRACOLoader | null = null;

/** GLTFLoader that reads plain, Draco (KHR_draco_mesh_compression) and Meshopt (EXT_meshopt_compression) GLBs. */
export function createGltfLoader(): GLTFLoader {
  if (!draco) {
    draco = new DRACOLoader();
    draco.setDecoderPath('/draco/');
  }
  return new GLTFLoader().setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder);
}
