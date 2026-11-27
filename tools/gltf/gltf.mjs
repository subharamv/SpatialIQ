// Map mesh compression for CloveAR.
//
//   node gltf.mjs <in.glb> <out.glb> <none|draco|meshopt>
//
// Reads any GLB (plain, Draco or Meshopt) and writes it with the chosen geometry compression:
//   none    - plain buffers (what the Python side reads; also used to decode uploads)
//   draco   - KHR_draco_mesh_compression (smallest download; slower to decode, ~300 KB WASM decoder)
//   meshopt - EXT_meshopt_compression + quantization (fast decode, ~20 KB decoder; best with gzip)
// Prints one JSON line: {"ok": true, "bytes": ..., "ms": ...}.
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression, KHRDracoMeshCompression, KHRMeshQuantization } from '@gltf-transform/extensions';
import { dequantize, draco, meshopt, quantize, reorder } from '@gltf-transform/functions';
import draco3d from 'draco3dgltf';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';

const [input, output, mode = 'none'] = process.argv.slice(2);
if (!input || !output || !['none', 'draco', 'meshopt'].includes(mode)) {
  console.error('usage: node gltf.mjs <in.glb> <out.glb> <none|draco|meshopt>');
  process.exit(2);
}

const t0 = performance.now();
await MeshoptDecoder.ready;
await MeshoptEncoder.ready;
const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({
    'draco3d.decoder': await draco3d.createDecoderModule(),
    'draco3d.encoder': await draco3d.createEncoderModule(),
    'meshopt.decoder': MeshoptDecoder,
    'meshopt.encoder': MeshoptEncoder,
  });

const doc = await io.read(input); // decodes Draco / Meshopt input
const root = doc.getRoot();
// Start from plain geometry: drop whatever compression the input had.
for (const ext of root.listExtensionsUsed()) {
  if ([KHRDracoMeshCompression.EXTENSION_NAME, EXTMeshoptCompression.EXTENSION_NAME].includes(ext.extensionName)) ext.dispose();
}

if (mode === 'draco') {
  await doc.transform(draco({ method: 'edgebreaker', quantizePosition: 14, quantizeTexcoord: 12, quantizeNormal: 10 }));
} else if (mode === 'meshopt') {
  // Positions 14 bits over the map's bounds = sub-millimetre at room scale; UVs 12 bits for a 2-4K atlas.
  await doc.transform(
    reorder({ encoder: MeshoptEncoder }),
    quantize({ quantizePosition: 14, quantizeTexcoord: 12, quantizeNormal: 10 }),
    meshopt({ encoder: MeshoptEncoder, level: 'medium' }),
  );
} else {
  // Plain output: float attributes again (Meshopt input is quantized; Python readers expect floats).
  await doc.transform(dequantize());
  for (const ext of root.listExtensionsUsed()) if (ext.extensionName === KHRMeshQuantization.EXTENSION_NAME) ext.dispose();
}

await io.write(output, doc);
const { size } = await import('node:fs').then((fs) => fs.statSync(output));
console.log(JSON.stringify({ ok: true, mode, bytes: size, ms: Math.round(performance.now() - t0) }));
