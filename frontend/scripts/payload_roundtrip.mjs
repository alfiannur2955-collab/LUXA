// Dipakai tests/test_payload.py: bongkar hasil ramping (dan ganti material) memakai adapter asli
// frontend/src/engine/payload.js, lalu tulis hasilnya sebagai JSON untuk dibandingkan dengan versi lengkap.
import { readFileSync, writeFileSync } from 'node:fs';
import { applyRematerial, expandAnalysis, expandInspect } from '../src/engine/payload.js';

globalThis.atob = globalThis.atob || ((b) => Buffer.from(b, 'base64').toString('binary'));
if (process.argv[2] === '--inspect') {
  const [, , , slimPath, outPath] = process.argv;
  const expanded = expandInspect(JSON.parse(readFileSync(slimPath, 'utf8')));
  writeFileSync(outPath, JSON.stringify(expanded));
  console.log('ok');
  process.exit(0);
}
const [, , slimPath, rematPath, outPath, outRematPath] = process.argv;
const expanded = expandAnalysis(JSON.parse(readFileSync(slimPath, 'utf8')));
writeFileSync(outPath, JSON.stringify(expanded));
if (rematPath) {
  const re = applyRematerial(JSON.parse(readFileSync(rematPath, 'utf8')), expanded.analysis_id);
  writeFileSync(outRematPath, JSON.stringify(re));
}
console.log('ok');
