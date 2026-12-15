// Regression test for POST /api/apply: it must write the matched title/artist/
// album into the audio file, rename the file to "Artist - Title.ext" with
// collision handling, update the library in place, and keep the traversal guard.
import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFile } from 'music-metadata';
import { File as TagFile, Picture as TagPicture, ByteVector } from 'node-taglib-sharp';

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const originalCover = await fs.readFile(path.join(FIXTURES, 'cover-original.jpg'));
const candidateCover = await fs.readFile(path.join(FIXTURES, 'cover-candidate.jpg'));
const bmpCover = await fs.readFile(path.join(FIXTURES, 'cover.bmp'));
const COVER_URL = 'https://y.gtimg.cn/music/photo_new/T002R300x300M000COVER.jpg';
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.includes('COVERBMP')) {
    return new Response(new Uint8Array(bmpCover), { status: 200, headers: { 'content-type': 'image/bmp' } });
  }
  if (url.startsWith('https://y.gtimg.cn/')) {
    return new Response(new Uint8Array(candidateCover), { status: 200, headers: { 'content-type': 'image/jpeg' } });
  }
  return realFetch(input, init);
};

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dshm-apply-home-'));
const music = await fs.mkdtemp(path.join(os.tmpdir(), 'dshm-apply-music-'));
process.env.DSH_HOME = home;
await fs.mkdir(path.join(home, 'storages'), { recursive: true });
await fs.writeFile(path.join(home, 'storages', 'dsh-music-player.json'), JSON.stringify({ dir: music }), 'utf8');

/** Minimal valid 1s 8kHz mono WAV. */
function wav(seconds = 1) {
  const rate = 8000;
  const n = rate * seconds;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i += 1) buf.writeInt16LE(Math.round(Math.sin(i / 20) * 8000), 44 + i * 2);
  return buf;
}
await fs.writeFile(path.join(music, 'bad name.wav'), wav());
await fs.writeFile(path.join(music, 'other.wav'), wav());
await fs.mkdir(path.join(music, 'sub'));
await fs.writeFile(path.join(music, 'sub', 'nested.wav'), wav());

// FLAC cover cases: an existing embedded cover must never be replaced by the
// completion result (it was the reported data-loss bug), while a missing cover
// is still filled; replaceCover:true remains an explicit opt-in.
for (const name of ['cover-keep.flac', 'cover-fill.flac', 'cover-replace.flac', 'cover-bmp.flac']) {
  await fs.copyFile(path.join(FIXTURES, 'tiny.flac'), path.join(music, name));
}
for (const name of ['cover-keep.flac', 'cover-replace.flac']) {
  const file = TagFile.createFromPath(path.join(music, name));
  file.tag.title = 'Old Title';
  file.tag.performers = ['Old Artist'];
  file.tag.pictures = [TagPicture.fromData(ByteVector.fromByteArray(originalCover))];
  file.save();
  file.dispose();
}

let handler = null;
const ctx = {
  effect: (fn) => fn(),
  get: () => undefined,
  webServer: { register: (route) => { handler = route.handler; return () => {}; } },
};
const { apply } = await import('../lib/index.js');
apply(ctx);
if (handler === null) throw new Error('route not registered');
const server = createServer((req, res) => { handler(req, res).catch((error) => { if (!res.headersSent) res.writeHead(500); res.end(String(error)); }); });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port + '/dsh-music';
const json = async (url, options) => { const r = await fetch(url, options); return { status: r.status, body: await r.json() }; };
const post = (p, body) => json(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

let failures = 0;
const check = (label, ok, detail) => { if (!ok) failures += 1; console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail === undefined ? '' : ' | ' + detail)); };

await post('/api/dir', { dir: music });
let library = null;
for (let i = 0; i < 60; i += 1) {
  const r = await json(base + '/api/library');
  if (r.body.scanning !== true && (r.body.tracks ?? []).length === 7) { library = r.body; break; }
  await new Promise((resolve) => setTimeout(resolve, 100));
}
check('scan finds all seven tracks', library !== null && library.tracks.length === 7, 'tracks=' + (library?.tracks?.length ?? 'none'));

const first = await post('/api/apply', { id: 'bad name.wav', title: 'Real Title', artist: 'Real Artist', album: 'Real Album', rename: true });
check('apply → 200', first.status === 200, 'status=' + first.status);
check('apply reports tagged + renamed', first.body.tagged === true && first.body.renamed === true, JSON.stringify({ tagged: first.body.tagged, renamed: first.body.renamed, warning: first.body.warning }));
check('renamed to "Artist - Title.wav"', first.body.newId === 'Real Artist - Real Title.wav', 'newId=' + first.body.newId);
check('old file is gone', await fs.access(path.join(music, 'bad name.wav')).then(() => false, () => true));
const parsed = await parseFile(path.join(music, 'Real Artist - Real Title.wav'), { duration: false });
check('tags were written to the file', parsed.common.title === 'Real Title' && parsed.common.artist === 'Real Artist' && parsed.common.album === 'Real Album', JSON.stringify({ t: parsed.common.title, a: parsed.common.artist, al: parsed.common.album }));
check('library entry updated in place', first.body.library.tracks.some((t) => t.id === 'Real Artist - Real Title.wav' && t.title === 'Real Title' && t.tagged === true), JSON.stringify(first.body.library.tracks));

const repeat = await post('/api/apply', { id: 'Real Artist - Real Title.wav', title: 'Real Title', artist: 'Real Artist', rename: true });
check('re-applying the same artist/title keeps the current path (no new suffix)', repeat.body.newId === 'Real Artist - Real Title.wav' && repeat.body.renamed === false, JSON.stringify({ newId: repeat.body.newId, renamed: repeat.body.renamed }));
check('same-name re-apply does not create a suffixed duplicate', !(await fs.readdir(music)).some((name) => name.startsWith('Real Artist - Real Title (2)')));

const second = await post('/api/apply', { id: 'other.wav', title: 'Real Title', artist: 'Real Artist', rename: true });
check('name collision gets a " (2)" suffix', second.body.newId === 'Real Artist - Real Title (2).wav', 'newId=' + second.body.newId);

const nested = await post('/api/apply', { id: 'sub/nested.wav', title: 'Nested', artist: 'Person', rename: true });
check('rename stays inside its subdirectory', nested.body.newId === 'sub/Person - Nested.wav', 'newId=' + nested.body.newId);
check('renamed file exists in the subdirectory', await fs.access(path.join(music, 'sub', 'Person - Nested.wav')).then(() => true, () => false));

const noRename = await post('/api/apply', { id: 'Real Artist - Real Title (2).wav', title: 'Later', artist: 'Someone', rename: false });
check('rename:false updates tags without moving the file', noRename.body.renamed === false && noRename.body.newId === 'Real Artist - Real Title (2).wav', 'newId=' + noRename.body.newId);

const repeatSuffixed = await post('/api/apply', { id: 'Real Artist - Real Title (2).wav', title: 'Real Title', artist: 'Real Artist', rename: true });
check('re-applying metadata to a suffixed file keeps that suffixed file', repeatSuffixed.body.newId === 'Real Artist - Real Title (2).wav' && repeatSuffixed.body.renamed === false, JSON.stringify({ newId: repeatSuffixed.body.newId, renamed: repeatSuffixed.body.renamed }));

const caseOnly = await post('/api/apply', { id: 'sub/Person - Nested.wav', title: 'nested', artist: 'person', rename: true });
check('case-only rename succeeds on a case-insensitive filesystem', caseOnly.body.newId === 'sub/person - nested.wav' && caseOnly.body.renamed === true, JSON.stringify({ newId: caseOnly.body.newId, renamed: caseOnly.body.renamed }));
const caseAgain = await post('/api/apply', { id: 'sub/person - nested.wav', title: 'nested', artist: 'person', rename: true });
check('re-applying after the case-only rename stays put', caseAgain.body.newId === 'sub/person - nested.wav' && caseAgain.body.renamed === false, JSON.stringify({ newId: caseAgain.body.newId, renamed: caseAgain.body.renamed }));

const escape = await post('/api/apply', { id: '../outside.wav', title: 'x' });
check('path escape → 403', escape.status === 403, 'status=' + escape.status);
const unknown = await post('/api/apply', { id: 'nope.wav', title: 'x' });
check('unknown id → 404', unknown.status === 404, 'status=' + unknown.status);
const noId = await post('/api/apply', { title: 'x' });
check('missing id → 403', noId.status === 403, 'status=' + noId.status);

// ── Cover policy ─────────────────────────────────────────────────────────────
const pictureBytes = async (target) => {
  const parsed = await parseFile(target, { duration: false, skipCovers: false });
  const picture = parsed.common.picture?.[0];
  return picture === undefined ? null : Buffer.from(picture.data);
};
const same = (left, right) => left !== null && right !== null && Buffer.compare(left, right) === 0;

const keep = await post('/api/apply', { id: 'cover-keep.flac', title: 'Keep Title', artist: 'Keep Artist', cover: COVER_URL, rename: false });
const keptCover = await pictureBytes(path.join(music, 'cover-keep.flac'));
check('existing FLAC cover is preserved (never replaced)', keep.status === 200 && keep.body.tagged === true && same(keptCover, originalCover),
  JSON.stringify({ tagged: keep.body.tagged, kept: keptCover?.length, expected: originalCover.length }));
const keptTags = await parseFile(path.join(music, 'cover-keep.flac'), { duration: false });
check('other tags are still updated while keeping the cover', keptTags.common.title === 'Keep Title' && keptTags.common.artist === 'Keep Artist', JSON.stringify({ t: keptTags.common.title, a: keptTags.common.artist }));

const fill = await post('/api/apply', { id: 'cover-fill.flac', title: 'Fill Title', artist: 'Fill Artist', cover: COVER_URL, rename: false });
const filledCover = await pictureBytes(path.join(music, 'cover-fill.flac'));
check('missing FLAC cover is filled from the match', fill.body.tagged === true && same(filledCover, candidateCover),
  JSON.stringify({ filled: filledCover?.length, expected: candidateCover.length }));

const replaced = await post('/api/apply', { id: 'cover-replace.flac', title: 'Replace Title', artist: 'Replace Artist', cover: COVER_URL, rename: false, replaceCover: true });
const replacedCover = await pictureBytes(path.join(music, 'cover-replace.flac'));
check('replaceCover:true still replaces explicitly', replaced.body.tagged === true && same(replacedCover, candidateCover),
  JSON.stringify({ replaced: replacedCover?.length, expected: candidateCover.length }));

const bmp = await post('/api/apply', { id: 'cover-bmp.flac', title: 'Bmp Title', artist: 'Bmp Artist', cover: 'https://y.gtimg.cn/music/photo_new/T002R300x300M000COVERBMP.bmp', rename: false });
const bmpEmbedded = await pictureBytes(path.join(music, 'cover-bmp.flac'));
const bmpTags = await parseFile(path.join(music, 'cover-bmp.flac'), { duration: false });
check('non-jpeg/png cover is never embedded (only tags written)', bmp.body.tagged === true && bmpEmbedded === null && bmpTags.common.title === 'Bmp Title',
  JSON.stringify({ embedded: bmpEmbedded?.length ?? null, title: bmpTags.common.title }));

// ── 原子写入：成功不留副本；失败不动原件、不报成功 ────────────────────────────
// 背景：node-taglib-sharp 是就地改写（openSync 'r+' + writeSync）。写入过程中被杀/断电/
// 磁盘满会在原文件上留下半个标签。改成「复制 → 写副本 → 回读校验 → rename」后，原件在
// 整段过程中不变；任何一步失败都只丢副本，且必须报 tagged:false。
const tempsIn = async (dir) => (await fs.readdir(dir)).filter((name) => name.startsWith('.dshm-tagwrite-'));
check('successful write leaves no temp copy behind', (await tempsIn(music)).length === 0, JSON.stringify(await tempsIn(music)));

const guardPath = path.join(music, 'cover-keep.flac');
const digest = async () => createHash('sha256').update(await fs.readFile(guardPath)).digest('hex');
const beforeHash = await digest();
await fs.chmod(music, 0o555);   // 目录不可写 ⇒ 建不出副本
let denied;
try {
  denied = await post('/api/apply', { id: 'cover-keep.flac', title: 'Nope Title', artist: 'Nope Artist', rename: false });
} finally {
  await fs.chmod(music, 0o755);
}
const afterHash = await digest();
const deniedTags = await parseFile(guardPath, { duration: false });
check('unwritable directory reports failure instead of success',
  denied.status === 200 && denied.body.tagged === false && typeof denied.body.warning === 'string',
  JSON.stringify({ status: denied.status, tagged: denied.body.tagged, warning: denied.body.warning }));
check('failed write leaves the original byte-identical',
  beforeHash === afterHash && deniedTags.common.title === 'Keep Title',
  'hash=' + (beforeHash === afterHash ? 'same' : 'CHANGED') + ' title=' + deniedTags.common.title);
check('failed write leaves no temp copy behind', (await tempsIn(music)).length === 0, JSON.stringify(await tempsIn(music)));

server.close();
await fs.rm(home, { recursive: true, force: true });
await fs.rm(music, { recursive: true, force: true });
console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)');
process.exit(failures === 0 ? 0 : 1);
