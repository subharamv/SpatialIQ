// Builds a Recast navmesh from a raw triangle soup.
//
// Usage: node build-navmesh.mjs <geometry.bin> <out-dir> [config.json]
//
// geometry.bin layout (little-endian):
//   uint32 vertexCount, uint32 indexCount,
//   float32[vertexCount * 3] positions (metres, +Y up),
//   uint32[indexCount] indices
//
// Writes <out-dir>/navmesh.bin (Detour data, loadable with importNavMesh)
// and <out-dir>/navmesh.json (debug geometry + the config used).

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { init, exportNavMesh, getNavMeshPositionsAndIndices } from 'recast-navigation';
import { generateSoloNavMesh } from 'recast-navigation/generators';

const [geomPath, outDir, configPath] = process.argv.slice(2);
if (!geomPath || !outDir) {
  console.error('usage: node build-navmesh.mjs <geometry.bin> <out-dir> [config.json]');
  process.exit(2);
}

// Agent and voxel settings in metres; converted to voxels below.
const agent = {
  cellSize: 0.05,
  cellHeight: 0.05,
  agentRadius: 0.25,
  agentHeight: 1.8,
  agentMaxClimb: 0.3,
  agentMaxSlope: 45,
  ...(configPath ? JSON.parse(readFileSync(configPath, 'utf8')) : {}),
};

const buf = readFileSync(geomPath);
const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
const vertexCount = view.getUint32(0, true);
const indexCount = view.getUint32(4, true);
const positions = new Float32Array(buf.buffer.slice(buf.byteOffset + 8, buf.byteOffset + 8 + vertexCount * 12));
const indexStart = 8 + vertexCount * 12;
const indices = new Uint32Array(buf.buffer.slice(buf.byteOffset + indexStart, buf.byteOffset + indexStart + indexCount * 4));

await init();

const cs = agent.cellSize;
const ch = agent.cellHeight;
const config = {
  cs,
  ch,
  walkableSlopeAngle: agent.agentMaxSlope,
  walkableHeight: Math.ceil(agent.agentHeight / ch),
  walkableClimb: Math.floor(agent.agentMaxClimb / ch),
  walkableRadius: Math.ceil(agent.agentRadius / cs),
  maxEdgeLen: Math.round(12 / cs),
  maxSimplificationError: 1.3,
  minRegionArea: 8,
  mergeRegionArea: 20,
  maxVertsPerPoly: 6,
  // recast-navigation-js takes these in voxel units (it multiplies by cs / ch).
  detailSampleDist: 6,
  detailSampleMaxError: 1,
};

const result = generateSoloNavMesh(positions, indices, config);
if (!result.success) {
  console.error(JSON.stringify({ ok: false, error: result.error }));
  process.exit(1);
}

const data = exportNavMesh(result.navMesh);
writeFileSync(join(outDir, 'navmesh.bin'), data);

const [navPositions, navIndices] = getNavMeshPositionsAndIndices(result.navMesh);
writeFileSync(
  join(outDir, 'navmesh.json'),
  JSON.stringify({ agent, config, positions: navPositions.map((v) => Math.round(v * 1000) / 1000), indices: navIndices }),
);

console.log(JSON.stringify({ ok: true, bytes: data.length, triangles: navIndices.length / 3 }));
