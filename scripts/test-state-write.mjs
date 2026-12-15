// Directory switching: persistence failures must be reported (I-09) and a
// directory switch through the native picker must clear the id-keyed cover
// cache, exactly like the manual path does.
import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { File as TagFile, Picture as TagPicture, ByteVector } from 'node-taglib-sharp';

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dshm-state-home-'));
const musicA = await fs.mkdtemp(path.join(os.tmpdir(), 'dshm-state-a-'));
const musicB = await fs.mkdtemp(path.join(os.tmpdir(), 'dshm-state-b-'));
const musicC = await fs.mkdtemp(path.join(os.tmpdir(), 'dshm-state-c-'));
process.env.DSH_HOME = home;
const storages = path.join(home, 'storages');
const stateFile = path.join(storages, 'dsh-music-player.json');
await fs.mkdir(storages, { recursive: true });
await fs.writeFile(stateFile, JSON.stringify({ dir: musicA }), 'utf8');

const coverA = await fs.readFile(path.join(FIXTURES, 'cover-original.jpg'));
const coverB = await fs.readFile(path.join(FIXTURES, 'cover-candidate.jpg'));
async function withCover(dir, cover) {
  await fs.copyFile(path.join(FIXTURES, 'tiny.flac'), path.join(dir, 'same.flac'));
  const file = TagFile.createFromPath(path.join(dir, 'same.flac'));
  file.tag.pictures = [TagPicture.fromData(ByteVector.fromByteArray(cover))];
  file.save();
  file.dispose();
}
await withCover(musicA, coverA);
await withCover(musicB, coverB);
await withCover(musicC, coverA);

let pickResult = null;
let handler = null;
const ctx = {
  effect: (fn) => fn(),
  get: (name) => name === 'directoryPicker'
    ? { capability: () => ({ pick: async () => pickResult }) }
    : undefined,
  webServer: { register: (route) => { handler = route.handler; return () => {}; } },
};
const { apply } = await import('../lib/index.js');
apply(ctx);
if (handler === null) throw new Error('route not registered');
const server = createServer((req, res) => { handler(req, res).catch((error) => { if (!res.headersSent) res.writeHead(500); res.end(String(error)); }); });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port + '/dsh-music';
let failures = 0;
const check = (label, ok, detail) => { if (!ok) failures += 1; console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail === undefined ? '' : ' | ' + detail)); };
const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));

async function waitForLibrary(dir) {
  for (let i = 0; i < 120; i += 1) {
    const lib = await (await fetch(base + '/api/library')).json();
    if (lib.scanning !== true && lib.dir === dir && Array.isArray(lib.tracks) && lib.tracks.length > 0) return lib;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}
const coverBytes = async () => Buffer.from(await (await fetch(base + '/api/cover?p=same.flac')).arrayBuffer());

const initial = await waitForLibrary(musicA);
check('initial library from the state file is scanned', initial !== null && initial.tracks.length === 1, JSON.stringify(initial?.dir));
check('initial cover comes from directory A', Buffer.compare(await coverBytes(), coverA) === 0, 'cover A');

// ── I-09: a state write failure must be reported, not swallowed ──────────────
await fs.chmod(storages, 0o555);
let saved;
try {
  saved = await post('/api/dir', { dir: musicB });
} finally {
  await fs.chmod(storages, 0o755);
}
check('POST /api/dir still adopts the directory in this session', saved.status === 200 && saved.body.dir === musicB, 'status=' + saved.status + ' dir=' + saved.body.dir);
check('a failed state write returns a stable code instead of an implicit success',
  saved.body.stateWrite?.ok === false && saved.body.stateWrite?.code === 'PERMISSION_NOT_GRANTED',
  JSON.stringify(saved.body.stateWrite));
check('the state write failure carries no filesystem path',
  !JSON.stringify(saved.body.stateWrite).includes(home) && !JSON.stringify(saved.body.stateWrite).includes('dsh-music-player.json'),
  JSON.stringify(saved.body.stateWrite));
check('the on-disk state is still directory A after the failed write',
  JSON.parse(await fs.readFile(stateFile, 'utf8')).dir === musicA);
check('the in-memory library has switched to directory B despite the failed write', (await waitForLibrary(musicB)) !== null);
check('the successful directory switch reports stateWrite.ok',
  (await post('/api/dir', { dir: musicB })).body.stateWrite?.ok === true);
check('a successful switch persists directory B', JSON.parse(await fs.readFile(stateFile, 'utf8')).dir === musicB);
const warmB = await coverBytes();
check('cover B is in the server cache before the picker switch', Buffer.compare(warmB, coverB) === 0, 'bytes=' + warmB.length);

// ── native picker must clear the id-keyed cover cache like /dir does ───────
pickResult = musicC;
const picked = await post('/api/pick', {});
check('POST /api/pick adopts the picked directory', picked.status === 200 && picked.body.cancelled === false && picked.body.dir === musicC, 'status=' + picked.status + ' dir=' + picked.body.dir);
check('picked switch reports its state write result', picked.body.stateWrite?.ok === true, JSON.stringify(picked.body.stateWrite));
const pickedLib = await waitForLibrary(musicC);
check('picked directory is scanned', pickedLib !== null && pickedLib.tracks.some((track) => track.id === 'same.flac'));
const afterPick = await coverBytes();
check('picked directory shows its own cover, not the previous library cover for the same id', Buffer.compare(afterPick, coverA) === 0, 'bytes=' + afterPick.length + ' expected=' + coverA.length);
check('the state file now points at the picked directory', JSON.parse(await fs.readFile(stateFile, 'utf8')).dir === musicC);

server.close();
await fs.rm(home, { recursive: true, force: true });
await fs.rm(musicA, { recursive: true, force: true });
await fs.rm(musicB, { recursive: true, force: true });
await fs.rm(musicC, { recursive: true, force: true });
console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)');
process.exit(failures === 0 ? 0 : 1);
